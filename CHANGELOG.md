# Changelog

Notable changes to ElyShield. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.2] — 2026-12-03

### Fixed
- `tools/list` advertised invalid JSON Schema: the optional key fields were spread
  into `inputSchema.properties` as raw zod objects, so every client that validates
  the schema (the Anthropic tool mapper, ajv-based hosts) rejected the whole list
  and the server looked like it had one tool instead of six. Schemas are now
  produced with `z.toJSONSchema`, and the zod object is also the runtime check, so
  the advertised contract and the actual validation cannot disagree
- Argument validation was declared but never run — handlers coerced with
  `String(args.x)`, so a number or an object sailed through and failed later as a
  confusing crypto error. Every handler now parses its arguments first, and a
  `ZodError` comes back as `InvalidParams` naming the offending field
- The server could die silently. A single JSON-RPC line over the SDK's 10 MB read
  buffer closed the transport with `onerror` unset, so the process exited 0 with no
  output and the caller just hung. The buffer is raised to 64 MB and oversized
  requests are refused by our own check with the size in the message; transport
  errors now go to stderr
- `container_b64url` was decoded with a `+`/`/` sniff, which silently mangled
  url-safe input that happened to contain neither character. The alphabet is now
  chosen by the characters present, and input matching neither alphabet is refused

### Added
- `elyshield_public_key` — shareable public key for a key source, the MCP
  counterpart of the app's "Copy my public key". Without it an agent could not be
  a message recipient at all
- `recipient_public_key` on `encrypt_file` and `send_message`, and
  `signer_public_key` on `decrypt_file` — previously a message sealed to a
  permanent identity could only be read by its sender, so agent-to-agent messaging
  did not work
- `readSealMetadata`, `sha256Hex` and `isPng` in the shared core.
  `elyshield_verify_seal` now takes the PNG itself and parses the chunk, instead of
  demanding metadata the caller had to extract by hand
- Tool annotations (`readOnlyHint` and friends). The server dropped them, so a host
  could not tell `decrypt_file` apart from a read-only inspection
- Size limits: 16 MB per file, 255-char filenames, and the message cap enforced
  before encryption rather than after
- `scripts/mcp-contract-test.mjs` and `scripts/mcp-tools-e2e.mjs`, both wired into
  `npm test`. The contract test checks every advertised schema, rejects bad
  arguments, and fails if the `/mcp` page and `tools/list` disagree — the previous
  gate only counted tools, which is how the malformed schemas shipped
- The publish script now validates every `inputSchema` before `npm publish`

### Changed
- `elyshield_verify_seal` reports `seal_signed: false` with explicit `proves` and
  `does_not_prove` strings. A bare `hash_matches_envelope: true` invited callers to
  report "verified" for an unsigned string comparison
- `elyshield_decrypt_message` returns `signer_public_key` as one string instead of
  three separate `signer_mlkem` / `signer_x25519` / `signer_mldsa` fields — the
  string is what `recipient_public_key` and `signer_public_key` consume
- `/mcp` and `/docs/for-agents` list all seven tools with their real inputs and
  outputs

## [0.3.1]

### Added
- `SECURITY.md` — threat model, in-scope surface, and the four limitations stated plainly
- `CONTRIBUTING.md` — build steps and what `npm test` actually proves
- `npm test` as a single gate: lint + typecheck + build, then interop, recipient-only, and
  wallet-derived end-to-end tests

### Changed
- README rewritten around the crypto, the container format, and the security posture
- Landing page consolidated to 11 sections; section rhythm normalised to ~200px
- Colour tokens split so state is readable: `action` (gold), `verified` (teal),
  `progress` (amber), distinct from the brand gold

### Fixed
- `/m` had no message reader — a recipient clicking a shared link hit a dead end. Added the
  reader; the composer and reader now share the route by fragment presence
- The seal verifier could not read seals written by the app. It expected per-field `tEXt`
  keywords, while the app writes one `elyshield` chunk containing JSON. It now reads both
- Docs claimed `Ed25519` signatures, `WebAssembly`, and a signature that binds the
  recipient and timestamp. None were true. Corrected against the source
- Analytics were described that do not exist; a "Back up keys" button was documented that
  is not implemented. Both rewritten to match reality
- Terraform: leaked Vercel project link and a build cache were tracked in this public repo

## [0.3.1]

### Added
- Encrypted messages via URL fragment, self-decrypting or recipient-only
- Quantum Seal PNG export and local verification
- Six MCP tools over stdio sharing the browser crypto core
- Wallet-derived identity from an EIP-191 signature, alongside passphrase keyfiles

### Fixed
- Signature is verified before decryption, not after
- Header is authenticated as AES-GCM additional data and covered by the ML-DSA-65 signature

## [0.3.0]

### Added
- `@elyshield/mcp` — the MCP server package
- Hybrid ML-KEM-768 + X25519 key agreement via HKDF-SHA256
- ML-DSA-65 signatures over the envelope
- Argon2id-wrapped keyfiles

## [0.1.0]

### Added
- Initial `.elyshield` container format
- Browser file encryption and decryption, entirely client-side
- Hybrid post-quantum crypto core (`packages/core`)

[Unreleased]: https://github.com/elyshield/elyshield/compare/v0.3.1...HEAD
