import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Ctx, Deps } from "./config.js";
import { dirOf, readConfig, resolveSyncSchedule } from "./config.js";
import { isSyncableRepo } from "./git.js";

export const DEFAULT_AUTO_SYNC_INTERVAL_MINUTES = 1;
export const DEFAULT_REMOTE_CHECK_INTERVAL_MINUTES = 5;

const inProcessMutex = new Map<string, Promise<void>>();

export async function acquireInProcessMutex(dir: string): Promise<() => void> {
  let release: () => void = () => {};
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const current = inProcessMutex.get(dir) ?? Promise.resolve();
  inProcessMutex.set(dir, current.then(() => next));
  await current;
  return () => {
    release();
  };
}

export function stateDir(dir: string): string {
  return path.join(dir, ".git-sync");
}

export function lockPath(dir: string): string {
  return path.join(stateDir(dir), "lock");
}

export function statePath(dir: string): string {
  return path.join(stateDir(dir), "state.json");
}

export function isSubagentChild(): boolean {
  if (Number(process.env.PI_SUBAGENT_DEPTH ?? "0") > 0) return true;
  if (Number(process.env.OMP_SUBAGENT_DEPTH ?? "0") > 0) return true;
  if (process.env.OMP_IS_SUBAGENT === "true" || process.env.OMP_IS_SUBAGENT === "1") return true;
  return false;
}

export interface SyncState {
  lastAutoSyncAt?: string;
  lastRemoteCheckAt?: string;
}

export async function readSyncState(dir: string): Promise<SyncState> {
  try {
    const raw = await fs.readFile(statePath(dir), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return parsed as SyncState;
    }
    return {};
  } catch {
    return {};
  }
}

export async function writeSyncState(state: Partial<SyncState>, dir = dirOf()): Promise<void> {
  await fs.mkdir(stateDir(dir), { recursive: true });
  const current = await readSyncState(dir);
  const next = { ...current, ...state };
  await fs.writeFile(statePath(dir), JSON.stringify(next, null, 2) + "\n");
}

export async function shouldAutoSync(deps?: Deps): Promise<boolean> {
  const dir = dirOf(deps);
  if (isSubagentChild() || !(await isSyncableRepo(dir))) return false;

  const state = await readSyncState(dir);
  if (!state.lastAutoSyncAt) return true;

  const schedule = resolveSyncSchedule(await readConfig(deps));
  const intervalMs = schedule.autoSyncIntervalMinutes * 60_000;
  return Date.now() - Date.parse(state.lastAutoSyncAt) >= intervalMs;
}

export async function shouldCheckRemote(deps?: Deps, minIntervalMinutes?: number): Promise<boolean> {
  const dir = dirOf(deps);
  const state = await readSyncState(dir);
  if (!state.lastRemoteCheckAt) return true;
  const minutes =
    minIntervalMinutes ?? resolveSyncSchedule(await readConfig(deps)).remoteCheckIntervalMinutes;
  const intervalMs = minutes * 60_000;
  return Date.now() - Date.parse(state.lastRemoteCheckAt) >= intervalMs;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err && typeof err === "object" && "code" in err && err.code === "EPERM") {
      return true;
    }
    return false;
  }
}

async function linkLockPayload(lock: string): Promise<"acquired" | "busy"> {
  const tmp = `${lock}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  try {
    await fs.link(tmp, lock);
    return "acquired";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return "busy";
    throw error;
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

async function tryAcquireFileLock(lock: string): Promise<"acquired" | "busy"> {
  if ((await linkLockPayload(lock)) === "acquired") {
    return "acquired";
  }
  try {
    const lockRaw = await fs.readFile(lock, "utf8");
    const lockData: unknown = JSON.parse(lockRaw);
    if (
      lockData &&
      typeof lockData === "object" &&
      "pid" in lockData &&
      typeof lockData.pid === "number" &&
      "startedAt" in lockData &&
      typeof lockData.startedAt === "string"
    ) {
      if (lockData.pid !== process.pid && isProcessAlive(lockData.pid)) {
        if (Date.now() - Date.parse(lockData.startedAt) < 600_000) {
          return "busy";
        }
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return linkLockPayload(lock);
    }
    try {
      const stat = await fs.stat(lock);
      if (Date.now() - stat.mtimeMs < 5_000) {
        return "busy";
      }
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException).code === "ENOENT") {
        return linkLockPayload(lock);
      }
    }
  }

  // Serialize stale-lock cleanup so two contenders cannot unlink each other's fresh lock.
  const cleanupLock = `${lock}.cleanup`;
  if ((await linkLockPayload(cleanupLock)) !== "acquired") {
    return "busy";
  }
  try {
    await fs.rm(lock, { force: true });
    return await linkLockPayload(lock);
  } finally {
    await fs.rm(cleanupLock, { force: true }).catch(() => {});
  }
}

export async function withLock<T>(
  ctx: Ctx,
  fn: () => Promise<T>,
  deps?: Deps,
  options?: { waitMs?: number }
): Promise<T | undefined> {
  const dir = dirOf(deps);
  await fs.mkdir(stateDir(dir), { recursive: true });
  const lock = lockPath(dir);

  // 1. Acquire in-process mutex to prevent concurrent async calls in same process
  const releaseInProcess = await acquireInProcessMutex(dir);

  try {
    // 2. Acquire cross-process file lock
    const deadline = Date.now() + (options?.waitMs ?? 0);
    while ((await tryAcquireFileLock(lock)) === "busy") {
      if (Date.now() >= deadline) {
        return undefined;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    try {
      return await fn();
    } finally {
      await fs.rm(lock, { force: true });
    }
  } finally {
    releaseInProcess();
  }
}

