import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  formatModelSlug,
  ModelCatalog,
  parsePlaceholderModelId,
  stripThinkingTier,
} from '../sidecars/context_usage/lib/model_catalog.mjs';

test('maps MODEL_PLACEHOLDER_M<N> deterministically to 1000 + N', () => {
  assert.equal(parsePlaceholderModelId('MODEL_PLACEHOLDER_M532'), 1532);
  assert.equal(parsePlaceholderModelId('MODEL_PLACEHOLDER_M402'), 1402);
  assert.equal(parsePlaceholderModelId('MODEL_PLACEHOLDER_M322'), 1322);
  assert.equal(parsePlaceholderModelId('UNKNOWN_MODEL'), 0);
  assert.equal(parsePlaceholderModelId(''), 0);
});

test('algorithmically formats slugs when displayName is empty', () => {
  assert.equal(formatModelSlug('gemini-3.8-flash-tiered'), 'Gemini 3.8 Flash (Tiered)');
  assert.equal(formatModelSlug('claude-opus-5-5-high'), 'Claude Opus 5.5 (High)');
  assert.equal(formatModelSlug('gemini-4-neon-medium'), 'Gemini 4 Neon (Medium)');
  assert.equal(formatModelSlug('gpt-oss-120b-low'), 'GPT-OSS 120B (Low)');
  assert.equal(formatModelSlug('Already Formatted Name (High)'), 'Already Formatted Name (High)');
  assert.equal(formatModelSlug(''), '');
});

test('merges thinking and tier suffixes into base model family names', () => {
  assert.equal(stripThinkingTier('Gemini 4 Neon (High)'), 'Gemini 4 Neon');
  assert.equal(stripThinkingTier('Gemini 4 Neon (Medium)'), 'Gemini 4 Neon');
  assert.equal(stripThinkingTier('Claude Opus 5.5 (Low)'), 'Claude Opus 5.5');
  assert.equal(stripThinkingTier('Gemini 3.8 Flash (Tiered)'), 'Gemini 3.8 Flash');
  assert.equal(stripThinkingTier('gemini-4-neon-high'), 'Gemini 4 Neon');
  assert.equal(stripThinkingTier('claude-opus-5-5-thinking'), 'Claude Opus 5.5');
});

test('live LS refresh, disk persistence for retired models, failed retry semantics, and 3-tier limit resolution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cu-catalog-'));
  try {
    // Seed a persisted retired model on disk before startup.
    writeFileSync(
      join(dir, 'model-catalog.json'),
      JSON.stringify({
        version: 1,
        models: {
          'gemini-4-argon-high': {
            displayName: 'Gemini 4 Argon (High)',
            maxTokens: 1048576,
            placeholder: 'MODEL_PLACEHOLDER_M417',
            numericId: 1417,
          },
        },
      }),
      'utf-8'
    );

    let failNext = true;
    const catalog = new ModelCatalog({
      dataDir: dir,
      geminiDir: dir,
      lsAddress: '127.0.0.1:43419',
      csrfToken: 'test-token',
      retryBackoffMs: 0,
      fetchModels: async () => {
        if (failNext) {
          failNext = false;
          throw new Error('LS temporarily unavailable');
        }
        return {
          response: {
            models: {
              'gemini-4-neon-high': {
                displayName: 'Gemini 4 Neon (High)',
                maxTokens: 1048576,
                model: 'MODEL_PLACEHOLDER_M532',
              },
              'gemini-3.8-flash-tiered': {
                displayName: '',
                maxTokens: 1048576,
                model: 'MODEL_PLACEHOLDER_M322',
              },
            },
          },
        };
      },
    });

    // Failed fetch leaves fetchedAt unset so a subsequent refresh can succeed.
    const firstOk = await catalog.refreshNow();
    assert.equal(firstOk, false);
    assert.equal(catalog.fetchedAt, 0);

    // Retired disk model resolves native limit even while LS is offline.
    assert.deepEqual(
      catalog.resolveContextLimit({ slug: 'gemini-4-argon-high', cwmMaxTokens: 256000 }),
      { limitTokens: 1048576, limitSource: 'native' }
    );

    // Unseen model falls back to tier 3 (cwm budget).
    assert.deepEqual(
      catalog.resolveContextLimit({ slug: 'future-model-x', cwmMaxTokens: 512000 }),
      { limitTokens: 512000, limitSource: 'budget' }
    );

    // Second fetch succeeds, updates fetchedAt, and maps M532 -> 1532 and M322 -> 1322.
    const secondOk = await catalog.refreshNow();
    assert.equal(secondOk, true);
    assert.ok(catalog.fetchedAt > 0);

    assert.equal(catalog.resolveDisplayName({ modelId: 1532 }), 'Gemini 4 Neon (High)');
    assert.equal(catalog.resolveBaseModelName({ modelId: 1532 }), 'Gemini 4 Neon');
    assert.equal(catalog.resolveDisplayName({ modelId: 1322 }), 'Gemini 3.8 Flash (Tiered)');
    assert.equal(catalog.resolveBaseModelName({ modelId: 1322 }), 'Gemini 3.8 Flash');

    // Tier 1 live native window overrides cwm budget.
    assert.deepEqual(
      catalog.resolveContextLimit({ modelId: 1532, cwmMaxTokens: 512000 }),
      { limitTokens: 1048576, limitSource: 'native' }
    );

    // Re-instantiating from disk preserves both newly fetched and previously retired models.
    const reloaded = new ModelCatalog({
      dataDir: dir,
      geminiDir: dir,
    });
    assert.equal(reloaded.resolveDisplayName({ modelId: 1532 }), 'Gemini 4 Neon (High)');
    assert.equal(reloaded.resolveDisplayName({ modelId: 1417 }), 'Gemini 4 Argon (High)');
    assert.deepEqual(
      reloaded.resolveContextLimit({ slug: 'gemini-4-neon-high', cwmMaxTokens: 256000 }),
      { limitTokens: 1048576, limitSource: 'native' }
    );

    // Self-learning new metadata bumps catalog.version so downstream ETags invalidate.
    const prevVersion = reloaded.version;
    reloaded.learnFromMetadata({
      modelId: 1901,
      slug: 'gemini-5-nova-thinking-preview',
      displayName: 'Gemini 5 Nova (Thinking)',
    });
    assert.equal(reloaded.version, prevVersion + 1);
    assert.equal(reloaded.resolveBaseModelName({ slug: 'gemini-5-nova-thinking-preview' }), 'Gemini 5 Nova');

    // Non-loopback LS addresses are rejected cleanly even under concurrent calls.
    const remoteCatalog = new ModelCatalog({
      dataDir: dir,
      geminiDir: dir,
      lsAddress: 'https://example.com:8443',
      csrfToken: 'test-token',
    });
    const [r1, r2] = await Promise.all([remoteCatalog.refreshNow(), remoteCatalog.refreshNow()]);
    assert.equal(r1, false);
    assert.equal(r2, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
