import { ItemView, WorkspaceLeaf, Modal, App, Menu, setTooltip } from "obsidian";
import type MilleFeuillePlugin from "./main.js";
import type { Reward } from "./rewards.js";
import {
  openCount, remaining, canBuy, isStale, oldestOpenAgeDays, slug,
  hasCapacity, isSingleEmoji, shardCostOf,
} from "./rewards.js";
import { aggregate } from "./ledger.js";
import type { SpendEntry, ClaimEntry, PullBuyEntry, RollEntry, ShardSpendEntry, LedgerEntry } from "./ledger.js";
import { infiniteRewards, finiteQuote, finiteRange, drawTier, type Draw, type GachaState } from "./gacha.js";
import {
  CAPS, scoreOf, chipsOf, bandCap, matchChips, pendingOf, pendingChips, reviewedUnknowns, bossOf,
  type Match, type Session, type Threshold, type Band, type RayState,
} from "./gaming.js";

export const MILLE_VIEW = "mille-feuille-view";

const today = (): string => new Date().toISOString().slice(0, 10);
const fmt = (n: number): string => (n === Infinity ? "∞" : n.toLocaleString());
const countsLine = (r: Reward): string =>
  `${r.purchasedCount} bought · ${r.claimedCount} claimed · ${fmt(remaining(r))} left`;

type Screen = "home" | "add" | "match";

interface FormState {
  name: string;
  price: string;
  servingsMode: "one" | "n" | "inf";
  n: string;
  isPurchasable: boolean;
  url: string;
  thumb: string;
  desc: string;
  emoji: string;
}
const blankForm = (): FormState => ({ name: "", price: "", servingsMode: "one", n: "2", isPurchasable: false, url: "", thumb: "", desc: "", emoji: "" });
const formFrom = (r: Reward): FormState => ({
  name: r.name,
  price: String(r.price),
  servingsMode: r.servings === -1 ? "inf" : r.servings === 1 ? "one" : "n",
  n: r.servings > 1 ? String(r.servings) : "2",
  isPurchasable: !!r.isPurchasable,
  url: r.purchaseUrl ?? "",
  thumb: r.thumbnail ?? "",
  desc: r.desc ?? "",
  emoji: r.emoji ?? "",
});

type ShopSort = "name" | "price-low" | "price-high";

type LogEntry = SpendEntry | ClaimEntry | PullBuyEntry | RollEntry | ShardSpendEntry;
const LOG_KINDS = new Set<LedgerEntry["kind"]>(["spend", "claim", "pull-buy", "roll", "shard-spend"]);

/** One revealed roll: what the stage, the roll log and the summary show for a draw. §U2 */
interface RevealCell {
  d: Draw;
  tier: number;
  emoji: string;
  short: string;
  line: string;
  chips: number;
  shards: number; // finite shards granted
}
interface ShardRef { card: HTMLElement; fill: HTMLElement; lab: HTMLElement; btn: HTMLButtonElement; cost: number }
/** The live gacha nodes a reveal updates in place while `render()` is held off. */
interface GachaEls {
  stage: HTMLElement; cells: HTMLElement; result: HTMLElement; bank: HTMLElement; chips: HTMLElement; pool: HTMLElement;
  log: () => void; shards: Map<string, ShardRef>;
}
const paintShard = (ref: ShardRef, have: number): void => {
  ref.card.toggleClass("full", have >= ref.cost);
  ref.fill.style.width = Math.min(100, (have / ref.cost) * 100) + "%";
  ref.lab.setText(`${have} / ${ref.cost} shards`);
  ref.btn.toggle(have >= ref.cost);
};
/** One roll: its line. Ten: counts per kind, e.g. `1×🧩 · 7 shards · +3🪙 · 1 nothing`. */
const rollSummary = (list: RevealCell[]): string => {
  if (list.length === 1) return `🎲 → ${list[0].line}`;
  const count = (o: Draw["outcome"]) => list.filter((c) => c.d.outcome === o).length;
  const fi = count("finite"), sh = count("infinite"), no = count("nothing");
  const ch = list.reduce((a, c) => a + c.chips, 0);
  return [fi && `${fi}×🧩`, sh && `${sh} shard${sh > 1 ? "s" : ""}`, ch && `+${ch}🪙`, no && `${no} nothing`].filter(Boolean).join(" · ");
};
const hhmm = (): string => new Date().toTimeString().slice(0, 5);
const reducedMotion = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
// Reveal timing from the approved sketch: single ~540ms (nothing) … ~960ms (pity). §U3
const DROP = 240, SHAKE = [60, 110, 200, 280, 360, 440];
const T1 = { open: 200, settle: 80 };
const T10 = { lead: 560, open: 220, stagger: 110, hold: 320, settle: 200 };

// §V62 log-screen state. Raw stats only — the score and the chips are derived on every paint.
// §V95 `ray` / `focus` null and `farmUnk` mean the watcher left a `?`; `auto` holds the fields it
// filled that she has not touched, so the mark goes away on the first edit (§V98).
interface MatchForm {
  mon: string;
  deaths: number;
  farm: number | null;
  damage: number; // thousands
  points: number; // the in-game score on the end card
  ray: RayState | null;
  focus: boolean | null;
  farmUnk: boolean;
  rayCheck: boolean;
  auto: Set<string>;
}
const blankMatch = (): MatchForm => ({
  mon: "", deaths: 0, farm: null, damage: 0, points: 0, ray: "none", focus: false,
  farmUnk: false, rayCheck: false, auto: new Set(),
});

/** A saved row → form. `fresh` = a draft row she has not confirmed yet, so its known values are auto. */
const formOf = (m: Match, fresh: boolean): MatchForm => {
  const st = m.state ?? {};
  const auto = new Set<string>();
  if (fresh) {
    for (const k of ["mon", "points", "deaths", "damage"]) auto.add(k);
    if (st.farm !== "unknown") auto.add("farm");
    if (st.ray !== "unknown") auto.add("ray");
  }
  return {
    mon: m.mon, deaths: m.deaths, farm: m.farm, damage: m.damage, points: m.points,
    ray: st.ray === "unknown" ? null : m.ray,
    focus: st.focus === "unknown" ? null : m.focus,
    farmUnk: st.farm === "unknown", rayCheck: st.ray === "check", auto,
  };
};

/** Form → Match. An unknown field keeps its `?` and holds a neutral value, so it never scores. §V95 */
const matchOf = (f: MatchForm, n: number): Match => {
  const state: Match["state"] = {};
  if (f.farmUnk) state.farm = "unknown";
  if (f.ray === null) state.ray = "unknown";
  else if (f.rayCheck) state.ray = "check";
  if (f.focus === null) state.focus = "unknown";
  const m: Match = {
    n, mon: f.mon, deaths: f.deaths, farm: f.farmUnk ? null : f.farm, damage: f.damage, points: f.points,
    ray: f.ray ?? "none", focus: f.focus ?? false,
  };
  if (Object.keys(state).length) m.state = state;
  return m;
};

/** How many of Level / boss outcome / focus still need her. */
const openOf = (m: Match): number => Object.keys(m.state ?? {}).length;

// Human labels for the thresholds that fired. §V62,§V99 the boss name is display copy only.
// "Score" is the in-game score (the `points` field); the live box says "points" for the threshold sum.
const thLabel = (t: Threshold, boss: string): string => {
  const v = t.val;
  const text =
    t.stat === "deaths" ? `Deaths ${t.op} ${v}`
    : t.stat === "farm" ? `Level ${t.op} ${v} at ${boss}`
    : t.stat === "damage" ? `${v}k damage`
    : t.stat === "points" ? `Score ${t.op} ${v}`
    : t.stat === "ray" ? (v === "stolen" ? `Stole ${boss}` : `Secured ${boss}`)
    : t.stat === "focus" ? "Focus goal"
    : t.stat;
  return `${text} +${t.pts}`;
};

export class MilleFeuilleView extends ItemView {
  private screen: Screen = "home";
  private form = blankForm();
  private editing: Reward | null = null;
  private shopQuery = "";
  private shopSort: ShopSort = "price-high";
  private shopAffordable = false;
  private matchForm = blankMatch();
  private focusDraft = "";
  // §V98 review mode: which draft note and which row is on screen. null = hand-played match.
  private draftId: string | null = null;
  private draftIdx = 0;
  private savedRows = new Set<number>(); // rows she saved out of order, so `reviewed` can catch up
  // §U1-§U5 gacha panel. The roll log lives for this session only.
  private rolling = false; // §U3 Roll stays locked for the whole reveal
  private skip: (() => void) | null = null;
  private rollLog: { t: string; line: string; tier: number }[] = [];
  private logOpen = false;
  private lastCells: RevealCell[] = [];
  private lastNote = "";
  private finOpen: string | null = null; // shop card with the finite redeem stepper open
  private finS = 0;
  private secOpen = { gacha: false, shards: false }; // §U8 survives re-render, resets on reload
  private lockEls: HTMLButtonElement[] = [];
  private gEls: GachaEls | null = null;

  constructor(leaf: WorkspaceLeaf, private plugin: MilleFeuillePlugin) {
    super(leaf);
  }

  getViewType(): string { return MILLE_VIEW; }
  getDisplayText(): string { return "mille-feuille"; }
  getIcon(): string { return "cookie"; }

  private walletRO: ResizeObserver | null = null; // §U13 feeds --mf-wallet-h for the sticky headers

  async onOpen(): Promise<void> { this.render(); }

  async onClose(): Promise<void> { this.walletRO?.disconnect(); this.walletRO = null; }

  render(): void {
    if (this.rolling) return; // §U3 a refresh would wipe the stage mid-reveal; doRoll renders at the end
    const root = this.contentEl;
    this.walletRO?.disconnect();
    this.walletRO = null;
    root.empty();
    root.addClass("mf-root");
    if (this.screen === "home") this.renderHome(root);
    else if (this.screen === "match") this.renderMatch(root);
    else this.renderAdd(root);
  }

  // ---------------- HOME ----------------
  private renderHome(root: HTMLElement): void {
    const p = this.plugin;
    const bal = p.balance();
    const stale = p.settings.economy.staleAfterDays;

    // wallet
    const wallet = root.createDiv({ cls: "mf-wallet" + (bal === 0 ? " empty" : "") });
    wallet.createSpan({ cls: "mf-coin", text: "🪙" });
    const grow = wallet.createDiv({ cls: "mf-grow" });
    grow.createSpan({ cls: "mf-amt", text: fmt(bal) });
    grow.createSpan({ cls: "mf-cap", text: bal === 0 ? "No chips yet. Finish a task to earn some." : "chips banked" });
    this.walletRO = new ResizeObserver(() => root.style.setProperty("--mf-wallet-h", `${wallet.offsetHeight}px`));
    this.walletRO.observe(wallet);

    // §V34 current-month stats, read live from ledger
    const stats = aggregate(p.entries, today().slice(0, 7));
    const earned = Object.values(stats.chipsBySource).reduce((a, b) => a + b, 0);
    const statRow = root.createDiv({ cls: "mf-stats" });
    this.stat(statRow, fmt(earned), "earned this month");
    this.stat(statRow, String(stats.claimed), "claimed");
    this.stat(statRow, String(stats.critCount), "crits");
    if (stats.rolls > 0) this.stat(statRow, String(stats.rolls), "rolls"); // §V113
    if (stats.rollChips > 0) this.stat(statRow, `+${fmt(stats.rollChips)}`, "roll chips");

    const rewards = p.rewards;
    const queue = rewards.filter((r) => openCount(r) > 0)
      .sort((a, b) => (oldestOpenAgeDays(b, today()) ?? 0) - (oldestOpenAgeDays(a, today()) ?? 0));
    const shop = rewards.filter((r) => hasCapacity(r)); // §V servings-left stays in shop, even while queued
    const staleCount = rewards.filter((r) => isStale(r, today(), stale)).length;

    // waiting to claim
    const { body: qBody } = this.section(root, "Waiting to claim", staleCount ? `${staleCount} stale` : null);
    if (!queue.length) {
      qBody.createDiv({ cls: "mf-empty-q", text: "Nothing waiting. Buy a reward and it lands here until you claim it." });
    } else {
      for (const r of queue) this.queueCard(qBody, r, stale);
    }

    // §V69 gaming section sits between the queue and the gacha section.
    this.renderGamingSec(root);

    // §U1 gacha section between the queue and the shop, only while the gacha is on (UI-4).
    this.lockEls = [];
    this.gEls = null;
    const gs = p.settings.gacha.enabled ? p.gachaState() : null;
    if (gs) this.renderGacha(root, bal, gs);

    // shop
    const { head: shopHead, body: shopBody } = this.section(root, "Shop", null);
    const addBtn = shopHead.createEl("button", { cls: "mf-lnk", text: "+ New reward" });
    addBtn.onclick = () => { this.editing = null; this.screen = "add"; this.form = blankForm(); this.render(); };
    if (!shop.length) {
      shopBody.createDiv({ cls: "mf-empty-q", text: "No rewards yet. Add one to start saving." });
    } else {
      this.shopToolbar(shopBody);
      const shown = this.filterSortShop(shop, bal);
      if (!shown.length) {
        shopBody.createDiv({ cls: "mf-empty-q", text: "No rewards match your filters." });
      } else {
        for (const r of shown) this.shopCard(shopBody, r, bal);
      }
    }

    // ledger — this month's transaction log (spend, claim, pull buys, rolls, shard redeems), newest first §V
    const { body: lBody } = this.section(root, "Ledger", null);
    const month = today().slice(0, 7);
    const all = p.entries.filter((e): e is LogEntry => LOG_KINDS.has(e.kind));
    const log = all.filter((e) => e.date.startsWith(month));
    if (!log.length) {
      lBody.createDiv({ cls: "mf-empty-q", text: "No purchases this month." });
    } else {
      for (let i = log.length - 1; i >= 0; i--) this.ledgerRow(lBody, log[i]);
      if (all.length > log.length) lBody.createDiv({ cls: "mf-ledger-more", text: "Older entries hidden" });
    }
  }

  private filterSortShop(shop: Reward[], bal: number): Reward[] {
    const q = this.shopQuery.trim().toLowerCase();
    let out = shop.filter((r) =>
      (!q || r.name.toLowerCase().includes(q)) &&
      (!this.shopAffordable || canBuy(r, bal)));
    if (this.shopSort === "name") out = out.sort((a, b) => a.name.localeCompare(b.name));
    else if (this.shopSort === "price-low") out = out.sort((a, b) => a.price - b.price);
    else out = out.sort((a, b) => b.price - a.price);
    return out;
  }

  private shopToolbar(root: HTMLElement): void {
    const bar = root.createDiv({ cls: "mf-shop-tools" });
    const search = bar.createEl("input", { cls: "mf-shop-search", attr: { type: "search", placeholder: "Search rewards…" } });
    search.value = this.shopQuery;
    search.oninput = () => { this.shopQuery = search.value; this.render(); search.focus(); };

    const sort = bar.createEl("select", { cls: "mf-shop-sort" });
    for (const [v, label] of [["name", "Name"], ["price-low", "Price ↑"], ["price-high", "Price ↓"]] as [ShopSort, string][]) {
      sort.createEl("option", { value: v, text: label });
    }
    sort.value = this.shopSort;
    sort.onchange = () => { this.shopSort = sort.value as ShopSort; this.render(); };

    const aff = bar.createEl("button", { cls: "mf-lnk" + (this.shopAffordable ? " on" : ""), text: this.shopAffordable ? "✓ Affordable" : "Affordable" });
    aff.onclick = () => { this.shopAffordable = !this.shopAffordable; this.render(); };
  }

  private stat(parent: HTMLElement, value: string, label: string): void {
    const s = parent.createDiv({ cls: "mf-stat" });
    s.createSpan({ cls: "mf-stat-v", text: value });
    s.createSpan({ cls: "mf-stat-l", text: label });
  }

  /** §U12 each section is its own box so its sticky header releases when the section scrolls out. */
  private section(root: HTMLElement, title: string, pill: string | null): { head: HTMLElement; body: HTMLElement } {
    const box = root.createDiv({ cls: "mf-block" });
    const head = box.createDiv({ cls: "mf-sec" });
    head.createSpan({ cls: "mf-sec-h", text: title });
    if (pill) head.createSpan({ cls: "mf-pill", text: pill });
    return { head, body: box.createDiv({ cls: "mf-block-body" }) };
  }

  private queueCard(root: HTMLElement, r: Reward, staleAfter: number): void {
    const card = root.createDiv({ cls: "mf-card" + (hasThumbSlot(r) ? " has-thumb" : "") });
    thumbEl(card, r);
    const body = card.createDiv({ cls: "mf-card-body" });
    const top = body.createDiv({ cls: "mf-top" });
    const main = top.createDiv({ cls: "mf-top-main" });
    main.createSpan({ cls: "mf-name", text: r.name });
    priceEl(main, r.price);
    descEl(body, r);
    const age = oldestOpenAgeDays(r, today());
    if (isStale(r, today(), staleAfter) && age !== null) {
      body.createDiv({ cls: "mf-stale-flag", text: `⚠ Bought ${age} days ago. Claim it before you forget.` });
    }
    const foot = body.createDiv({ cls: "mf-foot" });
    foot.createSpan({ cls: "mf-badge purch", text: `● ${openCount(r)} open` });
    const right = foot.createDiv({ cls: "mf-foot-right" });
    itemLink(right, r);
    const btn = right.createEl("button", { cls: "mf-btn btn-claim", text: openCount(r) > 1 ? "Claim oldest" : "Claim" });
    btn.onclick = () => this.plugin.claim(r);
  }

  private shopCard(root: HTMLElement, r: Reward, bal: number): void {
    const card = root.createDiv({ cls: "mf-card" + (hasThumbSlot(r) ? " has-thumb" : "") });
    thumbEl(card, r);
    const body = card.createDiv({ cls: "mf-card-body" });
    this.cardActions(card, r); // §V absolute-cornered ⋯ menu, out of the content column
    if (r.desc) {
      setTooltip(card, r.desc); // §V styled tooltip on hover
      card.addClass("mf-clickable");
      card.onclick = (ev) => { // §V ...and a styled popover on click (buttons/links still work)
        if ((ev.target as HTMLElement).closest("button, a, .mf-rd")) return;
        showDescPopover(r.desc!, ev.clientX, ev.clientY);
      };
    }
    body.createSpan({ cls: "mf-name", text: r.name });
    const affordable = canBuy(r, bal);
    if (!affordable) priceEl(body, r.price); // §V price shows here only when buy button is hidden

    if (affordable) {
      body.createDiv({ cls: "mf-counts", text: countsLine(r) });
      const foot = body.createDiv({ cls: "mf-foot end" });
      const right = foot.createDiv({ cls: "mf-foot-right" });
      itemLink(right, r);
      const buy = right.createEl("button", { cls: "mf-btn btn-buy", text: `🪙 ${fmt(r.price)}` });
      buy.setAttr("aria-label", `Buy for ${fmt(r.price)} chips`);
      buy.onclick = () => this.plugin.buy(r);
    } else {
      const pct = Math.min(100, Math.round((bal / r.price) * 100));
      const bar = body.createDiv({ cls: "mf-bar-prog" });
      bar.createEl("i").style.width = pct + "%";
      const foot = body.createDiv({ cls: "mf-foot" });
      foot.createSpan({ cls: "mf-badge exp", text: "Too expensive" });
      const right = foot.createDiv({ cls: "mf-foot-right" });
      itemLink(right, r);
      right.createSpan({ cls: "mf-mono-mut", text: `${fmt(r.price - bal)} to go` });
    }
  }

  /** §U10 finite redeem card inside 🧩 Shards: an inline stepper, never a modal. */
  private finiteCard(root: HTMLElement, r: Reward, bal: number, pool: number): void {
    const card = root.createDiv({ cls: "mf-card" + (hasThumbSlot(r) ? " has-thumb" : "") });
    thumbEl(card, r);
    const body = card.createDiv({ cls: "mf-card-body" });
    const top = body.createDiv({ cls: "mf-foot" });
    top.createSpan({ cls: "mf-name", text: r.name });
    priceEl(top, r.price);
    const open = this.finOpen === r.name;
    const toggle = body.createEl("button", { cls: "mf-btn btn-ghost mf-rd-open", text: open ? "Close" : "Redeem…" });
    this.lockEls.push(toggle); // §U3 no redeem mid-reveal
    toggle.onclick = () => {
      this.finOpen = open ? null : r.name;
      this.finS = finiteRange(r.price, pool, this.plugin.settings.gacha.finiteShardChips).preset;
      this.render();
    };
    if (open) this.finiteRedeem(body, r, bal, pool);
  }

  /** §U7,§U8 collapsible home section, same pattern as 🎮 Gaming; open state lives on the view. */
  private gachaSec(root: HTMLElement, key: "gacha" | "shards", title: string, pills: { text: string; pill?: boolean }[]): HTMLElement {
    const det = root.createEl("details", { cls: "mf-gm-sec" });
    det.open = this.secOpen[key];
    det.addEventListener("toggle", () => { this.secOpen[key] = det.open; });
    const sum = det.createEl("summary", { cls: "mf-gm-sum" });
    sum.createSpan({ cls: "mf-sec-h", text: title });
    const right = sum.createDiv({ cls: "mf-gm-sum-right" });
    for (const p of pills) right.createSpan({ cls: p.pill ? "mf-pill" : "mf-gm-count", text: p.text });
    return det;
  }

  private finiteRedeem(body: HTMLElement, r: Reward, bal: number, pool: number): void {
    const fsc = this.plugin.settings.gacha.finiteShardChips;
    const { max } = finiteRange(r.price, pool, fsc);
    const s = Math.min(this.finS, max);
    const q = finiteQuote(r.price, s, pool, fsc);
    const poor = q.c > bal;
    const set = (v: number) => { this.finS = v; this.render(); };
    const rd = body.createDiv({ cls: "mf-rd" });
    const row = rd.createDiv({ cls: "mf-rd-r" });
    const step = row.createDiv({ cls: "mf-rd-step" });
    const minus = step.createEl("button", { text: "−", attr: { "aria-label": "Fewer shards" } });
    minus.disabled = s <= 0;
    minus.onclick = () => set(s - 1);
    step.createSpan({ cls: "mf-rd-v", text: `${s}🧩` });
    const plus = step.createEl("button", { text: "+", attr: { "aria-label": "More shards" } });
    plus.disabled = s >= max;
    plus.onclick = () => set(s + 1);
    row.createEl("button", { cls: "mf-btn btn-ghost", text: "Chips only" }).onclick = () => set(0);
    row.createEl("button", { cls: "mf-btn btn-ghost", text: "Max" }).onclick = () => set(max);
    rd.createDiv({ cls: "mf-rd-live", text: `${s}🧩 + ${fmt(q.c)}🪙` });
    if (q.overpay) rd.createDiv({ cls: "mf-rd-warn", text: `Overpays by ${q.overpay}🪙` });
    const foot = rd.createDiv({ cls: "mf-rd-r" });
    const go = foot.createEl("button", { cls: "mf-btn btn-primary", text: "Redeem" });
    go.disabled = poor || !q.ok;
    if (poor) go.setAttr("title", "Not enough chips");
    this.lockEls.push(go);
    go.onclick = async () => {
      go.disabled = true;
      if ((await this.plugin.redeemFinite(r, s)).ok) this.finOpen = null;
      this.render();
    };
    foot.createEl("button", { cls: "mf-btn btn-ghost", text: "Cancel" }).onclick = () => { this.finOpen = null; this.render(); };
  }

  private cardActions(parent: HTMLElement, r: Reward): void {
    const acts = parent.createDiv({ cls: "mf-card-acts" });
    const btn = acts.createEl("button", { cls: "mf-icon-btn", text: "⋯" });
    btn.setAttr("aria-label", `Actions for ${r.name}`);
    btn.onclick = (ev) => {
      const menu = new Menu();
      menu.addItem((i) => i.setTitle("Edit").setIcon("pencil")
        .onClick(() => { this.editing = r; this.form = formFrom(r); this.screen = "add"; this.render(); }));
      menu.addItem((i) => i.setTitle("Delete").setIcon("trash").setWarning(true)
        .onClick(() => new ConfirmModal(this.app, r.name, () => void this.plugin.removeReward(r)).open()));
      menu.showAtMouseEvent(ev);
    };
  }

  private ledgerRow(root: HTMLElement, e: LogEntry): void {
    const row = root.createDiv({ cls: "mf-ledger-row" });
    row.setAttr("title", e.date); // §V date only — no clock time is stored
    let label: string, amt = "", amtCls = "";
    if (e.kind === "claim") {
      label = `Claimed ${e.reward}`;
    } else if (e.kind === "pull-buy") {
      label = `🎟️ Bought ${e.qty} pull${e.qty === 1 ? "" : "s"}`;
      amt = fmt(e.chips);
      amtCls = " neg";
    } else if (e.kind === "roll") {
      label = `🎲 Roll → ${e.chips ? "chips" : this.cellOf(e).line}`; // the amount column carries the number
      if (e.chips) { amt = `+${fmt(e.chips)}`; amtCls = " pos"; }
    } else if (e.kind === "shard-spend") {
      label = `🧩 Redeemed ${e.reward} · ${e.qty} ${e.type === "finite" ? "🧩" : "shards"}`;
      if (e.chips) { amt = fmt(e.chips); amtCls = " neg"; }
    } else if (e.subtype === "gacha") {
      if (e.reward === undefined) { // roll
        label = "🎰 Gacha roll";
        const c = e.chips ?? 0;
        amt = c >= 0 ? `+${fmt(c)}` : fmt(c);
        amtCls = c >= 0 ? " pos" : " neg";
      } else { // free-reward win marker
        label = `🎁 Gacha win: ${e.reward}`;
      }
    } else { // purchase
      label = `Purchased ${e.reward ?? ""}`.trimEnd();
      amt = fmt(e.chips ?? -(e.price ?? 0));
      amtCls = " neg";
    }
    row.createSpan({ cls: "mf-ln", text: label });
    if (amt) row.createSpan({ cls: "mf-amt" + amtCls, text: `${amt}🪙` });
  }

  // ---------------- SHARD GACHA (§U1-§U6) ----------------
  // Pull panel → reveal stage → roll log → infinite shard cards → finite pool. Every price and
  // size comes from settings.

  private renderGacha(root: HTMLElement, bal: number, gs: GachaState): void {
    const p = this.plugin;
    const g = p.settings.gacha;
    const inf = infiniteRewards(p.rewards);
    const ready = inf.filter((r) => (gs.infiniteShards[r.name] ?? 0) >= shardCostOf(r)).length;
    const gSec = this.gachaSec(root, "gacha", "🎰 Gacha", [{ text: `${gs.pulls} pull${gs.pulls === 1 ? "" : "s"}` }]);
    const panel = gSec.createDiv({ cls: "mf-pull" });

    const bank = panel.createDiv({ cls: "mf-bank" });
    const pulls = bank.createDiv({ cls: "mf-bank-pulls" });
    const bankN = pulls.createSpan({ cls: "mf-bank-n", text: String(gs.pulls) });
    pulls.createSpan({ cls: "mf-bank-u", text: gs.pulls === 1 ? "pull" : "pulls" });
    const wal = bank.createDiv({ cls: "mf-bank-wal" });
    wal.createSpan({ text: "🪙" });
    const chipsN = wal.createSpan({ cls: "tnum", text: fmt(bal) });

    const hot = gs.pityCounter >= g.pityEvery;
    panel.createDiv({
      cls: "mf-pity" + (hot ? " hot" : ""),
      text: hot ? `pity ${g.pityEvery}/${g.pityEvery} · next roll is 🧩` : `pity ${gs.pityCounter}/${g.pityEvery}`,
    });
    panel.createDiv({ cls: "mf-pitybar" }).createEl("i").style.width = Math.min(100, (gs.pityCounter / g.pityEvery) * 100) + "%";

    // §U4 Roll (0 pulls) stays visible but disabled; ×10 only from 10 pulls up.
    const acts = panel.createDiv({ cls: "mf-acts" });
    const x = gs.pulls;
    const roll = acts.createEl("button", { cls: "mf-btn btn-primary mf-roll", text: `Roll (${x} pull${x === 1 ? "" : "s"})` });
    roll.disabled = x < 1;
    if (x < 1) roll.setAttr("title", "No pulls. Earn or buy more.");
    roll.onclick = () => void this.doRoll(1);
    this.lockEls.push(roll);
    if (x >= 10) {
      const r10 = acts.createEl("button", { cls: "mf-btn btn-primary", text: "Roll ×10" });
      r10.onclick = () => void this.doRoll(10);
      this.lockEls.push(r10);
    }
    if (x < 1) acts.createDiv({ cls: "mf-emptybank", text: "No pulls. Earn or buy more." });
    for (const [q, price] of [[1, g.topUpPrice], [g.bundleSize, g.bundlePrice]]) {
      const b = acts.createEl("button", { cls: "mf-btn btn-ghost mf-buy", text: `+${q} pull${q === 1 ? "" : "s"} · ${price}🪙` });
      b.disabled = bal < price;
      if (bal < price) b.setAttr("title", "Not enough chips");
      b.onclick = () => void p.buyPulls(q);
      this.lockEls.push(b);
    }

    // reveal stage: idle capsule, or the last reveal settled in place
    const stage = panel.createDiv({ cls: "mf-stage" });
    stage.createSpan({ cls: "mf-skiphint", text: "tap to skip" });
    const cells = stage.createDiv({ cls: "mf-cells" });
    const result = stage.createDiv({ cls: "mf-result", attr: { "aria-live": "polite" } });
    stage.onclick = () => this.skip?.();
    if (this.lastCells.length) {
      for (const n of this.buildCells(stage, cells, this.lastCells)) n.addClass("is-open");
      stage.addClass("settled");
      result.setText(rollSummary(this.lastCells) + (this.lastNote ? ` · ${this.lastNote}` : ""));
    } else {
      const idle: RevealCell = { d: { outcome: "nothing" }, tier: 0, emoji: "❔", short: "", line: "", chips: 0, shards: 0 };
      this.buildCells(stage, cells, [idle]);
      stage.addClass("idle");
      result.createSpan({ cls: "mf-idlehint", text: x > 0 ? "Roll to reveal" : "Out of pulls" });
    }

    // roll log: one line per roll, newest first, this session only
    const logbox = panel.createDiv({ cls: "mf-logbox" });
    const lh = logbox.createDiv({ cls: "mf-log-h" });
    lh.createSpan({ text: "Roll log" });
    const more = lh.createEl("button");
    more.onclick = () => { this.logOpen = !this.logOpen; paintLog(); };
    const list = logbox.createDiv({ cls: "mf-log" });
    const paintLog = (fresh = false): void => {
      list.empty();
      const n = this.rollLog.length;
      if (!n) list.createDiv({ cls: "mf-log-empty", text: "No rolls yet this session." });
      this.rollLog.slice(0, this.logOpen ? n : 4).forEach((l, i) => {
        const row = list.createDiv({ cls: "mf-lg" + (fresh && i === 0 ? " new" : "") });
        row.style.setProperty("--lc", `var(--mf-t${l.tier})`);
        row.createSpan({ cls: "mf-lg-tm", text: l.t });
        row.createSpan({ text: l.line });
      });
      more.setText(this.logOpen ? "Show less" : `Show all (${n})`);
      more.toggle(n > 4);
    };
    paintLog();

    // infinite shard cards
    const shards = new Map<string, ShardRef>();
    const sSec = this.gachaSec(root, "shards", "🧩 Shards", [
      { text: `🧩 ${gs.finiteShards}` },
      ...(ready ? [{ text: `${ready} ready`, pill: true }] : []),
    ]);
    if (!inf.length) sSec.createDiv({ cls: "mf-empty-q", text: "No infinite rewards yet." });
    for (const r of inf) {
      const have = gs.infiniteShards[r.name] ?? 0, cost = shardCostOf(r);
      const card = sSec.createDiv({ cls: "mf-card mf-shard" });
      const h = card.createDiv({ cls: "mf-shard-h" });
      thumbEl(h, r);
      h.createSpan({ cls: "mf-shard-nm", text: r.name, attr: { title: r.name } });
      const btn = h.createEl("button", { cls: "mf-btn btn-primary", text: "Redeem" });
      btn.onclick = () => void p.redeemInfinite(r);
      this.lockEls.push(btn);
      const fill = card.createDiv({ cls: "mf-shard-bar" }).createEl("i");
      const lab = card.createDiv({ cls: "mf-shard-f" });
      shards.set(r.name, { card, fill, lab, btn, cost });
      paintShard(shards.get(r.name)!, have);
    }

    // finite pool and its redeem cards (§U5, §U10)
    const badge = sSec.createDiv({ cls: "mf-pool" });
    badge.appendText("🧩 ");
    const pool = badge.createSpan({ cls: "tnum", text: String(gs.finiteShards) });
    badge.createEl("small", { text: ` · ${g.finiteShardChips}🪙 each` });
    if (gs.finiteShards > 0) {
      for (const r of p.rewards.filter((x) => hasCapacity(x) && x.servings !== -1)) this.finiteCard(sSec, r, bal, gs.finiteShards);
    } else {
      sSec.createDiv({ cls: "mf-pool-hint", text: "No finite shards yet." });
    }

    this.gEls = { stage, cells, result, bank: bankN, chips: chipsN, pool, log: () => paintLog(true), shards };
  }

  /** §U2 one roll or ten. A ×10 is ten sequential `roll()` calls; the first failure stops it. */
  private async doRoll(n: number): Promise<void> {
    if (this.rolling || !this.gEls) return;
    this.rolling = true; // §U3 locked before the first await, for the whole reveal
    for (const b of this.lockEls) b.disabled = true;
    const els = this.gEls;
    const before = this.plugin.gachaState();
    const chips0 = this.plugin.balance();
    try {
      const draws: Draw[] = [];
      let failed = false;
      for (let i = 0; i < n; i++) {
        const res = await this.plugin.roll();
        if (!res.ok) { failed = true; break; }
        draws.push(res.draw);
      }
      if (draws.length) {
        const cells = draws.map((d) => this.cellOf(d));
        this.lastCells = cells;
        this.lastNote = failed ? `stopped after ${draws.length} of ${n}` : "";
        await this.reveal(els, cells, before, chips0);
      }
    } finally {
      this.rolling = false;
      this.skip = null;
      this.render();
    }
  }

  /** §U2,§U3 capsule for one, card flip for ten (best last). Tap skips; reduced motion is instant. */
  private async reveal(els: GachaEls, list: RevealCell[], before: GachaState, chips0: number): Promise<void> {
    const { stage, cells, result } = els;
    const multi = list.length > 1;
    const rm = reducedMotion();
    let skipped = rm;
    const wake = new Set<() => void>();
    const sleep = (ms: number) => new Promise<void>((res) => {
      if (skipped || ms <= 0) return res();
      const done = () => { window.clearTimeout(id); wake.delete(done); res(); };
      const id = window.setTimeout(done, ms);
      wake.add(done);
    });
    this.skip = () => { skipped = true; stage.addClass("skipped"); for (const f of [...wake]) f(); };

    const pulse = (el: HTMLElement | null) => {
      if (!el || skipped) return;
      el.removeClass("mf-pop");
      void el.offsetWidth;
      el.addClass("mf-pop");
    };
    // the panel counters move as each cell opens; the ledger already holds the final state
    const have = { ...before.infiniteShards };
    let pool = before.finiteShards, chips = chips0;
    els.bank.setText(String(Math.max(0, before.pulls - list.length)));
    pulse(els.bank);
    const apply = (c: RevealCell) => {
      this.rollLog.unshift({ t: hhmm(), line: `🎲 → ${c.line}`, tier: c.tier });
      els.log();
      const ref = c.d.reward !== undefined ? els.shards.get(c.d.reward) : undefined;
      if (ref) {
        have[c.d.reward!] = (have[c.d.reward!] ?? 0) + 1;
        paintShard(ref, have[c.d.reward!]);
        ref.btn.disabled = true;
        if (!skipped) { ref.card.removeClass("hit"); void ref.card.offsetWidth; ref.card.addClass("hit"); }
      }
      if (c.shards) { pool += c.shards; els.pool.setText(String(pool)); pulse(els.pool); }
      if (c.chips) { chips += c.chips; els.chips.setText(fmt(chips)); pulse(els.chips); }
    };

    const nodes = this.buildCells(stage, cells, list);
    stage.removeClass("idle", "settled");
    stage.addClass("busy", multi ? "r2" : "r1");
    if (rm) stage.addClass("skipped");
    result.setText("");
    const t = multi ? T10 : T1;
    stage.style.setProperty("--open", t.open + "ms");
    stage.style.setProperty("--flip", Math.round(t.open * 1.8) + "ms");
    const open = (i: number) => {
      const c = list[i], node = nodes[i];
      node.addClass("is-open");
      if (c.tier >= 4) node.addClass("big");
      if (!skipped) this.fx(stage, node, c.tier, multi);
      apply(c);
    };
    const order = list.map((_, i) => i).sort((a, b) => list[a].tier - list[b].tier); // best one last

    if (!multi) {
      const sh = SHAKE[list[0].tier];
      stage.style.setProperty("--drop", DROP + "ms");
      stage.style.setProperty("--lead", sh + "ms");
      stage.style.setProperty("--shk", Math.min(sh, 110) + "ms");
      stage.addClass("dropping");
      await sleep(DROP);
      stage.removeClass("dropping");
      stage.addClass("shaking");
      await sleep(sh);
      open(0);
      await sleep(T1.open + T1.settle);
    } else {
      stage.style.setProperty("--deal", Math.round(T10.lead * 0.6) + "ms");
      stage.addClass("dealing");
      await sleep(T10.lead);
      for (let k = 0; k < order.length; k++) {
        if (k === order.length - 1) await sleep(T10.hold);
        open(order[k]);
        await sleep(k < order.length - 1 ? T10.stagger : T10.open);
      }
      await sleep(T10.settle);
    }
    stage.removeClass("dropping", "shaking", "dealing", "busy");
    result.setText(rollSummary(list));
  }

  private buildCells(stage: HTMLElement, cells: HTMLElement, list: RevealCell[]): HTMLElement[] {
    const multi = list.length > 1;
    stage.toggleClass("r1", !multi);
    stage.toggleClass("r2", multi);
    cells.empty();
    cells.className = "mf-cells " + (multi ? "multi" : "single");
    return list.map((c, i) => {
      const n = cells.createDiv({ cls: "mf-cell" + (c.d.pity ? " pity" : "") });
      n.setAttr("style", `--glow:var(--mf-t${c.tier});--tier:${c.tier};--amp:${1.5 + c.tier * 1.2};--i:${i}`);
      const vis = n.createDiv({ cls: "mf-vis" });
      if (!multi) {
        vis.createDiv({ cls: "a" });
        vis.createDiv({ cls: "b" });
        vis.createDiv({ cls: "seam" });
        if (c.d.pity) vis.createDiv({ cls: "ribbon", text: "PITY" });
        vis.createDiv({ cls: "item", text: c.emoji });
      } else {
        const inner = vis.createDiv({ cls: "in" });
        inner.createDiv({ cls: "face back", text: "?" });
        inner.createDiv({ cls: "face front" }).createDiv({ cls: "item", text: c.emoji });
      }
      n.createDiv({ cls: "mf-lbl", text: c.short });
      return n;
    });
  }

  /** Ring, particles, flash and (pity only) a leaf shake, sized by tier. */
  private fx(stage: HTMLElement, node: HTMLElement, tier: number, multi: boolean): void {
    const n = (multi ? [0, 5, 9, 14, 24, 40] : [0, 0, 4, 16, 28, 46])[tier]; // single: bursts only from chips up
    const sr = stage.getBoundingClientRect(), nr = node.querySelector(".mf-vis")!.getBoundingClientRect();
    const cx = nr.left + nr.width / 2 - sr.left, cy = nr.top + nr.height / 2 - sr.top;
    const col = `var(--mf-t${tier})`;
    const at = (cls: string) => {
      const el = stage.createEl("i", { cls });
      el.setAttr("style", `left:${cx}px;top:${cy}px;--c:${col}`);
      return el;
    };
    if (!multi && tier >= 1) {
      const ring = at("mf-ring");
      ring.animate(
        [{ transform: "translate(-50%,-50%) scale(.3)", opacity: 0.9 }, { transform: `translate(-50%,-50%) scale(${1 + tier * 0.35})`, opacity: 0 }],
        { duration: 200 + tier * 40, easing: "ease-out" },
      ).onfinish = () => ring.remove();
    }
    for (let i = 0; i < n; i++) {
      const pt = at("mf-pt");
      const ang = Math.random() * Math.PI * 2, d = (28 + Math.random() * 48) * (tier >= 4 ? 1.5 : 1);
      pt.animate(
        [{ transform: "translate(-50%,-50%) scale(1)", opacity: 1 },
          { transform: `translate(calc(-50% + ${Math.cos(ang) * d}px),calc(-50% + ${Math.sin(ang) * d}px)) scale(0)`, opacity: 0 }],
        { duration: 450 + Math.random() * 350, easing: "cubic-bezier(.1,.7,.3,1)" },
      ).onfinish = () => pt.remove();
    }
    if (tier >= 4) {
      const flash = stage.createDiv({ cls: "mf-flash" });
      flash.style.setProperty("--c", col);
      flash.animate([{ opacity: 0.55 }, { opacity: 0 }], { duration: 600 }).onfinish = () => flash.remove();
    }
    if (tier === 5) {
      this.contentEl.animate(
        [{ transform: "none" }, { transform: "translate(-3px,2px)" }, { transform: "translate(3px,-2px)" }, { transform: "translate(-2px,-1px)" }, { transform: "none" }],
        { duration: 380 },
      );
    }
  }

  /** A draw (or a stored roll row) as the stage, the roll log and the ledger show it. */
  private cellOf(d: Draw): RevealCell {
    const tier = drawTier(d);
    if (d.outcome === "infinite") {
      const e = this.plugin.rewards.find((r) => r.name === d.reward)?.emoji ?? "💠";
      return { d, tier, emoji: e, short: "+1 shard", line: `${e} ${d.reward} +1 shard`, chips: 0, shards: 0 };
    }
    if (d.outcome === "finite") {
      const n = d.pity ? this.plugin.settings.gacha.pityFinite : 1;
      return { d, tier, emoji: "🧩", short: `+${n}🧩${d.pity ? " pity" : ""}`, line: `🧩 Finite shard +${n}${d.pity ? " · pity" : ""}`, chips: 0, shards: n };
    }
    if (d.outcome === "nothing") return { d, tier, emoji: "💨", short: "—", line: "nothing", chips: 0, shards: 0 };
    const n = Number(d.outcome.slice(5)); // chips3 / chips5 / chips10
    return { d, tier, emoji: "🪙", short: `+${n}🪙`, line: `+${n}🪙 chips`, chips: n, shards: 0 };
  }

  // ---------------- GAMING (§V69-§V83) ----------------

  /** Public entry for the "Log a match" command. §I.cmd */
  openMatch(): void {
    this.focusDraft = "";
    this.savedRows = new Set();
    // §V98 the oldest draft note with unreviewed rows takes the screen; no draft → today's behaviour
    const draft = this.plugin.sessions
      .map((x) => x.session)
      .filter((s) => s.draft && (s.reviewed ?? 0) < s.matches.length)
      .sort((a, b) => a.id.localeCompare(b.id))[0];
    if (draft) this.goDraftRow(draft, draft.reviewed ?? 0);
    else { this.draftId = null; this.matchForm = blankMatch(); }
    this.screen = "match";
    this.render();
  }

  private goDraftRow(s: Session, idx: number): void {
    this.draftId = s.id;
    this.draftIdx = idx;
    this.matchForm = formOf(s.matches[idx], idx >= (s.reviewed ?? 0) && !this.savedRows.has(idx));
  }

  private renderGamingSec(root: HTMLElement): void {
    const p = this.plugin;
    const g = p.settings.gaming;
    if (!g.enabled) return; // §V58 presence == visibility, no collapse control needed
    const ts = p.thresholds(), bs = p.bands();
    const id = today();
    const entry = p.sessions.find((x) => x.session.id === id);
    const s: Session = entry?.session ?? { id, processed: 0, matches: [] };
    const unreadable = entry?.unreadable ?? 0;
    const pending = pendingOf(s);
    const covered = s.matches.slice(0, s.processed);
    const coveredChips = covered.reduce((a, m) => a + matchChips(m, ts, bs), 0);
    const pendChips = pendingChips(s, ts, bs);
    const batches = p.batchCounts[id] ?? 0;
    // §V79 older sessions that still hold pending matches, oldest-first.
    const older = p.sessions
      .filter((x) => x.session.id !== id && pendingOf(x.session).length > 0)
      .map((x) => x.session)
      .sort((a, b) => a.id.localeCompare(b.id));

    const det = root.createEl("details", { cls: "mf-gm-sec" });
    det.open = s.matches.length > 0; // §V70 open when there is something to see, from data only
    const sum = det.createEl("summary", { cls: "mf-gm-sum" });
    sum.createSpan({ cls: "mf-sec-h", text: "🎮 Gaming" });
    const right = sum.createDiv({ cls: "mf-gm-sum-right" });
    if (older.length) {
      // §V79 same pill pattern as a stale purchase — it never lies about which session is on screen.
      right.createSpan({ cls: "mf-pill", text: `${older.length} unprocessed day${older.length === 1 ? "" : "s"}` });
    }
    right.createSpan({
      cls: "mf-gm-count",
      text: s.matches.length ? `${s.matches.length} match${s.matches.length === 1 ? "" : "es"} today` : "no matches yet",
    });

    for (const o of older) this.olderSessionLine(det, o, ts, bs);

    const box = det.createDiv({ cls: "mf-gm" });
    const head = box.createDiv({ cls: "mf-gm-head" });
    const dateEl = head.createDiv({ cls: "mf-gm-date", text: `Session ${id}` });
    if (s.matches.length === 0) {
      // §V70 empty: one line, one control. No totals, no note line, no Process control at all.
      dateEl.createEl("small", { text: "Nothing logged. Nothing pending." });
      box.createDiv({
        cls: "mf-gm-empty",
        text: "No matches yet. Log one after you play and the chips add up here.",
      });
      const foot = box.createDiv({ cls: "mf-gm-foot" });
      const log = foot.createEl("button", { cls: "mf-btn btn-primary", text: "+ Log match" });
      log.onclick = () => this.openMatch();
      return;
    }

    dateEl.createEl("small", {
      text: batches
        ? `${batches} batch${batches === 1 ? "" : "es"} written. Chips land when you tick the task.`
        : "Nothing processed yet. Chips land when you tick the task.",
    });
    const sub = head.createDiv();
    const total = sub.createDiv({ cls: "mf-gm-total" + (pendChips ? "" : " none") });
    total.createSpan({ text: String(pendChips) });
    total.createSpan({ cls: "u", text: "pending" });
    // §V69 both totals in words — the dim/bright split is never the only signal.
    sub.createDiv({ cls: "mf-gm-head-sub" }).createSpan({
      cls: "mf-gm-paid",
      text: `${pending.length} pending · ${covered.length} covered (${coveredChips}🪙)`,
    });

    const list = box.createDiv({ cls: "mf-gm-list" });
    const cap = bandCap(bs);
    const drafts = s.draft ? Math.max(0, s.matches.length - (s.reviewed ?? 0)) : 0;
    s.matches.forEach((m, i) => this.matchRow(list, m, i < s.processed, s.draft ? i >= (s.reviewed ?? 0) : false, ts, bs, cap));

    const notes: string[] = [];
    if (drafts) notes.push(`${drafts} draft match${drafts === 1 ? "" : "es"} to review. Drafts never pay.`); // §V96
    const blocked = reviewedUnknowns(s); // §V97
    if (blocked) notes.push(`${blocked} reviewed match${blocked === 1 ? "" : "es"} still ha${blocked === 1 ? "s" : "ve"} a ?.`);
    const zeros = s.matches.filter((m) => matchChips(m, ts, bs) === 0).length;
    if (zeros) notes.push(`${zeros} match${zeros === 1 ? "" : "es"} scored 0. Neutral, never a penalty.`);
    if (unreadable) notes.push(`${unreadable} row${unreadable === 1 ? "" : "s"} unreadable`); // §V75

    const foot = box.createDiv({ cls: "mf-gm-foot" });
    const log = foot.createEl("button", { cls: "mf-btn btn-ghost", text: drafts ? `Review ${drafts}` : "+ Log match" });
    log.onclick = () => this.openMatch();
    // §V73 label carries the count and the chips; disabled with its own label when nothing is new.
    const proc = foot.createEl("button", { cls: "mf-btn btn-primary" });
    if (blocked) {
      proc.setText("Fill the ? first"); // §V97
      proc.disabled = true;
    } else if (pending.length === 0) {
      proc.setText("Nothing new");
      proc.disabled = true;
    } else {
      proc.setText(`Process ${pending.length} · +${pendChips}`);
      proc.onclick = () => void this.plugin.processSession(id);
    }
    if (notes.length) box.createDiv({ cls: "mf-gm-note", text: notes.join(" ") });
  }

  /** §V79,§V81 one compact line per older session — totals only, its own Process control. */
  private olderSessionLine(root: HTMLElement, s: Session, ts: Threshold[], bs: Band[]): void {
    const pending = pendingOf(s);
    const chips = pendingChips(s, ts, bs);
    const age = daysAgo(s.id, today());
    const stale = age !== null && age > this.plugin.settings.economy.staleAfterDays;
    const row = root.createDiv({ cls: "mf-gm-older" });
    const left = row.createDiv({ cls: "mf-gm-older-main" });
    left.createSpan({ cls: "mf-gm-older-id", text: s.id });
    left.createSpan({
      cls: "mf-gm-older-sub",
      text: `${pending.length} pending · +${chips}🪙${stale ? ` · ${age} days ago` : ""}`,
    });
    const btn = row.createEl("button", { cls: "mf-btn btn-ghost", text: `Process ${pending.length}` });
    btn.disabled = reviewedUnknowns(s) > 0; // §V97
    btn.onclick = () => void this.plugin.processSession(s.id); // §V82 this session only
  }

  private matchRow(list: HTMLElement, m: Match, coveredRow: boolean, draftRow: boolean, ts: Threshold[], bs: Band[], cap: number): void {
    const score = scoreOf(m, ts).score;
    const chips = chipsOf(score, bs);
    const row = list.createDiv({ cls: "mf-gm-row" + (coveredRow ? " paid" : "") + (draftRow ? " draft" : "") });
    // §V69 state is never colour alone — every row says which it is.
    setTooltip(row, coveredRow ? "Covered by a batch already" : draftRow ? "Draft, not reviewed yet. It pays after you review it." : "Pending, not batched yet");
    row.createSpan({ cls: "mf-gm-n", text: String(m.n) });
    row.createSpan({ cls: "mf-gm-mon", text: m.mon || "—" });
    pips(row, chips, cap);
    row.createSpan({ cls: "mf-gm-score", text: String(score) });
    row.createSpan({ cls: "mf-gm-chips" + (chips ? "" : " zero"), text: chips ? `+${chips}` : "0" });
  }

  // ---------------- LOG SCREEN (§V62, §V71, §V72, §V98) ----------------
  // Two modes on one screen. Review: a watcher-written draft note, one match at a time, rows are
  // rewritten in place. Hand: no draft to review, a new row is appended as before. Same fields, same order.
  private renderMatch(root: HTMLElement): void {
    const p = this.plugin;
    const g = p.settings.gaming;
    const ts = p.thresholds(), bs = p.bands();
    const cap = bandCap(bs);
    const dn = this.draftId ? p.sessionOf(this.draftId) : null;
    const review = !!dn?.draft && !!dn.matches[this.draftIdx];
    const session: Session | null = review ? dn! : p.sessionOf(today());
    const id = session?.id ?? today();
    const boss = bossOf(session); // §V99
    const f = this.matchForm;
    const idx = this.draftIdx;
    const total = session?.matches.length ?? 0;
    const n = review ? idx + 1 : total + 1;
    const redraw: (() => void)[] = []; // everything that follows the form state, run by paint()

    const head = root.createDiv({ cls: "mf-add-head" });
    const back = head.createEl("button", { cls: "mf-back", text: "‹ Back" });
    back.onclick = () => { this.screen = "home"; this.render(); }; // §V72 writes nothing
    head.createSpan({ cls: "mf-add-ttl", text: review ? `Session ${id}` : `Match ${n} · ${id}` });

    // §V98 progress strip: one dot per match, dashed while a ? or a check is left
    const dots: HTMLElement[] = [];
    if (review) {
      const strip = root.createDiv({ cls: "cn-strip" });
      session!.matches.forEach((x, k) => {
        const d = strip.createEl("button", { cls: "cn-dot", attr: { "aria-label": `Match ${k + 1}` } });
        d.createEl("i");
        d.appendText(String(k + 1));
        d.onclick = () => { this.goDraftRow(session!, k); this.render(); }; // unsaved edits on this row are dropped
        dots.push(d);
      });
    }

    const ttl = root.createDiv({ cls: "cn-ttl" });
    ttl.createEl("b", { text: review ? `Match ${n} of ${total}` : "New match" });
    const state = ttl.createSpan();
    redraw.push(() => {
      const open = openOf(matchOf(f, n));
      const hard = f.farmUnk || f.ray === null || f.rayCheck;
      state.className = "mf-badge " + (open ? "todo" : "done");
      state.setText(open ? (hard ? "needs you" : "focus left") : "settled");
      state.toggle(review);
      dots.forEach((d, k) => {
        const o = k === idx ? open : openOf(session!.matches[k]);
        d.toggleClass("open", o > 0);
        d.toggleClass("done", o === 0);
        d.toggleClass("cur", k === idx);
      });
    });

    // §V76 asked once per session, inline on this screen — never a modal.
    if (g.promptFocus && session?.focus === undefined) {
      const fw = field(root, "Focus goal for this session");
      const fi = fw.createEl("input", { attr: { type: "text", placeholder: "e.g. dodge before you commit" } });
      fi.value = this.focusDraft;
      fi.oninput = () => { this.focusDraft = fi.value; };
      fw.createEl("small", { cls: "mf-hint", text: "Asked once a day. It never changes a score." });
    }

    // live readout. "points" is the threshold sum; "score" below is the in-game score. §V102
    const live = root.createDiv({ cls: "mf-live" });
    const scoreEl = live.createDiv({ cls: "mf-live-box" });
    const scoreV = scoreEl.createSpan({ cls: "mf-live-v" });
    const pointsL = scoreEl.createSpan({ cls: "mf-live-l", text: "points" });
    const chipEl = live.createDiv({ cls: "mf-live-box" });
    const chipV = chipEl.createSpan({ cls: "mf-live-v chips" });
    chipEl.createSpan({ cls: "mf-live-l", text: "chips" });
    const pipWrap = live.createDiv({ cls: "mf-live-pips" });
    const firedLab = root.createDiv({ cls: "mf-fired-lab", text: "What scored" });
    const fired = root.createDiv({ cls: "mf-fired" });
    firedLab.hide();

    // the "auto" mark disappears on the first edit of its field. §V98
    const autoMark = (parent: HTMLElement, key: string): void => {
      const el = parent.createEl("i", { cls: "au", text: "auto", attr: { title: "Filled by the watcher" } });
      redraw.push(() => el.toggle(f.auto.has(key)));
    };
    const onEnter = (el: HTMLElement): void => {
      if (review) el.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); void saveRow(); } };
    };

    // Pokémon: the 8 most recent names of the folder + free text. §V83
    const monField = root.createDiv({ cls: "cn-fld" });
    autoMark(monField.createEl("label", { text: "Pokémon" }), "mon");
    const monInput = monField.createEl("input", { cls: "cn-mon", attr: { type: "text", placeholder: "Type a name" } });
    monInput.value = f.mon;
    onEnter(monInput);
    const monRow = monField.createDiv({ cls: "mf-mons" });
    const paintMons = () => {
      monRow.empty();
      for (const name of recentMons(p.sessions)) {
        const b = monRow.createEl("button", { cls: "mf-mon" + (f.mon === name ? " on" : ""), text: name });
        b.onclick = () => { f.mon = name; f.auto.delete("mon"); monInput.value = name; paintMons(); paint(); };
      }
    };
    monInput.oninput = () => { f.mon = monInput.value; f.auto.delete("mon"); paintMons(); paint(); };
    paintMons();

    // numeric fields — typed entry and step buttons write the same state. §V71
    const numeric = (
      label: string, hint: string, key: "deaths" | "farm" | "damage" | "points", step: number, unit = "",
    ): void => {
      const [lo, hi] = CAPS[key];
      const wrap = root.createDiv({ cls: "mf-step" });
      const lab = wrap.createDiv({ cls: "mf-step-lab", text: label });
      autoMark(lab, key);
      lab.createEl("small", { text: hint });
      const ctl = wrap.createDiv({ cls: "mf-step-ctl" });
      const minus = ctl.createEl("button", { cls: "mf-step-btn", text: "−" });
      const input = ctl.createEl("input", { cls: "mf-step-val", attr: { type: "text", inputmode: "numeric" } });
      const plus = ctl.createEl("button", { cls: "mf-step-btn", text: "+" });
      if (unit) ctl.createSpan({ cls: "mf-step-unit", text: unit });
      onEnter(input);
      const get = (): number | null => f[key];
      const set = (v: number | null): void => {
        f.auto.delete(key); // §V98 an edit drops the auto mark
        if (key === "farm") { f.farmUnk = false; f.farm = v === null ? null : clamp(v, lo, hi); }
        else (f[key] as number) = clamp(v ?? 0, lo, hi);
        paint();
      };
      redraw.push(() => {
        const unk = key === "farm" && f.farmUnk; // §V95 a ? is a to-do box, never an error
        input.toggleClass("q", unk);
        input.placeholder = unk ? "?" : "";
        if (document.activeElement === input) return; // §V71 never fight the caret
        const v = get();
        input.value = v === null ? "" : String(v);
        input.toggleClass("zero", !unk && (v === null || v === 0));
      });
      minus.onclick = () => {
        const v = get();
        if (key === "farm") return set(v === null || v - step < lo ? null : v - step);
        set((v ?? 0) - step);
      };
      plus.onclick = () => {
        const v = get();
        if (key === "farm" && v === null) return set(lo);
        set((v ?? 0) + step);
      };
      input.oninput = () => {
        const t = input.value.replace(/[^\d]/g, ""); // §V71 a non-digit never lands
        input.value = t;
        set(t === "" ? (key === "farm" ? null : 0) : Number(t));
      };
      input.onblur = () => paint();
      minus.setAttr("aria-label", `Decrease ${label}`);
      plus.setAttr("aria-label", `Increase ${label}`);
    };
    numeric("Score", "The score column on the card.", "points", 10);
    numeric("Deaths", "Every death costs a tier.", "deaths", 1);
    numeric("Damage", "In thousands.", "damage", 5, "k");
    root.createDiv({ cls: "cn-div", text: "From the footage" });
    numeric(`Level at ${boss}`, "Blank if you never got there.", "farm", 1);

    // boss outcome, three ways. Tapping the value already shown confirms it. §V98
    const rayField = root.createDiv({ cls: "cn-fld" });
    const rayLab = rayField.createEl("label", { text: `${boss} outcome` });
    autoMark(rayLab, "ray");
    const rayBadge = rayLab.createSpan();
    const raySeg = rayField.createDiv({ cls: "mf-seg" });
    const rayHint = rayField.createEl("small");
    const rayBtns: [RayState, HTMLElement][] = ([["secured", "Secured"], ["stolen", "Stolen"], ["none", "Lost"]] as [RayState, string][])
      .map(([v, label]) => {
        const b = raySeg.createEl("button", { text: label });
        b.onclick = () => { f.ray = v; f.rayCheck = false; f.auto.delete("ray"); paint(); };
        return [v, b];
      });
    redraw.push(() => {
      raySeg.toggleClass("q", f.ray === null);
      for (const [v, b] of rayBtns) b.toggleClass("on", f.ray === v);
      rayBadge.className = f.rayCheck ? "mf-badge stale" : "mf-badge todo";
      rayBadge.setText(f.rayCheck ? "check" : "?");
      rayBadge.toggle(f.rayCheck || f.ray === null);
      rayHint.setText(
        f.ray === null || f.rayCheck
          ? `Check the footage, it spawns at 2:00 left.${f.rayCheck ? " Tap to confirm." : ""}`
          : "Spawns at 2:00 left.",
      );
    });

    // focus goal met? Never auto, so a draft always asks. §V95
    const focField = root.createDiv({ cls: "cn-fld" });
    focField.createEl("label", { text: "Focus goal met?" });
    const focSeg = focField.createDiv({ cls: "mf-seg" });
    const focBtns: [boolean, HTMLElement][] = ([[false, "No"], [true, "Yes"]] as [boolean, string][]).map(([v, label]) => {
      const b = focSeg.createEl("button", { text: label });
      b.onclick = () => { f.focus = v; paint(); };
      return [v, b];
    });
    focField.createEl("small", { text: session?.focus ? session.focus : "The goal you set for this session." });
    redraw.push(() => {
      focSeg.toggleClass("q", f.focus === null);
      for (const [v, b] of focBtns) b.toggleClass("on", f.focus === v);
    });

    const saveRow = async (): Promise<void> => {
      if (!review) {
        const focus = g.promptFocus && session?.focus === undefined ? this.focusDraft.trim() : undefined;
        await p.logMatch({ ...matchOf(f, n), mon: f.mon.trim() || "Unknown" }, focus);
        // §V72 the screen stays open with clear fields, ready for the next match.
        this.matchForm = blankMatch();
        this.focusDraft = "";
        this.render();
        return;
      }
      // §V100 write this row back, then let `reviewed` catch up past every row she has saved in a row
      this.savedRows.add(idx);
      let r = session!.reviewed ?? 0;
      while (this.savedRows.has(r)) r++;
      const focus = g.promptFocus && session!.focus === undefined && this.focusDraft.trim() ? this.focusDraft.trim() : undefined;
      const ok = await p.saveDraftRow(id, idx, { ...matchOf(f, n), mon: f.mon.trim() || "Unknown" }, r, focus);
      const after = p.sessionOf(id);
      if (!ok || !after) { this.screen = "home"; this.render(); return; }
      this.goDraftRow(after, Math.min(idx + 1, after.matches.length - 1));
      this.render();
    };

    const foot = root.createDiv({ cls: "mf-form-foot" });
    if (review) {
      foot.addClass("cn-nav");
      const prev = foot.createEl("button", { cls: "mf-btn btn-ghost", text: "‹ Prev" });
      prev.disabled = idx === 0;
      prev.onclick = () => { this.goDraftRow(session!, idx - 1); this.render(); };
      const next = foot.createEl("button", { cls: "mf-btn btn-primary", text: idx === total - 1 ? "Save match" : "Save & next ›" });
      next.onclick = () => { next.disabled = true; void saveRow(); };
      root.createDiv({ cls: "mf-gm-note cn-enter", text: "Enter saves and moves on." });
    } else {
      const cancel = foot.createEl("button", { cls: "mf-btn btn-ghost", text: "Cancel" });
      cancel.onclick = () => { this.screen = "home"; this.render(); }; // §V72
      const save = foot.createEl("button", { cls: "mf-btn btn-primary", text: "Save match" });
      save.onclick = () => { save.disabled = true; void saveRow(); };
    }

    const paint = (): void => {
      const m = matchOf(f, n);
      const { score, hits } = scoreOf(m, ts); // §V95 an unknown holds a neutral value, it never scores
      const chips = chipsOf(score, bs);
      scoreV.setText(String(score));
      pointsL.setText(openOf(m) ? "points so far" : "points");
      chipV.setText(String(chips));
      pipWrap.empty();
      pips(pipWrap, chips, cap);
      fired.empty();
      firedLab.toggle(hits.length > 0);
      if (!hits.length) fired.createSpan({ cls: "mf-fired-none", text: "Nothing yet. A blank match still counts as played." });
      else for (const h of hits) fired.createSpan({ cls: "mf-fired-tag", text: thLabel(h, boss) });
      for (const r of redraw) r();
    };
    paint();
  }

  // ---------------- ADD ----------------
  private renderAdd(root: HTMLElement): void {
    const head = root.createDiv({ cls: "mf-add-head" });
    const back = head.createEl("button", { cls: "mf-back", text: "‹ Back" });
    back.onclick = () => { this.editing = null; this.screen = "home"; this.render(); };
    head.createSpan({ cls: "mf-add-ttl", text: this.editing ? "Edit reward" : "New reward" });

    const f = this.form;
    const editingSlug = this.editing ? slug(this.editing.name) : null;
    const dupName = (): boolean => {
      const s = slug(f.name);
      return !!s && this.plugin.rewards.some((r) => slug(r.name) === s && slug(r.name) !== editingSlug);
    };

    // name
    const nameField = field(root, "Name");
    const nameInput = nameField.createEl("input", { attr: { type: "text", placeholder: "e.g. Noise-cancelling headphones" } });
    nameInput.value = f.name;
    const dupErr = nameField.createDiv({ cls: "mf-field-err" });
    dupErr.hide();
    nameInput.oninput = () => { f.name = nameInput.value; if (dupName()) dupErr.setText("A reward with this name already exists."), dupErr.show(); else dupErr.hide(); update(); };

    // price
    const priceField = field(root, "Price");
    const affix = priceField.createDiv({ cls: "mf-affix" });
    const priceInput = affix.createEl("input", { attr: { type: "number", placeholder: "500", min: "1" } });
    priceInput.value = f.price;
    affix.createSpan({ cls: "mf-unit", text: "chips" });
    priceInput.oninput = () => { f.price = priceInput.value; update(); };

    // servings
    const servField = field(root, "How many times?");
    const seg = servField.createDiv({ cls: "mf-seg" });
    const modes: [FormState["servingsMode"], string][] = [["one", "One-off"], ["n", "N times"], ["inf", "Infinite"]];
    const nWrap = servField.createDiv({ cls: "mf-seg-n" });
    const renderSeg = () => {
      seg.empty();
      for (const [m, label] of modes) {
        const b = seg.createEl("button", { cls: f.servingsMode === m ? "on" : "", text: label });
        b.onclick = () => { f.servingsMode = m; renderSeg(); renderN(); update(); };
      }
    };
    const renderN = () => {
      nWrap.empty();
      if (f.servingsMode === "n") {
        const nInput = nWrap.createEl("input", { attr: { type: "number", min: "2", placeholder: "3" } });
        nInput.value = f.n;
        nInput.oninput = () => { f.n = nInput.value; update(); };
      }
    };
    renderSeg(); renderN();

    // purchasable toggle
    const tog = root.createDiv({ cls: "mf-tog" });
    const lab = tog.createDiv({ cls: "mf-tog-lab" });
    lab.createSpan({ text: "Purchasable item?" });
    lab.createEl("small", { text: "An item you check out online, not an experience." });
    const sw = tog.createEl("button", { cls: "mf-switch" + (f.isPurchasable ? " on" : "") });
    const urlWrap = root.createDiv();
    const renderUrl = () => {
      urlWrap.empty();
      if (f.isPurchasable) {
        const uf = field(urlWrap, "Purchase link");
        const u = uf.createEl("input", { attr: { type: "url", placeholder: "https://store.example/item" } });
        u.value = f.url;
        u.oninput = () => { f.url = u.value; update(); };
      }
    };
    sw.onclick = () => { f.isPurchasable = !f.isPurchasable; sw.toggleClass("on", f.isPurchasable); renderUrl(); update(); };
    renderUrl();

    // thumbnail (optional)
    const thumbField = field(root, "Thumbnail image URL (optional)");
    const thumbInput = thumbField.createEl("input", { attr: { type: "url", placeholder: "https://…/image.png" } });
    thumbInput.value = f.thumb;
    thumbInput.oninput = () => { f.thumb = thumbInput.value; update(); };

    // emoji (optional) §V56 — inline error, stops save
    const emojiField = field(root, "Emoji (optional)");
    const emojiInput = emojiField.createEl("input", { attr: { type: "text", placeholder: "🎧" } });
    emojiInput.value = f.emoji;
    const emojiErr = emojiField.createDiv({ cls: "mf-field-err" });
    emojiErr.hide();
    emojiInput.oninput = () => {
      f.emoji = emojiInput.value;
      if (f.emoji.trim() && !isSingleEmoji(f.emoji.trim())) { emojiErr.setText("Enter exactly one emoji."); emojiErr.show(); }
      else emojiErr.hide();
      update();
    };

    // description (optional) §V56 — maxlength caps at 280, no live counter
    const descField = field(root, "Description (optional)");
    const descInput = descField.createEl("textarea", { attr: { maxlength: "280", rows: "2", placeholder: "Noise-cancelling, over-ear." } });
    descInput.value = f.desc;
    descInput.oninput = () => { f.desc = descInput.value; update(); };

    // footer
    const foot = root.createDiv({ cls: "mf-form-foot" });
    const cancel = foot.createEl("button", { cls: "mf-btn btn-ghost", text: "Cancel" });
    cancel.onclick = () => { this.editing = null; this.screen = "home"; this.render(); };
    const create = foot.createEl("button", { cls: "mf-btn btn-primary", text: this.editing ? "Save changes" : "Create reward" });

    const valid = (): boolean => {
      const name = f.name.trim();
      const price = parseInt(f.price || "0", 10);
      const nOk = f.servingsMode !== "n" || parseInt(f.n || "0", 10) >= 2;
      const urlOk = !f.isPurchasable || /^https?:\/\/.+/.test(f.url.trim());
      const thumbOk = !f.thumb.trim() || /^https?:\/\/.+/.test(f.thumb.trim());
      const emojiOk = !f.emoji.trim() || isSingleEmoji(f.emoji.trim()); // §V56
      return name.length > 0 && !dupName() && price >= 1 && nOk && urlOk && thumbOk && emojiOk;
    };
    const update = () => { create.disabled = !valid(); };
    update();

    create.onclick = async () => {
      if (!valid()) return;
      const servings = f.servingsMode === "one" ? 1 : f.servingsMode === "inf" ? -1 : parseInt(f.n, 10);
      const prev = this.editing;
      const r: Reward = {
        type: "reward", name: f.name.trim(), price: parseInt(f.price, 10), servings,
        // preserve counts/history when editing
        purchasedCount: prev?.purchasedCount ?? 0,
        claimedCount: prev?.claimedCount ?? 0,
        openPurchaseDates: prev?.openPurchaseDates ?? [],
        state: "available",
      };
      if (f.isPurchasable) { r.isPurchasable = true; if (f.url.trim()) r.purchaseUrl = f.url.trim(); }
      if (f.thumb.trim()) r.thumbnail = f.thumb.trim();
      if (f.emoji.trim()) r.emoji = f.emoji.trim(); // §V56 write only when non-empty
      if (f.desc.trim()) r.desc = f.desc.trim();
      if (prev?.shardCost !== undefined) r.shardCost = prev.shardCost; // §H5 not on the form yet; keep it
      if (prev) await this.plugin.updateReward(prev.name, r);
      else await this.plugin.addReward(r);
      this.editing = null;
      this.screen = "home";
      this.render();
    };
  }
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** One mark per chip, up to the per-match cap. §V62,§V69 */
function pips(parent: HTMLElement, chips: number, cap: number): void {
  const wrap = parent.createSpan({ cls: "mf-pips" });
  for (let i = 0; i < Math.max(cap, chips); i++) wrap.createEl("i", { cls: i < chips ? "on" : "" });
}

/** Whole days between two ISO dates, or null when the id is not a date. §V81 */
function daysAgo(id: string, todayIso: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(id)) return null;
  return Math.round((Date.parse(todayIso) - Date.parse(id)) / 86400000);
}

/** The 8 most recent Pokémon names from the session notes, newest-first. §V83 */
function recentMons(sessions: { session: Session }[]): string[] {
  const out: string[] = [];
  for (const { session } of sessions) { // already newest-first
    for (let i = session.matches.length - 1; i >= 0; i--) {
      const name = session.matches[i].mon.trim();
      if (name && !out.includes(name)) out.push(name);
      if (out.length >= 8) return out;
    }
  }
  return out;
}

function field(root: HTMLElement, label: string): HTMLElement {
  const wrap = root.createDiv({ cls: "mf-field" });
  wrap.createEl("label", { text: label });
  return wrap;
}
function itemLink(parent: HTMLElement, r: Reward): void {
  if (!r.purchaseUrl) return;
  const a = parent.createEl("a", { cls: "mf-itemlink", text: "View item ↗", href: r.purchaseUrl });
  a.setAttr("target", "_blank");
  a.setAttr("rel", "noopener");
}
function priceEl(parent: HTMLElement, price: number): void {
  const el = parent.createSpan({ cls: "mf-price", text: fmt(price) });
  el.createSpan({ cls: "u", text: " chips" });
}
// §V54 slot order: thumbnail → emoji → nothing. Chosen from data, not runtime image state.
function thumbEl(parent: HTMLElement, r: Reward): void {
  if (r.thumbnail) {
    const img = parent.createEl("img", { cls: "mf-thumb", attr: { src: r.thumbnail, alt: "", loading: "lazy" } });
    img.onerror = () => img.remove(); // broken image → text-only; emoji is NOT a fallback (§V54)
    return;
  }
  if (r.emoji) parent.createDiv({ cls: "mf-thumb-emoji", text: r.emoji });
}
// §V55 two-line CSS clamp; omitted when absent.
function descEl(body: HTMLElement, r: Reward): void {
  if (r.desc) body.createDiv({ cls: "mf-desc", text: r.desc });
}
function hasThumbSlot(r: Reward): boolean {
  return !!r.thumbnail || !!r.emoji; // §V54 emoji tile also earns the has-thumb layout
}
// §V styled desc popover on card click; one at a time, dismissed on outside click.
function showDescPopover(text: string, x: number, y: number): void {
  document.querySelectorAll(".mf-desc-pop").forEach((n) => n.remove());
  const pop = document.body.createDiv({ cls: "mf-desc-pop", text });
  const r = pop.getBoundingClientRect();
  pop.style.left = Math.max(8, Math.min(x, window.innerWidth - r.width - 8)) + "px";
  pop.style.top = Math.min(y + 12, window.innerHeight - r.height - 8) + "px";
  const close = (e: MouseEvent) => {
    if (!pop.contains(e.target as Node)) { pop.remove(); document.removeEventListener("mousedown", close); }
  };
  window.setTimeout(() => document.addEventListener("mousedown", close), 0);
}

// Delete-confirm dialog — no quick delete; destructive action uses mod-warning.
class ConfirmModal extends Modal {
  constructor(app: App, private name: string, private onConfirm: () => void) {
    super(app);
  }
  onOpen(): void {
    this.titleEl.setText("Delete reward");
    this.contentEl.createEl("p", { text: `Delete “${this.name}”? This removes it from the shop and can't be undone.` });
    const row = this.contentEl.createDiv({ cls: "mf-form-foot" });
    const cancel = row.createEl("button", { cls: "mf-btn btn-ghost", text: "Cancel" });
    cancel.onclick = () => this.close();
    const del = row.createEl("button", { cls: "mf-btn mod-warning", text: "Delete" });
    del.onclick = () => { this.close(); this.onConfirm(); };
  }
  onClose(): void { this.contentEl.empty(); }
}
