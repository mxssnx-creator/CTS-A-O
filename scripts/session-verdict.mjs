#!/usr/bin/env node
// node scripts/session-verdict.mjs docs/session-3d-60/data.json [--symbols 60] [--min-pf 1.25] [--min-orders 500] [--out verdict.md]
import { readFileSync, writeFileSync } from "node:fs";
import { sessionVerdict, verdictMarkdown } from "./lib/session-success.mjs";
const a = process.argv.slice(2), file = a.find((x) => !x.startsWith("--"));
const arg = (n) => { const i = a.indexOf(`--${n}`); return i >= 0 ? a[i + 1] : undefined; };
if (!file) { process.stderr.write("usage: session-verdict.mjs data.json [--symbols N] [--min-pf X] [--min-orders N] [--out f.md]\n"); process.exit(2); }
const o = {};
if (arg("symbols")) o.symbols = Number(arg("symbols"));
if (arg("min-pf")) o.minPf = Number(arg("min-pf"));
if (arg("min-orders")) o.minOrders = Number(arg("min-orders"));
const v = sessionVerdict(JSON.parse(readFileSync(file, "utf8")), o);
const md = verdictMarkdown(v) + `\n\n${Object.entries(v.summary).map(([g, s]) => `${g} ${s.pass}/${s.total}`).join(" · ")}\n`;
if (arg("out")) writeFileSync(arg("out"), md); else process.stdout.write(md);
process.exit(v.allFactsPass ? (v.successPass ? 0 : 1) : 3);
