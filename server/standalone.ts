import { existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DATA_DIR } from './config.ts';
import { headless } from './headless.ts';
import { isStandalone, standaloneFolderOf, standaloneRoot } from './home.ts';
import { nameFromPrompt } from './schedule.ts';

// The name in config/output-styles/desktop-app-assistant.md, which `pnpm claude:connect` copies to ~/.claude/output-styles.
export const OUTPUT_STYLE = 'Desktop-app assistant';

export const standaloneFolder = (path: string) => standaloneFolderOf(path, homedir());
export const isStandaloneFolder = (path: string) => standaloneFolder(path) === path;
export const standaloneTask = (s: { repoId: number | null; worktree: string }) => isStandalone(s, homedir());

// The folder's own settings pick the output style, so it applies to every Claude started there, by hand too.
export async function makeStandaloneFolder(name: string) {
  if (!name || name.includes('/') || name === '.' || name === '..') throw new Error(`${name} cannot name a folder`);
  const path = join(standaloneRoot(homedir()), name);
  if (existsSync(path)) throw new Error(`${path} already exists; pick another name`);
  await mkdir(join(path, '.claude'), { recursive: true });
  await writeFile(join(path, '.claude', 'settings.json'), `${JSON.stringify({ outputStyle: OUTPUT_STYLE }, null, 2)}\n`);
  trustStandaloneRoot(homedir());
  return path;
}

type ClaudeConfig = { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> };

// Null when the file is there but does not parse, as while Claude Code writes it: then it is left alone.
function claudeConfig(file: string): ClaudeConfig | null {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const configFile = (home: string) => realpathOr(join(home, '.claude.json'));
const realpathOr = (file: string) => (existsSync(file) ? realpathSync(file) : file);

// Claude Code starts without asking whether to trust a folder once the folder, or a folder above it, was trusted.
export function trusts(home: string, path: string) {
  const projects = claudeConfig(configFile(home))?.projects ?? {};
  for (let at = path; ; at = dirname(at)) {
    if (projects[at]?.hasTrustDialogAccepted) return true;
    if (at === dirname(at)) return false;
  }
}

// Claude starts in a terminal the developer does not see, so its question would hold every new task: ~/pitwall is
// trusted once, as a checkout's parent folder is. Claude Code may rewrite the file meanwhile and drop the entry, so each
// new folder looks again.
export function trustStandaloneRoot(home: string) {
  const root = standaloneRoot(home);
  if (trusts(home, root)) return;
  const file = configFile(home);
  const config = claudeConfig(file);
  if (!config) return;
  config.projects ??= {};
  config.projects[root] = { ...config.projects[root], hasTrustDialogAccepted: true };
  const temp = `${file}.pitwall-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: existsSync(file) ? statSync(file).mode & 0o777 : 0o600 });
  renameSync(temp, file);
}

const NAMING_MODEL = 'sonnet';
const MAX_NAME = 40;

export const slugOf = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, MAX_NAME).replace(/^-+|-+$/g, '');

// The first of name, name-2, name-3… whose folder is not there yet.
export function freeName(name: string, taken: (name: string) => boolean) {
  let free = name;
  for (let i = 2; taken(free); i++) free = `${name}-${i}`;
  return free;
}

// The developer waits on it in New task, so it is urgent, short, and falls back to the prompt's first words.
export async function nameStandalone(prompt: string) {
  const named = await headless(
    `Name a folder for this task, which a person asked an assistant to do. Give 2 to 4 lowercase English words joined by hyphens that say what the task is about, e.g. "lisbon-weekend-trip" or "q3-budget-review". Reply with the name only.\n\n<task>\n${prompt}\n</task>`,
    {
      cwd: DATA_DIR,
      timeoutMs: 30_000,
      urgent: true,
      args: ['--model', NAMING_MODEL, '--setting-sources', '', '--strict-mcp-config', '--tools', '', '--json-schema', JSON.stringify({ type: 'object', properties: { name: { type: 'string' } }, required: ['name'] })],
    },
  ).then((out) => slugOf(String(out.structured_output?.name ?? '')), (err: unknown) => {
    console.warn('naming a task failed', err);
    return '';
  });
  return freeName(named || nameFromPrompt(prompt), (n) => existsSync(join(standaloneRoot(homedir()), n)));
}
