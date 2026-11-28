'use client';

/**
 * Plan entitlements: what the connected wallet is entitled to.
 *
 * Four plans, decided by how much $ELSD the wallet holds.
 *
 *   balance  Elysium RPC, eth_call balanceOf(address) against the token
 *            contract. This is the part that cannot be faked: it is a read of
 *            the chain, and holding the tokens is the only way to move it.
 *
 * Why the thresholds are token counts and not dollars. The first pass expressed
 * each plan as a USD value and multiplied by a spot price. That breaks twice:
 * the price feed is a third party that can be down, and at the current price a
 * "$1,000" plan would require 14.5% of the entire supply — a plan nobody can
 * ever reach. A token count is a fixed, checkable property of the chain, it
 * motivates the same behaviour (hold $ELSD), and it does not silently change
 * meaning when the price moves. The USD figure is still shown in the app, but
 * only as context next to the balance, never as the gate.
 *
 * Everything degrades rather than hard-failing. A gate that locks paying
 * holders out because a third party is briefly down is worse than a gate that
 * is briefly generous, so:
 *
 *   balance readable   → plan from balance
 *   balance unreadable → Free, and the UI says the read failed
 *
 * With no contract configured every wallet reads as Free. That is the correct
 * default: claiming otherwise would grant paid limits for free.
 *
 * This is a soft gate — it shapes the interface and the counters in the
 * browser. It is not a security boundary and is not meant to be one; nothing
 * here protects a file, the crypto does that.
 */

const MB = 1024 * 1024;
const GB = 1024 * MB;

export type TierKey = 'free' | 'holder' | 'pro' | 'whale';

export type Tier = {
  key: TierKey;
  name: string;
  /** Minimum $ELSD held, in whole tokens. */
  minTokens: number;
  /** Daily envelopes. Infinity means unlimited. */
  encryptionsPerDay: number;
  /** Largest file accepted. Infinity means no plan cap. */
  maxFileBytes: number;
  /** One line for the plan card. */
  blurb: string;
};

/**
 * Thresholds as a fraction of the 1,000,000,000 supply, so a plan means what it
 * says against the token itself rather than against a price that moves.
 *   0.1%  → 1,000,000    1%  → 10,000,000     5% → 50,000,000
 *
 * A decade apart, so each step up is a different order of commitment rather than
 * a rounding difference. The first pass used 100K for the entry plan, which at
 * the token's current price is under a dollar — a gate nobody notices is not a
 * gate. These are set from the supply, so they hold their meaning if the price
 * moves by 100x in either direction.
 */
export const TIERS: Tier[] = [
  {
    key: 'free',
    name: 'Free',
    minTokens: 0,
    encryptionsPerDay: 3,
    maxFileBytes: 25 * MB,
    blurb: 'No token needed. Seal a few files a day to try it.',
  },
  {
    key: 'holder',
    name: 'Holder',
    minTokens: 1_000_000,
    encryptionsPerDay: 25,
    maxFileBytes: 100 * MB,
    blurb: 'For holding $ELSD. The day-to-day plan.',
  },
  {
    key: 'pro',
    name: 'Pro',
    minTokens: 10_000_000,
    encryptionsPerDay: 250,
    maxFileBytes: GB,
    blurb: 'Heavy use: larger files, hundreds of envelopes a day.',
  },
  {
    key: 'whale',
    name: 'Whale',
    minTokens: 50_000_000,
    encryptionsPerDay: Infinity,
    maxFileBytes: Infinity,
    blurb: 'No daily cap and no size cap. For desks and archives.',
  },
];

export const TIER_BY_KEY = Object.fromEntries(TIERS.map((t) => [t.key, t])) as Record<TierKey, Tier>;

/** The plan a wallet with no balance, or an unreadable one, resolves to. */
export const ACTIVE_TIER: Tier = TIER_BY_KEY.free;

/* ---- configuration -------------------------------------------------------- */

/**
 * The $ELSD contract on Elysium (chain 99901).
 *
 * Override with NEXT_PUBLIC_ELYSHIELD_CONTRACT at build time. Defaults to the
 * deployed token so the gate is live without an env var, which is the state a
 * static export needs: NEXT_PUBLIC_* is inlined at build, so a value that only
 * exists in someone's shell produces a bundle that silently reads as Free.
 */
export const ELYSHIELD_CONTRACT = (
  process.env.NEXT_PUBLIC_ELYSHIELD_CONTRACT ??
  '0xd76b60550e47071dfafbb528ee19bda1eea4ecbc'
)
  .trim()
  .toLowerCase();

/**
 * Elysium RPC endpoints, tried in order.
 *
 * Ordered by measured latency, not reputation — drpc answers an eth_call in
 * ~180ms, publicnode in ~370ms, and the canonical boxa endpoint in ~800ms while
 * sometimes replying "service temporarily unavailable" to eth_call even though
 * it still serves eth_chainId. All three send CORS headers permissive enough for
 * a static page to call them with no proxy. Multiple endpoints because one
 * public RPC failing should degrade the plan read, not break the page.
 */
export const ELYSIUM_RPCS: string[] = [
  'https://elysium.drpc.org',
  'https://elysium-rpc.publicnode.com',
  'https://rpc-live.boxa.club',
];

/** Elysium mainnet chain id. */
export const ELYSIUM_CHAIN_ID = 99901;

const TOKEN_DECIMALS = 18;

const PRICE_CACHE_MS = 60_000;
const BALANCE_CACHE_MS = 30_000;

/* ---- on-chain balance ----------------------------------------------------- */

/** First four bytes of keccak256("balanceOf(address)"). */
const SEL_BALANCE_OF = '0x70a08231';

function padAddress(addr: string): string {
  return addr.toLowerCase().replace(/^0x/, '').padStart(64, '0');
}

/**
 * Read balanceOf over Elysium, trying each RPC in turn.
 *
 * Returns the raw amount as bigint, or null when every endpoint failed. Null
 * rather than 0 on purpose: "we could not read it" and "you hold none" lead to
 * different decisions, and collapsing them would silently demote a holder.
 */
async function readBalance(address: string): Promise<bigint | null> {
  if (!ELYSHIELD_CONTRACT) return null;

  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'eth_call',
    params: [{ to: ELYSHIELD_CONTRACT, data: SEL_BALANCE_OF + padAddress(address) }, 'latest'],
  });

  let sawResponse = false;
  for (const rpc of ELYSIUM_RPCS) {
    try {
      const res = await fetch(rpc, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) continue;
      sawResponse = true;
      const json = (await res.json()) as { result?: string; error?: unknown };
      if (json.error || typeof json.result !== 'string') continue;
      if (json.result === '0x') return BigInt(0);
      return BigInt(json.result);
    } catch {
      // A failing RPC is expected, not exceptional. Try the next one.
    }
  }
  // An endpoint that answers but returns an error is still a failed read; do not
  // treat it as "holds zero".
  return sawResponse ? null : null;
}

/* ---- price (display only) ------------------------------------------------- */

/**
 * USD per $ELSD, used only to annotate the balance.
 *
 * Deliberately not part of the gate — see the note at the top of this file. Two
 * sources because the chain's own market API was unreachable when this shipped:
 * DexScreener first (it indexes the Elysium Uniswap v4 pool), the chain market
 * API as the fallback that was the original intent. A null here costs nothing
 * but the "≈ $" line in the account panel.
 */
async function readPriceUsd(): Promise<number | null> {
  if (!ELYSHIELD_CONTRACT) return null;

  // 1. DexScreener — CORS `*`, indexes chainId "elysium".
  try {
    const res = await fetch(
      `https://api.dexscreener.com/latest/dex/tokens/${ELYSHIELD_CONTRACT}`,
      { signal: AbortSignal.timeout(6000) },
    );
    if (res.ok) {
      const json = (await res.json()) as {
        pairs?: Array<{ chainId?: string; priceUsd?: string; liquidity?: { usd?: number } }>;
      };
      const pairs = (json.pairs ?? []).filter((p) => p.chainId === 'elysium');
      // Deepest pool wins: the thin one can be a rounding artefact.
      pairs.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
      const n = Number(pairs[0]?.priceUsd);
      if (Number.isFinite(n) && n > 0) return n;
    }
  } catch {
    /* fall through to the chain API */
  }

  // 2. The chain's own market endpoint.
  try {
    const res = await fetch(
      `https://api.elysiumchain.tech/market/price?address=${ELYSHIELD_CONTRACT}`,
      { signal: AbortSignal.timeout(6000) },
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { price?: string | number };
    const n = Number(json?.price);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/* ---- caches --------------------------------------------------------------- */

type Cache<T> = { at: number; value: T };

let priceCache: Cache<number | null> | null = null;
let balanceCache: Cache<bigint | null> | null = null;
let balanceCacheFor = '';

function fresh<T>(c: Cache<T> | null, maxAge: number): boolean {
  return !!c && Date.now() - c.at < maxAge;
}

/* ---- public API ----------------------------------------------------------- */

/**
 * Addresses granted the top plan regardless of balance.
 *
 * Useful for testing the app end to end without buying tokens first.
 */
export const TEST_UNLIMITED: ReadonlySet<string> = new Set([
  '0xaece0ab2a46f31209f4c6381f20a5af218fda176',
]);

export function isTestUnlimited(address?: string | null): boolean {
  return !!address && TEST_UNLIMITED.has(address.toLowerCase());
}

/** Map a token holding to a plan. Thresholds ascend, so take the highest match. */
export function tierFromTokens(tokens: number): Tier {
  if (!Number.isFinite(tokens) || tokens <= 0) return TIER_BY_KEY.free;
  const found = [...TIERS].reverse().find((t) => tokens >= t.minTokens);
  return found ?? TIER_BY_KEY.free;
}

/** The next plan up, and how many more tokens it needs. Null at the top. */
export function nextTier(tier: Tier, tokens: number): { tier: Tier; needs: number } | null {
  const i = TIERS.findIndex((t) => t.key === tier.key);
  const next = TIERS[i + 1];
  if (!next) return null;
  return { tier: next, needs: Math.max(0, next.minTokens - tokens) };
}

export type TierState = {
  tier: Tier;
  /** Whole tokens held; 0 when unknown. */
  balance: number;
  /** USD value of that holding; 0 when unknown. Display only. */
  usd: number;
  /** Whether the USD figure came from a live feed or is unavailable. */
  priceSource: 'live' | 'none';
  /** False when the balance read failed — the plan is then only a floor. */
  balanceKnown: boolean;
};

export async function fetchTierState(address?: string | null): Promise<TierState> {
  const none: TierState = {
    tier: ACTIVE_TIER,
    balance: 0,
    usd: 0,
    priceSource: 'none',
    balanceKnown: true,
  };

  if (!address || !ELYSHIELD_CONTRACT) return none;
  if (isTestUnlimited(address)) {
    return { tier: TIER_BY_KEY.whale, balance: 0, usd: 0, priceSource: 'none', balanceKnown: true };
  }

  // Balance drives the plan, so it is read unconditionally; the price only
  // annotates it and can fail without changing the outcome.
  if (!fresh(balanceCache, BALANCE_CACHE_MS) || balanceCacheFor !== address) {
    balanceCache = { at: Date.now(), value: await readBalance(address) };
    balanceCacheFor = address;
  }
  if (!fresh(priceCache, PRICE_CACHE_MS)) {
    priceCache = { at: Date.now(), value: await readPriceUsd() };
  }

  const raw = balanceCache?.value ?? null;
  if (raw === null) {
    // Balance unreadable: stay on Free and say so, rather than pretend.
    return { ...none, balanceKnown: false };
  }

  const balance = Number(raw) / 10 ** TOKEN_DECIMALS;
  const price = priceCache?.value ?? null;
  const usd = price !== null ? balance * price : 0;

  return {
    tier: tierFromTokens(balance),
    balance,
    usd,
    priceSource: price !== null ? 'live' : 'none',
    balanceKnown: true,
  };
}

/** Convenience wrapper when only the plan is needed. */
export async function fetchTier(address?: string | null): Promise<Tier> {
  return (await fetchTierState(address)).tier;
}

/** "Holder · 25 / 24h · 100 MB" */
export function tierLabel(tier: Tier): string {
  const cap = Number.isFinite(tier.encryptionsPerDay) ? `${tier.encryptionsPerDay} / 24h` : 'Unlimited';
  const size = Number.isFinite(tier.maxFileBytes) ? `${Math.round(tier.maxFileBytes / MB)} MB` : 'No cap';
  return `${tier.name} · ${cap} · ${size}`;
}

/** Human size for a plan cap, in the units the value actually needs. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return 'No cap';
  if (bytes >= GB) return `${Math.round(bytes / GB)} GB`;
  return `${Math.round(bytes / MB)} MB`;
}

/** Human daily cap for a plan. */
export function formatDaily(perDay: number): string {
  return Number.isFinite(perDay) ? `${perDay} / 24h` : 'Unlimited';
}

/**
 * Compact token count for the requirement line: 100,000 → "100K",
 * 10,000,000 → "10M". Reads better than eight digits at 13px.
 */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return '∞';
  if (n >= 1_000_000_000) return `${+(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${+(n / 1_000).toFixed(0)}K`;
  return String(Math.round(n));
}

/**
 * A held balance, at the precision the number actually deserves.
 *
 * A wallet holding 21,392,501.62 tokens should not render as "21,392,502" and
 * should not render as "21392501.620529126" either.
 */
export function formatBalance(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${+(n / 1_000).toFixed(2)}K`;
  return String(+n.toFixed(4));
}

/* ---- daily counter (localStorage, resets 00:00 UTC) ----------------------- */

const LS_KEY = 'elyshield:enc-count';

function utcDayKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function readCount(): { day: string; n: number } {
  if (typeof window === 'undefined') return { day: utcDayKey(new Date()), n: 0 };
  try {
    const raw = window.localStorage.getItem(LS_KEY);
    if (!raw) return { day: utcDayKey(new Date()), n: 0 };
    const parsed = JSON.parse(raw) as { day?: string; n?: number };
    const today = utcDayKey(new Date());
    if (parsed.day !== today) return { day: today, n: 0 };
    return { day: today, n: Number(parsed.n) || 0 };
  } catch {
    return { day: utcDayKey(new Date()), n: 0 };
  }
}

export function getEncryptionsUsedToday(): number {
  return readCount().n;
}

export function incrementEncryptionsUsed(): number {
  const { day, n } = readCount();
  const next = day === utcDayKey(new Date()) ? n + 1 : 1;
  try {
    window.localStorage.setItem(LS_KEY, JSON.stringify({ day: utcDayKey(new Date()), n: next }));
  } catch {
    /* storage disabled */
  }
  return next;
}

export function canEncrypt(tier: Tier): boolean {
  if (!Number.isFinite(tier.encryptionsPerDay)) return true;
  return getEncryptionsUsedToday() < tier.encryptionsPerDay;
}

export function encryptionsLeft(tier: Tier): number | 'unlimited' {
  if (!Number.isFinite(tier.encryptionsPerDay)) return 'unlimited';
  return Math.max(0, tier.encryptionsPerDay - getEncryptionsUsedToday());
}
