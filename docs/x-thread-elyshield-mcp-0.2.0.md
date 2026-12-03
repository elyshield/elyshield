# ElyShield MCP 0.2.0 — X thread

Facts verified against npm live, not the local build: `elyshield-mcp@0.2.0`,
dist-tag `latest`, published `2026-12-03T14:03:59Z`. Seven tools and their
`annotations` confirmed by a JSON-RPC `tools/list` call against the package npm
serves, via `npx -y elyshield-mcp@0.2.0`.

Every post is under 280 characters; counts are in the heading and were measured,
not estimated.

The angle is the bug. 0.1.4 advertised six tools and most clients saw one,
because the schemas were invalid JSON Schema. That is the kind of thing a
release note should lead with rather than bury — anyone who installed 0.1.4 and
concluded the package was broken is the audience.

---

## 1/8 — hook (260)

```
elyshield-mcp 0.1.4 shipped six tools. Most MCP clients saw one.

The schemas were invalid JSON Schema, so strict hosts rejected the whole list.

0.2.0 is on npm. Seven tools that actually appear, and agent-to-agent sealing finally works.

npx -y elyshield-mcp
```

## 2/8 — what was wrong (271)

```
What 0.1.4 sent for every optional field:

{"type": "optional"}

"optional" is not a JSON Schema type. Anthropic's tool mapper and every ajv-based host reject the array, not the field. Six tools in, one tool out.

Our own gate counted tools. It never checked their shape.
```

## 3/8 — the fix (275)

```
Schemas now come from z.toJSONSchema.

The same zod object is the advertised contract AND the runtime check, so the two cannot drift apart again.

Validation was declared and never run. Now a non-string base64 field returns InvalidParams naming the field, not a crypto error.
```

## 4/8 — seven tools (280)

```
Seven tools over stdio:

elyshield_encrypt_file
elyshield_decrypt_file
elyshield_send_message
elyshield_decrypt_message
elyshield_public_key
elyshield_verify_seal
elyshield_sign_x402

Four carry readOnlyHint, so your host can auto-approve inspection and still prompt on a decrypt.
```

## 5/8 — agent to agent (272)

```
New in 0.2.0: two agents can actually talk.

Pass recipient_public_key to seal for someone else. They open it with signer_public_key.

Recipient-only messages carry no secret in the URL — only their key opens it. In 0.1.4 a sealed message was readable by its sender alone.
```

## 6/8 — two smaller ones (278)

```
Also fixed:

verify_seal now parses the seal PNG itself instead of demanding metadata you extracted by hand. It returns seal_signed: false and says what a match does not prove.

A request over the stdio buffer used to exit the process with code 0 and no output. It now says why.
```

## 7/8 — limits + config (271)

```
Files cap at 16 MB, messages at 64 KB, filenames at 255 chars. Over the limit is an error naming the size, not a silent drop.

{
  "mcpServers": {
    "elyshield": { "command": "npx", "args": ["-y", "elyshield-mcp"] }
  }
}

No backend. No network calls. Keys stay local.
```

## 8/8 — links (158)

```
elyshield-mcp 0.2.0
npmjs.com/package/elyshield-mcp

Encryption: ML-KEM-768 + X25519, AES-256-GCM, ML-DSA-65 signatures, Argon2id keyfiles.

elyshield.xyz/app
```

---

## Single post variant (no thread) — 263

```
elyshield-mcp 0.2.0 is on npm.

0.1.4 advertised six tools; invalid JSON Schema meant most clients saw one. Fixed, plus a public_key tool and agent-to-agent sealing.

ML-KEM-768 + X25519, AES-256-GCM, ML-DSA-65. No backend, no network calls.

npx -y elyshield-mcp
```

---

## Notes

- Lead with the defect. Do not bury it in "changelog" language — the people who
  hit it are the ones who will read the thread, and they are owed the cause.
- Do not claim a user count, download count, or adoption. Nothing here is
  verified beyond the registry metadata quoted above.
- Do not claim the tool count is a feature by itself. Post 4 lists them because
  they are the contract; the news is that they appear at all.
- Do not describe `elyshield_sign_x402` as payments. It signs an x402 payload
  with ML-DSA-65 under context `elyshield-v1-x402`; it does not move funds.
- Do not claim the Seal proves anything. It is unsigned; the thread says so in
  post 6 and the tool itself returns `seal_signed: false`.
- The 16 MB / 64 KB / 255-char numbers are from `packages/mcp/src/tools.ts` as
  published in 0.2.0. If they change, this copy is stale.
