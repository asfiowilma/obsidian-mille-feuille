import { Notice, Plugin, TFile, TAbstractFile, debounce, normalizePath } from "obsidian";
import {
  MilleFeuilleSettingTab,
  DEFAULT_SETTINGS,
  type MilleFeuilleSettings,
} from "./settings.js";
import { classifyLine, payout, type Rng } from "./economy.js";
import {
  balance as sumBalance,
  isCredited,
  frozenChips,
  habitCreditKey,
  migrateHabitKeys,
  dedupeCredits,
  duplicateCreditMonths,
  aggregate,
  missingClosedMonths,
  type LedgerEntry,
  type CreditEntry,
} from "./ledger.js";
import type { Reward } from "./rewards.js";
import { isSoldOut, purchase, claim as claimReward, slug } from "./rewards.js";
import {
  gachaState, earnPull, reversePull, buyPulls, rollGacha, redeemInfinite, redeemFinite, migrateGacha,
  type GachaState, type Draw, type BuyDenial, type RollDenial, type RedeemDenial,
} from "./gacha.js";
import { parseLine, habitKey, taskKeys, decideAction, inScanScope, type ScanScope } from "./scan.js";
import {
  parseThresholds, parseBands, pendingOf, pendingChips, matchChips, countBatches, taskBlock,
  reviewedUnknowns, processedAfter,
  scoreOf, type Match, type Session, type Threshold, type Band,
} from "./gaming.js";
import { CritStreak, AffordabilityTracker } from "./toasts.js";
import { renderMsg, renderClaim, critStreakCopy } from "./messages.js";
import { VaultStore } from "./store.js";
import { deviceId } from "./device.js";
import { MILLE_VIEW, MilleFeuilleView } from "./view.js";

const today = (): string => new Date().toISOString().slice(0, 10);
const notify = (msg: string): void => {
  new Notice(msg);
};

export default class MilleFeuillePlugin extends Plugin {
  declare settings: MilleFeuilleSettings;
  store!: VaultStore;
  entries: LedgerEntry[] = [];
  /** Months holding a duplicate credit row, measured at load before the dedupe. §V93 */
  private dupMonths: string[] = [];
  rewards: Reward[] = [];
  sessions: { session: Session; unreadable: number }[] = []; // §V79 newest-first, all ages
  batchCounts: Record<string, number> = {}; // §V63 batches already written, per session id
  private streak = new CritStreak();
  private afford = new AffordabilityTracker();
  private rng: Rng = Math.random;
  private busy = false; // reentrancy lock for money paths (buy/claim) — double-click guard
  private writing = 0; // in-flight ledger writes — a reload mid-write would drop unflushed entries

  async onload(): Promise<void> {
    await this.loadSettings();
    this.store = new VaultStore(this.app, () => this.settings.baseFolder, () => deviceId(this.app, this.deviceLabel()));
    this.addSettingTab(new MilleFeuilleSettingTab(this.app, this));

    this.registerView(MILLE_VIEW, (leaf) => new MilleFeuilleView(leaf, this));
    this.addRibbonIcon("cookie", "Open mille-feuille", () => this.activateView());
    this.addCommand({ id: "open-mille-feuille", name: "Open panel", callback: () => this.activateView() });
    this.addCommand({ id: "roll-monthly", name: "Roll monthly review", callback: () => this.rollMonthly() });
    this.addCommand({ id: "rescan-vault", name: "Rescan vault for completed tasks", callback: () => this.rescanAll() });
    this.addCommand({ id: "recompute-wallet", name: "Recompute wallet from ledger", callback: () => this.recomputeWallet() });
    // §V58: registered always, but each one does nothing while the subsystem is off.
    this.addCommand({ id: "gaming-log-match", name: "Log a match", callback: () => this.openMatchScreen() });
    this.addCommand({ id: "gaming-process", name: "Process gaming session", callback: () => this.processAllSessions() });
    this.addCommand({ id: "gaming-review", name: "Review session stats", callback: () => this.reviewSession() });

    this.app.workspace.onLayoutReady(async () => {
      await this.store.ensureLayout();
      await this.reload();
      await this.reloadSessions();
      await this.autoRollMonths(); // §V33 backfill missing closed-month aggregates, silent
      this.afford.seed(this.rewards, this.balance());
      // Scan on file change; §V1 credits on transition to done, ledger-driven idempotency.
      this.registerEvent(this.app.vault.on("modify", (f) => this.onFileChanged(f)));
    });
  }

  onunload(): void {}

  balance(): number {
    return sumBalance(this.entries);
  }

  // ---- gaming (§V58-§V83) ----
  // The curve is parsed on demand: the text is the source of truth, so a retune re-scores every
  // pending match at the next read. §V59
  thresholds(): Threshold[] {
    return parseThresholds(this.settings.gaming.thresholds);
  }
  bands(): Band[] {
    return parseBands(this.settings.gaming.bands);
  }

  /**
   * §V30,§V65,§V84 — one scope for every scan path. The gaming folder can never be scanned; the
   * gaming task file always can, because it is what carries a batch payload to the scan.
   */
  private scope(): ScanScope {
    const g = this.settings.gaming;
    return {
      include: this.settings.scanInclude,
      exclude: this.settings.scanExclude,
      base: this.settings.baseFolder,
      gaming: g.folder,
      task: g.enabled ? normalizePath(g.taskFile) : undefined,
    };
  }

  async reloadSessions(): Promise<void> {
    const g = this.settings.gaming;
    if (!g.enabled) { this.sessions = []; this.batchCounts = {}; return; } // §V58
    this.sessions = await this.store.readSessions(g.folder);
    const taskFile = await this.store.readTaskFile(g.taskFile);
    this.batchCounts = {};
    for (const { session } of this.sessions) this.batchCounts[session.id] = countBatches(taskFile, session.id);
    this.refreshViews();
  }

  sessionOf(id: string): Session | null {
    return this.sessions.find((s) => s.session.id === id)?.session ?? null;
  }

  today(): string {
    return today();
  }

  /** §V72: append the row, leave `processed` alone. */
  async logMatch(m: Match, focus?: string): Promise<void> {
    const g = this.settings.gaming;
    if (!g.enabled) return; // §V58
    await this.store.logMatch(g.folder, today(), m, focus);
    await this.reloadSessions();
  }

  /** §V100: save one draft row in place, raise `reviewed`. Returns false when the row is gone. */
  async saveDraftRow(id: string, index: number, m: Match, reviewed: number, focus?: string): Promise<boolean> {
    const g = this.settings.gaming;
    if (!g.enabled) return false; // §V58
    const ok = await this.store.saveDraftRow(g.folder, id, index, m, reviewed, focus);
    await this.reloadSessions();
    return ok;
  }

  /** §V76: answer the focus prompt once for a session (an empty answer still counts). */
  async setFocus(id: string, focus: string): Promise<void> {
    const g = this.settings.gaming;
    if (!g.enabled) return;
    await this.store.writeFocus(g.folder, id, focus);
    await this.reloadSessions();
  }

  /**
   * §V63: pay every match no batch covers yet. Writes ONE task, never a ledger entry — the scan
   * credits it when the task is ticked, which is what keeps §V3 true. Returns the chips of the
   * batch, or null when there was nothing pending (§V68).
   */
  async processSession(id: string): Promise<number | null> {
    const g = this.settings.gaming;
    if (!g.enabled) return null; // §V58
    const s = this.sessionOf(id);
    if (!s) return null;
    if (reviewedUnknowns(s) > 0) { notify(`Session ${id}: fill the ? first, then process`); return null; } // §V97
    const pending = pendingOf(s);
    if (pending.length === 0) return null; // §V68 nothing pending → no task
    const ts = this.thresholds(), bs = this.bands();
    const chips = pending.reduce((a, m) => a + matchChips(m, ts, bs), 0);
    const taskFile = await this.store.readTaskFile(g.taskFile);
    const ordinal = countBatches(taskFile, id) + 1; // §V63 ordinal from the task file, not stored
    await this.store.appendTask(g.taskFile, taskBlock(id, ordinal, pending, ts, bs, g.taskTag));
    await this.store.setProcessed(g.folder, id, processedAfter(s)); // §V63 step 3, §V96 never past a draft row
    await this.reloadSessions();
    notify(`Session ${id}: ${pending.length} match${pending.length === 1 ? "" : "es"} batched, +${chips}🪙 waiting on the task`);
    return chips;
  }

  /** §V82: sweep every session that has pending matches, oldest-first, one task each. */
  async processAllSessions(): Promise<void> {
    if (!this.settings.gaming.enabled) return; // §V58
    const ids = this.sessions
      .filter(({ session }) => pendingOf(session).length > 0 && reviewedUnknowns(session) === 0) // §V97
      .map(({ session }) => session.id)
      .sort(); // oldest-first
    if (!ids.length) { notify("Nothing to process, every session is clear"); return; }
    let batches = 0;
    for (const id of ids) if ((await this.processSession(id)) !== null) batches++;
    notify(`Processed ${batches} session${batches === 1 ? "" : "s"}`);
  }

  /** §I.cmd — today's session at a glance. */
  private reviewSession(): void {
    if (!this.settings.gaming.enabled) return; // §V58
    const s = this.sessionOf(today());
    if (!s || s.matches.length === 0) { notify("No matches logged today"); return; }
    const ts = this.thresholds(), bs = this.bands();
    const scores = s.matches.map((m) => scoreOf(m, ts).score);
    const best = Math.max(...scores);
    const avg = Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10;
    const pending = pendingChips(s, ts, bs);
    notify(`Session ${s.id}: ${s.matches.length} matches, best ${best}, avg ${avg}, ${pending}🪙 pending`);
  }

  async openMatchScreen(): Promise<void> {
    if (!this.settings.gaming.enabled) return; // §V58
    await this.activateView();
    for (const leaf of this.app.workspace.getLeavesOfType(MILLE_VIEW)) {
      const v = leaf.view;
      if (v instanceof MilleFeuilleView) v.openMatch();
    }
  }

  async reload(): Promise<void> {
    // §V90 dedupe AFTER the key migration: migrating a legacy untiered key can itself produce a
    // collision with an already-tiered row, and that duplicate must collapse too.
    const raw = migrateHabitKeys(await this.store.readLedger());
    this.dupMonths = duplicateCreditMonths(raw); // §V93 measured before the collapse hides them
    this.entries = dedupeCredits(raw);
    this.rewards = await this.store.readRewards();
    this.refreshViews();
  }

  /** Write a run's buffered entries. On failure, drop them from memory so the balance never
   *  claims chips the ledger doesn't hold. Returns true if the write landed. */
  private async flush(sink: LedgerEntry[]): Promise<boolean> {
    if (sink.length === 0) return false;
    this.writing++;
    try {
      await this.store.appendLedgerMany(sink);
      return true;
    } catch (err) {
      this.entries = this.entries.filter((e) => !sink.includes(e));
      notify(`Ledger write failed, nothing recorded: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      this.writing--;
    }
  }

  private refreshViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(MILLE_VIEW)) {
      const v = leaf.view;
      if (v instanceof MilleFeuilleView) v.render();
    }
  }

  async activateView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(MILLE_VIEW)[0];
    if (!leaf) {
      leaf = workspace.getRightLeaf(false)!;
      await leaf.setViewState({ type: MILLE_VIEW, active: true });
    }
    workspace.revealLeaf(leaf);
  }

  // ---- scanning ----
  /**
   * §V85: a ledger file changing under us means our in-memory snapshot is stale. Under LiveSync
   * this is the normal case, not an edge case — replication starts *after* the plugin loads, so
   * `this.entries` is a pre-sync ledger unless something re-reads it. Scanning against a stale
   * snapshot makes `isCredited` false for credits that are already banked, and every synced task
   * file gets paid a second time. Debounced: a sync pulls the month files in a burst, and each
   * reload re-reads the whole folder.
   */
  private reloadLedgerSoon = debounce(() => {
    // A reload replaces `this.entries` from disk. Entries pushed but not yet written would vanish
    // from memory, look uncredited to the next scan, and get paid twice — the bug this fixes.
    if (this.writing > 0 || this.busy) { this.reloadLedgerSoon(); return; }
    void this.reload().then(() => this.afterSync());
  }, 1500, true);

  private async afterSync(): Promise<void> {
    await this.store.writeWalletCache(this.balance()); // §V85 wallet cache follows the merged ledger
    this.refreshViews();
  }

  private ledgerFolder(): string {
    return normalizePath(`${this.settings.baseFolder}/ledger`) + "/";
  }

  private async onFileChanged(f: TAbstractFile): Promise<void> {
    if (!(f instanceof TFile) || f.extension !== "md") return;
    // §V85 before the scope check: the ledger folder lives inside the base folder, which
    // `inScanScope` excludes, so this would never be reached below.
    if (f.path.startsWith(this.ledgerFolder())) { this.reloadLedgerSoon(); return; }
    if (!inScanScope(f.path, this.scope())) return; // §V30,§V65 scope + own-data + gaming guard
    const content = await this.app.vault.read(f);
    const sink: LedgerEntry[] = [];
    // §V86: Obsidian fires `modify` identically for a keystroke and for a LiveSync replication
    // write - there is no flag to tell them apart. You edit the file you are looking at; sync
    // writes files you are not. Gates reversals only (see reconcileLine).
    const userEdited = this.app.workspace.getActiveFile()?.path === f.path;
    for (const raw of content.split("\n")) this.reconcileLine(f.path, raw, sink, false, userEdited);
    if (await this.flush(sink)) await this.afterCredit();
  }

  /** Parse one line, decide credit/reverse vs the ledger, apply. Returns true if it moved chips.
   *  New entries go into `sink` for the caller to write in one batch — see appendLedgerMany.
   *  quiet (§V32 rescan): suppress per-line toasts + crit-streak so backfill stays silent.
   *  allowReverse (§V86): credit and reverse have asymmetric blast radius. A wrong credit inflates
   *  the wallet and is correctable; a wrong reversal destroys a real completion and the chips it
   *  paid. So the destructive direction demands evidence of a human edit, while credits stay
   *  ungated - ticking a box from a Tasks/Dataview query view writes a non-active source file and
   *  must still pay. A missed reversal is recoverable by the rescan command (§V32), which passes
   *  true because the user asked for it explicitly. */
  private reconcileLine(path: string, raw: string, sink: LedgerEntry[], quiet = false, allowReverse = true): boolean {
    const p = parseLine(raw);
    if (!p) return false;
    const hk = habitKey(p.text, today());
    // Candidate keys, canonical first: a line can already be credited under an older key shape.
    const cand = hk ? [habitCreditKey(hk.id, hk.tier, hk.doneDate)] : taskKeys(path, p.text);
    const creditedKey = cand.find((k) => isCredited(this.entries, k)) ?? null;
    const action = decideAction(p, creditedKey !== null);
    if (action === "none") return false;

    if (action === "credit") {
      const cls = classifyLine(p.text, this.settings.economy);
      // §V13/§V14: reuse frozen amount if this key was ever credited (no crit re-roll).
      const prior = cand.map((k) => frozenChips(this.entries, k)).find((f) => f) ?? null;
      const pay = prior
        ? { base: prior.base, crit: prior.crit, chips: prior.chips }
        : payout(cls.base, this.settings.economy, this.rng);
      const firstEver = !this.entries.some((e) => e.kind === "credit");
      const entry: CreditEntry = {
        kind: "credit", date: today(), source: cls.source, key: cand[0],
        base: pay.base, crit: pay.crit, chips: pay.chips, tier: cls.tier,
      };
      this.entries.push(entry);
      sink.push(entry);
      const earn = earnPull(this.settings.gacha, this.entries, entry, today()); // §V102
      if (earn) { this.entries.push(earn); sink.push(earn); }
      if (!quiet) {
        const m = this.settings.messages;
        const critText = pay.crit ? renderMsg(m, "critSuffix", {}) : "";
        if (firstEver) notify(renderMsg(m, "firstChip", {}));
        notify(cls.source === "milestone"
          ? renderMsg(m, "milestone", { chips: pay.chips, crit: critText, tier: cls.tier ?? "" })
          : renderMsg(m, "mint", { chips: pay.chips, crit: critText }));
        const streak = this.streak.onCredit(!!pay.crit);
        if (streak !== null) notify(critStreakCopy(m, streak));
      }
      return true;
    }

    // reverse
    if (!allowReverse) return false; // §V86 destructive; needs a human edit behind it
    const frozen = creditedKey ? frozenChips(this.entries, creditedKey) : null;
    if (!frozen || !creditedKey) return false;
    const rev: LedgerEntry = { kind: "reversal", date: today(), reversalOf: creditedKey, chips: -frozen.chips };
    this.entries.push(rev);
    sink.push(rev);
    const unpull = reversePull(this.settings.gacha, this.entries, creditedKey, today()); // §V103,D2
    if (unpull) { this.entries.push(unpull); sink.push(unpull); }
    if (!quiet) {
      notify(renderMsg(this.settings.messages, "refund", { chips: frozen.chips }));
      this.streak.onCredit(false); // uncheck breaks streak
    }
    return true;
  }

  private async afterCredit(): Promise<void> {
    await this.store.writeWalletCache(this.balance());
    const m = this.settings.messages;
    for (const r of this.afford.check(this.rewards, this.balance())) {
      notify(renderMsg(m, "afford", { name: r.name, price: r.price }));
    }
    this.refreshViews();
  }

  // ---- shop ops (anti-loop: never credit chips) §V3 ----
  async buy(r: Reward): Promise<void> {
    if (this.busy) return; // double-click guard
    this.busy = true;
    try {
      const m = this.settings.messages;
      const res = purchase(r, this.balance(), today());
      if (!res.ok) {
        if (res.reason === "no-capacity") notify(renderMsg(m, "soldOut", { name: r.name }));
        return;
      }
      const spend: LedgerEntry = { kind: "spend", date: today(), reward: r.name, price: r.price, chips: -r.price };
      this.entries.push(spend);
      await this.store.appendLedger(spend);
      await this.store.writeReward(r);
      await this.store.writeWalletCache(this.balance());
      notify(renderMsg(m, "purchase", { name: r.name, price: r.price }));
      this.afford.check(this.rewards, this.balance()); // update baseline after spend
      this.refreshViews();
    } finally {
      this.busy = false;
    }
  }

  async claim(r: Reward): Promise<void> {
    if (this.busy) return; // double-click guard
    this.busy = true;
    try {
      if (!claimReward(r)) return;
      const c: LedgerEntry = { kind: "claim", date: today(), reward: r.name };
      this.entries.push(c);
      await this.store.appendLedger(c);
      await this.store.writeReward(r);
      const m = this.settings.messages;
      notify(isSoldOut(r) ? renderMsg(m, "fullyClaimed", { name: r.name }) : renderClaim(m, { name: r.name }, this.rng));
      this.refreshViews();
    } finally {
      this.busy = false;
    }
  }

  // ---- shard gacha v2 (§V102-§V114). Chips move only on roll/pull-buy/shard-spend rows, never
  // a credit (§V115). Every op is a no-op while `gacha.enabled` is false (§H3). ----

  /** §V112 derived from the ledger on every call. */
  gachaState(): GachaState {
    return gachaState(this.entries, this.rewards, this.settings.gacha, today());
  }

  /** §V105 `qty` must be 1 or `bundleSize`. */
  async buyPulls(qty: number): Promise<{ ok: true } | { ok: false; reason: BuyDenial | "busy" | "write-failed" }> {
    return this.gachaTxn(async () => {
      const res = buyPulls(this.settings.gacha, qty, this.balance(), today());
      if (!res.ok) return res;
      return (await this.writeGacha([res.entry])) ? { ok: true as const } : { ok: false as const, reason: "write-failed" as const };
    });
  }

  /** §V106-§V108 spend one pull, write the roll (+ shard grant), return the draw. */
  async roll(): Promise<{ ok: true; draw: Draw } | { ok: false; reason: RollDenial | "busy" | "write-failed" }> {
    return this.gachaTxn(async () => {
      const res = rollGacha(this.settings.gacha, this.entries, this.rewards, today(), this.rng);
      if (!res.ok) return res;
      return (await this.writeGacha(res.rows)) ? { ok: true as const, draw: res.draw } : { ok: false as const, reason: "write-failed" as const };
    });
  }

  /** §V110,H6 shards only; the reward gets an open purchase. */
  async redeemInfinite(r: Reward): Promise<{ ok: true } | { ok: false; reason: RedeemDenial | "busy" | "write-failed" }> {
    return this.gachaTxn(async () => {
      const res = redeemInfinite(this.settings.gacha, this.entries, this.rewards, r, today());
      if (!res.ok) return res;
      if (!(await this.writeGacha([res.entry]))) return this.undoRedeem();
      await this.store.writeReward(r);
      notify(renderMsg(this.settings.messages, "redeem", { name: r.name, shards: res.entry.qty }));
      return { ok: true as const };
    });
  }

  /** §V111,H7 `s` finite shards + `c` chips; the reward gets an open purchase. */
  async redeemFinite(r: Reward, s: number): Promise<{ ok: true; c: number } | { ok: false; reason: RedeemDenial | "busy" | "write-failed" }> {
    return this.gachaTxn(async () => {
      const res = redeemFinite(this.settings.gacha, this.entries, this.rewards, r, s, this.balance(), today());
      if (!res.ok) return res;
      if (!(await this.writeGacha([res.entry]))) return this.undoRedeem();
      await this.store.writeReward(r);
      notify(renderMsg(this.settings.messages, "redeem", { name: r.name, shards: s }) + (res.c ? ` + ${res.c}🪙` : ""));
      return { ok: true as const, c: res.c };
    });
  }

  /** The redeem already opened a purchase on the in-memory reward; re-read so it matches disk. */
  private async undoRedeem(): Promise<{ ok: false; reason: "write-failed" }> {
    this.rewards = await this.store.readRewards();
    this.refreshViews();
    return { ok: false, reason: "write-failed" };
  }

  /** Money-path lock shared by every gacha op — same double-click guard as `buy`. */
  private async gachaTxn<T>(fn: () => Promise<T>): Promise<T | { ok: false; reason: "busy" }> {
    if (this.busy) return { ok: false, reason: "busy" };
    this.busy = true;
    try {
      return await fn();
    } finally {
      this.busy = false;
    }
  }

  /** Push + write one op's rows together; `flush` rolls them back from memory on failure. */
  private async writeGacha(rows: LedgerEntry[]): Promise<boolean> {
    this.entries.push(...rows);
    if (!(await this.flush(rows))) return false;
    await this.store.writeWalletCache(this.balance());
    this.afford.check(this.rewards, this.balance()); // chips moved; keep the affordability baseline current
    this.refreshViews();
    return true;
  }

  async addReward(r: Reward): Promise<void> {
    await this.store.writeReward(r);
    this.rewards.push(r);
    this.afford.check(this.rewards, this.balance());
    notify(renderMsg(this.settings.messages, "added", { name: r.name, price: r.price }));
    this.refreshViews();
  }

  /** Edit an existing reward in place. If the name (slug) changed, drop the old file. */
  async updateReward(oldName: string, r: Reward): Promise<void> {
    if (slug(oldName) !== slug(r.name)) await this.store.deleteReward(oldName);
    await this.store.writeReward(r);
    const i = this.rewards.findIndex((x) => x.name === oldName);
    if (i >= 0) this.rewards[i] = r; else this.rewards.push(r);
    this.afford.check(this.rewards, this.balance());
    this.refreshViews();
  }

  async removeReward(r: Reward): Promise<void> {
    await this.store.deleteReward(r.name);
    this.rewards = this.rewards.filter((x) => x.name !== r.name);
    notify(renderMsg(this.settings.messages, "deleted", { name: r.name }));
    this.refreshViews();
  }

  /** §V32: walk every in-scope md file through reconcileLine (quiet). Idempotent backfill. */
  async rescanAll(): Promise<void> {
    const before = this.balance();
    const scope = this.scope();
    let moved = 0;
    const sink: LedgerEntry[] = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (!inScanScope(f.path, scope)) continue;
      const content = await this.app.vault.read(f);
      for (const raw of content.split("\n")) {
        if (this.reconcileLine(f.path, raw, sink, true)) moved++;
      }
    }
    if (!(await this.flush(sink)) && sink.length) return; // write failed, entries rolled back
    if (moved) {
      await this.store.writeWalletCache(this.balance());
      this.afford.seed(this.rewards, this.balance()); // reseed baseline silently, no afford spam
      this.refreshViews();
    }
    const gained = this.balance() - before;
    notify(`Rescan done: ${moved} task${moved === 1 ? "" : "s"} reconciled, ${gained >= 0 ? "+" : ""}${gained}🪙`);
  }

  /** §V33: on load, roll any closed month that has credits but no aggregate yet. Silent. */
  private async autoRollMonths(): Promise<void> {
    const month = today().slice(0, 7);
    const have = (await this.store.readAggregates()).map((a) => a.month);
    for (const m of missingClosedMonths(this.entries, have, month)) {
      await this.store.writeAggregate(aggregate(this.entries, m));
    }
    await this.rerollStaleMonths(month);
    // §V93 prune only the months that actually hold a duplicate, so a clean vault reads nothing
    // extra on load. `dupMonths` is measured in `reload()`, before the dedupe collapses them.
    for (const m of this.dupMonths) await this.store.pruneMonth(m, month);
  }

  /**
   * §V91: a month rolled before §V90 baked the cross-device duplicates into its stored row -
   * inflated `chipsBySource`, inflated `critCount` - and `missingClosedMonths` skips any month
   * that already has a row, so it would never be revisited. An aggregate is a pure function of
   * the ledger and no path ever deletes closed-month rows, so recomputing is always safe.
   * Compared against this device's OWN rows, not the union: a device settles its own file in one
   * pass instead of rewriting on every load because the other device's copy is still stale.
   */
  private async rerollStaleMonths(currentMonth: string): Promise<void> {
    for (const stored of await this.store.readOwnAggregates()) {
      if (stored.month >= currentMonth) continue; // open month is still moving
      const fresh = aggregate(this.entries, stored.month);
      if (JSON.stringify(fresh) !== JSON.stringify(stored)) await this.store.writeAggregate(fresh);
    }
  }

  /**
   * Re-read the ledger and rewrite `wallet.md` from it. The wallet is a write-only display cache
   * (§V87, nothing in `src/` reads it back), so it can only ever look wrong, never *be* wrong -
   * most likely after a LiveSync conflict kept the other device's revision. A rescan (§V32) and a
   * plugin reload both already fix it; this is the one that does not walk the vault to do it.
   */
  async recomputeWallet(): Promise<void> {
    await this.reload();
    await this.store.writeWalletCache(this.balance());
    notify(`Wallet recomputed from ledger: ${this.balance()}🪙`);
  }

  async rollMonthly(): Promise<void> {
    const month = today().slice(0, 7);
    const agg = aggregate(this.entries, month);
    await this.store.writeAggregate(agg);
    const earned = Object.values(agg.chipsBySource).reduce((a, b) => a + b, 0);
    notify(renderMsg(this.settings.messages, "monthly", { chips: earned }));
  }

  // ---- settings ----
  /**
   * §V87 the device label lives in localStorage, NOT settings. `data.json` is replicated when
   * LiveSync hidden-file sync is on, so a label kept there would sync and both devices would
   * share one ledger lane again - the exact bug the split exists to prevent.
   */
  deviceLabel(): string {
    const v = this.app.loadLocalStorage("mille-feuille:device-label");
    return typeof v === "string" ? v : "";
  }
  setDeviceLabel(v: string): void {
    this.app.saveLocalStorage("mille-feuille:device-label", v.trim() || null);
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.settings.gacha = migrateGacha(this.settings.gacha); // §V114,H4 drop v0.5 keys, fill new ones
    this.settings.messages = { ...DEFAULT_SETTINGS.messages, ...this.settings.messages }; // a saved set predates newer keys (`redeem`)
  }
  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.refreshViews();
  }
}
