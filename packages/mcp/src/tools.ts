import {
  buildMessageUrl,
  decryptFile,
  encryptFile,
  ephemeralIdentity,
  encodePublicKey,
  identityFromWalletSignature,
  parseMessageUrl,
  parsePublicKey,
  readSealMetadata,
  sha256Hex,
  isPng,
  signX402,
  unwrapKeyfile,
  verifyX402,
  CorruptFileError,
  InvalidPassphraseError,
  SignatureError,
  type ElyShieldKeyPair,
  type ElyShieldPublicKey,
} from '@elyshield/core';
import { z } from 'zod';
import { ELYSHIELD_SIGN_MESSAGE, recoverPersonalSigner, canonicalRecoveryByte } from './wallet-identity.js';

/**
 * Key-source rules (mirror the web app):
 *  - EITHER keyfile_json + passphrase
 *  - OR signature_hex + address (+ optional signature_hex_repeat)
 *  - a keyfile together with any wallet field, or a signature without its address
 *    (or the reverse), is an error.
 * When every signer field is omitted, encryption uses a fresh ephemeral identity.
 */

/** Containers larger than this are refused. Big enough for real documents, small
 *  enough that one call cannot exhaust the host process's memory. */
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

/** Message URLs ride in a fragment and are pasted into chat, so they stay small. */
const MAX_MESSAGE_BYTES = 64 * 1024;

const MAX_FILENAME_LEN = 255;

const B64_STD_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const B64_URL_RE = /^[A-Za-z0-9_-]*={0,2}$/;

/**
 * Decode base64 in either alphabet.
 *
 * The old code guessed the alphabet by looking for `+` or `/`, which silently
 * mangles url-safe input when the payload happens to contain neither — any
 * alphanumeric-only chunk decodes to garbage instead of failing. Here the
 * alphabet is chosen by the characters that are actually present, and input that
 * matches neither is rejected rather than coerced.
 */
function decodeB64(input: string, label: string): Uint8Array {
  const s = input.trim();
  if (s.length === 0) return new Uint8Array(0);
  const urlSafe = /[-_]/.test(s);
  if (!(urlSafe ? B64_URL_RE : B64_STD_RE).test(s)) {
    throw new Error(`${label} is not valid base64`);
  }
  if (s.length % 4 === 1) {
    throw new Error(`${label} is not valid base64 (bad length)`);
  }
  const normalized = urlSafe ? s.replaceAll('-', '+').replaceAll('_', '/') : s;
  return Uint8Array.from(Buffer.from(normalized, 'base64'));
}

function encodeB64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

/* ------------------------------------------------------------------ schemas */

const keySourceShape = {
  keyfile_json: z.string().optional().describe('The wrapped keyfile JSON from ElyShield /app (Back up keys)'),
  passphrase: z.string().optional().describe('Passphrase of the keyfile'),
  signature_hex: z.string().optional().describe('65-byte EOA personal_sign signature (0x + 130 hex chars) over the ElyShield derivation message'),
  signature_hex_repeat: z.string().optional().describe('Repeat of signature_hex for confirmation'),
  address: z.string().optional().describe('0x address that produced the signature'),
} as const;

export type KeySource =
  | { kind: 'keyfile'; kp: ElyShieldKeyPair; address?: string }
  | { kind: 'wallet'; kp: ElyShieldKeyPair; address: string }
  | { kind: 'ephemeral'; kp: ElyShieldKeyPair; address?: undefined };

type KeySourceArgs = {
  keyfile_json?: string;
  passphrase?: string;
  signature_hex?: string;
  signature_hex_repeat?: string;
  address?: string;
};

async function parseKeySource(args: KeySourceArgs): Promise<KeySource> {
  const hasKeyfile = Boolean(args.keyfile_json);
  const hasPass = Boolean(args.passphrase);
  const hasSig = Boolean(args.signature_hex);
  const hasAddr = Boolean(args.address);
  const hasWallet = hasSig || hasAddr;

  if (hasKeyfile && hasWallet) {
    throw new Error('Provide a keyfile OR a wallet signature, not both');
  }
  if (hasKeyfile !== hasPass) {
    throw new Error('A keyfile requires its passphrase, and a passphrase requires its keyfile');
  }
  if (hasSig !== hasAddr) {
    throw new Error('A wallet signature requires its address, and an address requires its signature');
  }
  if ((args.signature_hex_repeat ?? '') !== '' && !hasSig) {
    throw new Error('signature_hex_repeat is only valid with signature_hex');
  }

  if (hasKeyfile && hasPass) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(args.keyfile_json!);
    } catch {
      throw new Error('keyfile_json is not valid JSON');
    }
    const kp = await unwrapKeyfile(parsed as Parameters<typeof unwrapKeyfile>[0], args.passphrase!);
    return { kind: 'keyfile', kp };
  }

  if (hasSig && hasAddr) {
    if (args.signature_hex_repeat && args.signature_hex_repeat !== args.signature_hex) {
      throw new Error('signature_hex and signature_hex_repeat must be identical');
    }
    const signer = recoverPersonalSigner(ELYSHIELD_SIGN_MESSAGE, args.signature_hex!);
    if (!signer || signer.toLowerCase() !== args.address!.toLowerCase()) {
      throw new Error('The signature does not match the provided address');
    }
    const kp = identityFromWalletSignature(canonicalRecoveryByte(args.signature_hex!));
    return { kind: 'wallet', kp, address: args.address!.toLowerCase() };
  }

  return { kind: 'ephemeral', kp: ephemeralIdentity() };
}

/**
 * Convert a zod schema into a JSON Schema object.
 *
 * The previous code spread raw zod instances into `properties`, so `tools/list`
 * emitted `{"type":"optional","def":{...}}` for every optional field. That is not
 * valid JSON Schema, and any client that validates the advertised schema (the
 * Anthropic API tool mapper, ajv-based hosts) rejects the whole list — the server
 * looks like it has one tool instead of six. Converting here keeps one source of
 * truth: the zod schema is both the advertised contract and the runtime check.
 */
function inputSchemaOf(schema: z.ZodType): { type: 'object'; [key: string]: unknown } {
  const json = z.toJSONSchema(schema, { io: 'input', target: 'draft-2020-12' }) as Record<string, unknown>;
  delete json.$schema;
  return json as { type: 'object'; [key: string]: unknown };
}

function describeKeySource(): string {
  return (
    'Keys: pass keyfile_json + passphrase, or signature_hex + address from an EIP-191 personal_sign ' +
    'over the ElyShield derivation message. Omit both for a fresh ephemeral identity.'
  );
}

/* -------------------------------------------------------------------- tools */

const encryptFileSchema = z.object({
  data_base64: z.string().describe('File bytes encoded base64 (standard or base64url)'),
  filename: z.string().min(1).max(MAX_FILENAME_LEN).describe('Original filename, stored encrypted inside the payload'),
  recipient_public_key: z
    .string()
    .optional()
    .describe('Encrypt to this recipient\'s public key (from elyshield_public_key) instead of to your own'),
  ...keySourceShape,
});

const decryptFileSchema = z.object({
  container_b64url: z.string().describe('The .elyshield container encoded base64url'),
  signer_public_key: z
    .string()
    .optional()
    .describe('Public key the envelope must be signed by. Required when the container was sealed to you by someone else. Defaults to your own key.'),
  ...keySourceShape,
});

const sendMessageSchema = z.object({
  text: z.string().describe('Plaintext message (max 64KB)'),
  recipient_public_key: z
    .string()
    .optional()
    .describe('Seal to this recipient (recipient-only URL). Omit for a self-destructing URL only you can open.'),
  ...keySourceShape,
});

const decryptMessageSchema = z.object({
  url: z.string().describe('The elyshield message URL'),
  ...keySourceShape,
});

const verifySealSchema = z.object({
  seal_png_base64: z
    .string()
    .optional()
    .describe('A Quantum Seal PNG, base64. Reads the tEXt/iTXt metadata chunk itself.'),
  seal_metadata_json: z
    .string()
    .optional()
    .describe('Already-parsed seal metadata, if you extracted it yourself'),
  envelope_b64: z.string().optional().describe('The .elyshield envelope bytes, base64 — hashed to compare against file_hash'),
  envelope_sha256: z.string().optional().describe('sha256 hex of the envelope, if you already computed it'),
});

const signX402Schema = z.object({
  payload_base64: z.string().describe('The x402 request bytes to sign (base64)'),
  ...keySourceShape,
});

export const tools = [
  {
    name: 'elyshield_encrypt_file',
    description:
      'Encrypt bytes under hybrid ML-KEM-768 + X25519 and sign the envelope with ML-DSA-65 (ElyShield .elyshield container). ' +
      'Returns base64url of the container. ' +
      describeKeySource() +
      ' Pass recipient_public_key to seal for someone else instead of yourself.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: inputSchemaOf(encryptFileSchema),
    async handler(raw: unknown) {
      const args = encryptFileSchema.parse(raw ?? {});
      const bytes = decodeB64(args.data_base64, 'data_base64');
      if (bytes.length > MAX_PAYLOAD_BYTES) {
        throw new Error(`Payload exceeds ${MAX_PAYLOAD_BYTES / (1024 * 1024)}MB limit (${bytes.length} bytes)`);
      }
      const source = await parseKeySource(args);
      const recipient: ElyShieldPublicKey = args.recipient_public_key
        ? parsePublicKey(args.recipient_public_key)
        : source.kp.publicKey;
      const container = await encryptFile(bytes, args.filename, recipient, source.kp.secretKey);
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              container_b64url: encodeB64(container),
              container_bytes: container.length,
              plaintext_bytes: bytes.length,
              signer_public_key: encodePublicKey(source.kp.publicKey),
              signer_kind: source.kind,
              recipient_public_key: encodePublicKey(recipient),
              sealed_for_someone_else: Boolean(args.recipient_public_key),
            }),
          },
        ],
      };
    },
  },
  {
    name: 'elyshield_decrypt_file',
    description:
      'Decrypt an ElyShield .elyshield container (base64url). Verifies the ML-DSA-65 signature before touching the ciphertext, ' +
      'then returns the original bytes and filename. ' +
      'When the container was sealed to you by someone else, pass their signer_public_key — otherwise the signature is checked ' +
      'against your own key and correctly fails.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: inputSchemaOf(decryptFileSchema),
    async handler(raw: unknown) {
      const args = decryptFileSchema.parse(raw ?? {});
      const container = decodeB64(args.container_b64url, 'container_b64url');
      if (container.length > MAX_PAYLOAD_BYTES * 2) {
        throw new Error('Container exceeds size limit');
      }
      const source = await parseKeySource(args);
      const expectedSigner = args.signer_public_key ? parsePublicKey(args.signer_public_key) : source.kp.publicKey;
      const out = await decryptFile(container, source.kp.secretKey, expectedSigner);
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              filename: out.filename,
              original_size: out.originalSize.toString(),
              data_b64: encodeB64(out.fileBytes),
              signer_public_key: encodePublicKey(expectedSigner),
              verified_signer: true,
            }),
          },
        ],
      };
    },
  },
  {
    name: 'elyshield_send_message',
    description:
      'Wrap a short plaintext (max 64KB) into a shareable encrypted message URL. The ciphertext lives in the URL #fragment. ' +
      'With an ephemeral sender the secret key is embedded so anyone holding the link can read it. ' +
      'Pass recipient_public_key to seal to one person instead — then only they can open it and no key rides in the URL.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: inputSchemaOf(sendMessageSchema),
    async handler(raw: unknown) {
      const args = sendMessageSchema.parse(raw ?? {});
      const bytes = new TextEncoder().encode(args.text);
      if (bytes.length > MAX_MESSAGE_BYTES) throw new Error('Message exceeds 64KB plaintext limit');
      const source = await parseKeySource(args);
      const recipient = args.recipient_public_key ? parsePublicKey(args.recipient_public_key) : source.kp.publicKey;
      const blob = await encryptFile(bytes, 'message.txt', recipient, source.kp.secretKey);
      const isEphemeral = source.kind === 'ephemeral';
      // Embed the secret only when the sender's own ephemeral key is the recipient's key.
      // Embedding it while sealing to someone else would hand out the wrong secret.
      const canEmbed = isEphemeral && !args.recipient_public_key;
      const url = buildMessageUrl(
        blob,
        source.kp.publicKey,
        canEmbed ? { sk: source.kp.secretKey, pk: source.kp.publicKey } : undefined,
      );
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              url,
              embed_secret_key: canEmbed,
              mode: canEmbed ? 'link-only' : 'recipient-only',
              signer_public_key: encodePublicKey(source.kp.publicKey),
              recipient_public_key: encodePublicKey(recipient),
            }),
          },
        ],
      };
    },
  },
  {
    name: 'elyshield_decrypt_message',
    description:
      'Read an ElyShield encrypted message URL (like the /m page does). Returns the plaintext and the signer key that sealed it.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: inputSchemaOf(decryptMessageSchema),
    async handler(raw: unknown) {
      const args = decryptMessageSchema.parse(raw ?? {});
      const parsed = parseMessageUrl(args.url);
      if (parsed.ephemeralSecret) {
        // Sender embedded the ephemeral secret in the URL — no key source needed.
        const out = await decryptFile(parsed.blob, parsed.ephemeralSecret, parsed.signerPublic);
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                text: new TextDecoder().decode(out.fileBytes),
                mode: 'embedded',
                signer_public_key: encodePublicKey(parsed.signerPublic),
              }),
            },
          ],
        };
      }
      // Sealed to a permanent identity: the reader must supply the matching key source.
      const source = await parseKeySource(args);
      const out = await decryptFile(parsed.blob, source.kp.secretKey, parsed.signerPublic);
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              text: new TextDecoder().decode(out.fileBytes),
              mode: source.kind === 'wallet' ? 'wallet' : 'keyfile',
              signer_public_key: encodePublicKey(parsed.signerPublic),
            }),
          },
        ],
      };
    },
  },
  {
    name: 'elyshield_public_key',
    description:
      'Return the shareable public key of a key source (what the app calls "Copy my public key"). ' +
      'Others pass this back as recipient_public_key so they can seal files and messages to you. ' +
      'Only public material is returned — the secret key never leaves the process.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: inputSchemaOf(z.object({ ...keySourceShape })),
    async handler(raw: unknown) {
      const args = z.object({ ...keySourceShape }).parse(raw ?? {});
      const source = await parseKeySource(args);
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              public_key: encodePublicKey(source.kp.publicKey),
              kind: source.kind,
              address: source.address ?? null,
              note:
                source.kind === 'ephemeral'
                  ? 'Ephemeral keys are discarded when this process exits. Pass a keyfile or a wallet signature to get a stable identity.'
                  : 'Stable identity: the same key source always produces this public key.',
            }),
          },
        ],
      };
    },
  },
  {
    name: 'elyshield_verify_seal',
    description:
      'Read an ElyShield Quantum Seal PNG and, if you supply the envelope, check that its sha256 matches the seal\'s file_hash. ' +
      'A Seal is UNSIGNED: a match only means the seal describes that envelope. It does not prove who made either one — ' +
      'open the envelope with elyshield_decrypt_file to verify the ML-DSA-65 signature.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: inputSchemaOf(verifySealSchema),
    async handler(raw: unknown) {
      const args = verifySealSchema.parse(raw ?? {});
      if (!args.seal_png_base64 && !args.seal_metadata_json) {
        throw new Error('Provide seal_png_base64 or seal_metadata_json');
      }

      let fields: Record<string, string> | null = null;
      let source: 'png' | 'json' = 'json';
      if (args.seal_png_base64) {
        const png = decodeB64(args.seal_png_base64, 'seal_png_base64');
        if (!isPng(png)) throw new Error('seal_png_base64 is not a PNG');
        fields = readSealMetadata(png);
        if (!fields) throw new Error('PNG carries no ElyShield seal chunk');
        source = 'png';
      } else {
        let parsed: unknown;
        try {
          parsed = JSON.parse(args.seal_metadata_json!);
        } catch {
          throw new Error('seal_metadata_json is not valid JSON');
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new Error('seal_metadata_json must be a JSON object');
        }
        fields = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (v === null || v === undefined) continue;
          fields[k] = String(v);
        }
      }

      let envelopeHash: string | null = null;
      if (args.envelope_b64) {
        envelopeHash = sha256Hex(decodeB64(args.envelope_b64, 'envelope_b64'));
      } else if (args.envelope_sha256) {
        envelopeHash = args.envelope_sha256.toLowerCase().replace(/^0x/, '');
      }

      const sealedHash = fields.file_hash ? fields.file_hash.toLowerCase().replace(/^0x/, '') : null;
      const match = envelopeHash && sealedHash ? envelopeHash === sealedHash : null;

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              is_seal: true,
              read_from: source,
              fields,
              envelope_sha256: envelopeHash,
              hash_matches_envelope: match,
              seal_signed: false,
              proves:
                match === true
                  ? 'The seal describes exactly this envelope. Nothing more.'
                  : match === false
                    ? 'This seal describes a different envelope.'
                    : 'Nothing yet — pass envelope_b64 or envelope_sha256 to compare.',
              does_not_prove:
                'Who produced the seal, or that the envelope has not been replaced. Verify the ML-DSA-65 signature by opening the envelope.',
            }),
          },
        ],
      };
    },
  },
  {
    name: 'elyshield_sign_x402',
    description:
      'Sign an x402 payment payload with ML-DSA-65 under context elyshield-v1-x402. Returns the signature (base64url) and the ' +
      'ML-DSA public key, and self-checks it with the matching verify.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: inputSchemaOf(signX402Schema),
    async handler(raw: unknown) {
      const args = signX402Schema.parse(raw ?? {});
      const payload = decodeB64(args.payload_base64, 'payload_base64');
      const source = await parseKeySource(args);
      const sig = signX402(source.kp.secretKey.mldsa, payload);
      const pub = source.kp.publicKey.mldsa;
      const verified = verifyX402(pub, payload, sig);
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              signature_b64url: encodeB64(sig),
              public_key_mldsa_b64url: encodeB64(pub),
              verified,
            }),
          },
        ],
      };
    },
  },
];

export type ElyShieldTool = (typeof tools)[number];
export { CorruptFileError, InvalidPassphraseError, SignatureError };
