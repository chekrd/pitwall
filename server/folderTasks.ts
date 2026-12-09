import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { seedArchitecture } from './architecture.ts';
import { OPEN_WORKTREE_TOOL_NAME } from './config.ts';
import { sessions } from './db.ts';
import { addWorktree, fullDiff, pullBranch, validBranch, type DiffStat, type FullDiff } from './git.ts';
import { folders, refreshWorkspace, repoView, taskFolderOf, taskWorktrees } from './workspace.ts';

export async function makeTaskFolder(folderPath: string, name: string) {
  const folder = folders().find((f) => f.path === folderPath);
  if (!folder) throw new Error('unknown folder');
  if (!name || name.includes('/') || name === '.' || name === '..' || !(await validBranch(name))) throw new Error(`${name} cannot name a branch`);
  const path = join(folder.path, 'worktrees', name);
  if (existsSync(path)) throw new Error(`${path} already exists; pick another name`);
  await mkdir(path, { recursive: true });
  return path;
}

export interface Behind {
  repo: string;
  path: string;
  ref: string;
  reason: string;
}

// A task folder's Claude reads the main checkouts, which nobody pulls by hand, so each is fast-forwarded to origin's
// latest before it starts or resumes. One that cannot be is left as it is and named, for Claude to read origin's copy.
export async function catchUpMainCheckouts(cwd: string): Promise<Behind[]> {
  const task = taskFolderOf(cwd);
  if (!task) return [];
  const busy = new Set(sessions.all().filter((s) => s.status !== 'exited').map((s) => s.worktree));
  const behind = await Promise.all(task.repos.map(async (repo): Promise<Behind | null> => {
    const main = repo.worktrees.find((w) => w.isMain);
    const at = { repo: repo.name, path: repo.path, ref: `origin/${main?.branch ?? repo.base}` };
    if (!main?.branch) return { ...at, reason: 'it has no branch checked out' };
    if (busy.has(main.path)) return { ...at, reason: 'a task is running in it' };
    return pullBranch(repo.path, main.branch).then(() => null, (err: unknown) => ({ ...at, reason: err instanceof Error ? err.message : String(err) }));
  }));
  await refreshWorkspace();
  return behind.filter((b) => b !== null);
}

// Added to every Claude that starts or resumes in a task folder.
export function folderArgs(cwd: string, behind: Behind[] = []) {
  const task = taskFolderOf(cwd);
  if (!task) return [];
  const repos = task.repos.map((r) => `- ${r.name}: ${r.path}`).join('\n');
  const stale = behind.length ? `
These main checkouts could not be brought up to origin's latest state, so read the files as origin has them (git -C <path> show <ref>:<file>, git -C <path> grep <pattern> <ref>) rather than from disk:
${behind.map((b) => `- ${b.repo}: ${b.ref} (${b.reason})`).join('\n')}` : '';
  const prompt = `You work on a task that can span several git repositories. Your working directory ${task.path} is the task's folder, not a repository. The repositories are these main checkouts in ${task.folder.path}:
${repos}
Each was fast-forwarded to origin's latest state when you started. Read them freely, but never edit files, commit, switch branches or run anything that writes in a main checkout.${stale}
Before you change anything in a repository, call the ${OPEN_WORKTREE_TOOL_NAME} tool with its name and your working directory: it creates the worktree ${task.path}/<repository> on the branch ${task.name} (or returns the one that exists), and you make that repository's changes only there. Open worktrees only in the repositories the task needs to change, when you come to change them. When the tool returns a setup command, run it in that worktree before building or testing there.`;
  return ['--append-system-prompt', prompt, '--allowedTools', `Read(/${task.folder.path}/**)`, OPEN_WORKTREE_TOOL_NAME];
}

export async function openWorktree(input: { repo: string; task_folder: string }) {
  const task = taskFolderOf(resolve(input.task_folder));
  if (!task || !existsSync(task.path)) {
    throw new Error(`${input.task_folder} is not a Pitwall task folder (<folder>/worktrees/<task>, where the folder holds two or more repositories); only a task started across a folder of repositories opens worktrees this way`);
  }
  const wanted = input.repo.trim();
  const repo = task.repos.find((r) => r.name.toLowerCase() === wanted.toLowerCase() || r.path === wanted);
  if (!repo) throw new Error(`${task.folder.path} has no repository ${wanted}; pick one of ${task.repos.map((r) => r.name).join(', ')}`);
  const path = await addWorktree(repo.path, {
    branch: task.name, task: task.name, base: repo.baseBranch, root: join(task.folder.path, 'worktrees'), path: join(task.path, repo.name),
  });
  await seedArchitecture(repo.path, path).catch((err) => console.warn('architecture copy', path, err));
  await refreshWorkspace();
  return { path, branch: task.name, base: repoView(repo.id)?.base ?? repo.base, setup: repo.setupCommand };
}

const NO_CHANGES: DiffStat = { files: 0, insertions: 0, deletions: 0 };

// The task's worktrees as one diff, each file under its repository's folder. With `paths`, only the worktrees they
// fall in are read.
export async function folderDiff(taskFolder: string, opts: { statOnly?: boolean; paths?: string[] } = {}): Promise<FullDiff> {
  const parts = await Promise.all(taskWorktrees(taskFolder).map(async ({ repo, worktree }) => {
    const prefix = relative(taskFolder, worktree.path);
    const paths = opts.paths?.filter((p) => p.startsWith(`${prefix}/`)).map((p) => p.slice(prefix.length + 1));
    if (paths && !paths.length) return null;
    return { name: repo.name, diff: await fullDiff(worktree.path, repo.base, { ...opts, paths, prefix }) };
  }));
  const read = parts.filter((p) => p !== null);
  return {
    base: read.map((p) => `${p.name} ${p.diff.base}`).join(', ') || 'the base branches',
    mergeBase: '',
    patch: read.map((p) => p.diff.patch).filter(Boolean).map((p) => (p.endsWith('\n') ? p : `${p}\n`)).join(''),
    stat: read.reduce((sum, p) => ({
      files: sum.files + p.diff.stat.files, insertions: sum.insertions + p.diff.stat.insertions, deletions: sum.deletions + p.diff.stat.deletions,
    }), NO_CHANGES),
  };
}

// The worktree a PR belongs to: in a task across a folder of repos, the one its command ran in, else the one whose
// repository az named, else the only one there is.
export function prWorktree(s: { repoId: number | null; worktree: string }, dir: string | null, repository: string | null) {
  if (s.repoId !== null) return { path: s.worktree, repo: null };
  const opened = taskWorktrees(s.worktree).map(({ repo, worktree }) => ({ path: worktree.path, repo: repo.name }));
  const named = repository?.toLowerCase();
  return opened.find((w) => dir && (dir === w.path || dir.startsWith(`${w.path}/`)))
    ?? opened.find((w) => named && w.repo.toLowerCase() === named)
    ?? (opened.length === 1 ? opened[0] : undefined);
}
