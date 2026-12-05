// Shard gacha v2 — pure engine. No Obsidian imports (testable). §V102-§V114
// Work earns pulls, a pull rolls the table, shards redeem rewards. Every number here is derived
// from the ledger; nothing is cached as a source of truth (§V112).
import type { Rng } from "./economy.js";
import type {
  LedgerEntry, CreditEntry, PullEarnEntry, PullReverseEntry, PullBuyEntry, RollEntry,
  ShardGrantEntry, ShardSpendEntry, RollOutcome,
} from "./ledger.js";
import { type Reward, hasCapacity, grantFree, shardCostOf } from "./rewards.js";

export interface GachaTable {
  infiniteShard: number;
  finiteShard: number;
  chips3: number;
  chips5: number;
  chips10: number;
  nothing: number;
}

export interface GachaConfig {
  enabled: boolean;
  pityEvery: number; // rolls with no finite shard before the next one is forced
  pityFinite: number; // finite shards a pity grants
  pullDailyCap: number; // task-earned pulls per local day
  topUpPrice: number; // chips per single pull
  bundleSize: number;
  bundlePrice: number;
  finiteShardChips: number; // chip value of one finite shard
  infiniteShardChips: number; // chip value of one infinite shard (display only)
  table: GachaTable; // weights, meant to sum to 100
}

export const DEFAULT_GACHA: GachaConfig = {
  enabled: false,
  pityEvery: 20,
  pityFinite: 1,
  pullDailyCap: 10,
  topUpPrice: 5,
  bundleSize: 10,
  bundlePrice: 45,
  finiteShardChips: 20,
  infiniteShardChips: 1,
  table: { infiniteShard: 87, finiteShard: 5, chips3: 4, chips5: 2, chips10: 1, nothing: 1 },
};

const TABLE_KEYS: (keyof GachaTable)[] = ["infiniteShard", "finiteShard", "chips3", "chips5", "chips10", "nothing"];
const SCALAR_KEYS = [
  "pityEvery", "pityFinite", "pullDailyCap", "topUpPrice", "bundleSize", "bundlePrice",
  "finiteShardChips", "infiniteShardChips",
] as const;
/** Sources whose credit earns a pull — every checkbox source, never habit or gaming. §V102,H2 */
const EARNING_SOURCES = new Set(["task", "subtask", "milestone"]);
const CHIP_OUTCOMES: Partial<Record<RollOutcome, number>> = { chips3: 3, chips5: 5, chips10: 10 };

const isInt = (v: unknown, min: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min;

/**
 * §V114,H4: keep `enabled` and any valid new key, fill the rest from defaults. Everything else —
 * the v0.5 `cost`, `maxRollsPerDay`, `jackpotPopupMs`, `outcomes` — is dropped, so the new table
 * replaces the old live odds too.
 */
export function migrateGacha(raw: unknown): GachaConfig {
  const g = structuredClone(DEFAULT_GACHA);
  if (!raw || typeof raw !== "object") return g;
  const o = raw as Record<string, unknown>;
  if (typeof o.enabled === "boolean") g.enabled = o.enabled;
  for (const k of SCALAR_KEYS) if (isInt(o[k], 1)) g[k] = o[k] as number;
  const t = o.table as Record<string, unknown> | undefined;
  if (t && typeof t === "object") for (const k of TABLE_KEYS) if (isInt(t[k], 0)) g.table[k] = t[k] as number;
  return g;
}

export function tableSum(t: GachaTable): number {
  return TABLE_KEYS.reduce((a, k) => a + Math.max(0, t[k]), 0);
}

/** Rewards an infinite shard can target, in reward order. §H5 */
export function infiniteRewards(rewards: Reward[]): Reward[] {
  return rewards.filter((r) => r.servings === -1);
}

// ---------------- derived state (§V104, §V112) ----------------

export interface GachaState {
  pulls: number;
  pullsEarnedToday: number;
  pityCounter: number;
  infiniteShards: Record<string, number>;
  finiteShards: number;
}

/**
 * One pass over the ledger in canonical order. A `pull-earn` counts only while its key is not
 * live, and a `pull-reverse` only bites while it is (the §H9 lifecycle fold), so the bank, the cap
 * and a duplicated earn or reverse row all agree. The bank clamps at 0 after every step (§V104, D2).
 */
export function gachaState(entries: LedgerEntry[], rewards: Reward[], _g: GachaConfig, today: string): GachaState {
  const earnDate = new Map<string, string>(); // date of the key's live earn
  const live = new Set<string>();
  let pulls = 0, pullsEarnedToday = 0, pityCounter = 0, finiteShards = 0;
  const byReward: Record<string, number> = {};
  const bank = (d: number) => { pulls = Math.max(0, pulls + d); };
  for (const e of entries) {
    switch (e.kind) {
      case "pull-earn":
        if (live.has(e.key)) break;
        earnDate.set(e.key, e.date);
        live.add(e.key);
        if (e.date === today) pullsEarnedToday++;
        bank(1);
        break;
      case "pull-reverse":
        if (!live.delete(e.reversalOf)) break;
        if (earnDate.get(e.reversalOf) === today) pullsEarnedToday--; // by the earn's date, frees the slot
        bank(-1);
        break;
      case "pull-buy": bank(e.qty); break;
      case "roll": bank(-1); pityCounter++; break;
      case "shard-grant":
        if (e.type === "finite") { finiteShards += e.qty; pityCounter = 0; }
        else if (e.reward !== undefined) byReward[e.reward] = (byReward[e.reward] ?? 0) + e.qty;
        break;
      case "shard-spend":
        if (e.type === "finite") finiteShards -= e.qty;
        else byReward[e.reward] = (byReward[e.reward] ?? 0) - e.qty;
        break;
    }
  }
  // §H8 shards of a deleted/renamed reward stay in the ledger, just not reported.
  const infiniteShards: Record<string, number> = {};
  for (const r of infiniteRewards(rewards)) infiniteShards[r.name] = byReward[r.name] ?? 0;
  return { pulls, pullsEarnedToday, pityCounter, infiniteShards, finiteShards };
}

/** Is a credit key's pull still live (earned and not reversed)? Drives §V103. */
export function isPullLive(entries: LedgerEntry[], key: string): boolean {
  let live = false;
  for (const e of entries) {
    if (e.kind === "pull-earn" && e.key === key) live = true;
    else if (e.kind === "pull-reverse" && e.reversalOf === key) live = false;
  }
  return live;
}

// ---------------- earn / reverse (§V102, §V103) ----------------

/**
 * §V102 the pull a fresh credit earns, or null. A key whose pull is still live gets none - a
 * second earn there is §H9 noise. After a reverse, a re-tick earns again, cap permitting (R1).
 */
export function earnPull(g: GachaConfig, entries: LedgerEntry[], credit: CreditEntry, today: string): PullEarnEntry | null {
  if (!g.enabled || !EARNING_SOURCES.has(credit.source)) return null;
  if (isPullLive(entries, credit.key)) return null;
  if (gachaState(entries, [], g, today).pullsEarnedToday >= g.pullDailyCap) return null;
  return { kind: "pull-earn", date: today, key: credit.key };
}

/** §V103,D2 the reverse for an unticked credit whose pull is live, or null. */
export function reversePull(g: GachaConfig, entries: LedgerEntry[], key: string, today: string): PullReverseEntry | null {
  if (!g.enabled || !isPullLive(entries, key)) return null;
  return { kind: "pull-reverse", date: today, reversalOf: key };
}

// ---------------- buy (§V105) ----------------

export type BuyDenial = "off" | "bad-qty" | "insufficient";

export function buyPulls(
  g: GachaConfig, qty: number, balance: number, today: string,
): { ok: true; entry: PullBuyEntry } | { ok: false; reason: BuyDenial } {
  if (!g.enabled) return { ok: false, reason: "off" };
  const price = qty === 1 ? g.topUpPrice : qty === g.bundleSize ? g.bundlePrice : null;
  if (price === null) return { ok: false, reason: "bad-qty" };
  if (balance < price) return { ok: false, reason: "insufficient" };
  return { ok: true, entry: { kind: "pull-buy", date: today, qty, chips: -price } };
}

// ---------------- roll (§V106-§V108) ----------------

export interface Draw {
  outcome: RollOutcome;
  reward?: string; // infinite target
  pity?: true;
}

/**
 * §V107 one draw. Pity replaces the draw outright. With no infinite reward the infinite slice is
 * simply left out, which spreads it over the rest in proportion (D5). With N ≥ 1 the slice is cut
 * into N equal sub-slices of the same random number, so the target pick costs no second draw.
 * Returns null when nothing can be drawn.
 */
export function drawOutcome(t: GachaTable, infinite: string[], pityCounter: number, pityEvery: number, rng: Rng): Draw | null {
  if (pityCounter >= pityEvery) return { outcome: "finite", pity: true };
  const w = (k: keyof GachaTable) => (k === "infiniteShard" && infinite.length === 0 ? 0 : Math.max(0, t[k]));
  const total = TABLE_KEYS.reduce((a, k) => a + w(k), 0);
  if (total <= 0) return null;
  let r = rng() * total;
  let last: keyof GachaTable | null = null;
  for (const k of TABLE_KEYS) {
    const wk = w(k);
    if (wk === 0) continue;
    last = k;
    if (r < wk) return toDraw(k, infinite, r / wk);
    r -= wk;
  }
  return toDraw(last!, infinite, 0.999999); // fp safety net
}

function toDraw(k: keyof GachaTable, infinite: string[], frac: number): Draw {
  if (k === "infiniteShard") return { outcome: "infinite", reward: infinite[Math.min(infinite.length - 1, Math.floor(frac * infinite.length))] };
  if (k === "finiteShard") return { outcome: "finite" };
  return { outcome: k };
}

export type RollDenial = "off" | "no-pulls";

/** §V106 guard, §V107 draw, §V108 the rows to write. */
export function rollGacha(
  g: GachaConfig, entries: LedgerEntry[], rewards: Reward[], today: string, rng: Rng,
): { ok: true; draw: Draw; rows: LedgerEntry[] } | { ok: false; reason: RollDenial } {
  if (!g.enabled || tableSum(g.table) <= 0) return { ok: false, reason: "off" };
  const st = gachaState(entries, rewards, g, today);
  if (st.pulls <= 0) return { ok: false, reason: "no-pulls" };
  const draw = drawOutcome(g.table, infiniteRewards(rewards).map((r) => r.name), st.pityCounter, g.pityEvery, rng);
  if (!draw) return { ok: false, reason: "off" }; // only the infinite slice has weight and N = 0
  const roll: RollEntry = { kind: "roll", date: today, outcome: draw.outcome };
  const chips = CHIP_OUTCOMES[draw.outcome];
  if (chips !== undefined) roll.chips = chips; // §V108,D1 no crit, never a credit
  if (draw.reward !== undefined) roll.reward = draw.reward;
  if (draw.pity) roll.pity = true;
  const rows: LedgerEntry[] = [roll];
  if (draw.outcome === "infinite") {
    rows.push({ kind: "shard-grant", date: today, type: "infinite", reward: draw.reward, reason: "roll", qty: 1 });
  } else if (draw.outcome === "finite") {
    const grant: ShardGrantEntry = draw.pity
      ? { kind: "shard-grant", date: today, type: "finite", reason: "pity", qty: g.pityFinite }
      : { kind: "shard-grant", date: today, type: "finite", reason: "roll", qty: 1 };
    rows.push(grant);
  }
  return { ok: true, draw, rows };
}

// ---------------- redeem (§V110, §V111) ----------------

export type RedeemDenial = "off" | "not-infinite" | "not-finite" | "no-capacity" | "short-shards" | "bad-s" | "insufficient";

/**
 * §V110,H6 shards only, no chips. On success the reward gets an open purchase (same as a free
 * grant) and the caller writes the returned row. Mutates `r` like `purchase()`.
 */
export function redeemInfinite(
  g: GachaConfig, entries: LedgerEntry[], rewards: Reward[], r: Reward, today: string,
): { ok: true; entry: ShardSpendEntry } | { ok: false; reason: RedeemDenial } {
  if (!g.enabled) return { ok: false, reason: "off" };
  if (r.servings !== -1) return { ok: false, reason: "not-infinite" };
  const cost = shardCostOf(r);
  if ((gachaState(entries, rewards, g, today).infiniteShards[r.name] ?? 0) < cost) return { ok: false, reason: "short-shards" };
  if (!grantFree(r, today)) return { ok: false, reason: "no-capacity" };
  return { ok: true, entry: { kind: "shard-spend", date: today, type: "infinite", reward: r.name, qty: cost } };
}

/**
 * §V111,D3 the chips owed when paying a finite price with `s` shards. `s` may go up to one shard
 * past the price; any excess is lost, and `overpay` says how much so the UI can warn.
 */
export function finiteQuote(price: number, s: number, pool: number, shardChips = 20): { c: number; overpay: number; ok: boolean } {
  const ok = Number.isInteger(s) && s >= 0 && s <= Math.min(pool, Math.ceil(price / shardChips));
  return { c: Math.max(0, price - shardChips * s), overpay: Math.max(0, shardChips * s - price), ok };
}

/** §U5 stepper bounds: `max` is the most §V111 allows, `preset` the most shards that don't overpay. */
export function finiteRange(price: number, pool: number, shardChips = 20): { preset: number; max: number } {
  return { preset: Math.max(0, Math.min(pool, Math.floor(price / shardChips))), max: Math.max(0, Math.min(pool, Math.ceil(price / shardChips))) };
}

/** §U2 reveal tier, low → high: nothing 0, infinite 1, chips 3/5 2, chips 10 3, finite 4, pity 5. */
export function drawTier(d: Draw): number {
  return { nothing: 0, infinite: 1, chips3: 2, chips5: 2, chips10: 3, finite: d.pity ? 5 : 4 }[d.outcome];
}

/** §V111,H7 same as `purchase()` (capacity first), but affordability is checked against `c`. */
export function redeemFinite(
  g: GachaConfig, entries: LedgerEntry[], rewards: Reward[], r: Reward, s: number, balance: number, today: string,
): { ok: true; entry: ShardSpendEntry; c: number } | { ok: false; reason: RedeemDenial } {
  if (!g.enabled) return { ok: false, reason: "off" };
  if (r.servings === -1) return { ok: false, reason: "not-finite" };
  if (!hasCapacity(r)) return { ok: false, reason: "no-capacity" };
  const q = finiteQuote(r.price, s, gachaState(entries, rewards, g, today).finiteShards, g.finiteShardChips);
  if (!q.ok) return { ok: false, reason: "bad-s" };
  if (balance < q.c) return { ok: false, reason: "insufficient" };
  grantFree(r, today);
  const entry: ShardSpendEntry = { kind: "shard-spend", date: today, type: "finite", reward: r.name, qty: s, chips: 0 - q.c };
  return { ok: true, entry, c: q.c };
}
