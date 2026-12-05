import { test } from "node:test";
import assert from "node:assert/strict";
import { tableBlock, parseLedgerBlock, parseLedgerBlockStrict, unionLedger } from "../src/table.js";
import { jsonBlock } from "../src/jsonblock.js";

const rows = [
  { kind: "credit", date: "2026-08-18", source: "task", key: "task:Daily.md:write spec", base: 5, crit: 2, chips: 10, tier: null },
  { kind: "credit", date: "2026-08-18", source: "habit", key: "mochi·ult·2026-08-18", base: 8, crit: null, chips: 8, tier: "ult" },
  { kind: "reversal", date: "2026-08-18", reversalOf: "task:Daily.md:write spec", chips: -10 },
  { kind: "spend", date: "2026-08-18", reward: "boba", price: 20, chips: -20 },
  { kind: "spend", date: "2026-08-18", subtype: "gacha", outcome: "rebate_small", value: 3, chips: -2 },
  { kind: "spend", date: "2026-08-18", reward: "boba", price: 0, subtype: "gacha", outcome: "free_reward" },
  { kind: "claim", date: "2026-08-18", reward: "boba" },
  // §V102-§V111 shard gacha rows
  { kind: "pull-earn", date: "2026-08-18", key: "task:Daily.md:write spec" },
  { kind: "pull-reverse", date: "2026-08-18", reversalOf: "task:Daily.md:write spec" },
  { kind: "pull-buy", date: "2026-08-18", qty: 10, chips: -45 },
  { kind: "roll", date: "2026-08-18", outcome: "chips5", chips: 5 },
  { kind: "roll", date: "2026-08-18", outcome: "infinite", reward: "Anime binge" },
  { kind: "roll", date: "2026-08-18", outcome: "finite", pity: true },
  { kind: "shard-grant", date: "2026-08-18", type: "infinite", reward: "Anime binge", reason: "roll", qty: 1 },
  { kind: "shard-grant", date: "2026-08-18", type: "finite", reason: "pity", qty: 1 },
  { kind: "shard-spend", date: "2026-08-18", type: "infinite", reward: "Anime binge", qty: 8 },
  { kind: "shard-spend", date: "2026-08-18", type: "finite", reward: "boba", qty: 1, chips: 0 },
];

test("table round-trips every entry kind, absent fields staying absent", () => {
  assert.deepEqual(parseLedgerBlock(tableBlock("ledger 2026-08", rows)), rows);
});

test("a legacy JSON month file still parses (no migration step)", () => {
  assert.deepEqual(parseLedgerBlock(jsonBlock("ledger 2026-08", rows)), rows);
  assert.deepEqual(parseLedgerBlockStrict(jsonBlock("ledger 2026-08", rows), "x.md"), rows);
});

test("appending one entry adds exactly one line", () => {
  const before = tableBlock("ledger 2026-08", rows).split("\n").length;
  const after = tableBlock("ledger 2026-08", [...rows, rows[6]]).split("\n").length;
  assert.equal(after - before, 1);
});

test("a pipe in a task key survives the round trip", () => {
  const piped = [{ kind: "credit", date: "2026-08-18", source: "task", key: "task:a.md:ship a | b", base: 1, crit: null, chips: 1, tier: null }];
  const block = tableBlock("ledger 2026-08", piped);
  assert.deepEqual(parseLedgerBlock(block), piped);
});

test("strict parse refuses to treat an unreadable file as empty (would wipe purchases)", () => {
  assert.deepEqual(parseLedgerBlockStrict(null, "x.md"), []); // absent file is genuinely empty
  assert.deepEqual(parseLedgerBlockStrict("  \n", "x.md"), []);
  assert.throws(() => parseLedgerBlockStrict("> ledger\n\nnotes I typed here\n", "x.md"), /no ledger table/);
});

test("an empty but well-formed table is empty, not unreadable", () => {
  assert.deepEqual(parseLedgerBlockStrict(tableBlock("ledger 2026-08", []), "x.md"), []);
});

test("unionLedger order is independent of file order (V89)", () => {
  const credit = (date: string, key: string) =>
    ({ date, kind: "credit", key, source: "task", tier: null, base: 5, crit: null, chips: 5 });
  const file = (path: string, rows: ReturnType<typeof credit>[]) =>
    ({ path, content: tableBlock("ledger 2026-09", rows) });

  const files = [
    file("mf/ledger/2026-09.hydra.md", [credit("2026-09-01", "h"), credit("2026-09-03", "h3")]),
    file("mf/ledger/2026-09.md", [credit("2026-09-01", "legacy")]),
    file("mf/ledger/2026-09.strayfe.md", [credit("2026-09-01", "s"), credit("2026-09-02", "s2")]),
  ];
  const keys = (fs: typeof files) => unionLedger<{ date: string; key: string }>(fs).map((e) => e.key);

  // same-date ties break on path, codepoint order ("...09.hydra.md" < "...09.md" at 'h' vs 'm')
  assert.deepEqual(keys(files), ["h", "legacy", "s", "s2", "h3"]);
  assert.deepEqual(keys([...files].reverse()), keys(files), "same set, any input order, same array");
  assert.deepEqual(keys([files[1], files[0], files[2]]), keys(files));
});
