import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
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
  return path;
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
