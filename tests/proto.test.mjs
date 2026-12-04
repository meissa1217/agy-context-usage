import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bytesAt,
  bytesList,
  decodeFields,
  hasField,
  int32At,
  int64At,
  nested,
  nestedList,
  textAt,
  timestampMsAt,
  toBytes,
  uintAt,
} from '../sidecars/context_usage/lib/proto.mjs';

function encodeVarint(value) {
  let v = BigInt.asUintN(64, BigInt(value));
  const out = [];
  while (true) {
    const byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) {
      out.push(byte | 0x80);
    } else {
      out.push(byte);
      break;
    }
  }
  return Uint8Array.from(out);
}

function concat(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

function fieldVarint(fn, value) {
  return concat(encodeVarint((fn << 3) | 0), encodeVarint(value));
}

function fieldBytes(fn, payload) {
  const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
  return concat(encodeVarint((fn << 3) | 2), encodeVarint(bytes.length), bytes);
}

function fieldFixed32(fn, val) {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, val, true);
  return concat(encodeVarint((fn << 3) | 5), buf);
}

function fieldFixed64(fn, val) {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, BigInt(val), true);
  return concat(encodeVarint((fn << 3) | 1), buf);
}

test('decodes negative int32/int64 varints (-1 as 10-byte two-complement)', () => {
  const raw = concat(
    fieldVarint(2, -1),
    fieldVarint(3, -42),
    fieldVarint(4, -100000000000n),
    fieldVarint(5, 123456)
  );
  const fields = decodeFields(raw);

  assert.equal(int32At(fields, 2), -1);
  assert.equal(int64At(fields, 2), -1);
  assert.equal(uintAt(fields, 2, 99), 99);
  assert.equal(int32At(fields, 3), -42);
  assert.equal(int64At(fields, 4), -100000000000);
  assert.equal(int32At(fields, 5), 123456);
  assert.equal(uintAt(fields, 5), 123456);
  assert.equal(int32At(fields, 99, -1), -1);
});

test('decodes nested messages, repeated strings/submessages, fixed32/fixed64, and timestamps', () => {
  const child1 = concat(fieldBytes(1, 'skills'), fieldVarint(3, 1200));
  const child2 = concat(fieldBytes(1, 'user_rules'), fieldVarint(3, 850));
  const tsMsg = concat(fieldVarint(1, 1733300000), fieldVarint(2, 500_000_000));

  const raw = concat(
    fieldBytes(1, 'hello-utf8-你好'),
    fieldFixed32(6, 0xdeadbeef),
    fieldFixed64(7, 0x0102030405060708n),
    fieldBytes(4, tsMsg),
    fieldBytes(5, child1),
    fieldBytes(5, child2)
  );

  const fields = decodeFields(raw);
  assert.equal(hasField(fields, 1), true);
  assert.equal(hasField(fields, 88), false);
  assert.equal(textAt(fields, 1), 'hello-utf8-你好');
  assert.equal(bytesAt(fields, 6)?.length, 4);
  assert.equal(bytesAt(fields, 7)?.length, 8);
  assert.equal(bytesList(fields, 5).length, 2);

  const children = nestedList(fields, 5);
  assert.equal(children.length, 2);
  assert.equal(textAt(children[0], 1), 'skills');
  assert.equal(int32At(children[0], 3), 1200);
  assert.equal(textAt(children[1], 1), 'user_rules');
  assert.equal(int32At(children[1], 3), 850);

  const ts = nested(fields, 4);
  assert.equal(timestampMsAt(ts), 1733300000500);
});

test('handles empty, truncated, and ArrayBuffer inputs safely', () => {
  assert.equal(decodeFields(new Uint8Array(0)).size, 0);
  assert.equal(decodeFields(null).size, 0);

  // Truncated length-delimited field should not throw.
  const truncated = Uint8Array.from([0x0a, 0x10, 0x61, 0x62]);
  const fields = decodeFields(truncated);
  assert.equal(fields.size, 0);

  const buf = new ArrayBuffer(4);
  assert.equal(toBytes(buf)?.length, 4);
  assert.equal(toBytes('not-bytes'), null);
});
