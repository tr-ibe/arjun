import { existsSync, readdirSync } from "node:fs";
import { lstat, readdir, rm, statfs } from "node:fs/promises";
import { join } from "node:path";

// Claude Code keeps each run's conversation in ~/.claude/projects/<working folder with every symbol
// replaced by "-">/, so run 7680 (working folder /home/node/runs/7680) lands in "-home-node-runs-7680".
// Runs that look at many images write tens of MB each, which filled the disk in about two weeks. This
// removes a run's conversation once nothing in it has changed for a while, after marking the run
// (history_removed_at). Its timeline is then empty and its task can no longer be continued.
// When the disk is nearly full anyway, the conversations idle longest go before their time.

export function projectFolderName(dir: string): string {
  return dir.replace(/[^a-zA-Z0-9]/g, "-");
}

// Every session that still has a conversation file, across all project folders.
export function savedSessionIds(projectsDir: string): Set<string> {
  const ids = new Set<string>();
  if (!existsSync(projectsDir)) return ids;
  for (const dir of readdirSync(projectsDir, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    for (const file of readdirSync(join(projectsDir, dir.name))) {
      if (file.endsWith(".jsonl")) ids.add(file.slice(0, -".jsonl".length));
    }
  }
  return ids;
}

interface CleanupTarget {
  projectsDir: string; // ~/.claude/projects
  runsDir: string; // where run working folders live, e.g. /home/node/runs
  // Working folders of runs that may still use their session: anything queued or running. Asked again
  // just before each removal, so a run that starts during a pass is still spared.
  inUse: () => Set<string>;
  // Called with the run's working folder just before its conversation is deleted, so the run can be
  // marked first. If this throws, nothing is deleted.
  beforeRemove: (runDir: string) => void;
  nowMs?: number;
}

export interface CleanupOptions extends CleanupTarget {
  maxIdleMs: number;
}

export interface FreeSpaceOptions extends CleanupTarget {
  lowBytes: number; // do nothing while at least this much is free; 0 turns it off
  targetBytes: number; // once below it, remove until this much is free
  freeBytes?: () => Promise<number>;
}

export interface CleanupResult {
  removed: string[];
  bytes: number;
}

// Newest change anywhere in the folder, and its size. Doesn't follow symlinks.
async function scan(path: string): Promise<{ newest: number; bytes: number }> {
  const st = await lstat(path);
  let newest = st.mtimeMs;
  let bytes = st.isFile() ? st.size : 0;
  if (st.isDirectory()) {
    for (const name of await readdir(path)) {
      const inner = await scan(join(path, name));
      newest = Math.max(newest, inner.newest);
      bytes += inner.bytes;
    }
  }
  return { newest, bytes };
}

interface Conversation {
  name: string;
  newest: number;
  bytes: number;
}

// Every run conversation that isn't in use.
async function idleConversations(opts: CleanupTarget): Promise<Conversation[]> {
  const prefix = `${projectFolderName(opts.runsDir)}-`;
  let names: string[];
  try {
    names = await readdir(opts.projectsDir);
  } catch {
    return []; // No projects folder yet.
  }
  const found: Conversation[] = [];
  for (const name of names) {
    // Only run folders: the prefix followed by a run number, nothing else.
    if (!name.startsWith(prefix) || !/^\d+$/.test(name.slice(prefix.length)) || isInUse(opts, name)) continue;
    try {
      found.push({ name, ...(await scan(join(opts.projectsDir, name))) });
    } catch {
      // Couldn't read it: leave it for the next pass.
    }
  }
  return found;
}

const isInUse = (opts: CleanupTarget, name: string) => [...opts.inUse()].some((dir) => projectFolderName(dir) === name);

// Marks the run, then deletes its conversation. False if it was left alone: a run on it has started or
// ended since it was scanned, or it couldn't be marked or removed (the next pass tries again).
async function remove(opts: CleanupTarget, c: Conversation): Promise<boolean> {
  const path = join(opts.projectsDir, c.name);
  try {
    if ((await scan(path)).newest !== c.newest || isInUse(opts, c.name)) return false;
    opts.beforeRemove(join(opts.runsDir, c.name.slice(projectFolderName(opts.runsDir).length + 1)));
    await rm(path, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export async function cleanUpRunSessions(opts: CleanupOptions): Promise<CleanupResult> {
  // A bad setting (not a number, or tiny) would make every run look idle. Refuse rather than remove them all.
  if (!Number.isFinite(opts.maxIdleMs) || opts.maxIdleMs < 86_400_000) {
    throw new Error(`Refusing to clean up run conversations: keep-idle period is ${opts.maxIdleMs} ms, under a day`);
  }
  const now = opts.nowMs ?? Date.now();
  const result: CleanupResult = { removed: [], bytes: 0 };
  for (const c of await idleConversations(opts)) {
    if (now - c.newest < opts.maxIdleMs || !(await remove(opts, c))) continue;
    result.removed.push(c.name);
    result.bytes += c.bytes;
  }
  return result;
}

// A conversation touched in the last hour is never removed for space: its run may only just have ended.
const MIN_IDLE_MS = 60 * 60 * 1000;

export async function freeUpSpace(opts: FreeSpaceOptions): Promise<CleanupResult & { freeBefore: number }> {
  const { lowBytes, targetBytes } = opts;
  if (!Number.isFinite(lowBytes) || !Number.isFinite(targetBytes) || lowBytes < 0 || targetBytes < lowBytes) {
    throw new Error(`Refusing to free up disk space: the limits make no sense (below ${lowBytes} bytes, up to ${targetBytes})`);
  }
  const result = { removed: [] as string[], bytes: 0, freeBefore: Infinity };
  if (lowBytes === 0 || !existsSync(opts.projectsDir)) return result;
  result.freeBefore = await (opts.freeBytes ?? (() => freeOn(opts.projectsDir)))();
  if (result.freeBefore >= lowBytes) return result;

  const now = opts.nowMs ?? Date.now();
  const oldestFirst = (await idleConversations(opts)).sort((a, b) => a.newest - b.newest);
  for (const c of oldestFirst) {
    if (result.freeBefore + result.bytes >= targetBytes || now - c.newest < MIN_IDLE_MS) break;
    if (!(await remove(opts, c))) continue;
    result.removed.push(c.name);
    result.bytes += c.bytes;
  }
  return result;
}

async function freeOn(path: string): Promise<number> {
  const fs = await statfs(path);
  return fs.bavail * fs.bsize;
}

const IDLE_EVERY_MS = 60 * 60 * 1000;
const SPACE_EVERY_MS = 5 * 60 * 1000;
const GB = 1e9;

export function startSessionCleanup(
  log: { info: (msg: string) => void; warn: (err: unknown, msg: string) => void },
  opts: Omit<CleanupOptions, "nowMs"> & { lowDiskGb: number; lowDiskTargetGb: number },
): void {
  // One pass at a time, in turn, so the two never work on the same folders at once.
  let last = Promise.resolve();
  const every = (ms: number, what: string, pass: () => Promise<void>) => {
    let waiting = false;
    const tick = () => {
      if (waiting) return;
      waiting = true;
      last = last
        .then(pass)
        .catch((err) => log.warn(err, `${what} failed`))
        .finally(() => (waiting = false));
    };
    tick();
    setInterval(tick, ms).unref();
  };
  every(SPACE_EVERY_MS, "Freeing up disk space", async () => {
    const { removed, bytes, freeBefore } = await freeUpSpace({
      ...opts,
      lowBytes: opts.lowDiskGb * GB,
      targetBytes: opts.lowDiskTargetGb * GB,
    });
    if (freeBefore >= opts.lowDiskGb * GB) return;
    const free = `Only ${(freeBefore / GB).toFixed(1)} GB of disk was free`;
    if (removed.length) log.info(`${free}: removed the ${removed.length} oldest run conversations (${Math.round(bytes / 1e6)} MB)`);
    else log.warn({ freeBefore }, `${free}, and there was no run conversation to remove`);
  });
  every(IDLE_EVERY_MS, "Cleaning up old run conversations", async () => {
    const { removed, bytes } = await cleanUpRunSessions(opts);
    if (!removed.length) return;
    const days = Math.round(opts.maxIdleMs / 86_400_000);
    log.info(`Removed ${removed.length} run conversations idle for ${days}+ days (${Math.round(bytes / 1e6)} MB)`);
  });
}
