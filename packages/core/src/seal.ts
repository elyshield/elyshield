import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';

/**
 * Quantum Seal helpers, shared by the web app and the MCP server.
 *
 * A Seal is a PNG that carries the metadata of one envelope in a text chunk.
 * The Seal is NOT signed: it proves nothing on its own. Its `file_hash` is only
 * useful once it matches the sha256 of a real envelope, and that envelope still
 * has to be opened to verify the ML-DSA-65 signature inside it. Anything that
 * reads a Seal has to say so out loud, or a caller will report "verified" for a
 * file that was never checked.
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const utf8 = new TextDecoder('utf-8', { fatal: false });

/**
 * The keys a Seal is allowed to carry. Anything else in the chunk is dropped so
 * a hand-written PNG cannot smuggle arbitrary fields into a caller's context.
 */
export const SEAL_FIELDS = [
  'version',
  'timestamp',
  'algo',
  'file_hash',
  'wallet',
  'x402',
  'anchor',
  'anchor_tx',
  'anchor_chain',
  'anchor_registry',
  'anchor_time',
  'anchor_account',
] as const;

const KNOWN_SEAL_FIELDS = new Set<string>(SEAL_FIELDS);

/** Chunk keywords different ElyShield tools have used for the seal payload. */
const SEAL_KEYWORDS = new Set(['elyshield', 'elyshield-seal', 'elyshield_seal']);

export function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

/** sha256 of the exact bytes, lowercase hex. This is what a Seal's file_hash holds. */
export function sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

/**
 * Pull the ElyShield seal metadata out of a PNG.
 *
 * Reads both shapes that exist in the wild: one `elyshield` chunk holding a JSON
 * object (what the app writes), and one tEXt keyword per field (older,
 * hand-authored seals). Returns null when the file is not a PNG or carries no
 * ElyShield chunk at all — "this is not a seal" and "this is a seal with no
 * fields" are different answers and callers need to tell them apart.
 */
export function readSealMetadata(bytes: Uint8Array): Record<string, string> | null {
  if (!isPng(bytes)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let o = 8;
  const out: Record<string, string> = {};

  while (o + 8 <= bytes.length) {
    const len = view.getUint32(o);
    const type = utf8.decode(bytes.subarray(o + 4, o + 8));
    const dataStart = o + 8;
    if (len > bytes.length || dataStart + len > bytes.length) break;

    if (type === 'tEXt' || type === 'iTXt') {
      const raw = utf8.decode(bytes.subarray(dataStart, dataStart + len));
      const sep = raw.indexOf('\0');
      if (sep > 0) {
        const key = raw.slice(0, sep).replace(/\0/g, '').trim();
        const value = raw.slice(sep + 1).replace(/\0/g, '').trim();
        if (SEAL_KEYWORDS.has(key)) {
          try {
            const obj = JSON.parse(value) as Record<string, unknown>;
            for (const k of Object.keys(obj)) {
              if (!KNOWN_SEAL_FIELDS.has(k)) continue;
              const v = obj[k];
              if (v === null || v === undefined) continue;
              out[k] = String(v);
            }
          } catch {
            /* not the JSON shape — ignore, the per-field form may still be present */
          }
        } else if (KNOWN_SEAL_FIELDS.has(key)) {
          out[key] = value;
        }
      }
    }
    o = dataStart + len + 4;
  }
  return Object.keys(out).length > 0 ? out : null;
}
