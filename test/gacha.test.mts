import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_GACHA, migrateGacha, tableSum, gachaState, isPullLive, earnPull, reversePull, buyPulls,
  drawOutcome, rollGacha, redeemInfinite, redeemFinite, finiteQuote, finiteRange, drawTier,
  type GachaConfig, type GachaTable,
} from "../src/gacha.js";
import { balance, dedupeCredits, type LedgerEntry, type CreditEntry, type RollOutcome } from "../src/ledger.js";
import type { Rng } from "../src/economy.js";
import type { Reward } from "../src/rewards.js";

const TODAY = "2026-12-05";
const cfg = (over: Partial<GachaConfig> = {}): GachaConfig => ({ ...structuredClone(DEFAULT_GACHA), enabled: true, ...over });

/** mulberry32 — small seeded PRNG so the sims are reproducible. */
const seeded = (seed: number): Rng => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const fixed = (v: number): Rng => () => v;

const credit = (key: string, source: CreditEntry["source"] = "task", date = TODAY): CreditEntry =>
  ({ kind: "credit", date, source, key, base: 5, crit: null, chips: 5, tier: null });
const earn = (key: string, date = TODAY): LedgerEntry => ({ kind: "pull-earn", date, key });
const unearn = (key: string, date = TODAY): LedgerEntry => ({ kind: "pull-reverse", date, reversalOf: key });
const bought = (qty: number): LedgerEntry => ({ kind: "pull-buy", date: TODAY, qty, chips: 0 });
const rolled = (outcome: RollOutcome = "nothing"): LedgerEntry => ({ kind: "roll", date: TODAY, outcome });
const chips = (n: number): LedgerEntry => ({ ...credit(`chips-${n}`), chips: n });
const reward = (name: string, over: Partial<Reward> = {}): Reward => ({
  type: "reward", name, price: 30, servings: 1, purchasedCount: 0, claimedCount: 0,
  openPurchaseDates: [], state: "available", ...over,
});
const infinite = (name: string, over: Partial<Reward> = {}) => reward(name, { servings: -1, ...over });
const st = (e: LedgerEntry[], rewards: Reward[] = [], today = TODAY) => gachaState(e, rewards, cfg(), today);

// ---- 1. earn sources (V102, H2) ----

test("AC1: task, subtask and milestone credits earn 1 pull; habit and gaming earn none (V102)", () => {
  for (const s of ["task", "subtask", "milestone"] as const) {
    assert.deepEqual(earnPull(cfg(), [], credit("k", s), TODAY), { kind: "pull-earn", date: TODAY, key: "k" }, s);
  }
  for (const s of ["habit", "gaming"] as const) assert.equal(earnPull(cfg(), [], credit("k", s), TODAY), null, s);
});

// ---- 2. daily cap (V102, D2) ----

test("AC2: the 11th earn of a day is skipped, the next day earns, a reverse frees the slot (V102,D2)", () => {
  const e: LedgerEntry[] = Array.from({ length: 10 }, (_, i) => earn(`t${i}`));
  assert.equal(st(e).pullsEarnedToday, 10);
  assert.equal(earnPull(cfg(), e, credit("t10"), TODAY), null, "11th earn today skipped");
  assert.deepEqual(earnPull(cfg(), e, credit("t10", "task", "2026-12-06"), "2026-12-06"),
    { kind: "pull-earn", date: "2026-12-06", key: "t10" }, "next day earns again");
  const freed = [...e, unearn("t3")];
  assert.equal(st(freed).pullsEarnedToday, 9);
  assert.ok(earnPull(cfg(), freed, credit("t10"), TODAY), "reverse frees today's slot");
});

test("a reverse frees the slot of the earn's date, not the reverse's date (V102)", () => {
  const e = [earn("old", "2026-12-04"), ...Array.from({ length: 10 }, (_, i) => earn(`t${i}`)), unearn("old")];
  assert.equal(st(e).pullsEarnedToday, 10, "yesterday's earn reversed today leaves today's count alone");
});

test("reversePull writes only while the earn is live (V103)", () => {
  const e = [credit("k"), earn("k")];
  assert.deepEqual(reversePull(cfg(), e, "k", TODAY), { kind: "pull-reverse", date: TODAY, reversalOf: "k" });
  assert.equal(reversePull(cfg(), [credit("k")], "k", TODAY), null, "no earn (habit, or capped) → nothing to reverse");
  assert.equal(reversePull(cfg(), [...e, unearn("k")], "k", TODAY), null, "already reversed");
  assert.equal(isPullLive([...e, unearn("k")], "k"), false);
});

test("a key whose pull is live never earns again; after a reverse it does (H9,R1)", () => {
  assert.equal(earnPull(cfg(), [earn("k")], credit("k"), TODAY), null);
  assert.deepEqual(earnPull(cfg(), [earn("k"), unearn("k")], credit("k"), TODAY), earn("k"));
});

test("issue 06 AC5: pull-earn, pull-reverse, pull-earn → bank +1 back, still under the cap (H9,R1)", () => {
  const e = [earn("k"), unearn("k"), earn("k")];
  assert.equal(dedupeCredits(e).length, 3, "the re-earn survives the dedupe");
  assert.equal(st(dedupeCredits(e)).pulls, 1);
  assert.equal(st(e).pullsEarnedToday, 1);
  assert.equal(isPullLive(e, "k"), true);
  const capped = [...Array.from({ length: 9 }, (_, i) => earn(`t${i}`)), earn("k"), unearn("k"), earn("t9")];
  assert.equal(earnPull(cfg(), capped, credit("k"), TODAY), null, "re-tick at the cap earns nothing");
});

// ---- 3. carry-over (V104) ----

test("AC3: pulls persist across days; the daily count does not (V104)", () => {
  const e = [earn("a", "2026-11-01"), earn("b", "2026-11-30"), bought(10)];
  const s = st(e);
  assert.equal(s.pulls, 12);
  assert.equal(s.pullsEarnedToday, 0);
});

// ---- 4. buy (V105) ----

test("AC4: buy 1 = −5 chips +1 pull; bundle = −45 chips +10 pulls in one row; short or odd qty denied (V105)", () => {
  const one = buyPulls(cfg(), 1, 5, TODAY);
  assert.deepEqual(one, { ok: true, entry: { kind: "pull-buy", date: TODAY, qty: 1, chips: -5 } });
  const ten = buyPulls(cfg(), 10, 45, TODAY);
  assert.deepEqual(ten, { ok: true, entry: { kind: "pull-buy", date: TODAY, qty: 10, chips: -45 } });
  if (!one.ok || !ten.ok) throw new Error("unreachable");
  const e = [chips(50), one.entry, ten.entry];
  assert.equal(balance(e), 0);
  assert.equal(st(e).pulls, 11);

  assert.deepEqual(buyPulls(cfg(), 1, 4, TODAY), { ok: false, reason: "insufficient" });
  assert.deepEqual(buyPulls(cfg(), 10, 44, TODAY), { ok: false, reason: "insufficient" });
  for (const q of [0, 2, 5, 11, -1]) assert.deepEqual(buyPulls(cfg(), q, 999, TODAY), { ok: false, reason: "bad-qty" }, String(q));
});

// ---- 5. roll guard (V106) ----

test("AC5: a roll with 0 pulls returns no-pulls; an empty table returns off (V106)", () => {
  assert.deepEqual(rollGacha(cfg(), [], [], TODAY, fixed(0)), { ok: false, reason: "no-pulls" });
  assert.deepEqual(rollGacha(cfg(), [bought(1), rolled()], [], TODAY, fixed(0)), { ok: false, reason: "no-pulls" });
  const zero: GachaTable = { infiniteShard: 0, finiteShard: 0, chips3: 0, chips5: 0, chips10: 0, nothing: 0 };
  assert.deepEqual(rollGacha(cfg({ table: zero }), [bought(1)], [], TODAY, fixed(0)), { ok: false, reason: "off" });
});

test("a roll writes one roll row; chip outcomes carry +3/+5/+10 and no credit (V108,D1)", () => {
  const cases: [number, RollOutcome, number][] = [[0.93, "chips3", 3], [0.97, "chips5", 5], [0.985, "chips10", 10]];
  for (const [r, outcome, n] of cases) {
    const res = rollGacha(cfg(), [bought(1)], [infinite("A")], TODAY, fixed(r));
    assert.ok(res.ok);
    assert.deepEqual(res.rows, [{ kind: "roll", date: TODAY, outcome, chips: n }]);
    assert.ok(!res.rows.some((e) => e.kind === "credit"));
  }
  const nothing = rollGacha(cfg(), [bought(1)], [infinite("A")], TODAY, fixed(0.995));
  assert.ok(nothing.ok);
  assert.deepEqual(nothing.rows, [{ kind: "roll", date: TODAY, outcome: "nothing" }]);
});

test("shard outcomes also write a shard-grant (V108)", () => {
  const inf = rollGacha(cfg(), [bought(1)], [infinite("A")], TODAY, fixed(0.1));
  assert.ok(inf.ok);
  assert.deepEqual(inf.rows, [
    { kind: "roll", date: TODAY, outcome: "infinite", reward: "A" },
    { kind: "shard-grant", date: TODAY, type: "infinite", reward: "A", reason: "roll", qty: 1 },
  ]);
  const fin = rollGacha(cfg(), [bought(1)], [infinite("A")], TODAY, fixed(0.9));
  assert.ok(fin.ok);
  assert.deepEqual(fin.rows, [
    { kind: "roll", date: TODAY, outcome: "finite" },
    { kind: "shard-grant", date: TODAY, type: "finite", reason: "roll", qty: 1 },
  ]);
  const s = st([bought(2), ...inf.rows, ...fin.rows], [infinite("A")]);
  assert.deepEqual([s.pulls, s.infiniteShards.A, s.finiteShards], [0, 1, 1]);
});

// ---- 6. frequency sims (V107, AC8, AC9, H1) ----

const freqs = (n: number, t: GachaTable, inf: string[], rng: Rng) => {
  const counts: Record<string, number> = {};
  for (let i = 0; i < n; i++) {
    const d = drawOutcome(t, inf, 0, Number.MAX_SAFE_INTEGER, rng)!; // pity disabled
    const k = d.outcome === "infinite" ? `inf:${d.reward}` : d.outcome;
    counts[k] = (counts[k] ?? 0) + 1;
  }
  return (k: string) => (counts[k] ?? 0) / n;
};

test("AC6: 10,000 seeded rolls match the table within ±1% (V107, AC8)", () => {
  const f = freqs(10_000, DEFAULT_GACHA.table, ["A"], seeded(42));
  const want: [string, number][] = [["inf:A", 0.87], ["finite", 0.05], ["chips3", 0.04], ["chips5", 0.02], ["chips10", 0.01], ["nothing", 0.01]];
  for (const [k, p] of want) assert.ok(Math.abs(f(k) - p) <= 0.01, `${k}: ${f(k)} vs ${p}`);
});

test("AC6: 10,000 seeded rolls split the infinite slice equally, 87/3% each ±1% (V107, AC9, H1)", () => {
  const f = freqs(10_000, DEFAULT_GACHA.table, ["A", "B", "C"], seeded(7));
  for (const k of ["inf:A", "inf:B", "inf:C"]) assert.ok(Math.abs(f(k) - 0.87 / 3) <= 0.01, `${k}: ${f(k)}`);
});

// ---- 7. pity (V107, D4, H11) ----

test("AC7: 20 dry rolls → roll 21 is a finite shard with pity: true (D4)", () => {
  const e = [bought(21), ...Array.from({ length: 20 }, () => rolled())];
  assert.equal(st(e).pityCounter, 20);
  const res = rollGacha(cfg({ pityFinite: 2 }), e, [infinite("A")], TODAY, fixed(0.995)); // the draw would be nothing
  assert.ok(res.ok);
  assert.deepEqual(res.rows, [
    { kind: "roll", date: TODAY, outcome: "finite", pity: true },
    { kind: "shard-grant", date: TODAY, type: "finite", reason: "pity", qty: 2 },
  ]);
  const after = st([...e, ...res.rows]);
  assert.equal(after.pityCounter, 0, "pity resets the counter too");
  assert.equal(after.finiteShards, 2, "pity grants pityFinite shards");
  // 19 dry rolls: roll 20 is a normal draw
  const early = rollGacha(cfg(), e.slice(0, 20), [infinite("A")], TODAY, fixed(0.995));
  assert.ok(early.ok && early.draw.outcome === "nothing" && !early.draw.pity);
});

test("AC7: a natural finite shard resets the pity counter to 0 (H11)", () => {
  const fin = rollGacha(cfg(), [bought(10)], [infinite("A")], TODAY, fixed(0.9));
  assert.ok(fin.ok);
  const e = [bought(10), rolled(), rolled(), rolled(), ...fin.rows];
  assert.equal(st(e).pityCounter, 0);
  assert.equal(st([...e, rolled()]).pityCounter, 1);
});

test("AC7: changing pityEvery changes the very next roll (H11, AC12)", () => {
  const e = [bought(10), ...Array.from({ length: 5 }, () => rolled())];
  const at20 = rollGacha(cfg({ pityEvery: 20 }), e, [infinite("A")], TODAY, fixed(0.995));
  const at5 = rollGacha(cfg({ pityEvery: 5 }), e, [infinite("A")], TODAY, fixed(0.995));
  assert.ok(at20.ok && at5.ok);
  assert.equal(at20.draw.outcome, "nothing");
  assert.deepEqual(at5.draw, { outcome: "finite", pity: true });
});

// ---- 8. N = 0 (D5) ----

test("AC8: with no infinite reward the slice spreads in proportion — finite ≈ 5/13 (D5)", () => {
  const f = freqs(10_000, DEFAULT_GACHA.table, [], seeded(99));
  assert.ok(Math.abs(f("finite") - 5 / 13) <= 0.01, `finite: ${f("finite")}`);
  assert.ok(Math.abs(f("chips3") - 4 / 13) <= 0.01, `chips3: ${f("chips3")}`);
  assert.equal(f("inf:undefined"), 0, "never an infinite outcome");
});

test("N = 0 with only the infinite slice weighted cannot draw → off", () => {
  const t: GachaTable = { infiniteShard: 87, finiteShard: 0, chips3: 0, chips5: 0, chips10: 0, nothing: 0 };
  assert.deepEqual(rollGacha(cfg({ table: t }), [bought(1)], [], TODAY, fixed(0)), { ok: false, reason: "off" });
});

// ---- 9. infinite redeem (V110, H6) ----

const grants = (name: string, n: number): LedgerEntry[] =>
  Array.from({ length: n }, () => ({ kind: "shard-grant", date: TODAY, type: "infinite", reward: name, reason: "roll", qty: 1 }) as LedgerEntry);

test("AC9: infinite redeem takes exactly shardCost shards, 0 chips, opens one purchase (V110,H6)", () => {
  const r = infinite("Anime binge", { price: 999, shardCost: 8 });
  const e = [chips(3), ...grants("Anime binge", 9)];
  const res = redeemInfinite(cfg(), e, [r], r, TODAY);
  assert.deepEqual(res, { ok: true, entry: { kind: "shard-spend", date: TODAY, type: "infinite", reward: "Anime binge", qty: 8 } });
  assert.equal(r.purchasedCount, 1);
  assert.deepEqual(r.openPurchaseDates, [TODAY]);
  if (!res.ok) throw new Error("unreachable");
  const after = [...e, res.entry];
  assert.equal(balance(after), 3, "no chips move");
  assert.equal(st(after, [r]).infiniteShards["Anime binge"], 1);
});

test("AC9: short shards → denied, reward untouched; shardCost is per reward (V110,H5)", () => {
  const r = infinite("Anime binge"); // price 30, no shardCost → costs 30
  assert.deepEqual(redeemInfinite(cfg(), grants("Anime binge", 29), [r], r, TODAY), { ok: false, reason: "short-shards" });
  assert.equal(r.purchasedCount, 0);
  const cheap = infinite("Walk", { shardCost: 2 });
  const res = redeemInfinite(cfg(), grants("Walk", 2), [cheap], cheap, TODAY);
  assert.ok(res.ok && res.entry.qty === 2);
  assert.deepEqual(redeemInfinite(cfg(), [], [reward("Book")], reward("Book"), TODAY), { ok: false, reason: "not-infinite" });
});

test("infinite shards of a removed reward stay in the ledger but are not reported (H8)", () => {
  const s = st(grants("Gone", 5), [infinite("A")]);
  assert.deepEqual(s.infiniteShards, { A: 0 });
});

// ---- 10. finite quote + redeem (V111, D3, H7) ----

test("AC10: finiteQuote — price 30/s 2 → c 0, overpay 10; price 45/s 1 → c 25; bounds (V111,D3)", () => {
  assert.deepEqual(finiteQuote(30, 2, 5), { c: 0, overpay: 10, ok: true });
  assert.deepEqual(finiteQuote(45, 1, 5), { c: 25, overpay: 0, ok: true });
  assert.equal(finiteQuote(45, 0, 0).ok, true, "s = 0 is a plain chip payment");
  assert.equal(finiteQuote(45, 3, 2).ok, false, "s > pool");
  assert.equal(finiteQuote(30, 3, 9).ok, false, "s > ceil(30/20) = 2");
  assert.equal(finiteQuote(30, -1, 9).ok, false);
});

test("AC10: finite redeem debits exactly c and s shards, opens a purchase (V111,H7)", () => {
  const r = reward("Book", { price: 45 });
  const fin: LedgerEntry = { kind: "shard-grant", date: TODAY, type: "finite", reason: "roll", qty: 1 };
  const e = [chips(30), fin, fin];
  const res = redeemFinite(cfg(), e, [r], r, 1, balance(e), TODAY);
  assert.deepEqual(res, {
    ok: true, c: 25, entry: { kind: "shard-spend", date: TODAY, type: "finite", reward: "Book", qty: 1, chips: -25 },
  });
  if (!res.ok) throw new Error("unreachable");
  const after = [...e, res.entry];
  assert.equal(balance(e) - balance(after), 25, "ledger debit = c");
  assert.equal(st(after).finiteShards, 1);
  assert.equal(r.purchasedCount, 1);
});

test("finite redeem: affordability uses c, not price; capacity and s guards (V111,H7)", () => {
  const fin: LedgerEntry = { kind: "shard-grant", date: TODAY, type: "finite", reason: "roll", qty: 1 };
  const r = reward("Book", { price: 45 });
  assert.ok(redeemFinite(cfg(), [fin, fin, fin], [r], r, 3, 0, TODAY).ok, "broke but covered by shards");
  const r2 = reward("Book", { price: 45 });
  assert.deepEqual(redeemFinite(cfg(), [fin], [r2], r2, 1, 24, TODAY), { ok: false, reason: "insufficient" });
  assert.deepEqual(redeemFinite(cfg(), [fin], [r2], r2, 2, 999, TODAY), { ok: false, reason: "bad-s" }, "s > pool");
  assert.equal(r2.purchasedCount, 0);
  const sold = reward("Sold", { purchasedCount: 1 });
  assert.deepEqual(redeemFinite(cfg(), [fin], [sold], sold, 1, 999, TODAY), { ok: false, reason: "no-capacity" });
  const inf = infinite("A");
  assert.deepEqual(redeemFinite(cfg(), [fin], [inf], inf, 1, 999, TODAY), { ok: false, reason: "not-finite" });
});

// ---- 11. gacha off (H3) ----

test("AC11: disabled → earn, reverse, buy, roll and redeem are all blocked (H3)", () => {
  const off = cfg({ enabled: false });
  const e = [chips(999), bought(5), earn("k"), ...grants("A", 8),
    { kind: "shard-grant", date: TODAY, type: "finite", reason: "roll", qty: 3 } as LedgerEntry];
  assert.equal(earnPull(off, [], credit("k2"), TODAY), null);
  assert.equal(reversePull(off, e, "k", TODAY), null);
  assert.deepEqual(buyPulls(off, 1, 999, TODAY), { ok: false, reason: "off" });
  assert.deepEqual(rollGacha(off, e, [], TODAY, fixed(0)), { ok: false, reason: "off" });
  const a = infinite("A"), b = reward("B");
  assert.deepEqual(redeemInfinite(off, e, [a], a, TODAY), { ok: false, reason: "off" });
  assert.deepEqual(redeemFinite(off, e, [b], b, 1, 999, TODAY), { ok: false, reason: "off" });
  assert.equal(a.purchasedCount + b.purchasedCount, 0);
});

// ---- 12. LiveSync duplicates (H9) ----

test("AC12: two duplicate pull-earn rows with the same key count once (H9)", () => {
  const e = [earn("k"), earn("k")];
  assert.equal(st(e).pulls, 1);
  assert.equal(st(e).pullsEarnedToday, 1);
  assert.equal(st(dedupeCredits(e)).pulls, 1);
  assert.equal(dedupeCredits(e).length, 1);
});

// ---- 13. reverse after spend (D2) ----

test("AC13: untick after the pull is spent → bank stays 0, never negative (D2)", () => {
  const e = [earn("k"), rolled(), unearn("k")];
  assert.equal(st(e).pulls, 0);
  assert.equal(st([...e, bought(1)]).pulls, 1, "no hidden debt eats the next pull");
  assert.equal(st([earn("k"), unearn("k")]).pulls, 0, "unspent pull is removed");
  assert.equal(st([earn("k"), unearn("k"), unearn("k"), bought(1)]).pulls, 1, "a duplicated reverse bites once");
});

// ---- settings (V114, H4) ----

test("migrateGacha drops v0.5 keys, keeps enabled + valid new keys, fills the rest (V114,H4)", () => {
  const legacy = {
    enabled: true, cost: 5, maxRollsPerDay: 5, jackpotPopupMs: 3000,
    outcomes: [{ type: "nothing", weight: 50 }],
  };
  assert.deepEqual(migrateGacha(legacy), { ...structuredClone(DEFAULT_GACHA), enabled: true });
  const custom = migrateGacha({ enabled: false, pityEvery: 30, bundlePrice: 1.5, table: { nothing: 5, chips3: -1 } });
  assert.equal(custom.pityEvery, 30);
  assert.equal(custom.bundlePrice, 45, "non-integer falls back to default");
  assert.equal(custom.table.nothing, 5);
  assert.equal(custom.table.chips3, 4, "negative weight falls back to default");
  assert.deepEqual(migrateGacha(undefined), DEFAULT_GACHA);
  assert.equal(tableSum(DEFAULT_GACHA.table), 100);
});

// ---- UI helpers (U2, U5) ----

test("finiteRange: preset never overpays, max is the V111 cap, both bound by the pool (U5)", () => {
  assert.deepEqual(finiteRange(30, 5), { preset: 1, max: 2 });
  assert.deepEqual(finiteRange(40, 5), { preset: 2, max: 2 });
  assert.deepEqual(finiteRange(181, 3), { preset: 3, max: 3 });
  assert.deepEqual(finiteRange(10, 5), { preset: 0, max: 1 });
  assert.deepEqual(finiteRange(30, 0), { preset: 0, max: 0 });
  assert.ok(finiteQuote(30, finiteRange(30, 5).max, 5).ok, "max is always a valid quote");
});

test("drawTier orders nothing < infinite < chips < chips10 < finite < pity (U2)", () => {
  const tiers = [
    drawTier({ outcome: "nothing" }), drawTier({ outcome: "infinite", reward: "x" }), drawTier({ outcome: "chips3" }),
    drawTier({ outcome: "chips5" }), drawTier({ outcome: "chips10" }), drawTier({ outcome: "finite" }),
    drawTier({ outcome: "finite", pity: true }),
  ];
  assert.deepEqual(tiers, [0, 1, 2, 2, 3, 4, 5]);
});
