# ElyShield MCP 0.1.4 — X thread

Facts verified against npm live: `elyshield-mcp@0.1.4`, dist-tag `latest`,
published 2026-11-08. Six tools confirmed by JSON-RPC `tools/list` against the
published package, not the local build.

Every post is under 280 characters. Counts are in the heading.

---

## 1/7 — hook (241)

```
Your agent reads every file you hand it. Nothing in that loop is post-quantum — including the signature your wallet just made.

elyshield-mcp 0.1.4 is on npm. Six tools. One envelope. Keys that never leave your machine.

npx -y elyshield-mcp
```

## 2/7 — what the envelope is (242)

```
Every .elyshield envelope is hybrid on the first byte, not opt-in:

ML-KEM-768 + X25519 → HKDF-SHA256
AES-256-GCM for the bytes
ML-DSA-65 signs the header and body
Argon2id wraps the keyfile

A copy taken today needs all of it broken to open.
```

## 3/7 — the six tools (242)

```
Six tools, over stdio:

elyshield_encrypt_file
elyshield_decrypt_file
elyshield_send_message
elyshield_decrypt_message
elyshield_verify_seal
elyshield_sign_x402

Same envelope the web app writes. Open a file in /app, decrypt it in your agent.
```

## 4/7 — no backend (242)

```
No backend. No network calls. No account.

The server never generates or stores a key — a key that lives on a server is a key someone else can read. You pass a keyfile and passphrase per call.

Claude Desktop, Cursor, Cline, any stdio client:
```

## 5/7 — the config (160)

```
{
  "mcpServers": {
    "elyshield": {
      "command": "npx",
      "args": ["-y", "elyshield-mcp"]
    }
  }
}

Two lines. No install step, no global package.
```

## 6/7 — honest caveat (242)

```
One honest caveat, because it looks like a bug:

Encrypt without a keyfile and it works. Decrypt returns SIGNATURE_FAILED.

Expected. There is no private key to open the container with. The signature is checked before decryption, never after.
```

## 7/7 — links (94)

```
elyshield-mcp 0.1.4
npmjs.com/package/elyshield-mcp
elyshield.xyz/app

Bunker mode for agents.
```

---

## Single post variant (no thread)

Use if you want one shot instead of seven. 246 chars.

```
elyshield-mcp 0.1.4 is on npm.

Six stdio tools that seal files with ML-KEM-768 + X25519 and sign with ML-DSA-65. Keys derive on your machine and never leave it. No backend, no network calls.

npx -y elyshield-mcp

npmjs.com/package/elyshield-mcp
```

---

## Notes

- Don't claim a user count, download count, or "trusted by" — none verified.
- Don't claim the token unlocks Pro tiers in the MCP path. The gate is a browser
  soft gate on `/app` and `/chat`; the MCP server has no tier check.
- `elyshield_verify_seal` reads the metadata a Quantum Seal PNG carries. It does
  not re-verify crypto signatures from an image.
- Post 6 exists on purpose. The SIGNATURE_FAILED path is the single most common
  "this is broken" report, and naming it first turns a bug report into a design
  note.
