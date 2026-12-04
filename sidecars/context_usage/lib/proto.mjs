const textDecoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Normalizes a SQLite blob value into a `Uint8Array`.
 */
export function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

/**
 * Decodes top-level protobuf wire fields into a Map of fieldNumber -> Array<bigint | Uint8Array>.
 * Varints are preserved as `BigInt` so signed 32/64-bit values decode without precision loss.
 */
export function decodeFields(bytes) {
  const fields = new Map();
  if (!bytes || bytes.length === 0) return fields;

  const len = bytes.length;
  let pos = 0;

  while (pos < len) {
    let tag = 0n;
    let shift = 0n;
    let truncated = false;
    while (true) {
      if (pos >= len) {
        truncated = true;
        break;
      }
      const b = bytes[pos++];
      tag |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7n;
      if (shift > 63n) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;

    const fieldNumber = Number(tag >> 3n);
    const wireType = Number(tag & 7n);
    if (fieldNumber <= 0) break;

    let val;
    if (wireType === 0) {
      let v = 0n;
      let vShift = 0n;
      while (true) {
        if (pos >= len) {
          truncated = true;
          break;
        }
        const b = bytes[pos++];
        v |= BigInt(b & 0x7f) << vShift;
        if ((b & 0x80) === 0) break;
        vShift += 7n;
        if (vShift > 63n) {
          truncated = true;
          break;
        }
      }
      if (truncated) break;
      val = v;
    } else if (wireType === 1) {
      if (pos + 8 > len) break;
      val = bytes.subarray(pos, pos + 8);
      pos += 8;
    } else if (wireType === 2) {
      let l = 0n;
      let lShift = 0n;
      while (true) {
        if (pos >= len) {
          truncated = true;
          break;
        }
        const b = bytes[pos++];
        l |= BigInt(b & 0x7f) << lShift;
        if ((b & 0x80) === 0) break;
        lShift += 7n;
        if (lShift > 63n) {
          truncated = true;
          break;
        }
      }
      if (truncated) break;
      const byteLen = Number(l);
      if (byteLen < 0 || pos + byteLen > len) break;
      val = bytes.subarray(pos, pos + byteLen);
      pos += byteLen;
    } else if (wireType === 5) {
      if (pos + 4 > len) break;
      val = bytes.subarray(pos, pos + 4);
      pos += 4;
    } else {
      break;
    }

    let list = fields.get(fieldNumber);
    if (!list) {
      list = [];
      fields.set(fieldNumber, list);
    }
    list.push(val);
  }

  return fields;
}

function lastVarint(fields, fieldNumber) {
  if (!fields) return undefined;
  const list = fields.get(fieldNumber);
  if (!list || list.length === 0) return undefined;
  for (let i = list.length - 1; i >= 0; i--) {
    if (typeof list[i] === 'bigint') return list[i];
  }
  return undefined;
}

/**
 * Decodes a signed 32-bit varint field using two's-complement conversion.
 */
export function int32At(fields, fieldNumber, fallback = 0) {
  const v = lastVarint(fields, fieldNumber);
  if (v === undefined) return fallback;
  return Number(BigInt.asIntN(32, v));
}

/**
 * Decodes a signed 64-bit varint field using two's-complement conversion.
 */
export function int64At(fields, fieldNumber, fallback = 0) {
  const v = lastVarint(fields, fieldNumber);
  if (v === undefined) return fallback;
  return Number(BigInt.asIntN(64, v));
}

/**
 * Decodes a non-negative integer varint field (returns fallback if absent or negative).
 */
export function uintAt(fields, fieldNumber, fallback = 0) {
  const v = lastVarint(fields, fieldNumber);
  if (v === undefined) return fallback;
  const signed = BigInt.asIntN(64, v);
  if (signed < 0n) return fallback;
  return Number(signed);
}

/**
 * Checks whether a decoded message contains at least one entry for `fieldNumber`.
 */
export function hasField(fields, fieldNumber) {
  return Boolean(fields && fields.has(fieldNumber) && fields.get(fieldNumber).length > 0);
}

/**
 * Returns the last length-delimited `Uint8Array` for `fieldNumber`, or `undefined`.
 */
export function bytesAt(fields, fieldNumber) {
  if (!fields) return undefined;
  const list = fields.get(fieldNumber);
  if (!list || list.length === 0) return undefined;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i] instanceof Uint8Array) return list[i];
  }
  return undefined;
}

/**
 * Returns all length-delimited `Uint8Array` entries for a repeated field.
 */
export function bytesList(fields, fieldNumber) {
  if (!fields) return [];
  const list = fields.get(fieldNumber);
  if (!list) return [];
  return list.filter((v) => v instanceof Uint8Array);
}

/**
 * Returns the UTF-8 string value of the last length-delimited entry for `fieldNumber`.
 */
export function textAt(fields, fieldNumber, fallback = '') {
  const raw = bytesAt(fields, fieldNumber);
  if (!raw || raw.length === 0) return fallback;
  return textDecoder.decode(raw);
}

/**
 * Decodes the last length-delimited entry for `fieldNumber` as a nested protobuf message.
 */
export function nested(fields, fieldNumber) {
  const raw = bytesAt(fields, fieldNumber);
  if (!raw) return null;
  return decodeFields(raw);
}

/**
 * Decodes every length-delimited entry for a repeated submessage field.
 */
export function nestedList(fields, fieldNumber) {
  const items = bytesList(fields, fieldNumber);
  const result = [];
  for (const raw of items) {
    result.push(decodeFields(raw));
  }
  return result;
}

/**
 * Converts a google.protobuf.Timestamp message ({ 1: seconds, 2: nanos }) into epoch ms.
 */
export function timestampMsAt(msg) {
  if (!msg) return null;
  const sec = int64At(msg, 1, 0);
  if (sec <= 0) return null;
  const nanos = int32At(msg, 2, 0);
  return sec * 1000 + Math.floor(Math.max(0, nanos) / 1_000_000);
}
