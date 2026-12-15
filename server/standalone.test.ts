import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from './app.ts';
import { HOST, PORT } from './config.ts';
import { isStandalone, standaloneFolderOf } from './home.ts';
import { freeName, makeStandaloneFolder, OUTPUT_STYLE, slugOf, trusts } from './standalone.ts';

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

test('the first folder with no repository trusts ~/pitwall in Claude Code\'s config, keeping the rest of it, so Claude starts there without asking; a config that does not parse is left alone', async () => {
  const file = join(homedir(), '.claude.json');
  writeFileSync(file, '{"numStartups":3,"projects":{"/elsewhere":{"hasTrustDialogAccepted":true}');
  await makeStandaloneFolder('unread-config');
  assert.equal(readFileSync(file, 'utf8'), '{"numStartups":3,"projects":{"/elsewhere":{"hasTrustDialogAccepted":true}');
  writeFileSync(file, JSON.stringify({ numStartups: 3, projects: { '/elsewhere': { hasTrustDialogAccepted: true, allowedTools: [] } } }));
  const path = await makeStandaloneFolder('first-chat');
  assert.ok(trusts(homedir(), path));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    numStartups: 3,
    projects: { '/elsewhere': { hasTrustDialogAccepted: true, allowedTools: [] }, [join(homedir(), 'pitwall')]: { hasTrustDialogAccepted: true } },
  });
});

test('New task refuses a name that cannot name a folder of its own, or whose folder is there already, before anything starts', async (t) => {
  await mkdir(join(homedir(), 'pitwall', 'taken'), { recursive: true });
  const logged = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = logged;
  });
  for (const [name, said] of [['', 'name the task or give it a prompt'], ['a/b', 'a/b cannot name a folder'], ['..', '.. cannot name a folder'], ['.', '. cannot name a folder'], ['taken', 'already exists; pick another name']]) {
    const res = await call('POST', '/api/standalone-tasks', { name, prompt: name ? 'Plan a trip' : ' ' });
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

test('a task with no repository left unnamed takes the name Sonnet gives, as a folder name, and a number when that folder is there already', () => {
  assert.equal(slugOf('  Lisbon Weekend Trip! '), 'lisbon-weekend-trip');
  assert.equal(slugOf('"q3_budget/review"'), 'q3-budget-review');
  assert.equal(slugOf('a'.repeat(39) + ' bb'), 'a'.repeat(39));
  assert.equal(slugOf('...'), '');
  const taken = new Set(['trip', 'trip-2']);
  assert.equal(freeName('trip', (n) => taken.has(n)), 'trip-3');
  assert.equal(freeName('budget', (n) => taken.has(n)), 'budget');
});
