# Context & Usage

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

A minimalist, zero-overhead Antigravity Aux Pane plugin for inspecting live conversation context window usage, token consumption, prompt cache hit rate, and per-model distribution in one clean side panel.

## Features

- **Context Watermark & 6-Bucket Breakdown**: Displays current conversation token usage against the model's context limit with a level-aware progress bar and a collapsible 6-bucket breakdown (expanded by default: `System & Tools`, `Rules & Extensions`, `User`, `Agent`, `Tool Calls`, and `Compaction`).
- **Full-Lifetime This Chat Usage**: Tracks cumulative token usage, prompt cache hit rate, request count, and model breakdown across the full lifetime of the active conversation — automatically rolling up derived subagents and swarm workers.
- **Global Calendar & Rolling Stats (App + CLI)**: Switch seamlessly between `This Chat` and global time windows — either Calendar (`Today`, `Week` from Monday 00:00, `Month` from 1st 00:00) or Rolling (`24h`, `7d`, `30d`) via the inline mode toggle at the end of the segmented bar, with your preferred window mode and breakdown state remembered automatically. Merges conversations from both Antigravity App and Antigravity CLI with cross-database request-ID deduplication.
- **Live Model Catalog (Zero Static Tables)**: Resolves model display names and native context limits directly from the running Antigravity Language Server (`GetAvailableModels`) with a local disk fallback cache. New models work automatically with no hardcoded model tables to maintain.
- **Native Host Theming**: Automatically inherits Antigravity's Light and Dark theme variables and pauses background polling when the panel is hidden.

## Design Principles

- **Zero Prompt Overhead**: Ships strictly as an Aux Pane Sidecar plugin — no skills, MCP servers, rules, hooks, or `suggestedPrompts`. Adds **0 tokens** to system prompts and triggers **0 agent turns**.
- **Read-Only & Local-First**: Reads local Antigravity state and local Language Server metadata only, with zero external network traffic.
- **Pure Node.js, Zero Dependencies**: Built with standard Node.js ESM and built-in `node:sqlite`. No `npm install`, no native addons, and no build step.

## Requirements

- **Node.js `>= 22.13.0`** (required for unflagged built-in `node:sqlite`; **Node.js 24 LTS** recommended).
- Works with both local and remote Antigravity hosts (including WSL and SSH).

### Troubleshooting: Node.js `PATH`

Antigravity's Language Server resolves `node` from its inherited `PATH`. If you manage Node with NVM (or another version manager) and the Language Server launches in a non-interactive shell, it may resolve an older system binary (such as `/usr/bin/node`).

If the panel reports that `node:sqlite` is unavailable, symlink your Node `22.13+` binary into `/usr/local/bin/node` and reload Antigravity:

```bash
sudo ln -sf "$(command -v node)" /usr/local/bin/node
```

## Installation

### From GitHub

```bash
agy plugin install https://github.com/meissa1217/agy-context-usage
```

### From a Local Clone

```bash
git clone https://github.com/meissa1217/agy-context-usage.git
agy plugin install ./agy-context-usage
```

## Opening the Panel

1. Open the Antigravity Aux Pane (right sidebar).
2. Click the **`+`** menu in the Aux Pane tab bar and select **Context & Usage** (or launch it from the Overview **Plugins** row).

## Privacy & Data Scope

- **Read-only local files**: Reads conversation databases and summaries only under `~/.gemini/antigravity` and `~/.gemini/antigravity-cli`.
- **Local RPC only**: Queries the local Antigravity Language Server (`GetAvailableModels`) for live model metadata. No data leaves your machine.
- **Managed cache directory**: Persists lightweight index, catalog, and UI preference files (`model-catalog.json`, `usage-index-v1.json`, `prefs.json`) strictly inside Antigravity's managed sidecar data directory (`~/.gemini/antigravity/sidecar_data/context-usage/context_usage/data`, provided via `ANTIGRAVITY_EXECUTABLE_DATA_DIR`).

## Development & Testing

Run the unit test suite (requires Node.js `>= 22.13.0`):

```bash
node --test tests/*.test.mjs
```

Validate the plugin manifest and structure against Antigravity's strict schema:

```bash
agy plugin validate --strict .
```

## License

[MIT](./LICENSE)
