# elyshield-mcp

Post-quantum file encryption for AI agents, over MCP.

Hybrid **ML-KEM-768 + X25519** key encapsulation, **AES-256-GCM** symmetric
encryption, **ML-DSA-65** signatures, and **Argon2id** keyfile protection.

Runs **fully local over stdio**. Your keys are derived on your machine and never
transmitted anywhere — this server makes no network calls and has no backend.

---

## Install

Add to your MCP client config.

**Claude Desktop** — `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS)
or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "elyshield": {
      "command": "npx",
      "args": ["-y", "elyshield-mcp"]
    }
  }
}
```

**Cursor** — `~/.cursor/mcp.json`, same block.

**VS Code / Cline / any stdio MCP client** — the pattern is identical: command
`npx`, args `-y elyshield-mcp`.

No install step, no global package, no account.

---

## Tools

| Tool | What it does |
|---|---|
| `elyshield_encrypt_file` | Seal bytes into an `.elyshield` container, signed with ML-DSA-65 |
| `elyshield_decrypt_file` | Verify the signature, then open the container |
| `elyshield_send_message` | Wrap short plaintext into a shareable encrypted URL |
| `elyshield_decrypt_message` | Read an ElyShield message URL |
| `elyshield_public_key` | Return the shareable public key of a key source |
| `elyshield_verify_seal` | Check a Quantum Seal PNG against an envelope's sha256 |
| `elyshield_sign_x402` | Sign an x402 payment payload with ML-DSA-65 |

Every tool declares annotations (`readOnlyHint` on the four that only read), so a
host can auto-approve inspection and still prompt before a decrypt.

### Sending to someone else

Two fields turn the tools from single-user into a two-party flow:

- `recipient_public_key` on `elyshield_encrypt_file` and `elyshield_send_message`
  seals for that key instead of your own. Get one from `elyshield_public_key`.
- `signer_public_key` on `elyshield_decrypt_file` says whose signature to expect.
  Without it, an envelope sealed by someone else is correctly rejected — the
  server verifies against *your* key by default, which is the safe default.

A message URL has two modes. With no recipient it is link-only: the ephemeral
secret rides in the fragment, so whoever holds the link can read it. With a
recipient it is recipient-only: no secret in the URL, and only their key opens it.

### Limits

| Field | Limit | Why |
|---|---|---|
| `data_base64` | 16 MB decoded | One call cannot exhaust the host process |
| `text` | 64 KB | The ciphertext has to fit in a URL fragment |
| `filename` | 255 chars | Stored inside the envelope, not in a filesystem |

---

## Keys

This server **does not generate or store keys**. That is deliberate — a key that
lives on a server is a key someone else can read.

You supply a keyfile and passphrase per call:

```json
{
  "data_base64": "<file bytes, base64>",
  "filename": "contract.pdf",
  "keyfile_json": "<contents of your .elyshield keyfile>",
  "passphrase": "<your passphrase>"
}
```

Generate a keyfile in the web app at <https://elyshield.xyz/app> — either by
connecting a wallet (keys derived from a signature, nothing stored) or by
generating a passphrase-protected key file.

**Without a keyfile:** encrypting still works, but decrypting returns
`SIGNATURE_FAILED`. That is expected, not a bug. There is no private key to open
the container with. Call `elyshield_public_key` with no key source and it says so,
rather than handing you a public key whose secret is already gone.

### Two key sources

**Wallet-derived.** Keys come from an EIP-191 signature over a fixed message, so
the same wallet always produces the same keypair. Nothing is stored anywhere —
reconnect the wallet and the keys come back.

**Keyfile.** Random keys wrapped with a passphrase via Argon2id (t=3, m=64 MiB).
Portable: move the file, keep the passphrase, keep the keys.

---

## What it protects against

- **Harvest-now-decrypt-later.** The hybrid KEM means an adversary recording
  ciphertext today still faces ML-KEM-768 if X25519 falls to a quantum computer.
- **Tampering.** Every container is signed. Decryption verifies before it opens,
  so a modified envelope is rejected rather than silently decoded.
- **Server compromise.** There is no server. `encrypt_file` runs in-process on
  your machine.

## What it does not do

- **No key management.** Lose the keyfile or the passphrase and the data is gone.
  There is no recovery path and no backdoor.
- **No metadata protection.** Filenames are encrypted, but container size reveals
  the approximate plaintext size.
- **Not a password manager.** Use it for files, not for storing secrets at rest.

---

## Requirements

- Node.js 18 or newer
- An MCP client that supports stdio transport

---

## Links

- Web app: <https://elyshield.xyz>
- Source: <https://github.com/elyshield/elyshield>
- Cryptography spec: <https://elyshield.xyz/docs/security>

## License

MIT
