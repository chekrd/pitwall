import { existsSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve as pathResolve } from 'node:path';
import type { RouteInput } from './contract.ts';
import { schedules, sessions } from './db.ts';
import { makeTaskFolder } from './folderTasks.ts';
import { seedArchitecture } from './architecture.ts';
import { addWorktree, excludeLocally, validBranch } from './git.ts';
import { listCommands } from './commands.ts';
import { RPI_DIR, RPI_NEEDS_WORKTREE, rpiPrompt, taskDirName } from './rpi.ts';
import { rpiInvocation } from './slash.ts';
import { ALIASES, EFFORTS, ranHeadless, resolver, settingsFor } from './models.ts';
import { scheduler, taskPrompt, type Scheduled, type TaskRequest } from './schedule.ts';
import * as S from './sessions.ts';
import { standaloneRoot } from './home.ts';
import { makeStandaloneFolder, nameStandalone } from './standalone.ts';
import { checkUploads } from './uploads.ts';
import { notify, refreshWorkspace, repoView, workspace } from './workspace.ts';

const MODEL = /^[A-Za-z0-9._-]+(\[1m\])?$/;

const resolve = async (repoPath: string) =>
  resolver(await settingsFor(repoPath), [...sessions.all(), ...ranHeadless()].toSorted((a, b) => b.updatedAt - a.updatedAt));

export async function modelChoices(path: string) {
  const { model, real, effortOf } = await resolve(path);
  const models: Record<string, string | null> = Object.fromEntries([['', model], ...ALIASES.map((a) => [a, real(a)])]);
  return { models, efforts: Object.fromEntries(Object.entries(models).map(([k, m]) => [k, effortOf(m)])) };
}

const chosenModel = (body: { model?: string; effort?: string }) => {
  const model = body.model?.trim() || undefined;
  const effort = body.effort || undefined;
  if (model && !MODEL.test(model)) throw new Error(`unknown model ${model}`);
  if (effort && !EFFORTS.includes(effort)) throw new Error(`unknown effort ${effort}`);
  return { model, effort };
};

type NewTask = TaskRequest & { name: string; scheduled?: Scheduled };

const inBackground = ({ path, sessionId, ready }: Awaited<ReturnType<typeof startTask>>) => {
  void ready.catch((err: unknown) => S.startFailed(sessionId, err instanceof Error ? err.message : String(err)));
  return { path, sessionId };
};

export const startRepoTask = async ({ branch = '', path = '', prompt = '', model = '', effort = '', existingBranch = false, ...body }: RouteInput<'POST /api/worktrees'>) =>
  inBackground(await startTask({ kind: 'repo', ...body, branch, path, prompt, model, effort, existingBranch }));

export const startFolderTask = async ({ prompt = '', model = '', effort = '', ...body }: RouteInput<'POST /api/folder-tasks'>) =>
  inBackground(await startTask({ kind: 'folder', ...body, prompt, model, effort }));

export const startStandaloneTask = async ({ prompt = '', model = '', effort = '', ...body }: RouteInput<'POST /api/standalone-tasks'>) =>
  inBackground(await startTask({ kind: 'standalone', ...body, prompt, model, effort }));

// A task across a folder of repos starts in an empty task folder; Claude opens a worktree in each repo it changes.
// A new worktree fetches from origin and a task folder's main checkouts are pulled from it, which takes seconds, so
// either task starts with its card up and `ready` still to come. What New task can be told right away it is told
// here, in the form.
async function startTask(req: NewTask) {
  const { model, effort } = chosenModel(req);
  const name = req.name.trim();
  const files = await checkUploads(req.files);
  const text = taskPrompt(req.prompt ?? '', files);
  if (req.kind === 'standalone') {
    if (!name && !req.prompt?.trim()) throw new Error('name the task or give it a prompt');
    const title = name || await nameStandalone(req.prompt.trim());
    const path = await makeStandaloneFolder(title);
    const { model: fallback, real, effortOf } = await resolve(path);
    const running = model ? real(model) : fallback;
    const claude = { repoId: null, worktree: path, prompt: text || undefined, title, model, effort, running: { model: running, effort: effort ?? effortOf(running) }, scheduled: req.scheduled };
    const sessionId = await S.startClaude(claude).catch(async (err: unknown) => {
      await rm(path, { recursive: true, force: true });
      throw err;
    });
    return { path, sessionId, ready: Promise.resolve() };
  }
  // The task folder rpi writes to: a branch's name is known before its worktree is. The commands a checkout lists are
  // its repository's own and the user's, so the main checkout or the folder tells how rpi is invoked.
  const checkout = req.kind === 'folder' ? req.folder : repoView(req.repoId)?.path;
  if (req.workflow === 'rpi' && req.kind === 'repo' && req.existingBranch) throw new Error(RPI_NEEDS_WORKTREE);
  const rpi = req.workflow === 'rpi' ? rpiInvocation(checkout ? await listCommands(checkout) : []) : '';
  const first = (branch: string) => (rpi ? rpiPrompt(text, `${RPI_DIR}/${taskDirName(branch, name)}`, rpi) : text || undefined);
  if (req.kind === 'folder') {
    if (!name) throw new Error('name is required');
    const prompt = first(name);
    const path = await makeTaskFolder(req.folder, name);
    const { model: fallback, real, effortOf } = await resolve(req.folder);
    const running = model ? real(model) : fallback;
    const request = { folder: req.folder, name, prompt: req.prompt ?? '', files, model: req.model ?? '', effort: req.effort ?? '', workflow: req.workflow };
    const { id, ready } = S.startAfter({
      repoId: null, worktree: path, prompt, title: name, model, effort, running: { model: running, effort: effort ?? effortOf(running) }, scheduled: req.scheduled,
    }, request, 'Bringing the main checkouts up to date');
    return { path, sessionId: id, ready };
  }
  const repo = repoView(req.repoId);
  if (!repo) throw new Error('unknown repo');
  const branch = req.branch?.trim();
  const { model: fallback, real, effortOf } = await resolve(repo.path);
  const running = model ? real(model) : fallback;
  const claude = { repoId: repo.id, model, effort, running: { model: running, effort: effort ?? effortOf(running) }, scheduled: req.scheduled };
  // Every worktree reads the main checkout's exclude file, so the documents stay out of git and the Diff from the start.
  if (req.workflow === 'rpi') await excludeLocally(repo.path, '.pitwall/');
  if (req.existingBranch) {
    if (!branch) throw new Error('pick a branch');
    const prompt = first(branch);
    const path = await S.checkoutExistingBranch(repo, branch);
    await refreshWorkspace();
    const sessionId = await S.startClaude({ ...claude, prompt, worktree: path, title: req.scheduled ? name : '' });
    return { path, sessionId, ready: Promise.resolve() };
  }
  if (!name) throw new Error('name is required');
  const wanted = req.path?.trim().replace(/^~(?=\/|$)/, homedir()) || undefined;
  if (wanted && !isAbsolute(wanted)) throw new Error('the worktree path must be absolute');
  const newBranch = branch || name;
  if (!(await validBranch(newBranch))) throw new Error(`${newBranch} cannot name a branch`);
  const path = wanted ? pathResolve(wanted) : join(repo.defaultWorktreeRoot, name.replaceAll('/', '-'), basename(repo.path));
  const request = { repoId: repo.id, name, branch: branch ?? '', path: req.path ?? '', prompt: req.prompt ?? '', files, model: req.model ?? '', effort: req.effort ?? '', workflow: req.workflow };
  const { id, ready } = S.startAfter({ ...claude, prompt: first(newBranch), worktree: path, title: name, setup: repo.setupCommand }, request, 'Creating the worktree', async () => {
    await addWorktree(repo.path, { branch: newBranch, task: name, base: repo.baseBranch, root: repo.defaultWorktreeRoot, path });
    await seedArchitecture(repo.path, path).catch((err) => console.warn('architecture copy', path, err));
    await refreshWorkspace();
  });
  return { path, sessionId: id, ready };
}

// Every name a run could clash with: tasks, their worktree folders, the branches checked out and the folders of tasks
// with no repository, which outlast them.
const takenNames = () => new Set([
  ...sessions.all().flatMap((s) => [s.title ?? '', s.worktree.split('/').at(-1)!]),
  ...(existsSync(standaloneRoot(homedir())) ? readdirSync(standaloneRoot(homedir())) : []),
  ...workspace().flatMap((r) => r.worktrees.flatMap((w) => [w.branch ?? '', w.path.split('/').at(-2)!])),
]);

export const plan = scheduler({
  list: schedules.all,
  save: (s) => {
    schedules.save(s);
    notify();
  },
  // A run that fails is the schedule's to report, on its last run.
  start: async (task, name, scheduled) => {
    const { sessionId, ready } = await startTask({ ...task, name, scheduled });
    await ready.catch((err: unknown) => {
      sessions.remove(sessionId);
      notify();
      throw err;
    });
    return sessionId;
  },
  taken: takenNames,
});
