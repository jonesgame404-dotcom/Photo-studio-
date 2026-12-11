/** FNV-1a 32-bit string/bytes hash and quantized state digest for determinism tests & save checksums. */

export function fnv1aBytes(bytes: Uint8Array): string {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function fnv1aString(text: string): string {
  let h1 = 2166136261 >>> 0;
  let h2 = 2246822507 >>> 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c & 0xff;
    h1 = Math.imul(h1, 16777619);
    h1 ^= c >>> 8;
    h1 = Math.imul(h1, 16777619);
    h2 ^= c;
    h2 = Math.imul(h2, 3266489909);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

/**
 * Stable structural digest: object keys sorted, floats quantized to 1e-4 so harmless
 * JSON representation differences do not change the determinism fingerprint.
 */
export function stableDigest(value: unknown): string {
  const seen = new WeakSet<object>();
  const visit = (v: unknown): string => {
    if (v === null || v === undefined) return 'null';
    const t = typeof v;
    if (t === 'number') {
      const n = v as number;
      if (!Number.isFinite(n)) return `nonfinite:${String(n)}`;
      return Number.isInteger(n) ? String(n) : (Math.round(n * 10000) / 10000).toFixed(4);
    }
    if (t === 'string' || t === 'boolean') return JSON.stringify(v);
    if (ArrayBuffer.isView(v)) {
      const arr = Array.from(v as unknown as ArrayLike<number>, (n) =>
        Number.isInteger(n) ? String(n) : (Math.round(n * 100) / 100).toFixed(2),
      );
      return `${(v as object).constructor.name}[${arr.join(',')}]`;
    }
    if (Array.isArray(v)) return `[${v.map(visit).join(',')}]`;
    if (v instanceof Map) {
      const entries = Array.from(v.entries(), ([k, val]) => `${String(k)}:${visit(val)}`).sort();
      return `Map{${entries.join('|')}}`;
    }
    if (v instanceof Set) return `Set{${Array.from(v, String).sort().join('|')}}`;
    if (t === 'object') {
      const obj = v as Record<string, unknown>;
      if (seen.has(obj)) throw new Error('Cycle in digest');
      seen.add(obj);
      const keys = Object.keys(obj).filter((k) => !k.startsWith('_') && obj[k] !== undefined).sort();
      const body = keys.map((k) => `${k}:${visit(obj[k])}`).join(',');
      seen.delete(obj);
      return `{${body}}`;
    }
    return String(v);
  };
  return fnv1aString(visit(value));
}

export function encodeBytesBase64(bytes: Uint8Array): string {
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CH)));
  }
  if (typeof btoa === 'function') return btoa(bin);
  return Buffer.from(bytes).toString('base64');
}

export function decodeBytesBase64(b64: string): Uint8Array {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

export function encodeTypedArray(arr: Float32Array | Int32Array | Uint8Array | Uint16Array): string {
  const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  return encodeBytesBase64(bytes);
}

export function decodeFloat32(b64: string): Float32Array {
  const bytes = decodeBytesBase64(b64);
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

export function decodeInt32(b64: string): Int32Array {
  const bytes = decodeBytesBase64(b64);
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return new Int32Array(copy.buffer);
}

export function decodeUint8(b64: string): Uint8Array {
  return decodeBytesBase64(b64);
}

export function decodeUint16(b64: string): Uint16Array {
  const bytes = decodeBytesBase64(b64);
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return new Uint16Array(copy.buffer);
}
