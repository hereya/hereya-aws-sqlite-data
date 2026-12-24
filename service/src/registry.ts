import {
  DynamoDBClient,
  GetItemCommand,
  ScanCommand,
  type AttributeValue,
} from "@aws-sdk/client-dynamodb";
import { WatchList, SWITCH_PARTITION, SWITCH_KEY } from "./changes/watch-list.ts";
import { ServiceError } from "./errors.ts";

export { FileRegistry } from "./registry/file-registry.ts";

export type RegistryStatus = "active" | "inactive" | "unknown";

export interface AppRef {
  orgId: string;
  appId: string;
}

/**
 * The service's own copy of the org/app registry — the defense-in-depth check
 * (spec §6): it never trusts the connector's declared pair. Every lookup is
 * fail-closed: backend errors surface as UNAVAILABLE, never as "allowed".
 */
export interface Registry {
  lookup(orgId: string, appId: string): Promise<RegistryStatus>;
  listActive(): Promise<AppRef[]>;
  reload(): Promise<void>;
  /**
   * The lowest expiry (epoch seconds) a backend's static token may carry for this
   * app; 0 = any. From the same row and cache as `lookup`.
   */
  tokenFloor?(orgId: string, appId: string): Promise<number>;
  /**
   * Whether THIS cell holds the app (placement.ts). Absent = a registry with no
   * notion of placement, i.e. one cell that holds everything.
   */
  heldHere?(orgId: string, appId: string): Promise<boolean>;
  /** The cell that holds the app, and a way to re-read it (relay.ts). */
  holderOf?(orgId: string, appId: string): Promise<string>;
  reloadPlacement?(): void;
  /** Which tables of which apps an automation watches (changes/watch-list.ts). */
  readonly watch?: WatchList;
}

/**
 * DynamoDB registry over the unified table (PK org_id, SK sk):
 *   sk='org'          → org meta {status, displayName}
 *   sk='app#<appId>'  → app row {status: active|archived|deleting, name, ...}
 *   sk='name#<name>'  → name→appId alias (connector-side concern)
 * The VM only reads app rows (and the `_watch` switch row, off the same scan).
 * Positive/negative lookups are cached briefly; backend errors are NEVER cached and always deny (fail-closed).
 */
export class DdbRegistry implements Registry {
  readonly watch = new WatchList();
  private readonly client: DynamoDBClient;
  private readonly tableName: string;
  private readonly cacheMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, { status: RegistryStatus; minExp: number; at: number }>();

  constructor(opts: {
    tableName: string;
    region: string;
    cacheMs: number;
    client?: DynamoDBClient;
    now?: () => number;
  }) {
    if (!opts.tableName) throw new Error("REGISTRY_TABLE is required in ddb registry mode");
    this.tableName = opts.tableName;
    this.cacheMs = opts.cacheMs;
    this.client = opts.client ?? new DynamoDBClient({ region: opts.region });
    this.now = opts.now ?? Date.now;
  }

  async lookup(orgId: string, appId: string): Promise<RegistryStatus> {
    return (await this.read(orgId, appId)).status;
  }

  async tokenFloor(orgId: string, appId: string): Promise<number> {
    return (await this.read(orgId, appId)).minExp;
  }

  private async read(orgId: string, appId: string): Promise<{ status: RegistryStatus; minExp: number }> {
    const key = `${orgId}/${appId}`;
    const cached = this.cache.get(key);
    if (cached && this.now() - cached.at < this.cacheMs) return cached;
    let status: RegistryStatus;
    let minExp: number;
    try {
      const res = await this.client.send(
        new GetItemCommand({
          TableName: this.tableName,
          Key: { org_id: { S: orgId }, sk: { S: `app#${appId}` } },
          ConsistentRead: true,
          ProjectionExpression: "#s, capMinExp, watchedTables",
          ExpressionAttributeNames: { "#s": "status" },
        }),
      );
      const raw = res.Item?.status?.S;
      status = raw === undefined ? "unknown" : raw === "active" ? "active" : "inactive";
      minExp = Number(res.Item?.capMinExp?.N ?? 0);
      this.watch.observeRow(key, res.Item?.watchedTables);
    } catch (err) {
      // fail-closed: an unreachable registry denies, and the failure is not cached
      throw new ServiceError("UNAVAILABLE", `registry lookup failed: ${(err as Error).message}`);
    }
    const row = { status, minExp, at: this.now() };
    this.cache.set(key, row);
    return row;
  }

  async listActive(): Promise<AppRef[]> {
    const refs: AppRef[] = [];
    let watchOff = false;
    let startKey: Record<string, AttributeValue> | undefined;
    try {
      do {
        const res = await this.client.send(
          new ScanCommand({
            TableName: this.tableName,
            FilterExpression: "(begins_with(sk, :app) AND #s = :active) OR sk = :switch",
            ExpressionAttributeNames: { "#s": "status", "#off": "off" },
            ExpressionAttributeValues: {
              ":app": { S: "app#" },
              ":active": { S: "active" },
              ":switch": { S: SWITCH_KEY },
            },
            ProjectionExpression: "org_id, sk, watchedTables, #off",
            ExclusiveStartKey: startKey,
          }),
        );
        for (const item of res.Items ?? []) {
          const orgId = item.org_id?.S;
          const sk = item.sk?.S;
          if (orgId === SWITCH_PARTITION) {
            if (sk === SWITCH_KEY) watchOff = item.off?.BOOL === true;
            continue;
          }
          if (!orgId || !sk?.startsWith("app#")) continue;
          refs.push({ orgId, appId: sk.slice(4) });
          this.watch.observeScan(`${orgId}/${sk.slice(4)}`, item.watchedTables);
        }
        startKey = res.LastEvaluatedKey;
      } while (startKey);
    } catch (err) {
      throw new ServiceError("UNAVAILABLE", `registry scan failed: ${(err as Error).message}`);
    }
    // Only a COMPLETE scan says anything about the switch.
    this.watch.setOff(watchOff);
    return refs;
  }

  async reload(): Promise<void> {
    this.cache.clear();
  }
}
