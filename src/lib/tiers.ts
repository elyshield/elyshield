'use client';

/**
 * Plan entitlements: what the connected wallet is entitled to.
 *
 * Four plans, decided by the USD value of the $ELSD the wallet holds.
 *
 *   balance  Elysium RPC, eth_call balanceOf(address) against the token
 *            contract. This is the part that cannot be faked: it is a read of
 *            the chain, and holding the tokens is the only way to move it.
 *   price    USD per token, used to convert that holding into the dollar figure
 *            the thresholds are expressed in.
 *
 * The price is cached twice on purpose. In memory for the session, and in
 * localStorage across sessions and reloads. The reason is that a holder must not
 * be demoted to Free because a third-party price feed blinked: the balance is
 * the fact, and the price is a unit conversion. So the resolution order is
 *
 *   live feed            → use it, and persist it
 *   memory cache (60s)   → use it
 *   persisted cache      → use it, however old, and say so
 *   environment fallback → use NEXT_PUBLIC_ELYSHIELD_USD_FALLBACK
 *   nothing at all       → Free, and the UI says the read failed
 *
 * The persisted price is deliberately allowed to be stale rather than absent.
 * An old price mis-prices the plan by however much the token moved; a missing
 * one locks every paying holder out of the app. The first is recoverable, the
 * second is the kind of outage that gets a product uninstalled.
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
  /** Minimum USD value of held $ELSD. */
  minUsd: number;
  /** Daily envelopes. Infinity means unlimited. */
  encryptionsPerDay: number;
  /** Largest file accepted. Infinity means no plan cap. */
  maxFileBytes: number;
  /** One line for the plan card. */
  blurb: string;
};

export const TIERS: Tier[] = [
  {
    key: 'free',
    name: 'Free',
    minUsd: 0,
    encryptionsPerDay: 3,
    maxFileBytes: 25 * MB,
    blurb: 'No token needed. Seal a few files a day to try it.',
  },
  {
    key: 'holder',
    name: 'Holder',
    minUsd: 20,
    encryptionsPerDay: 25,
    maxFileBytes: 100 * MB,
    blurb: 'For $20 in $ELSD. The day-to-day plan.',
  },
  {
    key: 'pro',
    name: 'Pro',
    minUsd: 50,
    encryptionsPerDay: 250,
    maxFileBytes: GB,
    blurb: 'Heavy use: larger files, hundreds of envelopes a day.',
  },
  {
    key: 'whale',
    name: 'Whale',
    minUsd: 100,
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

/** In-memory freshness for a price. Cheap to refresh, so keep it short. */
const PRICE_CACHE_MS = 60_000;
const BALANCE_CACHE_MS = 30_000;

/**
 * How long a persisted price may be reused.
 *
 * A week. Long enough that a weekend of DexScreener being down does not lock
 * holders out; short enough that a dead project cannot coast on a months-old
 * number forever.
 */
const PRICE_PERSIST_MAX_MS = 7 * 24 * 60 * 60_000;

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

  for (const rpc of ELYSIUM_RPCS) {
    try {
      const res = await fetch(rpc, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) continue;
      const json = (await res.json()) as { result?: string; error?: unknown };
      // An endpoint that answers with an error is a failed read, not a zero
      // balance — keep trying rather than demoting the holder to Free.
      if (json.error || typeof json.result !== 'string') continue;
      if (json.result === '0x') return BigInt(0);
      return BigInt(json.result);
    } catch {
      // A failing RPC is expected, not exceptional. Try the next one.
    }
  }
  return null;
}

/* ---- price ---------------------------------------------------------------- */

/**
 * USD per $ELSD.
 *
 * Two sources because the chain's own market API was unreachable when this
 * shipped: DexScreener first (it indexes the Elysium Uniswap v4 pool), then the
 * chain market endpoint. The deepest pool wins, because the thin one can be a
 * rounding artefact.
 */
async function fetchLivePrice(): Promise<number | null> {
  if (!ELYSHIELD_CONTRACT) return null;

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
      pairs.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
      for (const p of pairs) {
        const n = Number(p.priceUsd);
        if (Number.isFinite(n) && n > 0) return n;
      }
    }
  } catch {
    /* fall through to the chain API */
  }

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

/* ---- persisted price ------------------------------------------------------ */

const LS_PRICE = 'elyshield:elsd-price';

type StoredPrice = { usd: number; at: number };

/**
 * Last known good price, kept across reloads.
 *
 * Deliberately not namespaced by wallet: a price is a property of the token, not
 * of who is asking, so one visitor's fetch warms the cache for the next.
 */
function readStoredPrice(): StoredPrice | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(LS_PRICE);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredPrice>;
    const usd = Number(parsed?.usd);
    const at = Number(parsed?.at);
    if (!Number.isFinite(usd) || usd <= 0) return null;
    if (!Number.isFinite(at) || at <= 0) return null;
    if (Date.now() - at > PRICE_PERSIST_MAX_MS) return null;
    return { usd, at };
  } catch {
    return null;
  }
}

function writeStoredPrice(usd: number): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LS_PRICE, JSON.stringify({ usd, at: Date.now() } satisfies StoredPrice));
  } catch {
    /* storage disabled — the memory cache still covers this session */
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

export type PriceSource = 'live' | 'cached' | 'fallback' | 'none';

/**
 * Resolve a price, preferring live and degrading through the caches.
 *
 * Returns the value and where it came from, so the UI can be honest about it
 * rather than presenting a week-old number as current.
 */
export async function resolvePrice(): Promise<{ usd: number | null; source: PriceSource }> {
  if (fresh(priceCache, PRICE_CACHE_MS)) {
    const v = priceCache?.value ?? null;
    return { usd: v, source: v !== null ? 'live' : 'none' };
  }

  const live = await fetchLivePrice();
  priceCache = { at: Date.now(), value: live };
  if (live !== null) {
    writeStoredPrice(live);
    return { usd: live, source: 'live' };
  }

  const stored = readStoredPrice();
  if (stored) return { usd: stored.usd, source: 'cached' };

  const envFallback = Number(process.env.NEXT_PUBLIC_ELYSHIELD_USD_FALLBACK ?? '0');
  if (Number.isFinite(envFallback) && envFallback > 0) {
    return { usd: envFallback, source: 'fallback' };
  }

  return { usd: null, source: 'none' };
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

/** Map a USD holding to a plan. Thresholds ascend, so take the highest match. */
export function tierFromUsd(usd: number): Tier {
  if (!Number.isFinite(usd) || usd <= 0) return TIER_BY_KEY.free;
  const found = [...TIERS].reverse().find((t) => usd >= t.minUsd);
  return found ?? TIER_BY_KEY.free;
}

/** The next plan up, and how many dollars more it needs. Null at the top. */
export function nextTier(tier: Tier, usd: number): { tier: Tier; needsUsd: number } | null {
  const i = TIERS.findIndex((t) => t.key === tier.key);
  const next = TIERS[i + 1];
  if (!next) return null;
  return { tier: next, needsUsd: Math.max(0, next.minUsd - usd) };
}

export type TierState = {
  tier: Tier;
  /** Whole tokens held; 0 when unknown. */
  balance: number;
  /** USD value of that holding; 0 when unknown. */
  usd: number;
  /** Where the USD figure came from, so the UI can be honest about it. */
  priceSource: PriceSource;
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

  // Balance and price are independent reads; run them together.
  const [, price] = await Promise.all([
    (async () => {
      if (!fresh(balanceCache, BALANCE_CACHE_MS) || balanceCacheFor !== address) {
        balanceCache = { at: Date.now(), value: await readBalance(address) };
        balanceCacheFor = address;
      }
    })(),
    resolvePrice(),
  ]);

  const raw = balanceCache?.value ?? null;
  if (raw === null) {
    // Balance unreadable: stay on Free and say so, rather than pretend.
    return { ...none, priceSource: price.source, balanceKnown: false };
  }

  const balance = Number(raw) / 10 ** TOKEN_DECIMALS;

  if (price.usd === null) {
    // Held tokens but no price anywhere, not even a stored one: there is no way
    // to place them in a plan, so Free with the balance still shown. Silent
    // promotion would be worse.
    return { tier: ACTIVE_TIER, balance, usd: 0, priceSource: 'none', balanceKnown: true };
  }

  const usd = balance * price.usd;
  return {
    tier: tierFromUsd(usd),
    balance,
    usd,
    priceSource: price.source,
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

/**
 * A dollar amount at the scale it is actually useful.
 *
 * Sub-cent holdings at this token's price would round to "$0.00" and read as
 * worthless, so they get the honest "<$0.01" instead of a false zero.
 */
export function formatUsd(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '$0';
  if (n < 0.01) return '<$0.01';
  if (n < 1) return `$${n.toFixed(2)}`;
  if (n < 1_000) return `$${n.toFixed(2)}`;
  return `$${Math.round(n).toLocaleString('en-US')}`;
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
