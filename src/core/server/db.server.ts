// In-memory SQLite (node:sqlite) for Core v2. One process-wide instance (HMR-safe via globalThis).
// Optional snapshot: VACUUM INTO a file on an interval, restored on boot (CTS_CORE_SNAPSHOT=path).
import { DatabaseSync, backup, type StatementSync } from "node:sqlite";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS symbols (sym TEXT PRIMARY KEY, last REAL, quote_vol REAL, change_pct REAL, bars INTEGER DEFAULT 0, first_t INTEGER, last_t INTEGER, at INTEGER);
CREATE TABLE IF NOT EXISTS candles (sym TEXT NOT NULL, t INTEGER NOT NULL, o REAL, h REAL, l REAL, c REAL, v REAL, PRIMARY KEY (sym, t)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS results (
  id TEXT PRIMARY KEY, stage INTEGER, bot TEXT, ind TEXT, tp REAL, sl REAL, trail REAL, hold INTEGER,
  n INTEGER, pf REAL, net REAL, wr REAL, mdd REAL, ddt REAL, gh REAL, tph REAL,
  is_n INTEGER, is_pf REAL, is_net REAL, score REAL, rank INTEGER, armed INTEGER DEFAULT 0,
  best_n INTEGER, oos_n INTEGER, oos_pf REAL, oos_net REAL, oos_ddt REAL, lastn_ok INTEGER, eval_pass REAL, eval_ok INTEGER,
  by_sym TEXT, at INTEGER);
CREATE INDEX IF NOT EXISTS results_stage ON results(stage, score DESC);
CREATE TABLE IF NOT EXISTS lastn (cfg TEXT NOT NULL, n INTEGER NOT NULL, part TEXT NOT NULL, taken INTEGER, pf REAL, net REAL, ddt REAL, score REAL, PRIMARY KEY (cfg, n, part)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS evals (id INTEGER PRIMARY KEY AUTOINCREMENT, cfg TEXT NOT NULL, at INTEGER NOT NULL, win TEXT NOT NULL, n INTEGER, pf REAL, net REAL, ddt REAL, wr REAL, pass INTEGER);
CREATE INDEX IF NOT EXISTS evals_cfg ON evals(cfg, at);
CREATE TABLE IF NOT EXISTS tapes (cfg TEXT NOT NULL, sym TEXT NOT NULL, side INTEGER, entry_t INTEGER NOT NULL, exit_t INTEGER, entry REAL, exit REAL, r REAL, reason TEXT, bars INTEGER, PRIMARY KEY (cfg, sym, side, entry_t)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS sim_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, start_t INTEGER, end_t INTEGER, n INTEGER, pf REAL, net REAL, gh REAL, tph REAL, ddt REAL, stable INTEGER, opts TEXT, blocks TEXT, hourly TEXT);
CREATE TABLE IF NOT EXISTS paper_trades (cfg TEXT NOT NULL, sym TEXT NOT NULL, side INTEGER, entry_t INTEGER NOT NULL, exit_t INTEGER, entry REAL, exit REAL, r REAL, pnl REAL, reason TEXT, first_at INTEGER, unit_r REAL, PRIMARY KEY (cfg, sym, side, entry_t)) WITHOUT ROWID;
-- held_px / entry / exit: the executable record (relation.ts) — the price when the book adopted the position, the sim's entry and exit
CREATE TABLE IF NOT EXISTS paper_book_trades (cfg TEXT NOT NULL, sym TEXT NOT NULL, side INTEGER, entry_t INTEGER NOT NULL, exit_t INTEGER, r REAL, vol REAL, reason TEXT, held_at INTEGER, at INTEGER, held_px REAL, entry REAL, exit REAL, mult REAL, unit_r REAL, owned_notional_usd REAL, PRIMARY KEY (cfg, sym, side, entry_t)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS paper_book_trades_exit ON paper_book_trades (exit_t);
CREATE INDEX IF NOT EXISTS paper_book_trades_lane_exit ON paper_book_trades (cfg,sym,side,exit_t DESC,entry_t DESC) WHERE reason != 'dropped';
CREATE INDEX IF NOT EXISTS paper_book_trades_ambiguous ON paper_book_trades (exit_t) WHERE reason != 'dropped' AND exit_t IS NOT NULL AND (trim(cfg)='' OR trim(sym)='' OR coalesce(side,0) NOT IN (-1,1));
CREATE INDEX IF NOT EXISTS paper_book_trades_invalid_clock ON paper_book_trades (cfg,sym,side) WHERE reason != 'dropped' AND exit_t IS NOT NULL AND (typeof(exit_t) NOT IN ('integer','real') OR exit_t NOT BETWEEN -1.7976931348623157e308 AND 1.7976931348623157e308);
CREATE INDEX IF NOT EXISTS paper_trades_exit ON paper_trades (exit_t);
CREATE TABLE IF NOT EXISTS paper_positions (cfg TEXT NOT NULL, sym TEXT NOT NULL, side INTEGER, entry_t INTEGER, entry REAL, stop REAL, target REAL, mtm REAL, at INTEGER, PRIMARY KEY (cfg, sym, side)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS live_orders (coid TEXT PRIMARY KEY, cfg TEXT, sym TEXT, side INTEGER, kind TEXT, qty REAL, px REAL, status TEXT, msg TEXT, at INTEGER);
CREATE INDEX IF NOT EXISTS live_orders_cfg_kind ON live_orders (cfg, kind);
-- A durable submission order is independent of millisecond clock ties and INSERT OR REPLACE rowid changes.
CREATE TABLE IF NOT EXISTS live_submission_sequence (seq INTEGER PRIMARY KEY AUTOINCREMENT, coid TEXT NOT NULL UNIQUE, k TEXT NOT NULL, kind TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS live_submission_sequence_key ON live_submission_sequence (k, kind, seq);
-- the time windows of the statistics and the desk report (at >= ?) scan these without an index
CREATE INDEX IF NOT EXISTS live_orders_at ON live_orders (at);
CREATE TABLE IF NOT EXISTS live_fills (coid TEXT PRIMARY KEY, sym TEXT, side INTEGER, kind TEXT, qty REAL, ref_px REAL, fill_px REAL, fee REAL, fee_known INTEGER, at INTEGER);
CREATE INDEX IF NOT EXISTS live_fills_at ON live_fills (at);
CREATE TABLE IF NOT EXISTS venue_income (scope TEXT NOT NULL, id TEXT NOT NULL, asset TEXT NOT NULL, type TEXT NOT NULL, sym TEXT NOT NULL, trade_id TEXT, at INTEGER NOT NULL, amount REAL NOT NULL, PRIMARY KEY(scope,asset,type,id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS venue_income_scope_at ON venue_income(scope,at);
-- px_src: where the exit price comes from (fill / history / bar / ticker; NULL on rows from before it was recorded)
CREATE TABLE IF NOT EXISTS live_lane_trades (id TEXT NOT NULL, exit_t INTEGER NOT NULL, cfg TEXT NOT NULL, sym TEXT, side INTEGER, entry_t INTEGER, entry REAL, exit REAL, r REAL, reason TEXT, px_src TEXT, processed_stage TEXT, processed_policy TEXT, PRIMARY KEY (id, exit_t)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS live_lane_trades_exit ON live_lane_trades (exit_t);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, level TEXT NOT NULL, msg TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS events_at ON events (at);
CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, started INTEGER, ended INTEGER, items INTEGER, ms REAL, note TEXT);
`;

const TABLES = [
  "kv",
  "symbols",
  "candles",
  "results",
  "lastn",
  "evals",
  "tapes",
  "sim_runs",
  "paper_trades",
  "paper_book_trades",
  "paper_positions",
  "live_orders",
  "live_submission_sequence",
  "live_fills",
  "venue_income",
  "live_lane_trades",
  "events",
  "runs",
];

/**
 * Columns added to a table after it existed: a database created by an older module version (hot reload) gets them
 * (CREATE TABLE IF NOT EXISTS leaves an existing table as it is); a snapshot restores into them as NULL.
 */
const ADDED_COLUMNS: ReadonlyArray<readonly [table: string, column: string, type: string]> = [
  ["paper_book_trades", "held_px", "REAL"],
  ["paper_book_trades", "entry", "REAL"],
  ["paper_book_trades", "exit", "REAL"],
  ["paper_book_trades", "mult", "REAL"],
  ["live_lane_trades", "px_src", "TEXT"],
  ["live_lane_trades", "processed_stage", "TEXT"],
  ["live_lane_trades", "processed_policy", "TEXT"],
];
function addColumns(db: DatabaseSync) {
  for (const [t, c, type] of ADDED_COLUMNS) {
    const have = db.prepare("SELECT name FROM pragma_table_info(?)").all(t).map((r) => String((r as { name: string }).name));
    if (have.length && !have.includes(c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${type}`);
  }
}

/** Tables whose readers memoize on their write version (CoreDb.version). */
const VERSIONED = ["paper_book_trades", "live_lane_trades"] as const;

function applySchema(db: DatabaseSync) {
  db.exec(SCHEMA);
  // the columns added since (held_px / entry / exit, px_src): a database from an older version gets them
  addColumns(db);
  // Historical r is execution-weighted and does not retain the multiplier. Its unit return cannot be recovered
  // safely: add nullable storage without rewriting r, cash P&L or volume. CREATE IF NOT EXISTS alone cannot
  // upgrade an existing on-disk database or a database retained across a server hot reload.
  for (const table of ["paper_trades", "paper_book_trades"]) {
    const columns = db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "unit_r"))
      db.exec(`ALTER TABLE ${table} ADD COLUMN unit_r REAL`);
  }
  const bookColumns = db.prepare("SELECT name FROM pragma_table_info('paper_book_trades')").all() as Array<{ name: string }>;
  if (!bookColumns.some((column) => column.name === "owned_notional_usd"))
    db.exec("ALTER TABLE paper_book_trades ADD COLUMN owned_notional_usd REAL");
  // Historical placeholder zero fees remain unknown; only parser-confirmed receipts establish a measured zero.
  const fillColumns = db.prepare("SELECT name FROM pragma_table_info('live_fills')").all() as Array<{ name: string }>;
  if (!fillColumns.some((column) => column.name === "fee_known"))
    db.exec("ALTER TABLE live_fills ADD COLUMN fee_known INTEGER");
  if (!fillColumns.some((column) => column.name === "fee_rate"))
    db.exec("ALTER TABLE live_fills ADD COLUMN fee_rate REAL");
  db.exec("CREATE INDEX IF NOT EXISTS live_fills_unmeasured ON live_fills(at DESC) WHERE COALESCE(fee_known,0)=0 AND qty>0");
}

export class CoreDb {
  readonly db: DatabaseSync;
  private stmts = new Map<string, StatementSync>();
  /** JSON file holding the durable kv keys (settings, presets, backtests …) across restarts; null = memory only */
  private statePath: string | null = null;
  private stateTimer: ReturnType<typeof setTimeout> | null = null;
  constructor(path = ":memory:", opts: { statePath?: string | null; tempStore?: "memory" | "file" } = {}) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      `PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF; PRAGMA temp_store = ${opts.tempStore === "file" ? "FILE" : "MEMORY"};`,
    );
    // (a database file from an older version keeps its tables: the columns added since come in here)
    applySchema(this.db);
    this.migrate();
    if (opts.statePath) this.loadState(opts.statePath);
  }

  /**
   * Columns added after a table first shipped (a database written by an older build lacks them; CREATE TABLE IF NOT
   * EXISTS leaves its table as it was), and the indexes that read them.
   */
  private migrate() {
    const has = (t: string, c: string) =>
      (this.db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).some((x) => x.name === c);
    // paper_book_trades.mult: the order's execution multiple (Block × relation volume) beside its sized r — a reader
    // normalizes r / mult to the unit return the exchange record (live_lane_trades) is in. Rows written before carry
    // NULL (read as vol: the same for every kind but an Axis ladder)
    if (!has("paper_book_trades", "mult")) this.db.exec("ALTER TABLE paper_book_trades ADD COLUMN mult REAL");
    // the engine proof's per-config closes (live.engineProofN): an index-only read of the real closes, at one unit
    this.db.exec(
      "DROP INDEX IF EXISTS paper_book_trades_closed; " +
        "CREATE INDEX IF NOT EXISTS paper_book_trades_unit ON paper_book_trades (cfg, exit_t, r, mult, vol) WHERE reason != 'dropped';",
    );
  }

  private loadState(path: string) {
    this.statePath = path;
    try {
      const j: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error("state root must be an object");
      for (const [k, v] of Object.entries(j)) if (isDurableKey(k)) this.kvWrite(k, v);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      // An unreadable configured file may contain the only account binding or pending order reservation.
      // Never treat it as a pristine state and bind it to whatever key is currently configured.
      this.lastStateError = err instanceof Error ? err.message : String(err);
      console.warn(`[core-v2] state file ${path} not loaded: ${this.lastStateError}`);
    }
  }

  /** Whether a state file is actually configured; flushState alone intentionally permits memory-only tests. */
  hasStateStore(): boolean { return this.statePath !== null; }

  /** Debounced write of the durable keys; a read-only host disables it quietly. */
  private persistState() {
    if (!this.statePath || this.stateTimer) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null;
      this.flushState();
    }, 1000);
    (this.stateTimer as { unref?: () => void }).unref?.();
  }

  /** Last configured durable-state write failure; intentional memory-only databases leave this empty. */
  lastStateError = "";
  /** Write durable keys now; false retains a failed configured store rather than relabeling it memory-only. */
  flushState(): boolean {
    if (this.stateTimer) {
      clearTimeout(this.stateTimer);
      this.stateTimer = null;
    }
    {
      if (!this.statePath) return this.lastStateError === "";
      try {
        // Copy the already serialized JSON values in one indexed read. Parsing each durable value and serializing it
        // again made a flush allocate a second copy of large preset/backtest caches and issued one query per key.
        const keys = [...DURABLE_KEYS];
        const marks = keys.map(() => "?").join(", ");
        const rows = this.all<{ k: string; v: string }>(
          `SELECT k, v FROM kv WHERE k IN (${marks}) OR (substr(k, 1, ?) = ? AND length(k) > ?) ORDER BY k`,
          ...keys,
          ENTRY_PENDING_PREFIX.length, ENTRY_PENDING_PREFIX, ENTRY_PENDING_PREFIX.length,
        );
        const json = `{${rows.map(({ k, v }) => `${JSON.stringify(k)}:${v}`).join(",")}}`;
        mkdirSync(dirname(this.statePath), { recursive: true });
        const tmp = `${this.statePath}.tmp`;
        writeFileSync(tmp, json);
        renameSync(tmp, this.statePath);
        return true;
      } catch (err) {
        this.lastStateError = err instanceof Error ? err.message : String(err);
        console.warn(`[core-v2] state file not writable (${this.lastStateError}) — durable state unavailable`);
        this.statePath = null;
        return false;
      }
    }
  }
  prep(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }
  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  all<T = Record<string, unknown>>(sql: string, ...p: Array<string | number | null>): T[] {
    return this.prep(sql).all(...p) as T[];
  }
  /**
   * The rows one at a time, each as an array of its columns in SELECT order, from a statement of its own (not the
   * prep() cache: its return mode is set here). A large read never holds every row at once — db.all built each of the
   * boot's 1.55 M candle rows as a dictionary-mode object, ~1 GB of heap at once (13 Oct).
   */
  *iterate(sql: string, ...p: Array<string | number | null>): Generator<unknown[], void, undefined> {
    const st = this.db.prepare(sql);
    st.setReturnArrays(true);
    for (const r of st.iterate(...p)) yield r as unknown as unknown[];
  }
  get<T = Record<string, unknown>>(
    sql: string,
    ...p: Array<string | number | null>
  ): T | undefined {
    return this.prep(sql).get(...p) as T | undefined;
  }
  run(sql: string, ...p: Array<string | number | null>) {
    const r = this.prep(sql).run(...p);
    // a write that changed rows of a versioned table moves its version (the memo keys of its readers)
    if (r.changes) for (const t of VERSIONED) if (sql.includes(t)) this.versions.set(t, (this.versions.get(t) ?? 0) + 1);
    return r;
  }
  /**
   * Write version of a versioned table (VERSIONED): moves with every INSERT / UPDATE / DELETE through run() that
   * changed a row, and with a restore. A reader that memoizes on it never scans the table to learn nothing changed
   * (the engine proof read COUNT(*) of paper_book_trades on every live control step).
   */
  version(table: (typeof VERSIONED)[number]): number {
    return this.versions.get(table) ?? 0;
  }
  private versions = new Map<string, number>();
  /**
   * Journal of the writes a restart must not lose (the live ownership ledger): the database lives in memory and is
   * snapshotted every 10 min, so each such write is also appended to `<snapshot>.journal` (a small synchronous
   * append) and replayed after a restore. The journal rotates at each snapshot (`.prev` until the snapshot is
   * written) — replaying is idempotent (INSERT OR REPLACE with explicit values).
   */
  journalPath: string | null = null;
  runDurable(sql: string, ...p: Array<string | number | null>) {
    const r = this.run(sql, ...p);
    if (this.journalPath)
      try {
        appendFileSync(this.journalPath, `${JSON.stringify([sql, p])}\n`);
      } catch (err) {
        this.lastJournalError = err instanceof Error ? err.message : String(err);
      }
    return r;
  }
  lastJournalError = "";
  /** Re-apply the journal (the rotated one first) after a restore; returns the writes applied. */
  replayJournal(): number {
    if (!this.journalPath) return 0;
    let n = 0;
    for (const f of [`${this.journalPath}.prev`, this.journalPath]) {
      if (!existsSync(f)) continue;
      for (const line of readFileSync(f, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const [sql, p] = JSON.parse(line) as [string, Array<string | number | null>];
          this.run(sql, ...p);
          n++;
        } catch {
          /* a torn last line from a crash */
        }
      }
    }
    return n;
  }
  /**
   * Validate and replay both journal generations as a single transaction. Unlike the legacy replay above,
   * malformed lines, invalid parameters, read errors and failed SQL make the entire replay unavailable; no
   * prefix of an incomplete journal may be treated as a recovered live ledger. The configured baseline,
   * completeness of the files, exclusive access, and storage durability still require separate verification
   * by the caller; these records have no checksum and valid-looking corruption cannot be detected here.
   */
  replayJournalChecked(): { ok: true; writes: number } | { ok: false; writes: 0; error: string } {
    if (this.lastJournalError) return { ok: false, writes: 0, error: this.lastJournalError };
    if (!this.journalPath) {
      this.lastJournalError = "live ownership journal is not configured";
      return { ok: false, writes: 0, error: this.lastJournalError };
    }
    const journalPath = this.journalPath;
    let writes = 0;
    try {
      this.tx(() => {
        for (const file of [`${journalPath}.prev`, journalPath]) {
          let raw: string;
          try { raw = readFileSync(file, "utf8"); }
          catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw new Error(`journal ${file} could not be read: ${err instanceof Error ? err.message : String(err)}`);
          }
          const lines = raw.split("\n");
          for (let i = 0; i < lines.length; i++) {
            if (i === lines.length - 1 && lines[i] === "") continue; // normal final newline, or empty file
            if (!lines[i].trim()) throw new Error(`journal ${file} has blank record ${i + 1}`);
            let record: unknown;
            try { record = JSON.parse(lines[i]); }
            catch { throw new Error(`journal ${file} has malformed record ${i + 1}`); }
            if (!Array.isArray(record) || record.length !== 2 || typeof record[0] !== "string" ||
              !/^\s*(?:INSERT|UPDATE|DELETE)\b/i.test(record[0]) || !Array.isArray(record[1]) ||
              record[1].some((p: unknown) => p !== null && typeof p !== "string" &&
                (typeof p !== "number" || !Number.isFinite(p))))
              throw new Error(`journal ${file} has invalid record ${i + 1}`);
            try { this.run(record[0], ...record[1]); }
            catch (err) { throw new Error(`journal ${file} record ${i + 1} failed: ${err instanceof Error ? err.message : String(err)}`); }
            writes++;
          }
        }
      });
      return { ok: true, writes };
    } catch (err) {
      this.lastJournalError = err instanceof Error ? err.message : String(err);
      return { ok: false, writes: 0, error: this.lastJournalError };
    }
  }
  kvGet<T>(k: string): T | undefined {
    const r = this.get<{ v: string }>("SELECT v FROM kv WHERE k = ?", k);
    return r ? (JSON.parse(r.v) as T) : undefined;
  }
  kvSet(k: string, v: unknown) {
    this.kvWrite(k, v);
    if (isDurableKey(k)) this.persistState();
  }
  /**
   * Write a restart-critical key and synchronously publish the complete atomic
   * state file before the caller may perform the action it protects.
   *
   * Memory-only test databases still succeed. A configured store that cannot
   * be written stays failed through `lastStateError`; callers must fail closed.
   */
  kvSetDurableNow(k: string, v: unknown): boolean {
    if (!isDurableKey(k)) throw new Error(`key is not restart-durable: ${k}`);
    this.kvWrite(k, v);
    return this.flushState();
  }
  private kvWrite(k: string, v: unknown) {
    this.run(
      "INSERT INTO kv (k, v, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at",
      k,
      JSON.stringify(v),
      Date.now(),
    );
  }
  event(level: "info" | "warn" | "error", msg: string) {
    this.run(
      "INSERT INTO events (at, level, msg) VALUES (?, ?, ?)",
      Date.now(),
      level,
      msg.slice(0, 500),
    );
  }
  /** Row counts and page usage for the Engine page. */
  tableStats(): Array<{ table: string; rows: number }> {
    return TABLES.map((t) => ({
      table: t,
      rows: Number(this.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)?.n ?? 0),
    }));
  }
  bytes(): number {
    const pc = Number(this.get<{ page_count: number }>("PRAGMA page_count")?.page_count ?? 0);
    const ps = Number(this.get<{ page_size: number }>("PRAGMA page_size")?.page_size ?? 4096);
    return pc * ps;
  }
  trim() {
    this.run("DELETE FROM events WHERE id <= (SELECT MAX(id) - 3000 FROM events)");
    this.run("DELETE FROM evals WHERE id <= (SELECT MAX(id) - 20000 FROM evals)");
    this.run("DELETE FROM runs WHERE id <= (SELECT MAX(id) - 500 FROM runs)");
    this.run("DELETE FROM sim_runs WHERE id <= (SELECT MAX(id) - 200 FROM sim_runs)");
    // bounded history for tables that grow every cycle
    // control rows are the own-quantity ledger: never cut by age (a held position's open row must stay); per key
    // only the rows before its last flat marker go (the ledger restarts there), and only once a day old: the
    // recent ones are the desk's tracking ids (every own exchange order of the day is accounted for)
    this.run(
      "DELETE FROM live_orders WHERE cfg NOT LIKE 'control|%' AND at < (SELECT at FROM live_orders WHERE cfg NOT LIKE 'control|%' ORDER BY at DESC LIMIT 1 OFFSET 20000)",
    );
    this.run(
      "DELETE FROM live_orders WHERE cfg LIKE 'control|%' AND at < ? AND rowid < (SELECT MAX(f.rowid) FROM live_orders f WHERE f.cfg = live_orders.cfg AND f.kind = 'F')",
      Date.now() - 24 * 3_600_000,
    );
    // relation: all rows — the record's bound, by age
    this.run(
      "DELETE FROM live_lane_trades WHERE exit_t < (SELECT exit_t FROM live_lane_trades ORDER BY exit_t DESC LIMIT 1 OFFSET 50000)",
    );
    this.run(
      "DELETE FROM paper_trades WHERE exit_t < (SELECT exit_t FROM paper_trades ORDER BY exit_t DESC LIMIT 1 OFFSET 20000)",
    );
    // the paper book's record keeps every close an exchange lane has (the system side of the relation, relation.ts):
    // trimmed, the live-vs-system comparison lost its counterparts (paper_trades, 14 Oct: 46 of 126 matched)
    // relation: all rows — a lane of any kind keeps its system counterpart
    this.run(
      "DELETE FROM paper_book_trades WHERE exit_t < (SELECT exit_t FROM paper_book_trades ORDER BY exit_t DESC LIMIT 1 OFFSET 50000) " +
        "AND NOT EXISTS (SELECT 1 FROM live_lane_trades l WHERE l.id = paper_book_trades.cfg || '|' || paper_book_trades.sym || '|' || paper_book_trades.side || '|' || paper_book_trades.entry_t " +
        // (a Block leg's id: the lane's id + "|blk:<src>" — a range on the primary key, ';' follows ':')
        "OR (l.id >= paper_book_trades.cfg || '|' || paper_book_trades.sym || '|' || paper_book_trades.side || '|' || paper_book_trades.entry_t || '|blk:' " +
        "AND l.id < paper_book_trades.cfg || '|' || paper_book_trades.sym || '|' || paper_book_trades.side || '|' || paper_book_trades.entry_t || '|blk;'))",
    );
  }
  /** Create empty shadow copies (same DDL) of tables, e.g. results → results_next. */
  shadowCreate(tables: readonly string[]) {
    for (const t of tables) {
      const m = new RegExp(
        `CREATE TABLE IF NOT EXISTS ${t} \\(([\\s\\S]*?)\\)( WITHOUT ROWID)?;`,
      ).exec(SCHEMA);
      if (!m) throw new Error(`no DDL for ${t}`);
      this.db.exec(
        `DROP TABLE IF EXISTS ${t}_next; CREATE TABLE ${t}_next (${m[1]})${m[2] ?? ""};`,
      );
    }
  }
  /** Atomically replace tables with their shadow copies (readers see old or new, never half). */
  shadowSwap(tables: readonly string[]) {
    this.tx(() => {
      for (const t of tables) {
        this.db.exec(`DROP TABLE ${t}; ALTER TABLE ${t}_next RENAME TO ${t};`);
      }
      applySchema(this.db);
      this.migrate();
    });
    this.stmts.clear();
  }
  snapshot(path: string): boolean {
    try {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      // a leftover from an interrupted snapshot (and the .old copies older versions kept) is discarded
      for (const f of [tmp, `${tmp}.old`]) if (existsSync(f)) rmSync(f, { force: true });
      this.db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      renameSync(tmp, path);
      // a synchronous copy holds every write so far: the journal starts over
      if (this.journalPath)
        for (const f of [this.journalPath, `${this.journalPath}.prev`]) if (existsSync(f)) rmSync(f, { force: true });
      return true;
    } catch (err) {
      // never silent: a snapshot that fails leaves the previous one in place, and the reason is on record
      this.lastSnapshotError = err instanceof Error ? err.message : String(err);
      try {
        this.event("error", `snapshot failed: ${this.lastSnapshotError}`);
      } catch {
        /* the event log failed too */
      }
      return false;
    }
  }
  lastSnapshotError = "";
  /**
   * The same snapshot without blocking the event loop: the online backup copies 100 pages per step and yields
   * between steps (VACUUM INTO is one statement: 75–250 ms of a frozen loop on a desk's database). The live tick
   * keeps running; a write during the copy restarts it from that page, as SQLite's backup does.
   */
  async snapshotAsync(path: string): Promise<boolean> {
    if (this.snapshotting) return false;
    this.snapshotting = true;
    const tmp = `${path}.tmp`;
    // the writes from here on go to a fresh journal; the rotated one stays until the snapshot holds its rows
    const jr = this.journalPath;
    if (jr && existsSync(jr) && !existsSync(`${jr}.prev`)) renameSync(jr, `${jr}.prev`);
    try {
      mkdirSync(dirname(path), { recursive: true });
      for (const f of [tmp, `${tmp}.old`]) if (existsSync(f)) rmSync(f, { force: true });
      await backup(this.db, tmp, { rate: 100 });
      renameSync(tmp, path);
      if (jr && existsSync(`${jr}.prev`)) rmSync(`${jr}.prev`, { force: true });
      return true;
    } catch (err) {
      this.lastSnapshotError = err instanceof Error ? err.message : String(err);
      try {
        this.event("error", `snapshot failed: ${this.lastSnapshotError}`);
      } catch {
        /* the event log failed too */
      }
      return false;
    } finally {
      this.snapshotting = false;
    }
  }
  private snapshotting = false;
  restore(path: string): boolean {
    if (!existsSync(path)) return false;
    try {
      this.db.exec(`ATTACH DATABASE '${path.replace(/'/g, "''")}' AS snap`);
      this.tx(() => {
        for (const t of TABLES) {
          const exists = this.get<{ n: number }>(
            "SELECT COUNT(*) AS n FROM snap.sqlite_master WHERE type='table' AND name = ?",
            t,
          );
          if (!exists?.n) continue;
          // the durable keys already loaded from the state file are newer than the snapshot (up to 10 min old):
          // the snapshot only fills the ones the state file lacks
          if (t === "kv")
            this.db
              .prepare(
                `INSERT OR REPLACE INTO main.kv SELECT * FROM snap.kv WHERE ` +
                  `(k NOT IN (SELECT value FROM json_each(?)) AND NOT (substr(k, 1, ?) = ? AND length(k) > ?)) ` +
                  `OR k NOT IN (SELECT k FROM main.kv)`,
              )
              .run(JSON.stringify([...DURABLE_KEYS]), ENTRY_PENDING_PREFIX.length, ENTRY_PENDING_PREFIX, ENTRY_PENDING_PREFIX.length);
          else {
            // the columns both sides have: a snapshot from before a column was added still restores (the new
            // column stays empty) instead of failing the whole restore
            const cols = (db: string) =>
              this.db
                .prepare("SELECT name FROM pragma_table_info(?, ?)")
                .all(t, db)
                .map((r) => String((r as { name: string }).name));
            const have = new Set(cols("snap"));
            const common = cols("main").filter((c) => have.has(c));
            if (!common.length) continue;
            const list = common.map((c) => `"${c}"`).join(", ");
            this.db.exec(`INSERT OR REPLACE INTO main.${t} (${list}) SELECT ${list} FROM snap.${t}`);
          }
        }
      });
      this.db.exec("DETACH DATABASE snap");
      // the restored rows came in through exec: every versioned table has moved
      for (const t of VERSIONED) this.versions.set(t, (this.versions.get(t) ?? 0) + 1);
      return true;
    } catch {
      try {
        this.db.exec("DETACH DATABASE snap");
      } catch {
        /* not attached */
      }
      return false;
    }
  }
}

const G = globalThis as unknown as { __ctsCoreDb?: CoreDb; __ctsConnDbs?: Map<string, CoreDb> };
/** kv keys that survive a restart (the market data and results are recomputed) */
const DURABLE_KEYS = new Set([
  "settings",
  "wf",
  "wfCapsV",
  "presets",
  "presetBacktests",
  "presetSeries",
  "activePreset",
  "liveModes",
  "controlStatus",
  "adjust",
  "liveCost",
  "liveLaneOpen",
  "laneOrders",
  "laneQuantityCaps",
  "positionExitCleanup",
  "orphanExitFences",
  "liveOwnershipAccount",
  "liveBoundedSince",
  "controlSuppressed",
  "processedNativePaperV1",
  "hostSettingsApplied",
  "stopHits",
  "connsEnabled",
]);

// Entries-mode execution reservations are scoped by connection. Do not accept
// the bare prefix or similar keys: only a named connection is durable.
const ENTRY_PENDING_PREFIX = "entriesPendingExecutions|";
const isDurableKey = (key: string) => DURABLE_KEYS.has(key) ||
  (key.startsWith(ENTRY_PENDING_PREFIX) && key.length > ENTRY_PENDING_PREFIX.length);

export function coreDb(): CoreDb {
  // CTS_CORE_STATE=/path/state.json (default ./.cts-core/state.json); CTS_CORE_STATE=off keeps everything in memory
  const statePath = baseStatePath();
  if (!G.__ctsCoreDb) G.__ctsCoreDb = new CoreDb(":memory:", { statePath });
  else if (!upgraded) upgradeShared(G.__ctsCoreDb, statePath);
  upgraded = true;
  return G.__ctsCoreDb;
}

/** The base state file (CTS_CORE_STATE; null = memory only). */
export function baseStatePath(): string | null {
  const env = (process.env.CTS_CORE_STATE ?? "").trim();
  return env === "off" ? null : env || join(process.cwd(), ".cts-core", "state.json");
}

/** A connection's own file next to a base file: state.json → state.bingx-x01.json (null stays null). */
export function connPath(base: string | null | undefined, conn: string): string | null {
  if (!base) return null;
  return /\.[a-z]+$/i.test(base) ? base.replace(/(\.[a-z]+)$/i, `.${conn}$1`) : `${base}.${conn}`;
}

/**
 * The database of a connection that is not the primary one (the primary keeps coreDb() and its files, so an
 * existing install keeps its state). Each connection has its own tables, ledger and durable state file.
 */
export function connDb(conn: string): CoreDb {
  const map = (G.__ctsConnDbs ??= new Map());
  let db = map.get(conn);
  if (!db) {
    db = new CoreDb(":memory:", { statePath: connPath(baseStatePath(), conn) });
    map.set(conn, db);
  }
  return db;
}

let upgraded = false;
/**
 * A hot-reloaded server module finds the database created by an older module version: give it this version's
 * methods and create the tables added since (the schema is idempotent). Without this a new table is missing
 * until a restart and every cycle that touches it fails.
 */
export function upgradeShared(db: CoreDb, statePath: string | null = null) {
  if (Object.getPrototypeOf(db) !== CoreDb.prototype) Object.setPrototypeOf(db, CoreDb.prototype);
  // a database created before state persistence existed gets it now (without reloading: memory is newer)
  const d = db as unknown as { statePath?: string | null };
  if (!d.statePath && statePath) {
    d.statePath = statePath;
    db.flushState();
  }
  const raw = (db as unknown as { db?: DatabaseSync }).db;
  if (raw) applySchema(raw);
  (db as unknown as { stmts?: Map<string, unknown> }).stmts?.clear();
}

