// Where the sizes come from: /proc/<pid>/status, whose figures are in kB (statm
// counts pages, and Node cannot ask how big a page is). Read asynchronously:
// a request never waits for its own measure.
import { readFile } from "node:fs/promises";
import { readMemoryAvailableBytes } from "../capacity.ts";

export interface ProcessMemory {
  /** VmRSS: what the process holds now. */
  residentBytes: number;
  /** VmHWM: the most it ever held. The kernel keeps it, so no spike escapes it. */
  highWaterBytes: number;
}

/** Null = unreadable (the process is gone, or there is no /proc). */
export interface MemoryReader {
  process: (pid: number) => Promise<ProcessMemory | null>;
  availableBytes: () => number | null;
}

export async function readProcessMemory(pid: number, procRoot = "/proc"): Promise<ProcessMemory | null> {
  try {
    const status = await readFile(`${procRoot}/${pid}/status`, "utf8");
    const resident = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    const highWater = /^VmHWM:\s+(\d+)\s+kB$/m.exec(status);
    if (!resident || !highWater) return null; // a zombie has neither
    return { residentBytes: Number(resident[1]) * 1024, highWaterBytes: Number(highWater[1]) * 1024 };
  } catch {
    return null;
  }
}

/** Null off Linux: no /proc, so nothing is sampled and nothing is said. */
export function procMemoryReader(platform: string = process.platform): MemoryReader | null {
  if (platform !== "linux") return null;
  return { process: (pid) => readProcessMemory(pid), availableBytes: () => readMemoryAvailableBytes() };
}
