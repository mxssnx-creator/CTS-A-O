const isGroup = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The form after a save: the server's copy, with every edit made since the save was sent kept on top of it.
 * Replacing the form outright silently dropped what was changed while the save was still in flight.
 */
export function keepEdits<T>(current: T, sent: T, fresh: T): T {
  if (same(current, sent)) return fresh;
  if (!isGroup(current) || !isGroup(sent) || !isGroup(fresh)) return current;
  const cur: Record<string, unknown> = current, old: Record<string, unknown> = sent, server: Record<string, unknown> = fresh;
  const out: Record<string, unknown> = {};
  // the server's key order first: an edit taken back compares equal to the saved settings again
  for (const k of new Set([...Object.keys(server), ...Object.keys(cur)])) {
    if (!(k in cur) && k in old) continue; // removed since the save
    if (!(k in cur)) out[k] = server[k]; // added by the server
    else if (!(k in server) && same(cur[k], old[k])) continue; // dropped by the server, not edited
    else out[k] = keepEdits(cur[k], old[k], server[k]);
  }
  return out as T;
}
