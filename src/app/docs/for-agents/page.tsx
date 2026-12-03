import type { Metadata } from 'next';
import { DocsLayout, DocTitle, DocH2, DocP } from '@/components/layout-docs';

export const metadata: Metadata = {
  title: 'For Agents · ElyShield Docs',
  description: 'The ElyShield MCP server: install, configure, and use the seven post-quantum tools.',
};

const TOOLS: [string, string][] = [
  ['elyshield_encrypt_file', 'Encrypt bytes into a hybrid ML-KEM-768 + X25519 envelope, signed with ML-DSA-65. Pass recipient_public_key to seal for someone else.'],
  ['elyshield_decrypt_file', 'Decrypt a .elyshield container with a keyfile or wallet signature. Pass signer_public_key to accept an envelope sealed by someone else.'],
  ['elyshield_send_message', 'Wrap text (max 64KB) in a shareable encrypted URL. Link-only by default; pass recipient_public_key for recipient-only.'],
  ['elyshield_decrypt_message', 'Recover plaintext + signer key from an ElyShield message URL.'],
  ['elyshield_public_key', 'Return the shareable public key of a key source, so others can seal to you.'],
  ['elyshield_verify_seal', 'Read a Quantum Seal PNG and compare its file_hash against an envelope\'s sha256. The Seal itself is unsigned.'],
  ['elyshield_sign_x402', 'Sign an x402 payload with ML-DSA-65 under context elyshield-v1-x402.'],
];

export default function ForAgentsPage() {
  return (
    <DocsLayout>
      <DocTitle eyebrow="Developers">For agents</DocTitle>
      <DocP>
        The same crypto core as the web app, exposed as a Model Context Protocol server over stdio.
        Everything runs locally — no network calls, no telemetry. The package is{' '}
        <span className="font-mono text-[13px] text-brand-gold">elyshield-mcp</span> (v0.2.0).
      </DocP>

      <DocH2>Install</DocH2>
      <DocP>Requires Node.js 18 or later. Works with Claude Desktop, Claude Code, Cursor or any MCP client.</DocP>
      <div className="mb-4 whitespace-pre rounded-xl border border-white/[0.08] bg-[#03070f] px-4 py-3 font-mono text-[12.5px] text-[#c7cdd8]">{`{
  "mcpServers": {
    "elyshield": {
      "command": "npx",
      "args": ["-y", "elyshield-mcp"]
    }
  }
}`}</div>

      <DocH2>Tools</DocH2>
      <div className="mb-4 overflow-hidden rounded-xl border border-white/[0.08]">
        {TOOLS.map(([name, desc], i) => (
          <div key={name} className={`flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:gap-4 ${i > 0 ? 'border-t border-white/[0.06]' : ''}`}>
            <code className="shrink-0 font-mono text-[12px] text-brand-gold sm:w-56">{name}</code>
            <span className="text-[13.5px] text-[#8a93a3]">{desc}</span>
          </div>
        ))}
      </div>

      <DocH2>Key sources</DocH2>
      <DocP>
        Tools that sign or decrypt take one key source, mutually exclusive:{' '}
        <span className="font-mono text-[13px] text-[#c7cdd8]">keyfile_json</span> +{' '}
        <span className="font-mono text-[13px] text-[#c7cdd8]">passphrase</span>, or{' '}
        <span className="font-mono text-[13px] text-[#c7cdd8]">signature_hex</span> +{' '}
        <span className="font-mono text-[13px] text-[#c7cdd8]">address</span> (with optional{' '}
        <span className="font-mono text-[13px] text-[#c7cdd8]">signature_hex_repeat</span>). A keyfile without
        its passphrase, or a signature without its address, returns an error. When every signer field is
        omitted, encrypting tools sign with a fresh ephemeral identity.
      </DocP>
      <DocP>
        The wallet path signs the ElyShield derivation message (domain{' '}
        <span className="font-mono text-[13px] text-[#c7cdd8]">elyshield.xyz</span>) with EIP-191{' '}
        <span className="font-mono text-[13px] text-[#c7cdd8]">personal_sign</span>; that 65-byte signature is
        the key material. It is root material — pass it over local stdio only, never a networked transport.
      </DocP>

      <DocH2>x402 signing</DocH2>
      <DocP>
        <span className="font-mono text-[13px] text-[#c7cdd8]">elyshield_sign_x402</span> takes a base64 payload
        and returns a detached ML-DSA-65 signature under context{' '}
        <span className="font-mono text-[13px] text-[#c7cdd8]">elyshield-v1-x402</span>, plus the signing
        public key (<span className="font-mono text-[13px] text-[#c7cdd8]">public_key_mldsa_b64url</span>) and a
        self-check flag, so a verifier can confirm which key signed.
      </DocP>

      <DocH2>Two-party flow</DocH2>
      <DocP>
        <span className="font-mono text-[13px] text-[#c7cdd8]">elyshield_public_key</span> turns a key source into a
        shareable public key — the same string the app&apos;s &quot;Copy my public key&quot; gives. Send it to the
        other side, and they pass it as{' '}
        <span className="font-mono text-[13px] text-[#c7cdd8]">recipient_public_key</span> when sealing a file or a
        message. To open an envelope somebody else sealed for you, pass their{' '}
        <span className="font-mono text-[13px] text-[#c7cdd8]">signer_public_key</span> to{' '}
        <span className="font-mono text-[13px] text-[#c7cdd8]">elyshield_decrypt_file</span>: it tells the verifier
        whose signature to expect, and the signature is still checked before the ciphertext is touched.
      </DocP>

      <DocH2>Limits</DocH2>
      <DocP>
        Files cap at 16 MB decoded, messages at 64 KB, filenames at 255 characters. Requests over the limit are
        refused with an error naming the size — not truncated, and not allowed to exhaust the host process.
      </DocP>
    </DocsLayout>
  );
}