import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { repos } from './db.ts';
import { catchUpMainCheckouts, folderArgs, folderDiff, makeTaskFolder, openWorktree, prWorktree } from './folderTasks.ts';
import { folders, refreshWorkspace, taskFolderOf, taskWorktrees } from './workspace.ts';

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();

function repoIn(folder: string, name: string) {
  const main = join(folder, name);
  mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  writeFileSync(join(main, 'readme.txt'), `${name}\n`);
  git(main, 'add', '-A');
  git(main, 'commit', '-qm', 'init');
  repos.add(main);
  return main;
}

async function folderOfTwo() {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'pitwall-folder-')));
  const web = repoIn(folder, 'web');
  const api = repoIn(folder, 'api');
  await refreshWorkspace();
  return { folder, web, api };
}

test('a folder with two repositories takes a task that opens a worktree only in the repositories it changes', async () => {
  const { folder, api } = await folderOfTwo();
  assert.deepEqual(folders().find((f) => f.path === folder)?.repos.length, 2);

  const task = await makeTaskFolder(folder, 'cross-cut');
  assert.equal(task, join(folder, 'worktrees', 'cross-cut'));
  assert.equal(taskFolderOf(task)?.name, 'cross-cut');
  await assert.rejects(makeTaskFolder(folder, 'cross-cut'), /already exists/);
  await assert.rejects(makeTaskFolder(folder, 'a b'), /cannot name a branch/);
  assert.deepEqual(taskWorktrees(task), []);

  const opened = await openWorktree({ repo: 'API', task_folder: `${task}/` });
  assert.deepEqual(opened, { path: join(task, 'api'), branch: 'cross-cut', base: 'main', setup: null });
  assert.equal(git(opened.path, 'branch', '--show-current'), 'cross-cut');
  assert.deepEqual(await openWorktree({ repo: 'api', task_folder: task }), opened);
  assert.deepEqual(taskWorktrees(task).map(({ repo }) => repo.path), [api]);

  await assert.rejects(openWorktree({ repo: 'docs', task_folder: task }), /pick one of web, api|pick one of api, web/);
  await assert.rejects(openWorktree({ repo: 'api', task_folder: folder }), /not a Pitwall task folder/);
});

test('the task folder diff puts each repository\'s changes under its folder', async () => {
  const { folder } = await folderOfTwo();
  const task = await makeTaskFolder(folder, 'both');
  const web = (await openWorktree({ repo: 'web', task_folder: task })).path;
  const api = (await openWorktree({ repo: 'api', task_folder: task })).path;
  writeFileSync(join(web, 'page.txt'), 'new page\n');
  git(api, 'mv', 'readme.txt', 'README.txt');

  const diff = await folderDiff(task);
  assert.deepEqual(diff.stat, { files: 2, insertions: 1, deletions: 0 });
  assert.match(diff.patch, /^diff --git a\/web\/page\.txt b\/web\/page\.txt$/m);
  assert.match(diff.patch, /^rename from api\/readme\.txt$/m);
  assert.match(diff.patch, /^rename to api\/README\.txt$/m);

  const one = await folderDiff(task, { paths: ['web/page.txt'] });
  assert.equal(one.stat.files, 1);
  assert.match(one.patch, /\+\+\+ b\/web\/page\.txt/);
});

test('a Claude in a task folder starts with the layout explained and the folder readable', async () => {
  const { folder } = await folderOfTwo();
  const task = await makeTaskFolder(folder, 'explained');
  const args = folderArgs(task);
  assert.equal(args[0], '--append-system-prompt');
  assert.match(args[1], /on the branch explained/);
  assert.ok(args.includes(`Read(/${folder}/**)`));
  assert.deepEqual(folderArgs(join(folder, 'web')), []);
  assert.ok(existsSync(task));
});

test('a task folder\'s Claude starts on main checkouts fast-forwarded to origin, and is told which could not be', async () => {
  const { folder, web, api } = await folderOfTwo();
  const ahead = (main: string, file: string) => {
    const origin = `${main}.git`;
    git(folder, 'clone', '-q', '--bare', main, origin);
    git(main, 'remote', 'add', 'origin', origin);
    git(main, 'fetch', '-q', 'origin');
    git(main, 'branch', '-q', '--set-upstream-to=origin/main');
    const other = `${main}-other`;
    git(folder, 'clone', '-q', origin, other);
    writeFileSync(join(other, file), 'from origin\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-qm', 'later');
    git(other, 'push', '-q', 'origin', 'main');
  };
  ahead(web, 'new.txt');
  ahead(api, 'new.txt');
  writeFileSync(join(api, 'new.txt'), 'in the way\n');
  const task = await makeTaskFolder(folder, 'fresh');

  const behind = await catchUpMainCheckouts(task);
  assert.equal(readFileSync(join(web, 'new.txt'), 'utf8'), 'from origin\n');
  assert.deepEqual(behind.map(({ repo, path, ref }) => ({ repo, path, ref })), [{ repo: 'api', path: api, ref: 'origin/main' }]);
  const prompt = folderArgs(task, behind)[1];
  assert.match(prompt, /could not be brought up to origin's latest state/);
  assert.match(prompt, /- api: origin\/main \(/);
  assert.doesNotMatch(folderArgs(task)[1], /could not be brought up/);
  assert.deepEqual(await catchUpMainCheckouts(join(folder, 'web')), []);
});

test('a PR of a task across repos belongs to the worktree its command ran in, else the repository az named, else the only one', async () => {
  const { folder } = await folderOfTwo();
  const task = { repoId: null, worktree: await makeTaskFolder(folder, 'prs') };
  const web = (await openWorktree({ repo: 'web', task_folder: task.worktree })).path;
  assert.deepEqual(prWorktree(task, null, null), { path: web, repo: 'web' });
  const api = (await openWorktree({ repo: 'api', task_folder: task.worktree })).path;
  assert.deepEqual(prWorktree(task, join(api, 'src'), 'web'), { path: api, repo: 'api' });
  assert.deepEqual(prWorktree(task, task.worktree, 'WEB'), { path: web, repo: 'web' });
  assert.equal(prWorktree(task, task.worktree, null), undefined);
  assert.deepEqual(prWorktree({ repoId: 1, worktree: '/w' }, '/elsewhere', 'web'), { path: '/w', repo: null });
});

test('a worktree a task across repos opens starts with its repository\'s architecture model', async () => {
  const { folder, api } = await folderOfTwo();
  mkdirSync(join(api, '.pitwall', 'architecture'), { recursive: true });
  writeFileSync(join(api, '.pitwall', 'architecture', 'model.c4'), 'model {\n}\n');
  const task = await makeTaskFolder(folder, 'modelled');
  const opened = await openWorktree({ repo: 'api', task_folder: task });
  assert.equal(readFileSync(join(opened.path, '.pitwall', 'architecture', 'model.c4'), 'utf8'), 'model {\n}\n');
  assert.equal(existsSync(join((await openWorktree({ repo: 'web', task_folder: task })).path, '.pitwall')), false, 'none where the repository has none');
});
