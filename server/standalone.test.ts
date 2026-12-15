import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from './app.ts';
import { HOST, PORT } from './config.ts';
import { isStandalone, standaloneFolderOf } from './home.ts';
import { makeStandaloneFolder, OUTPUT_STYLE } from './standalone.ts';

const app = createApp({ usage: { current: () => null }, ui: { settled: () => null, fresh: async () => null } });
const BOARD = `${HOST}:${PORT}`;
const call = (method: string, path: string, body?: unknown) =>
  app.fetch(new Request(`http://${BOARD}${path}`, { method, body: body === undefined ? null : JSON.stringify(body), headers: { host: BOARD, 'content-type': 'application/json' } }));

test('a task with no repository gets the folder ~/pitwall/<name>, whose own settings pick the desktop-app assistant output style', async () => {
  const path = await makeStandaloneFolder('trip-plan');
  assert.equal(path, join(homedir(), 'pitwall', 'trip-plan'));
  assert.deepEqual(JSON.parse(readFileSync(join(path, '.claude', 'settings.json'), 'utf8')), { outputStyle: OUTPUT_STYLE });
  await assert.rejects(makeStandaloneFolder('trip-plan'), new RegExp(`${path} already exists; pick another name`));
});

test('New task refuses a name that cannot name a folder of its own, or whose folder is there already, before anything starts', async (t) => {
  await mkdir(join(homedir(), 'pitwall', 'taken'), { recursive: true });
  const logged = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = logged;
  });
  for (const [name, said] of [['', 'name is required'], ['a/b', 'a/b cannot name a folder'], ['..', '.. cannot name a folder'], ['.', '. cannot name a folder'], ['taken', 'already exists; pick another name']]) {
    const res = await call('POST', '/api/standalone-tasks', { name, prompt: 'Plan a trip' });
    assert.notEqual(res.status, 200, name);
    assert.match((await res.json() as { error: string }).error, new RegExp(said.replaceAll('.', '\\.')), name);
  }
});

test('a folder under ~/pitwall is a task with no repository, as is any path inside it; its Diff is empty and it has no upstream', async () => {
  const home = '/Users/me';
  assert.equal(standaloneFolderOf('/Users/me/pitwall/notes/drafts', home), '/Users/me/pitwall/notes');
  assert.equal(standaloneFolderOf('/Users/me/pitwall', home), null);
  assert.equal(standaloneFolderOf('/Users/me/pitwalls/notes', home), null);
  assert.equal(isStandalone({ repoId: null, worktree: '/Users/me/pitwall/notes' }, home), true);
  assert.equal(isStandalone({ repoId: null, worktree: '/Users/me/pitwall/worktrees/fix' }, home), false, 'a task folder of a folder of repos at ~/pitwall');
  assert.equal(isStandalone({ repoId: 1, worktree: '/Users/me/pitwall/notes' }, home), false);

  const path = await makeStandaloneFolder('no-diff');
  const diff = await (await call('GET', `/api/diff?worktree=${encodeURIComponent(path)}`)).json() as { patch: string; stat: unknown };
  assert.deepEqual([diff.patch, diff.stat], ['', { files: 0, insertions: 0, deletions: 0 }]);
  assert.equal(await (await call('GET', `/api/upstream?worktree=${encodeURIComponent(path)}`)).json(), null);
});
