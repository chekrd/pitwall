import assert from 'node:assert/strict';
import { test } from 'node:test';
import { phaseAdvance } from './advance.ts';
import type { Session } from './db.ts';
import { stepsOf, type DocumentEntry, type Workflow } from './rpi.ts';

const session = (patch: Partial<Session>): Session => ({
  id: 's', conversation: 's', history: [], repoId: 1, worktree: '/w', cwd: '/w', pid: 1, tty: '/dev/ttys1', title: null, firstPrompt: null, status: 'working',
  question: null, diffstat: null, lastMessage: null, lastPrompt: null, unanswered: null, lastTurn: 't2', waitingFor: null,
  dismissedAsk: null, round: null, dismissedRound: null, prs: [], activity: null, menu: null, answered: null, artifacts: [], links: [], model: null, effort: null, context: null, contextPercent: null, interrupted: null, turnError: null, scheduled: null, starting: null, parked: [], review: { comments: [], outdated: {} }, asides: [], aliveAt: null,
  archived: false, createdAt: 0, updatedAt: 0, ...patch,
});

const FOLDER = '.pitwall/artifacts/x';
const doc = (name: string, type: string): DocumentEntry => ({
  path: `${FOLDER}/${name}`, name, modifiedAt: 0, size: 0, type: type as DocumentEntry['type'], title: null, number: Number(name.slice(0, 2)), flow: type === 'research-questions' ? 'prd' : null, progress: null,
});
const workflow = (...docs: DocumentEntry[]): Workflow => ({ folder: FOLDER, ...stepsOf(docs), documents: docs.length, folders: 1, stamp: '' });
const Q = doc('01-research-questions-x.md', 'research-questions');
const R = doc('02-research-x.md', 'research');

function ends(patch: Partial<Session> = {}, w: Workflow | null = workflow(Q), pausing: string[] = []) {
  const a = phaseAdvance();
  assert.deepEqual(a.observe([session({})], [], () => w), []);
  return a.observe([session({ status: 'idle', ...patch })], pausing, () => w);
}

test('a turn that ends at the questions or the research is carried on from, keyed by the folder and phase', () => {
  assert.deepEqual(ends().map((d) => d.key), [`${FOLDER}#questions`]);
  assert.deepEqual(ends({}, workflow(Q, R)).map((d) => d.key), [`${FOLDER}#research`]);
  assert.deepEqual(ends({}, workflow(Q, R, doc('03-prd-x.md', 'prd'))), [], 'not from the design step');
  assert.deepEqual(ends({}, null), [], 'not a task without documents');
});

test('only a real end of a turn, once per phase, and never over what you meant to come first', () => {
  const a = phaseAdvance();
  assert.deepEqual(a.observe([session({ status: 'idle' })], [], () => workflow(Q)), [], 'a board that starts on an idle task');
  assert.deepEqual(ends({ review: { comments: [], outdated: {}, advanced: [`${FOLDER}#questions`] } }), [], 'carried on from already');
  assert.deepEqual(ends({ review: { comments: [], outdated: { research: { document: null, version: null, because: 'x', at: 0, earlier: {} } } } }), [], 'a rework comes first');
  assert.deepEqual(ends({ archived: true }), []);
  assert.deepEqual(ends({ turnError: { text: 'overloaded', at: 0 } as Session['turnError'] }), []);
  assert.deepEqual(ends({}, workflow(Q), ['s']), [], 'pausing');
  assert.deepEqual(ends({ parked: [{ id: 'd', text: 'first', auto: true, armedAt: 1, at: 1 }] }), [], 'a draft armed for the end of the turn');
});
