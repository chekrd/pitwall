import { readFileSync } from 'node:fs';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

export interface UsageWindow {
  percent: number;
  resetsAt: number | null;
}

export interface Usage {
  fiveHour: UsageWindow | null;
  sevenDay: UsageWindow | null;
  at: number;
}

// Claude Code gives the plan's limits only to the status line, as `rate_limits` with `resets_at` in epoch seconds;
// the status line script copies them to the file with the time it did.
function windowOf(raw: unknown): UsageWindow | null {
  const w = raw as { used_percentage?: unknown; resets_at?: unknown } | null;
  if (typeof w?.used_percentage !== 'number' || !Number.isFinite(w.used_percentage)) return null;
  const resetsAt = typeof w.resets_at === 'number' && Number.isFinite(w.resets_at) ? w.resets_at * 1000 : null;
  return { percent: Math.max(0, w.used_percentage), resetsAt };
}

export function parseUsage(text: string, readAt = Date.now()): Usage | null {
  try {
    const { at, rate_limits: limits } = JSON.parse(text);
    const usage = { fiveHour: windowOf(limits?.five_hour), sevenDay: windowOf(limits?.seven_day), at: typeof at === 'number' ? at : readAt };
    return usage.fiveHour || usage.sevenDay ? usage : null;
  } catch {
    return null;
  }
}

// Every Claude session's status line replaces the file, and Claude Code leaves out a window whose reset time has passed
// by the last reply that session saw, so a session idle since the last reset drops a window that is still read
// elsewhere; the window it leaves out keeps the reading before.
export function nextUsage(prev: Usage | null, text: string, readAt = Date.now()): Usage | null {
  const next = parseUsage(text, readAt);
  if (!next || !prev) return next ?? prev;
  return { ...next, fiveHour: next.fiveHour ?? prev.fiveHour, sevenDay: next.sevenDay ?? prev.sevenDay };
}

// Polled, as the script replaces the file on every redraw of the status line. The first read is synchronous, so a page
// that reconnects right after a restart does not get a snapshot without the reading.
export function watchUsage(file: string, onChange: () => void, everyMs = 2000) {
  let text: string | null = null;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    // no reading yet
  }
  let usage = text === null ? null : parseUsage(text);
  const poll = async () => {
    const next = await readFile(file, 'utf8').catch(() => null);
    if (next !== null && next !== text) {
      text = next;
      const merged = nextUsage(usage, next);
      if (merged !== usage) {
        usage = merged;
        onChange();
      }
    }
    setTimeout(() => void poll(), everyMs).unref();
  };
  setTimeout(() => void poll(), everyMs).unref();
  return { current: () => usage };
}

// A session's context use reaches only its status line as well: `context_window.used_percentage`, a share of the window
// Claude Code compacts at (of the model's whole window before v2.1.336), which no transcript names. The status line
// script copies the object to a file named by the session's id. `current_usage` is null, or all zeros, before the first
// reply and after a /compact, when the share says nothing.
export function parseContextPercent(text: string): number | null {
  try {
    const { context_window: w } = JSON.parse(text);
    const used = w?.used_percentage;
    const u = w?.current_usage;
    const tokens = u && (Number(u.input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0);
    return typeof used === 'number' && Number.isFinite(used) && tokens ? Math.max(0, used) : null;
  } catch {
    return null;
  }
}

const SESSION_ID = /^[\w-]+$/;

export async function readContextPercent(dir: string, conversation: string) {
  if (!SESSION_ID.test(conversation)) return null;
  const text = await readFile(join(dir, `${conversation}.json`), 'utf8').catch(() => null);
  return text === null ? null : parseContextPercent(text);
}

// A conversation's copy outlives it; one no status line has written for this long belongs to a conversation long over.
export async function pruneContexts(dir: string, olderThan: number) {
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    const file = join(dir, name);
    const info = await stat(file).catch(() => null);
    if (info?.isFile() && info.mtimeMs < olderThan) await rm(file, { force: true });
  }
}
