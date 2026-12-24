// Verdict on a finished session report (data.json from scripts/core-session.mjs): integrity, functionality,
// correctness and success. Integrity / functionality / correctness are pass-or-fail facts about the run; success is
// measured against explicit targets and is reported as measured, never adjusted to pass.
export const DEFAULT_TARGETS = Object.freeze({ minPf: 1.25, minOrders: 500, minGroupOrders: 30 });

const num = (x) => (typeof x === "number" && Number.isFinite(x) ? x : null);
const fmt = (x, d = 2) => (x === null || x === undefined ? "–" : Number(x).toFixed(d));

export function sessionVerdict(data, opts = {}) {
  const t = { ...DEFAULT_TARGETS, ...opts };
  const rows = [];
  const add = (group, name, ok, detail) => rows.push({ group, name, ok: !!ok, detail });
  const total = data?.total ?? {};
  const engine = data?.engine ?? {};
  const hours = Array.isArray(data?.hours) ? data.hours : [];

  // integrity: the report's own cross-checks (hourly sums = totals, ledgers conserved …)
  const checks = Array.isArray(data?.checks) ? data.checks : [];
  const failed = checks.filter((c) => !c.ok);
  add("integrity", "report's own checks all ok", checks.length > 0 && failed.length === 0 && data?.checksOk === true,
    `${checks.length - failed.length}/${checks.length} ok${failed.length ? `; failing: ${failed.map((c) => c.name).join(", ")}` : ""}`);

  // functionality: every stage produced something and the window is the requested one
  const win = data?.window;
  add("functionality", "window covers the requested run", !!win && num(win.runH) > 0 && hours.length >= win.runH,
    `${hours.length} hourly rows for ${win?.runH ?? "?"} h`);
  const nSym = Array.isArray(data?.symbols) ? data.symbols.length : 0;
  if (opts.symbols !== undefined) add("functionality", "full symbol universe loaded", nSym === opts.symbols, `${nSym}/${opts.symbols} symbols`);
  add("functionality", "Base evaluated and passed configs", num(engine.baseEvaluated) > 0 && num(engine.basePassed) > 0,
    `Base ${engine.basePassed ?? 0}/${engine.baseEvaluated ?? 0} passed`);
  add("functionality", "Main promoted pairs", num(engine.mainPairs) > 0, `${engine.mainPairs ?? 0} pairs`);
  add("functionality", "Real validated configs", num(engine.real) > 0, `${engine.real ?? 0} configs`);
  add("functionality", "the engine computed", num(engine.computes) > 0, `${engine.computes ?? 0} computes`);
  add("functionality", "orders were executed", num(total.orders) > 0, `${total.orders ?? 0} orders`);

  // correctness: arithmetic that must hold on any run
  const sumNet = hours.reduce((a, h) => a + (num(h.net) ?? 0), 0);
  if (hours.length && num(total.net) !== null)
    add("correctness", "Σ hourly net = total net", Math.abs(sumNet - total.net) <= 1e-6 * Math.max(1, Math.abs(total.net)) + 1e-4,
      `${fmt(sumNet, 4)} vs ${fmt(total.net, 4)}`);
  if (num(total.gp) !== null && num(total.gl) !== null && num(total.net) !== null)
    add("correctness", "net = gross profit − gross loss", Math.abs(total.gp - total.gl - total.net) <= 1e-4 * Math.max(1, Math.abs(total.net)) + 1e-4,
      `${fmt(total.gp)} − ${fmt(total.gl)} vs ${fmt(total.net)}`);
  if (num(total.gl) > 0 && num(total.pf) !== null)
    add("correctness", "PF = gross profit ÷ gross loss", Math.abs(total.gp / total.gl - total.pf) <= 1e-3 * Math.max(1, total.pf), `${fmt(total.gp / total.gl, 4)} vs ${fmt(total.pf, 4)}`);
  if (num(total.wins) !== null && num(total.losses) !== null && num(total.orders) !== null)
    add("correctness", "closed orders = wins + losses (+ flat)", total.wins + total.losses <= total.orders, `${total.wins}+${total.losses} ≤ ${total.orders}`);
  if (num(total.balanceEnd) !== null && num(data?.settings?.balance0) !== null && num(total.net) !== null)
    add("correctness", "end balance = start balance + net", Math.abs(data.settings.balance0 + total.net - total.balanceEnd) <= 1e-3 * data.settings.balance0, `${fmt(data.settings.balance0 + total.net)} vs ${fmt(total.balanceEnd)}`);

  // success: measured against the targets; a miss is reported, never waived
  const pfOk = (pf, n) => num(pf) !== null && pf >= t.minPf && n >= t.minGroupOrders;
  add("success", `final PF ≥ ${t.minPf}`, num(total.pf) !== null && total.pf >= t.minPf, `PF ${fmt(total.pf)} (net ${fmt(total.net)})`);
  add("success", `orders ≥ ${t.minOrders}`, num(total.orders) >= t.minOrders, `${total.orders ?? 0} orders, ${total.positions ?? 0} positions`);
  for (const [key, label] of [["ranges", "range"], ["classes", "class"], ["types", "type"]]) {
    const g = (data?.[key] ?? []).filter((r) => num(r.n) >= t.minGroupOrders);
    if (!g.length) continue;
    const good = g.filter((r) => pfOk(r.pf, r.n));
    add("success", `every ${label} with ≥ ${t.minGroupOrders} orders at PF ≥ ${t.minPf}`, good.length === g.length,
      g.map((r) => `${r.key} ${fmt(r.pf)} (${r.n})`).join(" · "));
  }
  const greenH = hours.filter((h) => num(h.net) > 0).length, activeH = hours.filter((h) => num(h.orders) > 0).length;
  add("success", "profitable in a majority of active hours", activeH > 0 && greenH / activeH > 0.5, `${greenH}/${activeH} active hours net > 0`);

  const groups = {};
  for (const r of rows) (groups[r.group] ??= []).push(r);
  const summary = Object.fromEntries(Object.entries(groups).map(([g, rs]) => [g, { pass: rs.filter((r) => r.ok).length, total: rs.length }]));
  return { rows, summary, targets: t, allFactsPass: ["integrity", "functionality", "correctness"].every((g) => (groups[g] ?? []).every((r) => r.ok)), successPass: (groups.success ?? []).every((r) => r.ok) };
}

export function verdictMarkdown(v) {
  const out = ["| Group | Check | Result | Detail |", "|---|---|---|---|"];
  for (const r of v.rows) out.push(`| ${r.group} | ${r.name} | ${r.ok ? "PASS" : "FAIL"} | ${r.detail.replace(/\|/g, "/")} |`);
  return out.join("\n");
}
