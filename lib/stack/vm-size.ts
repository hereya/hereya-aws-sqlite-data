import { input } from "./inputs.ts";

/**
 * The database VM's size (t_dbcells_autoscale, step 1) — every size it may
 * take, smallest first, with its memory. t4g only: the AMI is arm64, and an
 * unknown size would be discovered by the ASG, i.e. with the old VM already gone.
 *
 * Changing the size rolls the VM exactly like an AMI bump (a handover when
 * `handoverEnabled` is on), and BOTH ways work: the databases come back from S3.
 */
const SIZES = [
  ["t4g.micro", 1],
  ["t4g.small", 2],
  ["t4g.medium", 4],
  ["t4g.large", 8],
  ["t4g.xlarge", 16],
  ["t4g.2xlarge", 32],
] as const;

const NAMES: string[] = SIZES.map(([name]) => name);

function known(param: string, value: string): string {
  if (!NAMES.includes(value)) {
    throw new Error(`invalid ${param}: ${value} (expected one of ${NAMES.join(", ")})`);
  }
  return value;
}

/** `dbInstanceType` is the name an app passes down (unambiguous next to other packages); `instanceType` the historical one. */
export function vmInstanceType(): string {
  const wanted = input("dbInstanceType", "");
  if (wanted !== "") return known("dbInstanceType", wanted);
  return known("instanceType", input("instanceType", "t4g.micro"));
}

/**
 * The size the ASG may fall back to when AWS has none of the wanted one. By
 * default the next size UP; a smaller one is refused: the databases that made
 * the VM grow would not fit on it.
 */
export function vmFallbackType(instanceType: string): string {
  const next = NAMES[Math.min(NAMES.indexOf(instanceType) + 1, NAMES.length - 1)]!;
  const fallback = known("fallbackInstanceType", input("fallbackInstanceType", next));
  if (NAMES.indexOf(fallback) < NAMES.indexOf(instanceType)) {
    throw new Error(`invalid fallbackInstanceType: ${fallback} is smaller than the VM (${instanceType})`);
  }
  return fallback;
}

/**
 * The 70 % rule: alarm when less than 30 % of the memory is left. A t4g.micro
 * exposes 916 MB of its 1024, hence 90 % of the nominal size is usable.
 * `memoryHeadroomBytes` overrides it, in bytes.
 */
export function vmMemoryHeadroomBytes(instanceType: string): number {
  const gib = SIZES.find(([name]) => name === instanceType)![1];
  const raw = input("memoryHeadroomBytes", String(Math.round(gib * 1024 ** 3 * 0.9 * 0.3)));
  const bytes = Number(raw);
  if (!Number.isFinite(bytes) || bytes <= 0) throw new Error(`invalid memoryHeadroomBytes: ${raw}`);
  return bytes;
}
