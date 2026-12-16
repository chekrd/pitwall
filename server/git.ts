import { execFile } from 'node:child_process';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { loginEnv } from './env.ts';

const run = promisify(execFile);

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const { stdout } = await run('git', args, {
    cwd,
    env: { ...loginEnv, ...env, GIT_OPTIONAL_LOCKS: '0' },
    maxBuffer: 256 << 20,
  });
  return stdout;
}

const ok = (p: Promise<unknown>) => p.then(() => true, () => false);

export async function repoRoot(path: string) {
  const common = (await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
  return resolve(common, '..');
}

const excluding = new Map<string, Promise<void>>();

// A line in the repository's own exclude file, which every worktree shares and nothing commits; added once.
export async function excludeLocally(path: string, pattern: string) {
  const common = (await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
  const file = join(common, 'info', 'exclude');
  const add = async () => {
    const text = await readFile(file, 'utf8').catch(() => '');
    if (text.split(/\r?\n/).some((l) => l.trim() === pattern)) return;
    await mkdir(join(common, 'info'), { recursive: true });
    await appendFile(file, `${text && !text.endsWith('\n') ? '\n' : ''}${pattern}\n`);
  };
  const turn = (excluding.get(file) ?? Promise.resolve()).then(add, add);
  excluding.set(file, turn);
  return turn;
}

// Local on purpose, as every workspace refresh reads it; git wt add corrects origin/HEAD from origin itself.
export async function detectBase(repo: string) {
  for (const ref of ['refs/remotes/origin/HEAD', 'HEAD']) {
    const branch = (await git(repo, ['symbolic-ref', '--quiet', '--short', ref]).catch(() => '')).trim();
    if (branch) return branch;
  }
  return 'HEAD';
}

export interface Worktree {
  path: string;
  branch: string | null;
  head: string;
  isMain: boolean;
}

export async function listWorktrees(repo: string): Promise<Worktree[]> {
  const out = await git(repo, ['worktree', 'list', '--porcelain']);
  return out.split('\n\n').filter(Boolean).flatMap((block, i) => {
    const fields = new Map(block.split('\n').map((l) => {
      const sp = l.indexOf(' ');
      return sp < 0 ? [l, ''] : [l.slice(0, sp), l.slice(sp + 1)];
    }));
    if (fields.has('bare') || fields.has('prunable')) return [];
    return [{
      path: fields.get('worktree')!,
      branch: fields.get('branch')?.replace('refs/heads/', '') ?? null,
      head: fields.get('HEAD') ?? '',
      isMain: i === 0,
    }];
  });
}

const GIT_WT = join(import.meta.dirname, '..', 'scripts', 'git-wt');

async function gitWt(repo: string, args: string[]) {
  const { stdout } = await run(GIT_WT, args, { cwd: repo, env: { ...loginEnv, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } }).catch((err) => {
    throw new Error(String(err.stderr || err.message).trim());
  });
  return stdout.trim();
}

const adding = new Map<string, Promise<unknown>>();

// One at a time in a repository: tasks now start without waiting for each other, and two fetches of the same branch
// can fail on its ref lock, which git wt would report as origin being out of reach.
function inTurn(repo: string, work: () => Promise<string>) {
  const turn = (adding.get(repo) ?? Promise.resolve()).then(work, work);
  adding.set(repo, turn);
  return turn;
}

export const addWorktree = (repo: string, opts: { branch: string; task: string; base: string | null; root: string; path?: string | undefined }) =>
  inTurn(repo, () => gitWt(repo, ['add', opts.branch, '--task', opts.task, ...(opts.base ? ['--base', opts.base] : []), '--root', opts.root, ...(opts.path ? ['--path', opts.path] : [])]));

// Fast-forwards the branch to origin's, where it is checked out or else the local branch.
export const pullBranch = (repo: string, branch: string) => inTurn(repo, () => gitWt(repo, ['pull', branch]));

export const validBranch = (name: string) => ok(run('git', ['check-ref-format', '--branch', name]));

// Each branch by name, with whether it is local and whether origin has it: git wt add reuses a local branch, else
// tracks origin's.
export async function listBranches(repo: string) {
  const out = await git(repo, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
  const found = new Map<string, { name: string; local: boolean; origin: boolean }>();
  for (const ref of out.split('\n').filter(Boolean)) {
    const local = ref.startsWith('refs/heads/');
    const name = local ? ref.slice('refs/heads/'.length) : ref.split('/').slice(3).join('/');
    if (!name || name === 'HEAD') continue;
    const branch = found.get(name) ?? { name, local: false, origin: false };
    if (local) branch.local = true;
    else if (ref.startsWith('refs/remotes/origin/')) branch.origin = true;
    found.set(name, branch);
  }
  return [...found.values()];
}

// A remote-only branch gets a local tracking branch, as `git switch` does by default.
export const switchBranch = (worktree: string, branch: string) => git(worktree, ['switch', '--quiet', branch]);

export const isClean = async (worktree: string, { untracked = true } = {}) =>
  !(await git(worktree, ['status', '--porcelain', ...(untracked ? [] : ['--untracked-files=no'])])).trim();

// Commits no remote has, even when another local branch does: a local branch is no backup.
export const unpushedCommits = async (worktree: string) =>
  Number((await git(worktree, ['rev-list', '--count', 'HEAD', '--not', '--remotes'])).trim()) || 0;

export const changedFiles = async (worktree: string) =>
  (await git(worktree, ['status', '--porcelain'])).split('\n').filter(Boolean).length;

// Staged, unstaged and untracked paths, an untracked folder as one entry; a rename by its new path.
export async function uncommittedFiles(worktree: string) {
  const entries = (await git(worktree, ['status', '--porcelain', '-z'])).split('\0');
  const files: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].length < 4) continue;
    files.push(entries[i].slice(3));
    if (/[RC]/.test(entries[i].slice(0, 2))) i++;
  }
  return files;
}

export async function removeWorktree(repo: string, path: string, opts: { force: boolean; deleteBranch: boolean }) {
  await gitWt(repo, ['rm', path, ...(opts.force ? ['--force'] : []), ...(opts.deleteBranch ? ['--delete-branch'] : [])]);
}

export interface DiffStat {
  files: number;
  insertions: number;
  deletions: number;
}

export interface FullDiff {
  base: string;
  mergeBase: string;
  patch: string;
  stat: DiffStat;
}

// git re-reads a file whose stat matches its entry only when the entry is as new as the index,
// so a copy newer than the index would hide a same-size edit made in the second it was written.
async function copyIndex(from: string, to: string) {
  const times = await stat(from).catch(() => null);
  if (times) await copyFile(from, to).then(() => utimes(to, times.atime, times.mtime)).catch(() => {});
}

// The base as origin has it, as a pull request would compare: a local base branch can be behind origin or carry
// commits of its own.
async function remoteBase(worktree: string, base: string) {
  if (base.startsWith('origin/')) return base;
  return (await ok(git(worktree, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`]))) ? `origin/${base}` : base;
}

// A pull request merged by squash puts the branch's changes on the base in a commit of its own, so the merge-base
// stays from before them: a file as the base's tip has it is no change of the branch's, whatever the merge-base says.
// The paths to diff, `paths` itself when none is dropped, and null when every one is.
async function ownChanges(worktree: string, env: Record<string, string>, base: string, mergeBase: string, paths: string[]) {
  const changed = async (against: string, renames: string) => {
    const fields = (await git(worktree, ['diff', '--cached', '--name-status', '-z', renames, against, '--', ...paths], env)).split('\0');
    const entries: string[][] = [];
    for (let i = 0; i < fields.length - 1;) {
      const count = /^[RC]/.test(fields[i]) ? 2 : 1;
      entries.push(fields.slice(i + 1, i + 1 + count));
      i += 1 + count;
    }
    return entries;
  };
  const [sinceMergeBase, againstTip] = await Promise.all([changed(mergeBase, '--find-renames'), changed(base, '--no-renames')]);
  const differs = new Set(againstTip.flat());
  const own = sinceMergeBase.filter((entry) => entry.some((p) => differs.has(p)));
  if (!own.length) return sinceMergeBase.length ? null : paths;
  return own.length === sinceMergeBase.length ? paths : own.flat();
}

// Everything on disk (committed, staged, unstaged, untracked minus ignored) against
// the merge-base with origin's base, staged into a throwaway index so the real one is never touched.
// With `paths`, every unchanged line is context, so those files read in full. `prefix` puts every path under that folder.
export async function fullDiff(worktree: string, localBase: string, opts: { statOnly?: boolean; paths?: string[] | undefined; prefix?: string } = {}): Promise<FullDiff> {
  const base = await remoteBase(worktree, localBase);
  const mergeBase = (await git(worktree, ['merge-base', base, 'HEAD'])).trim();
  const dir = await mkdtemp(join(tmpdir(), 'pitwall-index-'));
  const index = join(dir, 'index');
  try {
    let realIndex = (await git(worktree, ['rev-parse', '--git-path', 'index'])).trim();
    if (!isAbsolute(realIndex)) realIndex = join(worktree, realIndex);
    await copyIndex(realIndex, index);
    const env = { GIT_INDEX_FILE: index, GIT_LITERAL_PATHSPECS: '1' };
    // A file's diff stages only its own paths: all of a large worktree takes seconds. git add fails on a path it
    // finds neither in the index nor on disk, as a renamed file's old name, so only the ones ls-files finds are added.
    const adding = opts.paths && (await git(worktree, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...opts.paths], env)).split('\0').filter(Boolean);
    if (!adding) await git(worktree, ['add', '-A'], env);
    else if (adding.length) await git(worktree, ['add', '-A', '--', ...adding], env);
    const paths = await ownChanges(worktree, env, base, mergeBase, opts.paths ?? []);
    if (!paths) return { base, mergeBase, patch: '', stat: { files: 0, insertions: 0, deletions: 0 } };
    const prefixes = opts.prefix ? [`--src-prefix=a/${opts.prefix}/`, `--dst-prefix=b/${opts.prefix}/`] : [];
    const diff = (format: string[]) => git(worktree, [
      'diff', '--cached', '--find-renames', '--no-color', '--no-ext-diff', ...prefixes, ...format, mergeBase, '--', ...paths,
    ], env);
    const [numstat, patch] = await Promise.all([
      diff(['--numstat']),
      opts.statOnly ? '' : diff(opts.paths ? ['--unified=1000000'] : []),
    ]);
    const stat = { files: 0, insertions: 0, deletions: 0 };
    for (const line of numstat.split('\n').filter(Boolean)) {
      const [add, del] = line.split('\t');
      stat.files++;
      stat.insertions += Number(add) || 0;
      stat.deletions += Number(del) || 0;
    }
    return { base, mergeBase, patch: opts.prefix ? prefixRenames(patch, opts.prefix) : patch, stat };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface Upstream {
  upstream: string;
  state: 'same' | 'behind' | 'ahead' | 'diverged';
  ahead: number;
  behind: number;
  // Files the commits only origin has change.
  behindFiles: number;
  // Diverged only: what origin's branch changes against the base, as its pull request shows it.
  branchFiles: number | null;
  fetchFailed: boolean;
}

const FETCH_EVERY_MS = 60_000;
const fetches = new Map<string, { at: number; done: Promise<boolean> }>();

// One fetch of the branch's own upstream per worktree a minute; the ones in between share it.
function fetchUpstream(worktree: string, remote: string, ref: string, every: number) {
  const key = `${worktree}\0${remote}\0${ref}`;
  const last = fetches.get(key);
  if (last && Date.now() - last.at < every) return last.done;
  const done = run('git', ['fetch', '--quiet', '--no-tags', remote, ref], {
    cwd: worktree,
    env: { ...loginEnv, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    timeout: 30_000,
  }).then(() => true, (err) => {
    console.warn('fetch failed', worktree, String(err.stderr || err.message).trim());
    return false;
  });
  fetches.set(key, { at: Date.now(), done });
  return done;
}

const countFiles = async (worktree: string, args: string[]) =>
  (await git(worktree, ['diff', '--name-only', '--find-renames', ...args])).split('\n').filter(Boolean).length;

// The checked-out branch against the upstream it tracks, after fetching that upstream; null with no upstream.
export async function upstreamOf(worktree: string, localBase: string, { fetchEvery = FETCH_EVERY_MS } = {}): Promise<Upstream | null> {
  const branch = (await git(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '')).trim();
  if (!branch) return null;
  const config = async (key: string) => (await git(worktree, ['config', '--get', `branch.${branch}.${key}`]).catch(() => '')).trim();
  const [remote, ref] = await Promise.all([config('remote'), config('merge')]);
  if (!remote || !ref) return null;
  const fetched = remote === '.' || (await fetchUpstream(worktree, remote, ref, fetchEvery));
  const upstream = (await git(worktree, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']).catch(() => '')).trim();
  if (!upstream) return null;
  const [ahead, behind] = (await git(worktree, ['rev-list', '--left-right', '--count', `HEAD...${upstream}`])).trim().split(/\s+/).map(Number);
  const state = ahead && behind ? 'diverged' : behind ? 'behind' : ahead ? 'ahead' : 'same';
  const behindFiles = behind ? await countFiles(worktree, [`HEAD...${upstream}`]) : 0;
  let branchFiles = null;
  if (state === 'diverged') {
    const base = await remoteBase(worktree, localBase);
    branchFiles = await countFiles(worktree, [`${base}...${upstream}`]);
  }
  return { upstream, state, ahead, behind, behindFiles, branchFiles, fetchFailed: !fetched };
}

// --src-prefix and --dst-prefix leave the paths of rename and copy lines bare.
export const prefixRenames = (patch: string, prefix: string) =>
  patch.replace(/^((?:rename|copy) (?:from|to) )("?)/gm, `$1$2${prefix}/`);

const remotes = new Map<string, Promise<string>>();

export async function pullRequestUrl(worktree: string, id: number) {
  if (!remotes.has(worktree)) remotes.set(worktree, git(worktree, ['remote', 'get-url', 'origin']).then((s) => s.trim(), () => ''));
  return pullRequestUrlOf(await remotes.get(worktree)!, id);
}

export function pullRequestUrlOf(remoteUrl: string, id: number) {
  const remote = remoteUrl
    .replace(/^git@ssh\.dev\.azure\.com:v3\/([^/]+)\/([^/]+)\/(.+)$/, 'https://dev.azure.com/$1/$2/_git/$3')
    .replace(/^git@([^:]+):(.+)$/, 'https://$1/$2')
    .replace(/^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/, 'https://$1/$2')
    .replace(/^(https?:\/\/)[^@/]+@/, '$1')
    .replace(/\.git$/, '');
  if (remote.includes('/_git/')) return `${remote}/pullrequest/${id}`;
  if (remote.includes('github.com')) return `${remote}/pull/${id}`;
  return null;
}
