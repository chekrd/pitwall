import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isStandalone, standaloneFolderOf, standaloneRoot } from './home.ts';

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
