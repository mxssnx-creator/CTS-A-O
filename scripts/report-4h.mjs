// Standalone 4-hour report of a session dump (scripts/core-session.mjs --dump ... --html DIR).
//   node --experimental-strip-types scripts/report-4h.mjs --dump raw.json --data html/data.json --out report.html
// Every figure comes from the dump's modeled orders (already net of the modeled round-trip cost) and the report
// data of the same run; nothing is recomputed from prices. PF = gross gains / gross losses of the engine's unit returns (the
// session report's primary PF basis), so PF 1.00 is breakeven after cost.
import { readFileSync, writeFileSync } from "node:fs";
import { readSessionDump } from "./lib/session-dump.mjs";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1] : d;
};
const dump = await readSessionDump(arg("dump"));
const data = JSON.parse(readFileSync(arg("data"), "utf8"));
const H = 3_600_000;
const { startT, endT } = data.window;

// the engine's own unit return (stats.ts modeledUnitReturn): the basis of the session report's primary PF
const { modeledUnitReturn } = await import("../src/core/metrics/stats.ts");
const trades = [];
for await (const x of dump.trades) trades.push(x);
trades.sort((a, b) => a.exitT - b.exitT);

const stat = () => ({ n: 0, w: 0, gp: 0, gl: 0 });
const add = (a, r) => {
  a.n++;
  if (r > 0) {
    a.w++;
    a.gp += r;
  } else a.gl -= r;
  return a;
};
const merge = (a, b) => {
  a.n += b.n;
  a.w += b.w;
  a.gp += b.gp;
  a.gl += b.gl;
  return a;
};
const blockOf = (t) => Math.min(Math.ceil((endT - startT) / (4 * H)) - 1, Math.max(0, Math.floor((t - startT) / (4 * H))));
const rangeName = { mn: "Minimal", sh: "Short", gn: "General", lg: "Long", mc: "Micro", lr: "Low-Range" };
const meta = (cfg) => {
  const [bot, ind] = cfg.split("|");
  const tag = cfg.match(/\|(mc|mn|mp|sh|gn|lg|lr)(?:\||$)/)?.[1];
  const m = /\|tp([\d.]+)\|sl([\d.]+)\|tr([\d.]+)\|h([\d.]+)/.exec(cfg);
  return {
    bot,
    ind: ind ?? "?",
    range: tag ? rangeName[tag] : String(ind).startsWith("sig-") ? "Signals" : "Wide",
    tp: m ? +m[1] : null,
    sl: m ? +m[2] : null,
    tr: m ? +m[3] : null,
    hold: m ? +m[4] : null,
  };
};

const nB = Math.ceil((endT - startT) / (4 * H));
const blocks = Array.from({ length: nB }, (_, i) => ({
  t: startT + i * 4 * H,
  to: Math.min(endT, startT + (i + 1) * 4 * H),
  all: stat(),
  opened: 0,
  types: {},
  ranges: {},
  inds: {},
  sides: {},
  exits: {},
  funnel: {},
  greenH: 0,
  redH: 0,
  flatH: 0,
}));
const by = { type: {}, range: {}, ind: {}, side: {}, sym: {}, exit: {}, step: {}, hold: {} };
const bump = (o, k, r) => add((o[k] ??= stat()), r);
const hourNet = new Map();
const hourly = new Map();
const rows = [];
for (const x of trades) {
  const r = modeledUnitReturn(x);
  const m = meta(x.cfg);
  const b = blocks[blockOf(x.exitT)];
  add(b.all, r);
  const type = x.kind ?? "?";
  const side = x.side > 0 ? "Long" : "Short";
  bump(b.types, type, r);
  bump(b.ranges, m.range, r);
  bump(b.inds, m.ind, r);
  bump(b.sides, side, r);
  bump(by.type, type, r);
  bump(by.range, m.range, r);
  bump(by.ind, m.ind, r);
  bump(by.side, side, r);
  bump(by.sym, x.sym, r);
  bump(by.exit, x.reason ?? "close", r);
  // one step is 0.1 % of price; a trailing-only id has no target and is stepped by its trailing distance
  if (m.tp !== null) bump(by.step, Math.floor((m.tp > 0 ? m.tp : m.tr) * 10 + 1e-9), r);
  if (m.hold !== null) bump(by.hold, m.hold, r);
  blocks[blockOf(x.entryT)].opened++;
  const hk = Math.floor((x.exitT - startT) / H);
  hourNet.set(hk, (hourNet.get(hk) ?? 0) + r);
  add(hourly.get(hk) ?? hourly.set(hk, stat()).get(hk), r);
  rows.push([x.entryT, x.exitT, x.sym, side, type, m.range, m.ind, m.tp, m.sl, m.tr, m.hold, +(x.vol ?? 1).toFixed(3), x.entry, x.exit, x.reason ?? "close", +(r * 100).toFixed(4)]);
}
const nH = Math.ceil((endT - startT) / H);
let green = 0,
  red = 0,
  empty = 0;
for (let h = 0; h < nH; h++) {
  const b = blocks[blockOf(startT + h * H)];
  const v = hourNet.get(h);
  if (v === undefined) {
    empty++;
    b.flatH++;
  } else if (v > 0) {
    green++;
    b.greenH++;
  } else {
    red++;
    b.redH++;
  }
}

// stage funnel per block (hourly arrays of the dump: every config of the pairs, then the seated ones)
const F = dump.funnel ?? {};
const stageKeys = [
  ["beforeBase", "Before Base"],
  ["afterBase", "After Base"],
  ["pool", "Configs of passed pairs"],
  ["seated", "Seated (validated)"],
];
for (const [k] of stageKeys)
  (F[k] ?? []).forEach((s, h) => {
    const b = blocks[blockOf(startT + h * H)];
    merge((b.funnel[k] ??= stat()), s);
  });

const total = trades.reduce((a, x) => add(a, modeledUnitReturn(x)), stat());
const out = {
  meta: {
    startT,
    endT,
    symbols: Array.isArray(data.symbols) ? data.symbols.length : data.symbols,
    cost: data.settings?.cost,
    preH: data.settings?.preH,
    runH: data.settings?.runH,
    orders: trades.length,
    checksOk: data.checksOk,
    checks: data.checks?.length,
    balance0: data.settings?.book?.balance,
    endBalance: data.total?.balance ?? data.hours?.at(-1)?.balance,
    maxDd: Math.max(...(data.hours ?? []).map((h) => h.maxDdPctSoFar ?? 0)),
    marketData: data.marketDataLabel,
  },
  stageKeys,
  total,
  hours: { green, red, empty, all: nH },
  blocks,
  by,
  baseByRange: data.engine?.baseByRange ?? [],
  engine: {
    baseEvaluated: data.engine?.baseEvaluated,
    basePassed: data.engine?.basePassed,
    tapes: data.engine?.tapes,
    real: data.engine?.real,
    evalStats: data.evalStats,
    funnelCounts: F.counts,
  },
  hourCurve: (data.hours ?? []).map((h) => [h.t, h.equity, h.balance, h.net]),
  rows,
};

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CTS-A-O trade sim: 4-hour results</title><style>
:root{color-scheme:light;--bg:#f6f6f4;--s:#fff;--bd:#dddcd6;--tx:#111;--mu:#62615c;--pos:#1f6fc4;--neg:#c93b3a;--hd:#efeeea}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#121211;--s:#1b1b1a;--bd:#33332f;--tx:#f2f2ee;--mu:#a3a29a;--pos:#5b9ff0;--neg:#f07170;--hd:#242422}}
body{margin:0;background:var(--bg);color:var(--tx);font:14px/1.45 system-ui,sans-serif}main{max-width:1180px;margin:auto;padding:20px 14px 60px}
h1{font-size:21px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 6px}.mu{color:var(--mu)}
.k{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}.k div{background:var(--s);border:1px solid var(--bd);border-radius:8px;padding:8px 12px;min-width:120px}.k b{display:block;font-size:19px}
.tw{overflow:auto;border:1px solid var(--bd);border-radius:8px;background:var(--s);max-height:640px}
table{border-collapse:collapse;width:100%;font-size:12.5px;font-variant-numeric:tabular-nums}th,td{padding:4px 8px;text-align:right;white-space:nowrap;border-bottom:1px solid var(--bd)}th:first-child,td:first-child,.l{text-align:left}th{position:sticky;top:0;background:var(--hd)}
.pos{color:var(--pos)}.neg{color:var(--neg)}select,input{font:inherit;background:var(--s);color:var(--tx);border:1px solid var(--bd);border-radius:6px;padding:3px 7px}
svg{width:100%;height:180px;background:var(--s);border:1px solid var(--bd);border-radius:8px}
</style></head><body><main id="m"></main><script>
const D=${JSON.stringify(out).replace(/</g, "\\u003c")};
const $=(h)=>h, f=(v,d=2)=>Number.isFinite(v)?v.toFixed(d):"–";
const dt=(t)=>new Date(t).toISOString().slice(5,16).replace("T"," ");
const pf=(s)=>!s||!s.n?"–":s.gl>0?f(s.gp/s.gl):s.gp>0?"no loss":"–";
const net=(s)=>s&&s.n?(s.gp-s.gl)*100:0;
const sp=(v,d=1)=>'<span class="'+(v>0?"pos":v<0?"neg":"")+'">'+f(v,d)+'</span>';
const pfc=(s)=>{const p=s&&s.n&&s.gl>0?s.gp/s.gl:s&&s.gp>0?9:null;return p===null?"–":'<span class="'+(p>1?"pos":p<1?"neg":"")+'">'+pf(s)+'</span>'};
const esc=(s)=>String(s).replace(/[&<>"]/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const table=(head,rows)=>'<div class="tw"><table><thead><tr>'+head.map(h=>'<th>'+h+'</th>').join("")+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map(c=>'<td>'+c+'</td>').join("")+'</tr>').join("")+'</tbody></table></div>';
const M=D.meta,T=D.total,hrs=D.hours;
let h='<h1>Modeled trade simulation: '+M.symbols+' symbols</h1><p class="mu">Prehistory '+M.preH+' h, trade window '+M.runH+' h: '+dt(M.startT)+' → '+dt(M.endT)+' UTC. Round-trip cost '+f(M.cost*100,2)+' % per position. Modeled orders on recorded BingX 1-minute candles: no exchange order was placed. '+(M.checksOk?'Report checks passed ('+M.checks+').':'Report checks FAILED.')+'</p>';
h+='<div class="k">'+[["Executed orders",T.n],["PF after cost",pf(T)],["Net (Σ unit %)",sp(net(T))],["Win rate",f(100*T.w/Math.max(1,T.n),1)+" %"],["Profitable hours",hrs.green+" / "+(hrs.green+hrs.red)+" with closes"],["Red hours",hrs.red],["Hours without closes",hrs.empty],["Balance","$"+f(M.balance0)+" → $"+f(M.endBalance,3)],["Max equity drawdown",f(M.maxDd,2)+" %"]].map(([l,v])=>'<div><span class="mu">'+l+'</span><b>'+v+'</b></div>').join("")+'</div>';
{const c=D.hourCurve;if(c.length){const v=c.map(x=>x[1]),mn=Math.min(...v),mx=Math.max(...v),X=(i)=>i/(c.length-1)*1000,Y=(y)=>170-(y-mn)/((mx-mn)||1)*160;h+='<h2>Equity, hour by hour ($'+f(mn,3)+' to $'+f(mx,3)+')</h2><svg viewBox="0 0 1000 180" preserveAspectRatio="none"><polyline fill="none" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke" points="'+c.map((x,i)=>X(i)+","+Y(x[1])).join(" ")+'"/></svg>'}}
h+='<h2>Every 4 hours</h2>'+table(["From (UTC)","Opened","Closed","Win %","PF","Net %","Cum net %","Cum PF","Green / red / empty h"],(()=>{let c={n:0,w:0,gp:0,gl:0};return D.blocks.map(b=>{c.n+=b.all.n;c.gp+=b.all.gp;c.gl+=b.all.gl;return[dt(b.t),b.opened,b.all.n,b.all.n?f(100*b.all.w/b.all.n,1):"–",pfc(b.all),sp(net(b.all)),sp(net(c)),pfc(c),b.greenH+" / "+b.redH+" / "+b.flatH]})})());
h+='<h2>Stages every 4 hours (orders @ PF)</h2><p class="mu">Closes inside the block at unit volume. "Before Base" and "After Base" are each pair at its default protection; the pool is every config of the passed pairs; seated configs passed the last-N gates; executed is the portfolio book.</p>'+table(["From (UTC)",...D.stageKeys.map(k=>k[1]),"Executed"],D.blocks.map(b=>[dt(b.t),...D.stageKeys.map(([k])=>b.funnel[k]&&b.funnel[k].n?b.funnel[k].n+" @ "+pfc(b.funnel[k]):"–"),b.all.n+" @ "+pfc(b.all)]));
const cols=(key)=>{const names=Object.keys(D.by[key==="types"?"type":key==="ranges"?"range":"side"]).sort();return table(["From (UTC)",...names],D.blocks.map(b=>[dt(b.t),...names.map(n=>b[key][n]?b[key][n].n+" @ "+pfc(b[key][n])+" ("+sp(net(b[key][n]))+")":"–")]))};
h+='<h2>Strategy types every 4 hours: orders @ PF (net %)</h2>'+cols("types");
h+='<h2>Ranges every 4 hours</h2>'+cols("ranges");
h+='<h2>Long / short every 4 hours</h2>'+cols("sides");
const g=(title,o,sort)=>'<h2>'+title+'</h2>'+table([title,"Orders","Win %","PF","Net %"],Object.entries(o).sort(sort||((a,b)=>net(b[1])-net(a[1]))).map(([k,s])=>[esc(k),s.n,f(100*s.w/s.n,1),pfc(s),sp(net(s))]));
h+=g("Strategy type",D.by.type)+g("Range",D.by.range)+g("Take-profit step (0.1 % each)",D.by.step,(a,b)=>a[0]-b[0])+g("Max hold (hours)",D.by.hold,(a,b)=>a[0]-b[0])+g("Side",D.by.side)+g("Exit reason",D.by.exit)+g("Indication",D.by.ind)+g("Symbol",D.by.sym);
h+='<h2>Base stage by range</h2>'+table(["Range","On","Min PF","Evaluated","Passed","Passed pooled PF (prehistory)","Median PF of passed"],D.baseByRange.map(r=>[r.range,r.enabled?"yes":"no",f(r.minPf),r.evaluated,r.passed,f(r.pfPassedPooled),f(r.pfPassedMedian)]));
h+='<p class="mu">Base '+D.engine.basePassed+' of '+D.engine.baseEvaluated+' pairs passed; '+(D.engine.tapes||0).toLocaleString("en-US")+' config histories built; '+(D.engine.evalStats?D.engine.evalStats.passed.toLocaleString("en-US"):"–")+' passed the gates at the start of the trade window. Base figures are prehistory results, not a forecast.</p>';
h+='<h2>Every executed order</h2><p><select id="ft"><option value="">all types</option></select> <select id="fr"><option value="">all ranges</option></select> <input id="fs" placeholder="symbol or indication"> <span id="fc" class="mu"></span> <button id="pv">‹</button> <button id="nx">›</button></p><div id="ot"></div>';
document.getElementById("m").innerHTML=h;
const R=D.rows;let page=0;const P=200;
for(const [id,i] of [["ft",4],["fr",5]])for(const v of [...new Set(R.map(r=>r[i]))].sort())document.getElementById(id).add(new Option(v,v));
function draw(){const t=ft.value,rg=fr.value,q=fs.value.toLowerCase();const list=R.filter(r=>(!t||r[4]===t)&&(!rg||r[5]===rg)&&(!q||(r[2]+" "+r[6]).toLowerCase().includes(q)));page=Math.max(0,Math.min(page,Math.ceil(list.length/P)-1));
fc.textContent=list.length+" orders, page "+(page+1)+" of "+Math.max(1,Math.ceil(list.length/P));
ot.innerHTML=table(["Entry","Exit","Symbol","Side","Type","Range","Indication","TP %","SL %","Trail %","Max hold h","Volume","Entry price","Exit price","Exit by","Net %"],list.slice(page*P,(page+1)*P).map(r=>[dt(r[0]),dt(r[1]),esc(r[2]),r[3],r[4],r[5],esc(r[6]),f(r[7]),f(r[8]),f(r[9]),r[10],r[11],r[12],r[13],r[14],sp(r[15],3)]))}
for(const e of [ft,fr,fs])e.oninput=()=>{page=0;draw()};pv.onclick=()=>{page--;draw()};nx.onclick=()=>{page++;draw()};draw();
</script></body></html>`;
writeFileSync(arg("out", "report-4h.html"), html);
console.log(`orders ${trades.length} · PF ${total.gl ? (total.gp / total.gl).toFixed(3) : "–"} · net ${((total.gp - total.gl) * 100).toFixed(1)} % · hours green ${green} red ${red} empty ${empty}`);
