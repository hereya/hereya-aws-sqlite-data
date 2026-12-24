// WHICH tables an automation watches — "Quand… alors…", the data side.
//
// The list rides on the app's own registry row, as `watchedTables` (a DynamoDB
// String Set), and is read by the GetItem and the Scan the registry already
// makes: watching costs no read, and not watching costs nothing at all.
//
// It is kept OUTSIDE the registry's 30 s status cache on purpose. That cache is
// emptied by every registry poll, and a statement authorized just before the
// poll and dispatched just after it would find no list — a change nobody
// reports. Here a value stays until a newer read replaces it.
//
// THE SWITCH: one row turns the whole detection off, on every cell, within one
// registry poll (30 s) and without replacing a machine:
//
//   org_id = "_watch", sk = "switch"  →  { off: true }      (no row = on)
//
// When it comes back on, every watched app is reported once: what changed in
// between was not seen.

export const SWITCH_PARTITION = "_watch";
export const SWITCH_KEY = "switch";

/** The attribute as DynamoDB returns it; a list of strings is tolerated. */
export interface TablesAttribute {
  SS?: string[];
  L?: Array<{ S?: string }>;
}

function parse(attr: TablesAttribute | undefined): readonly string[] {
  if (!attr) return [];
  const names = Array.isArray(attr.SS) ? attr.SS : Array.isArray(attr.L) ? attr.L.map((v) => v?.S) : [];
  return names.filter((n): n is string => typeof n === "string" && n !== "").sort();
}

export class WatchList {
  /** Only the apps with at least one watched table: empty = the feature is idle. */
  private readonly tables = new Map<string, readonly string[]>();
  private off = false;
  /** Called when the switch goes from off to on. */
  onResumed: (() => void) | null = null;

  /** The app's row, read consistently: the truth, removals included. */
  observeRow(appKey: string, attr: TablesAttribute | undefined): void {
    const names = parse(attr);
    if (names.length > 0) this.tables.set(appKey, names);
    else this.tables.delete(appKey);
  }

  /**
   * The app's row as an eventually consistent Scan saw it. It may be OLDER than
   * what `observeRow` holds, so it only ever fills a gap (every app, at boot).
   */
  observeScan(appKey: string, attr: TablesAttribute | undefined): void {
    if (attr === undefined || this.tables.has(appKey)) return;
    this.observeRow(appKey, attr);
  }

  setOff(off: boolean): void {
    const resumed = this.off && !off;
    if (off !== this.off) console.log(JSON.stringify({ type: "changes", event: off ? "switched-off" : "switched-on" }));
    this.off = off;
    if (resumed) this.onResumed?.();
  }

  /** The app's watched tables; undefined = none (or switched off). Synchronous, never throws. */
  tablesOf(appKey: string): readonly string[] | undefined {
    return this.off ? undefined : this.tables.get(appKey);
  }
}
