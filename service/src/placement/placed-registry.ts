import type { WatchList } from "../changes/watch-list.ts";
import type { Placement } from "../placement.ts";
import type { AppRef, Registry, RegistryStatus } from "../registry.ts";

/**
 * The registry as THIS cell sees it. `listActive` is what the boot restore and
 * the reconcile build the served set from — and the reconcile DELETES the local
 * file of any served app missing from that list. So the filter lives here,
 * below every caller: a third path cannot forget it.
 *
 * `lookup` is left alone on purpose. "Active" and "held here" are two facts,
 * and the request gate needs to tell them apart (403 vs 421).
 */
export class PlacedRegistry implements Registry {
  private readonly inner: Registry;
  private readonly placement: Placement;

  constructor(inner: Registry, placement: Placement) {
    this.inner = inner;
    this.placement = placement;
  }

  lookup(orgId: string, appId: string): Promise<RegistryStatus> {
    return this.inner.lookup(orgId, appId);
  }

  get watch(): WatchList | undefined {
    return this.inner.watch;
  }

  async tokenFloor(orgId: string, appId: string): Promise<number> {
    return (await this.inner.tokenFloor?.(orgId, appId)) ?? 0;
  }

  heldHere(orgId: string, appId: string): Promise<boolean> {
    return this.placement.isMine(orgId, appId);
  }

  holderOf(orgId: string, appId: string): Promise<string> {
    return this.placement.holderOf(orgId, appId);
  }

  /** Placement only — what a relay re-reads on a peer's 421, without paying a registry Scan. */
  reloadPlacement(): void {
    this.placement.reload();
  }

  async listActive(): Promise<AppRef[]> {
    return this.placement.filterMine(await this.inner.listActive());
  }

  async reload(): Promise<void> {
    this.placement.reload();
    await this.inner.reload();
  }
}
