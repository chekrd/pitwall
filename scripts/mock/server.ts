import { HOME } from './home.ts';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { homedir } from 'node:os';
import { extname, isAbsolute, join, resolve, sep } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import { answering, CLEAR, closeQuestion, liveTty, type Reply } from '../../server/answering.ts';
import { sendTo, type Target } from '../../server/delivery.ts';
import { claudePrompt } from './claudePrompt.ts';
import { clearings } from '../../server/clearing.ts';
import { exchanges, fileMeta, type LiveState } from '../../server/conversations.ts';
import {
  actionBodies, bodies, isAction, type ActionHandlers, type ActionInput, type Responses, type Route, type RouteInput, type Snapshot, type State,
} from '../../server/contract.ts';
import type { FullDiff, Upstream } from '../../server/git.ts';
import type { Session, Starting } from '../../server/db.ts';
import { checkDecision, DECLINED, Refusal } from '../../server/decision.ts';
import { failure, NotPermitted, type Keystroke } from '../../server/ghostty.ts';
import { handOver, taskOf } from '../../server/handover.ts';
import { menuKeystrokes, type MenuAnswer } from '../../server/menu.ts';
import { archivePatch, pickedUp } from '../../server/restart.ts';
import { pauser } from '../../server/pause.ts';
import { UPLOAD_DIR_NAME, UPLOAD_IMAGE_NAME, uploadsDir } from '../../server/uploadPaths.ts';
import { addParked, editParked, removeParked, turnEnds } from '../../server/parked.ts';
import { asking } from '../../server/asides.ts';
import { nameFromPrompt, nextRun, parseSchedule, repeats, scheduler, taskPrompt, type Schedule, type Scheduled, type TaskRequest } from '../../server/schedule.ts';
import type { Drift } from '../../server/claudeFormat.ts';
import { readEntry, watchEntry } from '../../server/uiEntry.ts';
import { cleanBatch, type UxEvent } from '../../server/uxlog.ts';
import { ARCHITECTURE_DIR, architectures, architectureView, keepArchitecture, modelRoots, restoreArchitecture } from '../../server/architecture.ts';
import { SESSIONS_DIR } from '../../server/config.ts';
import { regenerating, regenerationPrompt } from '../../server/regenerate.ts';
import { REGENERATED_MODEL } from './architectureModels.ts';
import { documentFile, taskFolders, workflows } from '../../server/documents.ts';
import { autoStep, contentType, outdatedBy, RPI_DIR, RPI_NEEDS_WORKTREE, rpiPrompt, stepMessage, taskDirName, withoutHandoff } from '../../server/rpi.ts';
import { phaseAdvance } from '../../server/advance.ts';
import { cycleFolder, cycleMessage } from '../../server/cycles.ts';
import { addComment, archiveComment, editComment, keepPhase, markAdvanced, markImplemented, markOutdated, markSent, pruneReview } from '../../server/review.ts';
import { htmlText } from '../../server/htmlText.ts';
import { knowsCommand, rpiInvocation } from '../../server/slash.ts';
import { nextUsage } from '../../server/usage.ts';
import type { TerminalNotice, WorktreeLoss } from '../../server/removal.ts';
import { looseFiles } from '../../server/looseFiles.ts';
import { ownCheckouts } from '../../server/checkouts.ts';
import type { FolderView, RepoView } from '../../server/workspace.ts';
import { prefixRenames, pullRequestUrlOf } from '../../server/git.ts';
import { refuseLive } from '../isolate.ts';
import { isStandalone, standaloneRoot } from '../../server/home.ts';
import { freeName, OUTPUT_STYLE, trusts, trustStandaloneRoot } from '../../server/standalone.ts';
import { addFromTemplate, artifactPage, COMMANDS, DELETE_LOSS, PROJECT_COMMANDS, TEMPLATES, worktreeRootOf, type Template } from './fixtures.ts';
import { scenarios, type Flag, type Scenario } from './scenarios.ts';

// The contract of server/app.ts over made-up sessions, without a Claude, tmux, Ghostty or the live board behind it.

if (homedir() !== HOME) throw new Error(`the mock runs in ${homedir()}, not in its own ${HOME}`);

const ROOT = resolve(import.meta.dirname, '../..');
const { values: args } = parseArgs({
  options: {
    port: { type: 'string', default: '7421' },
    dist: { type: 'string', default: join(ROOT, 'web', 'dist') },
    scenario: { type: 'string', default: 'queue' },
    legacy: { type: 'boolean', default: false },
  },
});
refuseLive(Number(args.port));
const DIST = resolve(args.dist);
const UPLOADS_DIR = uploadsDir(HOME);
// Every Diff tab shows this commit of the repository itself, a real patch of 12 files.
const FIXTURE_COMMIT = 'ff30c77';

// Copied from server/artifacts.ts, which loads the MCP server.
const ARTIFACT_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'sandbox allow-scripts',
].join('; ');

const TYPING_MS = 300;

const run = promisify(execFile);

class HttpError extends Error {
  status: number;
  code?: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// What a screenshot pasted into a prompt shows: an invoice line a cent off.
const PICTURE = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="200" viewBox="0 0 480 200"><rect width="480" height="200" fill="#fff"/>
<text x="24" y="48" font-family="sans-serif" font-size="20" fill="#222">INVOICE 2026-0412</text>
<text x="24" y="100" font-family="sans-serif" font-size="16" fill="#444">3 × Widget @ 0.10</text><text x="456" y="100" text-anchor="end" font-family="sans-serif" font-size="16" fill="#444">0.29</text>
<text x="24" y="150" font-family="sans-serif" font-size="18" fill="#c00">Total</text><text x="456" y="150" text-anchor="end" font-family="sans-serif" font-size="18" fill="#c00">0.29 ≠ 0.30</text></svg>`;

class Page {
  html: string | Buffer;
  headers: Record<string, string>;
  constructor(html: string | Buffer, headers: Record<string, string> = {}) {
    this.html = html;
    this.headers = headers;
  }
}

interface Entry {
  at: number;
  method: string;
  path: string;
  query: string;
  action: string | null;
  sessionId: string | null;
  body: unknown;
  raw?: string;
  status: number | null;
  code: string | null;
}

let state: Scenario = scenarios.queue(Date.now());
let scenarioName = 'queue';
const timers = new Set<NodeJS.Timeout>();
const pauses = new Set<() => void>();
const uploads = new Set<string>();
const log: Entry[] = [];
// What the board typed into each session's terminal, in order.
const typed: { session: string | null; text: string }[] = [];
// While set, a /clear typed into a session is never taken: no new conversation starts.
let clearIgnored = false;
let typingMs = TYPING_MS;
// What the page's usage recorder posted, its batches' events in order, as the server stores them.
const uxEvents: (UxEvent & { page: string })[] = [];
let failNext: { error: string; code?: string } | null = null;
let delayMs = 0;
// While held, what a task does before Claude starts (a new worktree fetching from origin, a folder task pulling its main
// checkouts) waits, until /mock/start-release lets it finish or fail.
let startHold: { done: Promise<void>; release: (error?: string) => void } | null = null;
// While held, a Clear task waits as a large worktree's removal would, until /mock/clear-release lets it finish or fail.
let clearHold: { done: Promise<void>; release: (error?: string) => void } | null = null;
let dropUntil = 0;
let announced: string | null = null;
let drift: Drift[] = [];
// While set by /mock/ghostty-refuses, Ghostty refuses Pitwall's Apple events, as without the Automation permission.
let ghosttyRefuses = false;
const REFUSED = '50:75: execution error: Not authorized to send Apple events to Ghostty. (-1743)';
let terminalNotices: TerminalNotice[] = [];
// Each worktree's branch against its upstream; none has an upstream until a check sets one.
const upstreams = new Map<string, Upstream>();
// What git would list as not committed in a worktree, set by /mock/uncommitted.
const uncommitted = new Map<string, string[]>();
let schedules: Schedule[] = [];
const transcripts = new Map<string, string>();
// The next regeneration fails with this error, once its moment of work is over.
let regenerateFails: string | null = null;
// While held, a regeneration waits after its moment of work until /mock/regenerate-release lets it finish or fail.
let regenerateHold: { done: Promise<void>; release: (error?: string) => void } | null = null;

// As the server's: Esc stops a turn, and the pause prompt runs a short turn that stops the background tasks.
const pausing = pauser({
  escape: async (id) => later(400, () => update(id, { status: 'idle', activity: null })),
  type: async (id) => {
    later(400, () => update(id, { status: 'working', activity: { step: 'Stopping its background tasks', since: Date.now() } }));
    later(1400, () => update(id, { status: 'idle', activity: null }));
  },
  mark: (id, interrupted) => update(id, { interrupted }),
});

const clients = new Set<WebSocket>();
let pushing = false;

const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/'));

// The repositories as the server lists them.
const listed = () => ownCheckouts(state.repos);

// As the server's folders(): a folder holding two or more of the repositories.
const folders = (): FolderView[] => [...Map.groupBy(listed(), (r) => parentOf(r.path))]
  .filter(([, rs]) => rs.length > 1)
  .map(([path, rs]) => ({ path, name: path.split('/').at(-1)!, repos: rs.map((r) => r.id) }));

const taskWorktrees = (taskFolder: string) =>
  listed().flatMap((repo) => repo.worktrees.filter((w) => !w.isMain && parentOf(w.path) === taskFolder).map((worktree) => ({ repo, worktree })));

// As the server's documentRoots().
const documentRoots = (s: Session) => {
  if (state.repos.find((r) => r.id === s.repoId)?.worktrees.some((w) => w.isMain && w.path === s.worktree)) return [];
  const own = s.repoId === null ? [s.worktree, ...taskWorktrees(s.worktree).map(({ worktree }) => worktree.path)] : [s.worktree];
  return [...new Set(s.cwd === s.worktree || s.cwd.startsWith(`${s.worktree}/`) ? [...own, s.cwd] : own)];
};

// The scenario's rpi documents lie on disk in the mock's HOME and are read by the server's own code, a store to each
// scenario, so a read that began before another one loaded changes nothing. The poll stands in for the server's sync.
// Each load keeps its documents' versions in a folder of its own, its earlier versions recorded before the first read.
let loads = 0;
const storeOf = () => {
  const dir = join(HOME, 'versions', String(++loads));
  return workflows({ versionsDir: (task) => join(dir, task) });
};
let docs = storeOf();
let architecture = architectures();
let seeded: Promise<unknown> = Promise.resolve();
let written: string[] = [];
let artifactHtml = new Map<string, string>();

function seedVersions(store: typeof docs, versions: Scenario['documentVersions'] = {}) {
  const now = Date.now();
  return Promise.all(Object.entries(versions).flatMap(([task, byPath]) => Object.entries(byPath).map(async ([path, texts]) => {
    const s = state.sessions.find((x) => x.id === task)!;
    const onDisk = await readFile(join(s.worktree, path), 'utf8');
    const all = [...texts, onDisk];
    for (const [i, text] of all.entries()) await store.versions.record(task, path, text, now - (all.length - i) * 20 * 60_000);
  })));
}

function writeDocuments(documents: Scenario['documents'] = {}, models: Scenario['architecture'] = {}) {
  for (const root of written) rmSync(join(root, '.pitwall'), { recursive: true, force: true });
  written = [...new Set([...Object.keys(documents), ...Object.keys(models)])];
  for (const [root, folders] of Object.entries(documents)) {
    for (const [folder, files] of Object.entries(folders)) {
      const dir = join(root, RPI_DIR, folder);
      mkdirSync(dir, { recursive: true });
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    }
  }
  for (const [root, files] of Object.entries(models)) {
    mkdirSync(join(root, ARCHITECTURE_DIR), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, ARCHITECTURE_DIR, name), text);
  }
}

async function refreshDocuments() {
  const store = docs;
  const models = architecture;
  await seeded;
  const [changed, modelsChanged] = await Promise.all([
    store.refresh(state.sessions.map((s) => ({ id: s.id, base: s.worktree, roots: documentRoots(s), working: s.status === 'working', implemented: s.review.implemented }))),
    models.refresh(state.sessions.map((s) => ({ id: s.id, models: modelRoots(s, listed()) }))),
  ]);
  if (store === docs) {
    for (const s of state.sessions) {
      const review = pruneReview(s.review, store.of(s.id));
      if (review !== s.review) update(s.id, { review });
    }
  }
  if ((changed && store === docs) || (modelsChanged && models === architecture)) push();
}
setInterval(() => void refreshDocuments().catch((err) => console.warn('documents', err)), 1000);

// --legacy answers as a server from before folders, schedules, usage, Pause, drift and the sessions' newer fields,
// which the contract no longer describes.
function snapshot(): State {
  const sessions = state.sessions.toSorted((a, b) => a.createdAt - b.createdAt);
  if (args.legacy) {
    const old = sessions.map((s) => {
      const { answered: _, ...rest } = s;
      return rest;
    });
    return { home: HOME, roots: state.roots, repos: state.repos, sessions: old } as unknown as State;
  }
  return {
    home: HOME, roots: state.roots, repos: listed(), folders: folders(), schedules, sessions: sessions.map((s) => ({ ...s, ...clearing.of(s.id), workflow: docs.of(s.id), architecture: architecture.of(s.id), regeneration: regenerations.of(s.id) })),
    usage: state.usage, pause: { stopping: pausing.stopping(), finishing: pausing.finishing() }, drift, terminalNotices, pitwall: `${HOME}/git/github/pitwall`,
  };
}

// As in server/app.ts: every snapshot names the entry the polls have taken, and a socket that opens first reads
// index.html, which can only cast doubt on it. On --legacy only a socket that opens is told an entry, what that read
// finds. A src that /mock/ui-entry sets is named instead of either until {src: null} or a scenario load clears it.
const ui = watchEntry(() => readEntry(join(DIST, 'index.html')), () => {
  if (!args.legacy) push();
});

function push() {
  if (pushing) return;
  pushing = true;
  queueMicrotask(() => {
    pushing = false;
    pausing.step(state.sessions);
    sendDueDrafts();
    advancePhases();
    asides.sweep(state.sessions);
    const message = JSON.stringify(args.legacy ? snapshot() : { ...snapshot(), uiEntry: announced ?? ui.settled() } satisfies Snapshot);
    for (const ws of clients) ws.send(message);
  });
}

function load(name: string) {
  const make = scenarios[name];
  if (!make) throw new HttpError(404, `unknown scenario ${name}; there are ${Object.keys(scenarios).join(', ')}`);
  for (const t of timers) clearTimeout(t);
  timers.clear();
  for (const cancel of pauses) cancel();
  pauses.clear();
  failNext = null;
  delayMs = 0;
  upstreams.clear();
  uncommitted.clear();
  clearHold?.release();
  clearHold = null;
  dropUntil = 0;
  announced = null;
  pausing.cancel();
  ends = turnEnds();
  advancing = phaseAdvance();
  drift = [];
  ghosttyRefuses = false;
  terminalNotices = [];
  schedules = [];
  transcripts.clear();
  typed.length = 0;
  clearIgnored = false;
  typingMs = TYPING_MS;
  regenerateFails = null;
  regenerateHold?.release('the mock loaded another scenario meanwhile');
  regenerateHold = null;
  state = make(Date.now());
  modelChoices = usualModels();
  // A version folder of an earlier load is left to the HOME's removal, as a read of that load may still be writing it.
  docs = storeOf();
  architecture = architectures();
  regenerations = regenerationsFor(state);
  writeDocuments(state.documents, state.architecture);
  artifactHtml = new Map(Object.entries(state.artifactHtml ?? {}));
  seeded = seedVersions(docs, state.documentVersions).catch((err) => console.warn('document versions', err));
  void refreshDocuments();
  if (args.legacy) for (const s of state.sessions) s.answered = null;
  answers = answeringFor(state);
  scenarioName = name;
  push();
}

function later(ms: number, fn: () => void) {
  const t = setTimeout(() => {
    timers.delete(t);
    fn();
  }, ms);
  timers.add(t);
}

// Fails when another scenario loads meanwhile, so a request from before never acts on the new one.
function pause(ms: number) {
  return new Promise<void>((done, fail) => {
    const cancel = () => {
      clearTimeout(timer);
      fail(new Error('the mock loaded another scenario meanwhile'));
    };
    const timer = setTimeout(() => {
      pauses.delete(cancel);
      done();
    }, ms);
    pauses.add(cancel);
  });
}

const find = (id: string) => state.sessions.find((s) => s.id === id);

function must(id: string) {
  const s = find(id);
  if (!s) throw new Error(`unknown session ${id}`);
  return s;
}

function update(id: string, patch: Partial<Session>) {
  const s = find(id);
  if (!s) return;
  Object.assign(s, patch, { updatedAt: Date.now() });
  if (s.interrupted && s.status !== 'exited' && pickedUp(s.interrupted, s.status)) s.interrupted = null;
  push();
}

// As the server's continueConversation: the conversation comes back in a hidden terminal, waiting for you.
function resume(s: Session) {
  if (s.status !== 'exited') return;
  update(s.id, { status: 'idle', pid: 42_000 + state.sessions.indexOf(s), tty: '/dev/ttys042', archived: false });
}

// As the server's archive: an archived task's Claude quits unless at work, and one brought back resumes.
function settleArchive(s: Session) {
  if (!s.archived) resume(s);
  else if (s.status === 'idle' || s.status === 'waiting') later(300, () => s.archived && update(s.id, { status: 'exited', pid: null, waitingFor: null, menu: null }));
}

const flagged = (id: string, flag: Flag) => state.flags[id]?.includes(flag) === true;

const repoOf = (id: number | null) => state.repos.find((r) => r.id === id);

function mustRepo(id: number) {
  const repo = repoOf(id);
  if (!repo) throw new Error('unknown repo');
  return repo;
}

// What was sent becomes the task's unanswered message, as the server reads it from Claude's transcript: one sent
// mid-turn waits in Claude's queue until its step ends.
function claudeWorks(id: string) {
  later(600, () => {
    const since = Date.now();
    const s = find(id);
    const unanswered = s?.answered && !args.legacy ? { text: s.answered.text, at: since, ...(s.status === 'working' && { queued: true as const }) } : null;
    update(id, { status: 'working', menu: null, waitingFor: null, lastTurn: `t-${since.toString(36)}`, activity: { step: args.legacy ? 'Thinking' : null, since }, unanswered });
    later(1500, () => {
      if (find(id)?.status !== 'working') return;
      update(id, { activity: { step: 'Bash: pnpm test', since }, unanswered: unanswered && { text: unanswered.text, at: since } });
    });
  });
}

// Esc on a menu: Claude Code records the tool use as rejected and ends its turn.
function declined(id: string) {
  later(600, () => update(id, { status: 'idle', menu: null, waitingFor: null, activity: null }));
}

function checkUploads(paths: unknown) {
  if (paths === undefined) return [];
  if (!Array.isArray(paths)) throw new Error('files must be a list');
  for (const p of paths) {
    if (typeof p !== 'string' || !p.startsWith(UPLOADS_DIR + sep) || p.includes('..') || /\s/.test(p)) throw new Error('unknown attachment');
    if (!uploads.has(p)) throw new Error(`attachment ${p} is gone; paste it again`);
  }
  return paths as string[];
}

// As the server's listCommands(worktree): the repository's own commands and skills first, then the user's and built-in ones.
const commandsOfRepo = (id: number) => [...PROJECT_COMMANDS[state.repos.find((r) => r.id === id)?.name ?? ''] ?? [], ...COMMANDS];
const commandsIn = (worktree: string) => {
  const repo = state.repos.find((r) => r.worktrees.some((w) => w.path === worktree));
  return repo ? commandsOfRepo(repo.id) : COMMANDS;
};

// Shorter than the server's, so a check can wait one out.
const CLEARED_MS_MOCK = 3000;

const isCommand = (s: Session, text: string) => text.startsWith('!') || knowsCommand(commandsIn(s.worktree), text);

// The board typing into a session's terminal as the server does, into Claude Code's prompt, which logs what Enter sent;
// a /clear there starts a new conversation that takes the task over, as the server's sync sees it a moment later.
function typeInto(scenario: Scenario, to: Target, text: string, files?: string[]) {
  const at = () => (scenario === state ? state.sessions.find((x) => x.tty === to.tty && x.pid === to.pid) : undefined);
  const s = at();
  const prompt = claudePrompt((sent) => {
    typed.push({ session: s?.id ?? null, text: sent });
    if (s && sent === CLEAR && !clearIgnored) {
      later(TYPING_MS + 400, () => {
        const now = find(s.id);
        if (now) update(now.id, { ...handOver(now, randomUUID(), Date.now()), status: 'idle' });
      });
    }
  });
  const read = async (): Promise<LiveState> => {
    const now = at();
    return now ? { file: { sessionId: now.conversation, status: 'idle' }, ps: { start: '', tty: now.tty, pgid: 1, tpgid: 1 } } : { file: null, ps: null };
  };
  const terminal = { paste: prompt.paste, keys: async (strokes: Keystroke[]) => {
    await prompt.keys(strokes);
    await pause(typingMs);
  } };
  return sendTo(terminal, to, read, text, files, 0);
}

// One per scenario: a send still waiting its turn when another scenario loads is refused, not run on the new one.
function answeringFor(scenario: Scenario) {
  const get = (id: string) => {
    if (scenario !== state) throw new Error('the mock loaded another scenario meanwhile');
    return find(id);
  };
  return answering({
    store: { get, update },
    send: (to, text, files) => typeInto(scenario, to, text, files),
    keys: () => pause(typingMs),
    clearedMs: CLEARED_MS_MOCK,
    notify: push,
    decided: (id) => (find(id)?.answered?.text === DECLINED ? declined(id) : claudeWorks(id)),
    isCommand: async (s, text) => isCommand(s, text),
    checkUploads: async (files) => checkUploads(files),
  });
}

let answers = answeringFor(state);

// As the server's: armed drafts go out as one message at a real end of the turn.
let ends = turnEnds();

function sendDueDrafts() {
  if (args.legacy) return;
  for (const due of ends.observe(state.sessions, pausing.stopping())) {
    const scenario = state;
    answers.answer(due.id, { key: null, text: due.text }, false)
      .then(() => {
        const s = scenario === state ? find(due.id) : undefined;
        if (s) update(s.id, { parked: removeParked(s.parked, due.ids) });
      })
      .catch((err) => console.warn('drafts not sent at the end of the turn', due.id, err));
  }
}

// As the server's: the rpi phase a turn just finished goes on to the next by itself.
let advancing = phaseAdvance();

function advancePhases() {
  if (args.legacy) return;
  for (const due of advancing.observe(state.sessions, pausing.stopping(), (id) => docs.of(id))) {
    const s = find(due.id)!;
    update(s.id, { review: markAdvanced(s.review, due.key) });
    const step = autoStep(due.workflow, rpiInvocation(commandsIn(s.worktree)));
    if (!step) continue;
    const scenario = state;
    answers.answer(due.id, { key: null, text: stepMessage(step), fresh: true })
      .then(() => {
        const now = scenario === state ? find(due.id) : undefined;
        if (now && step.implements) update(now.id, { review: markImplemented(now.review, due.workflow.folder) });
      })
      .catch((err) => console.warn('the next rpi phase was not started', due.id, err));
  }
}

// As the server's asides, with a fork that answers after a moment instead of a claude -p run.
let forks = 0;
const asides = asking({
  get: find,
  save: (id, list) => update(id, { asides: list }),
  run: (_s, _aside, prompt, fork, signal, activity) => new Promise((done, fail) => {
    const question = prompt.split('\n').at(-1)!.replace(/^(Question|The developer): /, '');
    const scenario = state;
    later(300, () => activity('Read: src/invoice/LineItem.ts'));
    later(1200, () => (scenario !== state ? fail(new Error('the mock loaded another scenario meanwhile'))
      : done({ fork: fork ?? `fork-${++forks}`, answer: `On the side: **${question}** is answered from the conversation so far.` })));
    signal.addEventListener('abort', () => fail(new Error('stopped')));
  }),
  discard: async () => {},
});

// As the server's, with a run that writes the regenerated model after a moment of work instead of a claude -p run on
// Opus. One per scenario, so a run from before a load changes nothing of the next.
function regenerationsFor(scenario: Scenario) {
  const mainOf = (r: RepoView) => r.worktrees.find((w) => w.isMain)?.path ?? r.path;
  return regenerating({
    roots: (id) => {
      const s = scenario === state ? find(id) : undefined;
      return s ? modelRoots(s, scenario.repos) : [];
    },
    checkout: (main) => {
      const repo = scenario.repos.find((r) => mainOf(r) === main);
      return { base: repo?.base ?? null, worktrees: repo?.worktrees.filter((w) => !w.isMain).map((w) => w.path) ?? [] };
    },
    logFile: (id, repo) => join(SESSIONS_DIR, id, 'architecture', `${repo}.log`),
    prompt: (repo) => regenerationPrompt(repo, 'The architecture skill.'),
    run: async ({ cwd, log }) => {
      const fails = regenerateFails;
      regenerateFails = null;
      const hold = regenerateHold;
      log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: `${cwd}/src/api/index.ts` } }] } }));
      await pause(1200);
      await hold?.done;
      if (scenario !== state) throw new Error('the mock loaded another scenario meanwhile');
      if (fails) throw new Error(fails);
      await mkdir(join(cwd, ARCHITECTURE_DIR), { recursive: true });
      if (!written.includes(cwd)) written.push(cwd);
      for (const [name, text] of Object.entries(REGENERATED_MODEL)) await writeFile(join(cwd, ARCHITECTURE_DIR, name), text);
      log(JSON.stringify({ type: 'result', is_error: false, result: 'Wrote the model.' }));
    },
    changed: () => {
      if (scenario !== state) return;
      push();
      void refreshDocuments().catch((err) => console.warn('documents', err));
    },
  });
}

let regenerations = regenerationsFor(state);

// As the server's: a new cycle's request goes as New task would send it, in the folder the cycle gets, after a /clear.
async function cycleReply(s: Session, body: ActionInput<'answer'>) {
  if (!documentRoots(s).length) throw new Error(RPI_NEEDS_WORKTREE);
  const files = checkUploads(body.files);
  return { key: null, text: cycleMessage(body.text ?? '', files, await cycleFolder(s, listed()), rpiInvocation(commandsIn(s.worktree))), fresh: true };
}

async function answerWithDrafts(s: Session, body: ActionInput<'answer'>) {
  await answers.answer(s.id, body.cycle ? await cycleReply(s, body) : body);
  const now = find(s.id);
  if (!now) return;
  if (body.drafts?.length) update(now.id, { parked: removeParked(now.parked, body.drafts) });
  if (body.comments?.length) update(now.id, { review: markSent(now.review, body.comments) });
  if (body.rework === 'implement') update(now.id, { review: keepPhase(now.review, 'implement') });
  const folder = body.implements ? docs.of(now.id)?.folder : undefined;
  if (folder) update(now.id, { review: markImplemented(find(now.id)!.review, folder) });
}

function legacyAnswer(s: Session, reply: Reply, commands = true) {
  liveTty(s);
  if (s.status === 'waiting' || s.menu) throw new Error(`Claude is showing ${s.waitingFor ?? 'a question'} in its terminal; answer that first`);
  const text = reply.text?.trim() ?? '';
  const files = checkUploads(reply.files);
  if (!reply.choice && !text && !files.length) throw new Error('empty answer');
  if (commands && !reply.choice && !files.length && isCommand(s, text)) return;
  checkDecision(s, reply.key);
  closeQuestion({ get: find, update }, s.id, reply.key ?? null);
  claudeWorks(s.id);
}

function legacyAnswerMenu(s: Session, body: { toolUseId?: string; answers?: MenuAnswer[] }) {
  liveTty(s);
  const menu = s.menu;
  if (!menu || menu.toolUseId !== body.toolUseId) throw new Error('this question is no longer open');
  menuKeystrokes(menu, body.answers!);
  claudeWorks(s.id);
}

async function rename(s: Session, title: string | null | undefined) {
  const name = (title ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!name) throw new Error('the name is empty');
  if (s.status !== 'exited') {
    if (!args.legacy) await answers.type(s.id, `/rename ${name}`);
    else if (s.status === 'waiting' || s.menu) throw new Error(`Claude is showing ${s.waitingFor ?? 'a question'} in its terminal; answer that first`);
    else liveTty(s);
  }
  update(s.id, { title: name });
}

function removeWorktree(repo: RepoView, path: string) {
  const worktree = repo.worktrees.find((w) => w.path === path);
  if (!worktree) throw new Error('worktree not found');
  if (worktree.isMain) throw new Error('this is the repository itself, not a worktree');
  repo.worktrees = repo.worktrees.filter((w) => w !== worktree);
  state.sessions = state.sessions.filter((s) => s.worktree !== path);
  push();
}

const actions: ActionHandlers<Session> = {
  answer: (s, body) => (args.legacy ? legacyAnswer(s, body) : answerWithDrafts(s, body)),
  park: (s, body) => {
    update(s.id, { parked: addParked(s.parked, body) });
    if (body.auto) ends.armed(s);
  },
  'edit-park': (s, body) => {
    update(s.id, { parked: editParked(s.parked, body) });
    if (body.auto) ends.armed(s);
  },
  unpark: (s, body) => update(s.id, { parked: removeParked(s.parked, [body.draft]) }),
  'add-comment': (s, body) => update(s.id, { review: addComment(s.review, body) }),
  'edit-comment': (s, body) => update(s.id, { review: editComment(s.review, body) }),
  'archive-comment': (s, body) => update(s.id, { review: archiveComment(s.review, body) }),
  'mark-outdated': (s, body) => {
    const workflow = docs.of(s.id);
    if (!workflow) throw new Error('this task has no documents');
    update(s.id, { review: markOutdated(s.review, outdatedBy(workflow, body.because, Date.now())) });
  },
  'keep-outdated': (s, body) => update(s.id, { review: keepPhase(s.review, body.phase) }),
  'ask-aside': (s, body) => ({ id: asides.ask(s.id, body) }),
  'stop-aside': (s, body) => asides.stop(s.id, body.aside),
  'close-aside': (s, body) => asides.close(s.id, body.aside),
  'keep-architecture': async (s, body) => {
    const kept = await keepArchitecture(modelOf(s, body.model), body.stamp);
    await refreshDocuments();
    return kept;
  },
  'restore-architecture': async (_s, body) => {
    await restoreArchitecture(body.undo);
    await refreshDocuments();
  },
  'regenerate-architecture': (s, body) => void regenerations.start(s.id, body.repos),
  dismiss: (s, body) => {
    checkDecision(s, body.key);
    closeQuestion({ get: find, update }, s.id, body.key ?? null);
  },
  rename: (s, body) => rename(s, body.title),
  'decline-menu': (s, body) => answers.declineMenu(s.id, body),
  'answer-menu': (s, body) => (args.legacy ? legacyAnswerMenu(s, body) : answers.answerMenu(s.id, body)),
  'answer-round': (s, body) => answers.answerRound(s.id, body),
  focus: (s) => (s.status === 'exited' ? resume(s) : answers.settled(s.id)),
  finder: () => {},
  vscode: () => {},
  quit: (s) => later(300, () => update(s.id, { status: 'exited', pid: null, waitingFor: null, menu: null })),
  forget: (s) => {
    if (s.status !== 'exited') throw new Error('quit this session first, or archive it');
    state.sessions = state.sessions.filter((o) => o !== s);
    push();
  },
  archive: (s, body) => {
    update(s.id, archivePatch(s, body.archived ?? true));
    settleArchive(s);
  },
  'delete-worktree': async (s, body) => {
    if (body.discard !== true) {
      const loss = await deleteLoss(s);
      if (!loss.gone && !loss.checkout && loss.files + loss.commits > 0) throw new Error('not everything is pushed: approve throwing it away in Clear task');
    }
    const worktree = repoOf(s.repoId)?.worktrees.find((w) => w.path === s.worktree);
    const path = ((s.repoId === null && !isStandalone(s, HOME)) || (worktree && !worktree.isMain)) && !sharedWith(s) ? s.worktree : null;
    const ids = (path ? state.sessions.filter((o) => o.worktree === path || o.worktree.startsWith(`${path}/`)) : [s]).map((o) => o.id);
    const hold = clearHold;
    return clearing.run(path ?? `task:${s.id}`, ids, async () => {
      await hold?.done;
      clearTask(s, path !== null);
    });
  },
  'dismiss-clear-error': (s) => clearing.dismiss(s.id),
};

const clearing = clearings(() => push());

// As the server: a worktree or task folder goes only when no other task works in it; else only the task goes.
const sharedWith = (s: Session) => state.sessions.some((o) => o !== s && (o.worktree === s.worktree || o.worktree.startsWith(`${s.worktree}/`)));

// As the server: Ghostty is asked for the tabs in a removed place, and for the tabs of the task's Claudes in one kept.
function refusedTabs(s: Session, removesPlace: boolean) {
  const tasks = removesPlace ? state.sessions.filter((o) => o.worktree === s.worktree || o.worktree.startsWith(`${s.worktree}/`)) : [s];
  const ttys = tasks.flatMap((o) => (o.status !== 'exited' && o.tty ? [o.tty] : []));
  if (!ghosttyRefuses || (!removesPlace && !ttys.length)) return;
  const error = new NotPermitted().message;
  terminalNotices = [...terminalNotices, {
    id: randomUUID(), tasks: tasks.map((o) => o.title || o.worktree.split('/').at(-1)!), dir: removesPlace ? s.worktree : null, ttys, permission: true, error,
  }];
}

function clearTask(s: Session, removesPlace: boolean) {
  refusedTabs(s, removesPlace);
  if (s.repoId === null && removesPlace) {
    for (const { repo, worktree } of taskWorktrees(s.worktree)) repo.worktrees = repo.worktrees.filter((w) => w !== worktree);
    rmSync(s.worktree, { recursive: true, force: true });
    state.sessions = state.sessions.filter((o) => o.worktree !== s.worktree && !o.worktree.startsWith(`${s.worktree}/`));
    push();
    return;
  }
  if (removesPlace && s.repoId !== null) return removeWorktree(mustRepo(s.repoId), s.worktree);
  state.sessions = state.sessions.filter((o) => o !== s);
  push();
}

async function sessionAction(id: string, action: string, raw: Buffer) {
  if (delayMs) await pause(delayMs);
  if (failNext) {
    const { error, code } = failNext;
    failNext = null;
    throw new HttpError(400, error, code);
  }
  if (!isAction(action)) throw new HttpError(404, 'unknown action');
  const body = input(raw, actionBodies[action]);
  const s = must(id);
  if (s.starting && action !== 'forget') throw new Error('this task has no Claude yet');
  return (actions[action] as (s: Session, body: unknown) => unknown)(s, body);
}

const longLived = (repo: RepoView, branch: string) =>
  ['master', 'main', 'develop', 'trunk', repo.base, repo.base.replace(/^[^/]+\//, '')].includes(branch) || branch.startsWith('release/');

async function deleteLoss(s: Session): Promise<WorktreeLoss> {
  if (flagged(s.id, 'lossFails')) throw new Error('git status failed: fatal: unable to read the index');
  const repo = repoOf(s.repoId);
  const worktree = repo?.worktrees.find((w) => w.path === s.worktree);
  const shared = { deletesBranch: false, files: 0, commits: 0, checkout: true as const, shared: true as const };
  if (isStandalone(s, HOME)) return { branch: null, deletesBranch: false, files: 0, commits: 0, checkout: true, standalone: true };
  if (s.repoId === null && sharedWith(s)) return { branch: null, ...shared };
  if (s.repoId === null) {
    const repos = taskWorktrees(s.worktree).map(({ repo: r, worktree: w }, i) => ({
      name: r.name, branch: w.branch, deletesBranch: !!w.branch && !longLived(r, w.branch), files: i === 0 ? DELETE_LOSS.files : 0, commits: i === 0 ? DELETE_LOSS.commits : 0,
    }));
    const left = await looseFiles(s.worktree, new Set(taskWorktrees(s.worktree).map(({ worktree: w }) => w.path)));
    const loose = left.repository ? 0 : left.files;
    const sum = (k: 'files' | 'commits') => repos.reduce((n, r) => n + r[k], 0);
    // The mock's task folders are never removed behind its back, so none is gone.
    return { branch: s.worktree.split('/').at(-1)!, deletesBranch: repos.some((r) => r.deletesBranch), files: sum('files') + loose, commits: sum('commits'), gone: false, repos, loose };
  }
  if (!repo || !worktree) return { branch: null, deletesBranch: false, files: 0, commits: 0, checkout: true, gone: true };
  if (worktree.isMain) return { branch: worktree.branch, deletesBranch: false, files: 0, commits: 0, checkout: true };
  if (sharedWith(s)) return { branch: worktree.branch, ...shared };
  const deletesBranch = !!worktree.branch && !longLived(repo, worktree.branch);
  return { branch: worktree.branch, deletesBranch, files: DELETE_LOSS.files, commits: DELETE_LOSS.commits };
}

// Enough that New task's branch list has to scroll.
// Not checked out anywhere: release/2026.10 is local and on origin, spike/edge-cache local only, the rest on origin only.
const OTHER_BRANCHES = ['release/2026.10', 'spike/edge-cache', 'renovate/vite-8', ...Array.from({ length: 40 }, (_, i) => `feature/kcl-${15600 + i}`)];
const LOCAL_ONLY = new Set(['spike/edge-cache']);
const LOCAL = new Set(['release/2026.10', ...LOCAL_ONLY]);

function branches(repo: RepoView) {
  const checkedOut = new Map(repo.worktrees.flatMap((w) => (w.branch ? [[w.branch, w.path]] : [])));
  return [...new Set([...checkedOut.keys(), ...OTHER_BRANCHES])].map((name) => ({
    name, local: checkedOut.has(name) || LOCAL.has(name), origin: !LOCAL_ONLY.has(name), worktree: checkedOut.get(name) ?? null,
  }));
}

const usualModels = (): { models: Record<string, string>; efforts: Record<string, string | null> } => ({
  models: { '': 'claude-opus-5-5[1m]', fable: 'claude-fable-5-1', opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' },
  efforts: { '': 'medium', fable: 'high', opus: 'medium', sonnet: 'high', haiku: null },
});
let modelChoices = usualModels();

function startSession(repoId: number | null, worktree: string, o: { id?: string; title?: string | null; prompt?: string | null; model?: string; effort?: string | undefined; scheduled?: Scheduled | undefined }) {
  const now = Date.now();
  const id = o.id ?? randomUUID();
  const working = !!o.prompt;
  state.sessions.push({
    id, conversation: id, history: [], repoId, worktree, cwd: worktree, pid: 41_000 + state.sessions.length, tty: '/dev/ttys041', title: o.title || null,
    firstPrompt: withoutHandoff(o.prompt ?? '') || null, status: working ? 'working' : 'idle', question: null, diffstat: null,
    lastMessage: null, lastPrompt: null, unanswered: null, lastTurn: null, waitingFor: null, dismissedAsk: null, round: null, dismissedRound: null, prs: [],
    activity: working ? { step: args.legacy ? 'Thinking' : null, since: now } : null, menu: null, answered: null, artifacts: [], links: [],
    model: o.model || null, effort: o.effort || null, context: null, contextPercent: null, interrupted: null, turnError: null, scheduled: o.scheduled ?? null, starting: null, parked: [], review: { comments: [], outdated: {} }, asides: [], aliveAt: null, archived: false, createdAt: now, updatedAt: now,
  });
  push();
  return id;
}

function addWorktree(repo: RepoView, body: { name?: string; branch?: string; path?: string; existingBranch?: boolean }) {
  const name = (body.name ?? '').trim();
  const branch = body.branch?.trim();
  if (body.existingBranch) {
    if (!branch) throw new Error('pick a branch');
    const checkedOut = repo.worktrees.find((w) => w.branch === branch);
    if (checkedOut) return checkedOut.path;
    if (!branches(repo).some((b) => b.name === branch)) throw new Error(`no branch named ${branch}`);
    const main = repo.worktrees.find((w) => w.isMain)!;
    main.branch = branch;
    return main.path;
  }
  if (name === 'fail') throw new Error(`git wt: a branch named '${branch || name}' cannot be created here`);
  const path = body.path?.trim().replace(/^~(?=\/|$)/, HOME) || `${repo.defaultWorktreeRoot}/${name.replaceAll('/', '-')}/${repo.name}`;
  if (!repo.worktrees.some((w) => w.path === path)) {
    repo.worktrees.push({ path, branch: branch || name, head: randomUUID().replaceAll('-', '').padEnd(40, '0'), isMain: false, conversations: [] });
  }
  return path;
}

const diffs = new Map<string, Promise<Omit<FullDiff, 'base'>>>();

function fixtureDiff(paths: string[] = []) {
  const key = paths.join('\n');
  if (!diffs.has(key)) {
    const git = (...a: string[]) => run('git', a, { cwd: ROOT, maxBuffer: 64 << 20 }).then((r) => r.stdout);
    const show = ['show', '--format=', '--find-renames', '--no-color', '--no-ext-diff', FIXTURE_COMMIT];
    const only = paths.length ? ['--', ...paths] : [];
    const diff = Promise.all([
      git('rev-parse', `${FIXTURE_COMMIT}^`),
      git(...show, '--numstat', ...only),
      git(...show, ...(paths.length ? ['--unified=1000000'] : []), ...only),
    ]).then(([mergeBase, numstat, patch]) => {
      const stat = { files: 0, insertions: 0, deletions: 0 };
      for (const line of numstat.split('\n').filter(Boolean)) {
        const [add, del] = line.split('\t');
        stat.files++;
        stat.insertions += Number(add) || 0;
        stat.deletions += Number(del) || 0;
      }
      return { mergeBase: mergeBase.trim(), patch, stat };
    });
    diff.catch(() => diffs.delete(key));
    diffs.set(key, diff);
  }
  return diffs.get(key)!;
}

function repoOfWorktree(worktree: string) {
  const repo = state.repos.find((r) => r.worktrees.some((w) => w.path === worktree));
  if (!repo) throw new Error('unknown worktree');
  return repo;
}

const safeName = (name: string) => name.split(/[\\/]/).at(-1)!.replace(/[^\w.-]+/g, '-').replace(/^[.-]+/, '').slice(-120) || 'file';

function merge(target: Record<string, any>, patch: Record<string, any>) {
  for (const [k, v] of Object.entries(patch)) {
    const plain = (x: unknown) => !!x && typeof x === 'object' && !Array.isArray(x);
    target[k] = plain(v) && plain(target[k]) ? merge({ ...target[k] }, v) : v;
  }
  return target;
}

interface Request {
  params: string[];
  body: any;
  raw: Buffer;
  url: URL;
  headers: IncomingMessage['headers'];
  afterReply: (fn: () => void) => void;
}

type Handler = (req: Request) => unknown;

const NONE = Symbol('204');
const routes: [string, RegExp, Handler][] = [];
const route = (method: string, path: string, handler: Handler) =>
  routes.push([method, new RegExp(`^${path.replace(/:[a-z]+/g, '([^/]+)')}$`), handler]);

// As the server's input(): a body that is not JSON, or not what the route takes, is refused with a 400.
function input<T extends z.ZodType>(raw: Buffer, schema: T): z.output<T> {
  let data: unknown = {};
  if (raw.length) {
    try {
      data = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new HttpError(400, 'the body is not JSON');
    }
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new HttpError(400, z.prettifyError(parsed.error));
  return parsed.data;
}

type Answer<R> = [R] extends [void] ? typeof NONE : R;
type Read<K extends Route> = Omit<Request, 'body'> & { body: K extends keyof typeof bodies ? RouteInput<K> : unknown };

// A route of server/contract.ts, which reads its body with the server's schema and answers what the server answers.
function api<K extends Route>(key: K, handler: (req: Read<K>) => Answer<Responses[K]> | Promise<Answer<Responses[K]>>) {
  const [method, path] = key.split(' ');
  const schema: z.ZodType | undefined = Object.hasOwn(bodies, key) ? bodies[key as keyof typeof bodies] : undefined;
  route(method, path, (req) => handler({ ...req, body: schema ? input(req.raw, schema) : req.body }));
}

api('GET /api/state', () => snapshot());
api('POST /api/pick-folder', () => ({ path: `${HOME}/code/payments` }));
// Logged only: a check must never open a real browser.
api('POST /api/open', () => NONE);
// As the server's: a folder in a repository adds the repository, any other folder is scanned for repositories. Here a
// folder that holds known repositories is one to scan, and any other one a new repository.
api('POST /api/repos', ({ body }) => {
  const path = (body.path ?? '').trim().replace(/(.)\/$/, '$1');
  if (!isAbsolute(path)) throw new Error(`not a folder: ${path}`);
  if (state.repos.some((r) => path === r.path || path.startsWith(`${r.path}/`))) return { scanned: false };
  if (state.repos.some((r) => r.path.startsWith(`${path}/`))) {
    if (!state.roots.includes(path)) state.roots.push(path);
    push();
    return { scanned: true };
  }
  state.repos.push({
    id: Math.max(0, ...state.repos.map((r) => r.id)) + 1, path, name: path.split('/').at(-1)!, baseBranch: null, setupCommand: null, worktreeRoot: null,
    base: 'origin/main', defaultWorktreeRoot: worktreeRootOf(path),
    worktrees: [{ path, branch: 'main', head: '0'.repeat(40), isMain: true, conversations: [] }],
  });
  push();
  return { scanned: false };
});
api('DELETE /api/roots', ({ body }) => {
  state.roots = state.roots.filter((r) => r !== body.path);
  push();
  return NONE;
});
api('POST /api/rescan', () => NONE);
api('PATCH /api/repos/:id', ({ params, body }) => {
  const repo = repoOf(Number(params[0]));
  if (!repo) return NONE;
  for (const key of ['baseBranch', 'setupCommand', 'worktreeRoot'] as const) if (key in body) repo[key] = body[key] || null;
  repo.base = repo.baseBranch ?? 'origin/main';
  repo.defaultWorktreeRoot = repo.worktreeRoot ?? worktreeRootOf(repo.path);
  push();
  return NONE;
});
api('DELETE /api/repos/:id', ({ params }) => {
  const id = Number(params[0]);
  state.sessions = state.sessions.filter((s) => s.repoId !== id);
  state.repos = state.repos.filter((r) => r.id !== id);
  push();
  return NONE;
});
api('GET /api/repos/:id/branches', ({ params }) => branches(mustRepo(Number(params[0]))));
api('GET /api/repos/:id/models', ({ params }) => {
  mustRepo(Number(params[0]));
  return modelChoices;
});
// As the server's startAfter: the task is up at once and Claude starts when `prepare` is done; while the start is held,
// it shows its first step until /mock/start-release.
function startAfter(sessionId: string, request: Starting['request'], step: string, prepare = () => {}) {
  const { status, activity } = find(sessionId)!;
  const finish = () => {
    prepare();
    update(sessionId, { starting: null, status, activity });
  };
  const fail = (err: unknown) => {
    update(sessionId, { status: 'exited', activity: null, starting: { request, error: (err as Error).message } });
  };
  if (startHold) {
    update(sessionId, { status: 'working', activity: { step, since: Date.now() }, starting: { request, error: null } });
    void startHold.done.then(finish).catch(fail);
    return;
  }
  try {
    finish();
  } catch (err) {
    fail(err);
  }
}

// As the server's startTask: what New task posts, and what a schedule starts when due.
function startTask(req: TaskRequest & { name: string; scheduled?: Scheduled }) {
  const model = modelChoices.models[req.model ?? ''] ?? req.model;
  const effort = req.effort || modelChoices.efforts[req.model ?? ''] || undefined;
  const name = (req.name ?? '').trim();
  const text = taskPrompt(req.prompt ?? '', checkUploads(req.files));
  if (req.kind === 'standalone') {
    if (!name && !req.prompt?.trim()) throw new Error('name the task or give it a prompt');
    if (!name) return startTask({ ...req, name: freeName(nameFromPrompt(req.prompt), (n) => existsSync(`${standaloneRoot(HOME)}/${n}`)) });
    if (name.includes('/') || name === '.' || name === '..') throw new Error(`${name} cannot name a folder`);
    const path = `${standaloneRoot(HOME)}/${name}`;
    if (existsSync(path)) throw new Error(`${path} already exists; pick another name`);
    mkdirSync(join(path, '.claude'), { recursive: true });
    writeFileSync(join(path, '.claude', 'settings.json'), JSON.stringify({ outputStyle: OUTPUT_STYLE }));
    trustStandaloneRoot(HOME);
    const sessionId = startSession(null, path, { title: name, prompt: text, model, effort, scheduled: req.scheduled });
    // As Claude Code: when neither the folder nor one above it is trusted, it asks first, in the terminal.
    if (!trusts(HOME, path)) Object.assign(state.sessions.find((s) => s.id === sessionId)!, { status: 'waiting', waitingFor: 'its start-up prompt', activity: null });
    return { path, sessionId };
  }
  if (req.workflow === 'rpi' && req.kind === 'repo' && req.existingBranch) throw new Error(RPI_NEEDS_WORKTREE);
  const rpi = rpiInvocation(req.kind === 'folder' ? COMMANDS : commandsOfRepo(req.repoId));
  const first = (branch: string) => (req.workflow === 'rpi' ? rpiPrompt(text, `${RPI_DIR}/${taskDirName(branch, name)}`, rpi) : text);
  const sent = { name, prompt: req.prompt ?? '', files: req.files ?? [], model: req.model ?? '', effort: req.effort ?? '', workflow: req.workflow };
  if (req.kind === 'folder') {
    const folder = folders().find((f) => f.path === req.folder);
    if (!folder) throw new Error('unknown folder');
    if (!name) throw new Error('name is required');
    const path = `${folder.path}/worktrees/${name}`;
    if (state.sessions.some((s) => s.worktree === path) || taskWorktrees(path).length) throw new Error(`${path} already exists; pick another name`);
    const sessionId = startSession(null, path, { title: name, prompt: first(name), model, effort, scheduled: req.scheduled });
    startAfter(sessionId, { folder: folder.path, ...sent }, 'Bringing the main checkouts up to date');
    return { path, sessionId };
  }
  const repo = mustRepo(req.repoId);
  const claude = { model, effort, scheduled: req.scheduled };
  if (req.existingBranch) {
    const path = addWorktree(repo, req);
    push();
    return { path, sessionId: startSession(repo.id, path, { ...claude, prompt: first(req.branch.trim()), title: req.scheduled ? name : '' }) };
  }
  if (!name) throw new Error('name is required');
  const wanted = req.path?.trim().replace(/^~(?=\/|$)/, HOME);
  if (wanted && !isAbsolute(wanted)) throw new Error('the worktree path must be absolute');
  const branch = req.branch?.trim() || name;
  if (branch.includes('..')) throw new Error(`${branch} cannot name a branch`);
  const path = wanted || `${repo.defaultWorktreeRoot}/${name.replaceAll('/', '-')}/${repo.name}`;
  const sessionId = startSession(repo.id, path, { ...claude, prompt: first(branch), title: name });
  startAfter(sessionId, { repoId: repo.id, branch: req.branch?.trim() ?? '', path: req.path ?? '', ...sent }, 'Creating the worktree', () => addWorktree(repo, req));
  return { path, sessionId };
}

api('POST /api/worktrees', ({ body: { branch = '', path = '', prompt = '', model = '', effort = '', existingBranch = false, ...body } }) =>
  startTask({ kind: 'repo', ...body, branch, path, prompt, model, effort, existingBranch }));
api('GET /api/folders/models', ({ url }) => {
  if (!folders().some((f) => f.path === url.searchParams.get('path'))) throw new Error('unknown folder');
  return modelChoices;
});
api('POST /api/folder-tasks', ({ body: { prompt = '', model = '', effort = '', ...body } }) => startTask({ kind: 'folder', ...body, prompt, model, effort }));
api('GET /api/standalone/models', () => modelChoices);
api('POST /api/standalone-tasks', ({ body: { prompt = '', model = '', effort = '', ...body } }) => startTask({ kind: 'standalone', ...body, prompt, model, effort }));

// The server's scheduler over the mock's tasks; /mock/schedules/step runs a step as if the clock read `at`.
let clockAt: number | null = null;
const plan = scheduler({
  list: () => schedules,
  save: (s) => {
    schedules = schedules.map((x) => (x.id === s.id ? s : x));
    push();
  },
  start: async (task, name, scheduled) => {
    const { sessionId } = startTask({ ...task, name, scheduled });
    const failed = find(sessionId)?.starting?.error;
    if (!failed) return sessionId;
    state.sessions = state.sessions.filter((o) => o.id !== sessionId);
    push();
    throw new Error(failed);
  },
  taken: () => new Set([
    ...state.sessions.flatMap((s) => [s.title ?? '', s.worktree.split('/').at(-1)!]),
    ...state.repos.flatMap((r) => r.worktrees.flatMap((w) => [w.branch ?? '', w.path.split('/').at(-2)!])),
  ]),
  now: () => clockAt ?? Date.now(),
});
api('POST /api/schedules', ({ body }) => {
  const now = Date.now();
  const { name, task, when } = parseSchedule(body, now);
  task.files = checkUploads(task.files);
  const schedule: Schedule = { id: randomUUID(), name, task, when, next: nextRun(when, now), paused: false, last: null, createdAt: now };
  schedules.push(schedule);
  push();
  return schedule;
});
api('PATCH /api/schedules/:id', ({ params, body }) => {
  const s = schedules.find((x) => x.id === params[0]);
  if (!s) throw new Error('unknown schedule');
  s.paused = body.paused;
  if (!s.paused && repeats(s.when)) s.next = nextRun(s.when, Date.now());
  push();
  return NONE;
});
api('DELETE /api/schedules/:id', ({ params }) => {
  schedules = schedules.filter((x) => x.id !== params[0]);
  push();
  return NONE;
});
api('POST /api/schedules/:id/run', ({ params }) => plan.runNow(params[0]));
route('POST', '/mock/schedules/step', async ({ body }) => {
  clockAt = Number(body.at);
  try {
    await plan.step();
  } finally {
    clockAt = null;
  }
  return schedules;
});
api('DELETE /api/worktrees', ({ body }) => {
  removeWorktree(mustRepo(body.repoId), body.path);
  return NONE;
});
api('POST /api/sessions', ({ body }) => {
  const repo = mustRepo(body.repoId);
  if (!body.continueId) return { id: startSession(repo.id, body.worktree, {}) };
  const existing = taskOf(state.sessions, body.continueId);
  if (existing && existing.status !== 'exited') return { id: existing.id };
  const conversation = repo.worktrees.find((w) => w.path === body.worktree)?.conversations.find((c) => c.id === body.continueId);
  if (!existing && !conversation) throw new Error('conversation not found in this worktree');
  if (!existing) return { id: startSession(repo.id, body.worktree, { id: body.continueId, title: conversation!.title, prompt: null }) };
  update(existing.id, { ...(existing.conversation !== body.continueId && handOver(existing, body.continueId, Date.now())), status: 'idle', pid: 41_500, tty: '/dev/ttys042', archived: false });
  return { id: existing.id };
});
api('POST /api/shell', () => {
  if (ghosttyRefuses) throw new HttpError(500, failure(Object.assign(new Error('Command failed: /usr/bin/osascript'), { stderr: REFUSED })).message);
  return NONE;
});
const artifactOf = (id: string, artifact: string) => {
  const found = find(id)?.artifacts.find((a) => a.id === artifact);
  if (!found) throw new HttpError(404, 'artifact not found');
  return artifactHtml.get(found.id) ?? artifactPage(found.title);
};
route('GET', '/api/sessions/:id/artifacts/:artifact', ({ params }) => new Page(artifactOf(params[0], params[1]), { 'content-security-policy': ARTIFACT_CSP }));
route('GET', '/api/sessions/:id/artifacts/:artifact/text', ({ params }) => htmlText(artifactOf(params[0], params[1])));
api('GET /api/sessions/:id/versions', async ({ params, url }) => {
  must(params[0]);
  return (await docs.versions.list(params[0], url.searchParams.get('path') ?? '')).map(({ n, at, size }) => ({ n, at, size }));
});
route('GET', '/api/sessions/:id/versions/:n', async ({ params, url }) => {
  const text = find(params[0]) && await docs.versions.text(params[0], url.searchParams.get('path') ?? '', Number(params[1]));
  if (typeof text !== 'string') throw new HttpError(404, 'version not found');
  return new Page(text, { 'content-type': 'text/markdown; charset=utf-8', 'content-security-policy': ARTIFACT_CSP, 'x-content-type-options': 'nosniff' });
});
// Claude publishing an artifact again under its title, as a new version of it, or a new one under a new title.
route('POST', '/mock/artifact', ({ body }) => {
  const s = must(String(body.id));
  const title = String(body.title);
  const id = `art-${randomUUID().slice(0, 8)}`;
  artifactHtml.set(id, String(body.html));
  const version = Math.max(0, ...s.artifacts.filter((a) => a.title === title).map((a) => a.version)) + 1;
  update(s.id, { artifacts: [...s.artifacts, { id, title, at: Date.now(), version }] });
  return { id, version };
});
api('GET /api/sessions/:id/new-cycle', async ({ params }) => {
  const s = must(params[0]);
  return { folder: await cycleFolder(s, listed()), changes: uncommitted.get(s.worktree) ?? [] };
});
route('POST', '/mock/uncommitted', ({ body }) => {
  const s = must(String(body.id));
  uncommitted.set(s.worktree, (body.files as string[] | undefined) ?? []);
  return NONE;
});
api('GET /api/sessions/:id/documents', ({ params }) => {
  const s = must(params[0]);
  return taskFolders(s.worktree, documentRoots(s));
});
routes.push(['GET', /^\/api\/sessions\/([^/]+)\/documents\/(.+)$/, async ({ params }) => {
  const s = find(params[0]);
  const file = s && await documentFile(s.worktree, documentRoots(s), params[1]);
  const type = file && contentType(file);
  if (!file || !type) throw new HttpError(404, 'document not found');
  return new Page(await readFile(file), { 'content-type': type, 'content-security-policy': ARTIFACT_CSP, 'x-content-type-options': 'nosniff' });
}]);
const modelOf = (s: Session, key: string) => {
  const model = modelRoots(s, listed()).find((m) => m.key === key);
  if (!model) throw new Error('this task has no such architecture model');
  return model;
};
api('GET /api/sessions/:id/architecture', async ({ params, url }) => {
  const view = await architectureView(modelOf(must(params[0]), url.searchParams.get('model') ?? ''));
  if (!view) throw new HttpError(404, 'no architecture model');
  return view;
});
// Writes a file of a checkout's architecture model, as Claude would (no text removes it), and reads the models again at once.
route('POST', '/mock/architecture', async ({ body }) => {
  const root = String(body.root);
  if (!state.repos.some((r) => r.worktrees.some((w) => w.path === root))) throw new Error('not a checkout of the scenario');
  const file = join(root, ARCHITECTURE_DIR, String(body.name));
  if (!/^[^/]+\.c4$/.test(String(body.name))) throw new Error('a .c4 file directly in the folder');
  await mkdir(join(root, ARCHITECTURE_DIR), { recursive: true });
  if (!written.includes(root)) written.push(root);
  if (typeof body.text === 'string') await writeFile(file, body.text);
  else rmSync(file, { force: true });
  await refreshDocuments();
  return NONE;
});
// Writes a file under a worktree's .pitwall/artifacts, as Claude would, and reads the documents again at once.
route('POST', '/mock/document', async ({ body }) => {
  const s = must(String(body.id));
  const path = join(s.worktree, String(body.path));
  if (!path.startsWith(join(s.worktree, RPI_DIR) + sep)) throw new Error('only under .pitwall/artifacts');
  await mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true });
  await writeFile(path, String(body.text));
  await refreshDocuments();
  return NONE;
});
// Each earlier conversation ends on the reply it was cleared after; the current one has the first prompt, a reply that
// asked for more, a prompt left without a reply, and the latest reply.
api('GET /api/sessions/:id/conversation', async ({ params }) => {
  const s = must(params[0]);
  const file = transcripts.get(s.id);
  if (file) return [{ id: s.conversation, exchanges: await exchanges(file) }];
  const start = s.history.at(-1)?.until ?? s.createdAt;
  return [
    ...s.history.map((h) => ({ id: h.id, exchanges: [{ id: `${h.id}-1`, at: h.until - 600_000, prompt: 'Start with the failing test.', images: 0, reply: h.lastMessage, artifacts: [] }] })),
    {
      id: s.conversation,
      exchanges: s.firstPrompt ? [
        { id: `${s.id}-1`, at: start, prompt: s.firstPrompt, images: 0, reply: 'I read the code around it. Should I **keep the change small**, or also clean up what it touches?', artifacts: [] },
        { id: `${s.id}-2`, at: start + 60_000, prompt: `[Image #1] Keep it small; this is what the PDF shows.\n\n${UPLOADS_DIR}/m1/page.png`, images: 1, reply: null, artifacts: [] },
        { id: `${s.id}-3`, at: start + 120_000, prompt: s.lastPrompt ?? 'Go on, and tell me when it is done.', images: 0, reply: s.lastMessage, artifacts: s.artifacts.map((a) => a.id) },
      ] : [],
    },
  ];
});
route('GET', '/api/sessions/:id/conversation/:conversation/:entry/:n', ({ params }) => {
  must(params[0]);
  return new Page(PICTURE, { 'content-type': 'image/svg+xml' });
});
route('GET', '/api/uploads/:dir/:name', ({ params: [dir, name] }) => {
  if (!UPLOAD_DIR_NAME.test(dir) || !UPLOAD_IMAGE_NAME.test(name)) throw new HttpError(404, 'picture not found');
  return new Page(PICTURE, { 'content-type': 'image/svg+xml' });
});
api('GET /api/sessions/:id/delete-worktree', ({ params }) => deleteLoss(must(params[0])));
route('POST', '/api/sessions/:id/:action', async ({ params, raw }) => (await sessionAction(params[0], params[1], raw)) ?? NONE);
route('POST', '/api/uploads', ({ raw, headers }) => {
  if (!raw.length) throw new Error('empty file');
  if (raw.length > 30 * 1024 * 1024) throw new Error('files over 30 MB are not accepted');
  const path = join(UPLOADS_DIR, randomUUID(), safeName(decodeURIComponent(String(headers['x-filename'] ?? 'file'))));
  uploads.add(path);
  return { path };
});
api('POST /api/ux', ({ body }) => {
  const batch = cleanBatch(body);
  if (!batch) throw new HttpError(400, 'bad batch');
  uxEvents.push(...batch.events.map((e) => ({ ...e, page: batch.page })));
  return NONE;
});
api('GET /api/commands', ({ url }) => commandsIn(url.searchParams.get('worktree') ?? ''));
// As the server's folderDiff(): the fixture's change in every worktree of the task, each under its repository's folder.
async function folderDiff(taskFolder: string, paths: string[] = []): Promise<FullDiff> {
  const parts = await Promise.all(taskWorktrees(taskFolder).map(async ({ repo }) => {
    const own = paths.filter((p) => p.startsWith(`${repo.name}/`)).map((p) => p.slice(repo.name.length + 1));
    if (paths.length && !own.length) return null;
    const diff = await fixtureDiff(own);
    const patch = prefixRenames(diff.patch.replace(/^(diff --git a\/)(.*) b\/(.*)$/gm, `$1${repo.name}/$2 b/${repo.name}/$3`).replace(/^(---|\+\+\+) ([ab])\//gm, `$1 $2/${repo.name}/`), repo.name);
    return { name: repo.name, base: repo.base, patch, stat: diff.stat };
  }));
  const read = parts.filter((p) => p !== null);
  return {
    base: read.map((p) => `${p.name} ${p.base}`).join(', ') || 'the base branches',
    mergeBase: '',
    patch: read.map((p) => p.patch).join(''),
    stat: read.reduce((sum, p) => ({ files: sum.files + p.stat.files, insertions: sum.insertions + p.stat.insertions, deletions: sum.deletions + p.stat.deletions }), { files: 0, insertions: 0, deletions: 0 }),
  };
}

// A task with no repository has no worktrees, so its diff is as empty as the server's.
const isTaskFolder = (worktree: string) => state.sessions.some((s) => s.repoId === null && s.worktree === worktree);

api('GET /api/diff/file', async ({ url }) => {
  const worktree = url.searchParams.get('worktree') ?? '';
  const paths = url.searchParams.getAll('path');
  if (!paths.length || paths.some((p) => p.startsWith('/') || p.split('/').includes('..'))) throw new Error('bad path');
  if (isTaskFolder(worktree)) return folderDiff(worktree, paths);
  const repo = repoOfWorktree(worktree);
  return { base: repo.base, ...(await fixtureDiff(paths)) };
});
api('GET /api/upstream', ({ url }) => upstreams.get(url.searchParams.get('worktree') ?? '') ?? null);
api('GET /api/diff', async ({ url }) => {
  const worktree = url.searchParams.get('worktree') ?? '';
  const diff = isTaskFolder(worktree) ? await folderDiff(worktree) : { base: repoOfWorktree(worktree).base, ...(await fixtureDiff()) };
  for (const s of state.sessions.filter((s) => s.worktree === worktree)) s.diffstat = diff.stat;
  push();
  return diff;
});

const notFound = (s: Session) => ({ id: s.id, error: 'conversation not found in this worktree' });

// As the server's resumePaused: a paused task carries on, and one whose Claude ended comes back on the resume prompt.
function resumePaused(only?: string) {
  const tasks = state.sessions.filter((s) => s.interrupted?.cause === 'pause' && s.status !== 'working' && (!only || s.id === only));
  const failed = tasks.filter((s) => flagged(s.id, 'resumeFails')).map(notFound);
  for (const s of tasks.filter((s) => !flagged(s.id, 'resumeFails'))) {
    resume(s);
    claudeWorks(s.id);
  }
  return { resumed: tasks.length - failed.length, failed };
}

api('POST /api/restart/resume', ({ body }) => {
  const tasks = state.sessions.filter((s) => s.status === 'exited' && s.interrupted && s.interrupted.cause !== 'pause' && !s.archived);
  const failed = tasks.filter((s) => flagged(s.id, 'resumeFails')).map(notFound);
  for (const s of tasks) if (!flagged(s.id, 'resumeFails')) resume(s);
  if (body.paused !== true) return { resumed: tasks.length - failed.length, failed };
  const more = resumePaused();
  return { resumed: tasks.length - failed.length + more.resumed, failed: [...failed, ...more.failed] };
});
api('POST /api/restart/dismiss', ({ body }) => {
  if (body.paused === true) pausing.cancel();
  for (const s of state.sessions) if (body.paused === true || s.interrupted?.cause !== 'pause') s.interrupted = null;
  push();
  return NONE;
});
api('POST /api/pause', () => {
  const result = pausing.start(state.sessions);
  push();
  return result;
});
api('POST /api/pause/now', async () => {
  const result = await pausing.hurry(state.sessions);
  push();
  return result;
});
api('POST /api/pause/resume', ({ body }) => resumePaused(body.id));
api('POST /api/pause/dismiss', () => {
  pausing.cancel();
  for (const s of state.sessions) if (s.interrupted?.cause === 'pause') s.interrupted = null;
  push();
  return NONE;
});
route('GET', '/mock', () => ({ scenario: scenarioName, scenarios: Object.keys(scenarios), templates: TEMPLATES, legacy: args.legacy }));
route('POST', '/mock/scenario/:name', ({ params }) => {
  load(params[0]);
  return { scenario: scenarioName };
});
route('POST', '/mock/patch', ({ body }) => {
  const s = must(body.id);
  merge(s, body.patch ?? {});
  push();
  return s;
});
// A task whose latest reply, conversation and PRs the server's own code reads from a transcript of these entries; a PR's
// link is made from body.remote, as the server makes it from the worktree's origin.
route('POST', '/mock/transcript', async ({ body }) => {
  const s = must(body.id);
  const file = join(HOME, 'transcripts', `${s.conversation}.jsonl`);
  await mkdir(join(HOME, 'transcripts'), { recursive: true });
  await writeFile(file, body.entries.map((e: unknown) => `${JSON.stringify(e)}\n`).join(''));
  transcripts.set(s.id, file);
  const meta = (await fileMeta(file))!;
  const prs = meta.prs.map((pr) => ({ id: pr.id, result: pr.result, watching: pr.watching, at: pr.at, url: pr.id && body.remote ? pullRequestUrlOf(body.remote, pr.id) : null, repo: null }));
  merge(s, { lastMessage: meta.lastMessage, lastPrompt: meta.lastPrompt, unanswered: meta.unanswered, prs });
  push();
  return s;
});
route('POST', '/mock/ghostty-refuses', ({ body }) => {
  ghosttyRefuses = body.refuses !== false;
  return NONE;
});
api('POST /api/terminal-notices/:id/dismiss', ({ params }) => {
  terminalNotices = terminalNotices.filter((n) => n.id !== params[0]);
  push();
  return NONE;
});
route('POST', '/mock/drift', ({ body }) => {
  drift = body.drift ?? [];
  push();
  return NONE;
});
route('POST', '/mock/upstream', ({ body }) => {
  if (body.upstream) upstreams.set(body.worktree, body.upstream);
  else upstreams.delete(body.worktree);
  return NONE;
});
route('POST', '/mock/usage', ({ body }) => {
  state.usage = body.usage ?? null;
  push();
  return NONE;
});
route('POST', '/mock/status-line', ({ body }) => {
  state.usage = nextUsage(state.usage, JSON.stringify(body));
  push();
  return NONE;
});
route('POST', '/mock/add', ({ body }) => {
  const { template, id, repoId = 1, flags, ...fields } = body;
  if (!TEMPLATES.includes(template)) throw new Error(`unknown template ${template}; there are ${TEMPLATES.join(', ')}`);
  if (!id || find(id)) throw new Error(`pick a new id, not ${id}`);
  const s = addFromTemplate(mustRepo(repoId), template as Template, { id, title: fields.title, now: Date.now() });
  state.sessions.push(merge(s, fields) as Session);
  if (flags) state.flags[id] = flags;
  push();
  return s;
});
// As the server's sync when a task's Claude runs /clear: the new conversation takes the task over.
route('POST', '/mock/clear', ({ body }) => {
  const s = must(body.id);
  update(s.id, { ...handOver(s, String(body.conversation ?? randomUUID()), Date.now()), status: 'idle' });
  return s;
});
// As the server's sync when a task's Claude runs /resume into conversation `to`: a task that ran it comes back with
// the process, any other is a new task, and the task it left is done.
route('POST', '/mock/resume', ({ body }) => {
  const s = must(body.id);
  const to = String(body.to);
  const known = taskOf(state.sessions, to);
  if (known === s) throw new Error('the task runs that conversation already');
  if (known) update(known.id, { ...(known.conversation !== to && handOver(known, to, Date.now())), pid: s.pid, tty: s.tty, status: 'idle', archived: false });
  else startSession(s.repoId, s.worktree, { id: to, prompt: null });
  update(s.id, { status: 'exited', pid: null, waitingFor: null, menu: null, archived: true });
  return known ?? find(to);
});
// As the open_worktree tool a folder task's Claude calls: a worktree <task folder>/<repo> on the branch named after it.
route('POST', '/mock/open-worktree', ({ body }) => {
  const s = must(body.id);
  if (s.repoId !== null) throw new Error('not a task across a folder of repos');
  const repo = state.repos.find((r) => r.name === body.repo && parentOf(r.path) === parentOf(parentOf(s.worktree)));
  if (!repo) throw new Error(`no repository ${body.repo} in that folder`);
  const path = `${s.worktree}/${repo.name}`;
  if (!repo.worktrees.some((w) => w.path === path)) {
    repo.worktrees.push({ path, branch: s.worktree.split('/').at(-1)!, head: randomUUID().replaceAll('-', '').padEnd(40, '0'), isMain: false, conversations: [] });
  }
  push();
  return { path };
});
// As a scan that found a clone at <task folder>/<repo> before a worktree of that repository took its path: the path
// stays registered as a repository, and git lists the repository's worktrees from it as from any of its worktrees.
route('POST', '/mock/found-clone', ({ body }) => {
  const s = must(body.id);
  const repo = state.repos.find((r) => r.name === body.repo && r.worktrees.some((w) => w.path === `${s.worktree}/${r.name}`));
  if (!repo) throw new Error(`no worktree of ${body.repo} in that task folder`);
  const path = `${s.worktree}/${repo.name}`;
  state.repos.push({ ...repo, id: Math.max(0, ...state.repos.map((r) => r.id)) + 1, path, defaultWorktreeRoot: worktreeRootOf(path) });
  push();
  return { path };
});
// A model alias comes to another version from now on, as after a Claude Code update, until a scenario load.
route('POST', '/mock/models', ({ body }) => {
  Object.assign(modelChoices.models, body);
  return NONE;
});
route('POST', '/mock/fail', ({ body }) => {
  failNext = { error: String(body.error ?? 'mock failure'), ...(body.code && { code: String(body.code) }) };
  return failNext;
});
route('POST', '/mock/start-hold', () => {
  let release!: (error?: string) => void;
  const done = new Promise<void>((resolve, reject) => (release = (error) => (error ? reject(new Error(error)) : resolve())));
  done.catch(() => {});
  startHold = { done, release };
  return {};
});
route('POST', '/mock/start-release', ({ body }) => {
  startHold?.release(body.error ? String(body.error) : undefined);
  startHold = null;
  return {};
});
route('POST', '/mock/clear-hold', () => {
  let release!: (error?: string) => void;
  const done = new Promise<void>((resolve, reject) => (release = (error) => (error ? reject(new Error(error)) : resolve())));
  done.catch(() => {});
  clearHold = { done, release };
  return {};
});
route('POST', '/mock/clear-release', ({ body }) => {
  clearHold?.release(body.error ? String(body.error) : undefined);
  clearHold = null;
  return {};
});
route('POST', '/mock/regenerate-fail', ({ body }) => {
  regenerateFails = String(body.error ?? 'claude -p exited 1: mock failure');
  return { error: regenerateFails };
});
route('POST', '/mock/regenerate-hold', () => {
  let release!: (error?: string) => void;
  const done = new Promise<void>((resolve, reject) => (release = (error) => (error ? reject(new Error(error)) : resolve())));
  done.catch(() => {});
  regenerateHold = { done, release };
  return {};
});
route('POST', '/mock/regenerate-release', ({ body }) => {
  regenerateHold?.release(body.error ? String(body.error) : undefined);
  regenerateHold = null;
  return {};
});
route('POST', '/mock/delay', ({ body }) => {
  delayMs = Number(body.ms) || 0;
  return { ms: delayMs };
});
route('POST', '/mock/drop', ({ body, afterReply }) => {
  const ms = Number(body.ms) || 0;
  afterReply(() => setTimeout(() => drop(ms), 50));
  return { ms };
});
// Names src in place of the build's entry until {src: null} or a scenario load clears it: to the open sockets at once,
// to every socket that opens and in every push (on --legacy pushes name no entry).
route('POST', '/mock/ui-entry', ({ body }) => {
  announced = body.src == null ? null : String(body.src);
  const message = JSON.stringify({ ...snapshot(), uiEntry: announced ?? ui.settled() } satisfies Snapshot);
  for (const ws of clients) ws.send(message);
  return { sockets: clients.size };
});
route('GET', '/mock/log', ({ url }) => {
  const entries = [...log];
  if (url.searchParams.has('clear')) {
    log.length = 0;
    uxEvents.length = 0;
    typed.length = 0;
  }
  return entries;
});
route('GET', '/mock/typed', () => [...typed]);
// How long typing into a terminal takes until the next scenario loads, for a check that acts while a send is typing.
route('POST', '/mock/typing', ({ body }) => {
  typingMs = Number(body.ms);
  return { ms: typingMs };
});

route('POST', '/mock/clear-ignored', ({ body }) => {
  clearIgnored = body.on !== false;
  return { on: clearIgnored };
});
route('GET', '/mock/ux', () => uxEvents.map((e) => ({ ...e, data: e.data === null ? null : JSON.parse(e.data) })));

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
  '.wasm': 'application/wasm', '.map': 'application/json', '.txt': 'text/plain; charset=utf-8',
};

async function serveStatic(res: ServerResponse, pathname: string) {
  const asset = !!extname(pathname) && !pathname.startsWith('/s/');
  const file = asset ? resolve(DIST, `.${decodeURIComponent(pathname)}`) : join(DIST, 'index.html');
  const body = file.startsWith(DIST + sep) ? await readFile(file).catch(() => null) : null;
  if (!body) {
    res.writeHead(asset ? 404 : 503, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(asset ? 'not found' : 'UI not built: run `pnpm build`');
    return;
  }
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
  res.end(body);
}

let port = 0;

// Like server/app.ts: loopback alone does not stop a web page elsewhere from calling us.
function allowed(req: IncomingMessage) {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  const origin = req.headers.origin;
  return hosts.includes(req.headers.host ?? '') && (!origin || hosts.some((h) => origin === `http://${h}`));
}

const readBody = (req: IncomingMessage) =>
  new Promise<Buffer>((ok, fail) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => ok(Buffer.concat(chunks)));
    req.on('error', fail);
  });

// Uploads are the only bodies that are not JSON; fetch sends a string body as text/plain.
function parse(raw: Buffer, type = '') {
  if (!raw.length) return { body: {} };
  if (!type.includes('json') && !type.startsWith('text/')) return { body: undefined };
  const text = raw.toString('utf8');
  try {
    return { body: JSON.parse(text), text };
  } catch {
    return { body: undefined, text };
  }
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://mock');
  if (!allowed(req)) {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('forbidden host or origin');
    return;
  }
  const api = url.pathname.startsWith('/api/');
  const control = url.pathname === '/mock' || url.pathname.startsWith('/mock/');
  if (url.pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (!api && !control && req.method === 'GET') return serveStatic(res, url.pathname);
  const raw = await readBody(req);
  const { body, text } = parse(raw, req.headers['content-type']);
  const parts = url.pathname.match(/^\/api\/sessions\/([^/]+)\/([^/]+)/);
  const entry: Entry | null = api && url.pathname !== '/api/ux' ? {
    at: Date.now(), method: req.method ?? '', path: url.pathname, query: url.search, action: parts?.[2] ?? null, sessionId: parts?.[1] ?? null,
    body: body ?? { bytes: raw.length, filename: req.headers['x-filename'] ?? null }, ...(text !== undefined && { raw: text }), status: null, code: null,
  } : null;
  if (entry) log.push(entry);
  const reply = (status: number, data?: unknown, headers: Record<string, string> = {}) => {
    if (entry) {
      entry.status = status;
      entry.code = (data as { code?: string } | undefined)?.code ?? null;
    }
    if (data === undefined) {
      res.writeHead(status, headers);
      res.end();
    } else if (typeof data === 'string' || Buffer.isBuffer(data)) {
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...headers });
      res.end(data);
    } else {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(data));
    }
  };
  if (api && !['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? '')) {
    const upload = url.pathname === '/api/uploads';
    if (upload ? !req.headers['x-filename'] : !/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
      return reply(415, { error: upload ? 'an upload names its file in x-filename' : 'send the body as application/json' });
    }
  }
  const match = routes.map(([method, pattern, handler]) => ({ method, handler, params: url.pathname.match(pattern) })).find((r) => r.method === req.method && r.params);
  if (!match) return reply(404, 'not found');
  try {
    const result = await match.handler({
      params: match.params!.slice(1).map(decodeURIComponent), body: body ?? {}, raw, url, headers: req.headers,
      afterReply: (fn) => res.on('finish', fn),
    });
    if (result === NONE) reply(204);
    else if (result instanceof Page) reply(200, result.html, { 'content-type': 'text/html; charset=utf-8', ...result.headers });
    else reply(200, result);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 400;
    const message = err instanceof Error ? err.message : String(err);
    if (status === 404) return reply(404, message);
    const code = err instanceof HttpError ? err.code : err instanceof Refusal && !args.legacy ? err.code : undefined;
    reply(status, { error: message, ...(code && { code }) });
  }
}

const sockets = new Set<Socket>();

function drop(ms: number) {
  dropUntil = Date.now() + ms;
  for (const ws of clients) ws.terminate();
  for (const socket of sockets) socket.destroy();
}

const server = createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(String(err));
  });
});

server.on('connection', (socket) => {
  if (Date.now() < dropUntil) {
    socket.destroy();
    return;
  }
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  if (new URL(req.url ?? '/', 'http://x').pathname !== '/ws/events' || !allowed(req)) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    void ui.fresh().then((read) => {
      if (ws.readyState !== ws.OPEN) return;
      clients.add(ws);
      ws.on('close', () => clients.delete(ws));
      ws.send(JSON.stringify({ ...snapshot(), uiEntry: announced ?? (args.legacy ? read : ui.settled()) } satisfies Snapshot));
    }, (err) => ws.close(1011, String(err)));
  });
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(0));

load(args.scenario);
server.listen(Number(args.port), '127.0.0.1', () => {
  port = (server.address() as AddressInfo).port;
  console.log(`pitwall mock on http://127.0.0.1:${port} · scenario ${scenarioName} · ${DIST}${args.legacy ? ' · legacy' : ''}`);
});
