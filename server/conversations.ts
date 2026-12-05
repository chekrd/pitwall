import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { report, sessionFileProblems, transcriptProblems, versionOf } from './claudeFormat.ts';
import { ARTIFACT_TOOL, ARTIFACT_TOOL_NAME, ASK_TOOL, ASK_TOOL_NAME, OLD_MCP_SERVER_NAMES, ROUND_TOOL_NAME } from './config.ts';
import type { PrFlow } from './db.ts';
import { tildeIn } from './home.ts';
import { linksIn, type Found } from './links.ts';
import { proseRound, type Round } from './rounds.ts';
import { readEntries, readEntriesWhole } from './transcriptRead.ts';
import { withoutHandoff } from './rpi.ts';

const run = promisify(execFile);
const CLAUDE_DIR = join(homedir(), '.claude');
const MAX_MESSAGE = 12_000;
const MAX_EXCHANGE_TEXT = 40_000;
const MAX_PROMPT = 4000;

export interface Conversation {
  id: string;
  title: string | null;
  firstPrompt: string | null;
  updatedAt: number;
  livePid: number | null;
}

export interface ToolCall {
  toolUseId: string;
  input: Record<string, unknown>;
  at: number;
}

// A round of questions as read: an ask_questions call with its input unchecked, or one parsed from Claude's text.
export type RoundRead = { key: string; at: number } & ({ source: 'tool'; input: Record<string, unknown> } | ({ source: 'prose' } & Pick<Round, 'intro' | 'questions'>));

interface Meta {
  mtime: number;
  title: string | null;
  firstPrompt: string | null;
  interactive: boolean;
  cleared: boolean;
  lastMessage: string | null;
  // The prompt that reply answers, when the part read holds it.
  lastPrompt: string | null;
  unanswered: Unanswered | null;
  activity: Activity | null;
  // Id and description of each background task still running.
  background: [string, string][];
  toolResults: string[];
  ask: ToolCall | null;
  round: RoundRead | null;
  artifacts: ToolCall[];
  links: Found[];
  prs: (Omit<PrFlow, 'url' | 'repo'> & { dir: string | null; repository: string | null })[];
  // The background tasks of PR watchers that wait on checks already green, so nothing will come of them but a change.
  greenWatches: string[];
  turns: Turn[];
  turnError: TurnError | null;
  model: string | null;
  effort: string | null;
  context: number | null;
}

export interface MenuQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: { label: string; description?: string | undefined }[];
}

export interface Menu {
  toolUseId: string;
  questions: MenuQuestion[];
  at: number;
}

export interface Activity {
  step: string | null;
  since: number;
  // What Claude has running in the background; between turns it resumes as each one finishes.
  background?: string[];
  // Claude's turn has ended and only the background work runs.
  between?: true;
}

// The developer's latest message while Claude has written no reply to it. `queued` while it waits for Claude to take it
// in, as one sent mid-turn does until Claude's current step ends.
export interface Unanswered {
  text: string;
  at: number;
  queued?: true;
}

// An API error that ended Claude's turn in place of a reply: the model's safeguards refused it, the usage limit was hit,
// the model in use ran out of the limit or credits it alone has (another model still runs), the login expired, or the
// request failed.
export interface TurnError {
  at: number;
  kind: 'refusal' | 'limit' | 'model' | 'login' | 'other';
  text: string;
}

export interface Exchange {
  id: string;
  at: number;
  prompt: string;
  // How many pictures came with the prompt; each is served on its own, as they are stored inline in base64.
  images: number;
  reply: string | null;
  // The artifacts Claude made in answer to it, by tool call id.
  artifacts: string[];
}

export interface ConversationLog {
  id: string;
  exchanges: Exchange[];
}

export interface Turn {
  id: string;
  role: 'developer' | 'claude';
  text: string;
}

const metaCache = new Map<string, Meta>();
const MAX_CACHED = 300;
const MAX_DIR_NAME = 200;

// Claude cuts longer project folder names to 200 characters and appends a hash it does not document.
async function projectDir(cwd: string) {
  const name = cwd.replace(/[^A-Za-z0-9]/g, '-');
  const projects = join(CLAUDE_DIR, 'projects');
  if (name.length <= MAX_DIR_NAME) return join(projects, name);
  const prefix = `${name.slice(0, MAX_DIR_NAME)}-`;
  const match = (await readdir(projects).catch(() => [])).find((d) => d.startsWith(prefix));
  return join(projects, match ?? name);
}

// A message sent while Claude works is logged as a queued_command attachment, not as a user entry.
function promptContent(entry: Record<string, any>): unknown {
  if (entry.isMeta || entry.isSidechain) return null;
  if (entry.type === 'user') return entry.message?.content;
  const a = entry.type === 'attachment' ? entry.attachment : null;
  return a?.type === 'queued_command' && a.commandMode === 'prompt' && !a.isMeta ? a.prompt : null;
}

// What Claude Code and other sessions put into the conversation comes in tags, a message from another session under
// a line that introduces it. Pasted text is the one tag Claude Code puts at the start of the developer's own message.
const fromElsewhere = (text: string) => /^<(?!pasted_content\b)/.test(text) || /^.*\n<teammate-message[\s>]/.test(text);

const SLASH_COMMAND = /^<command-message>[^<]*<\/command-message>\s*<command-name>([^<]*)<\/command-name>\s*(?:<command-args>([\s\S]*)<\/command-args>)?\s*$/;

// The message as the developer typed it: a skill's slash command with its arguments, pasted text without its tags,
// without the note the board adds for rpi.
function typed(text: string) {
  const command = text.match(SLASH_COMMAND);
  const shown = command ? `${command[1]} ${command[2] ?? ''}` : text.replace(/<\/?pasted_content[^>\n]*>\n?/g, '');
  return withoutHandoff(shown);
}

// Claude Code names who wrote an entry in its origin, 'human' for the developer. An entry that has one goes by it, as
// the developer's message may start with a tag and another session's starts with none. Headless runs and some of
// Claude Code's own entries have none, and go by their tags.
function promptText(entry: Record<string, any>, max = 500): string | null {
  const content = promptContent(entry);
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.find((c) => c.type === 'text')?.text : null;
  if (!text) return null;
  const origin = (entry.type === 'attachment' ? entry.attachment.origin : entry.origin)?.kind;
  if (origin ? origin !== 'human' : fromElsewhere(text)) return null;
  return typed(text).slice(0, max) || null;
}

// /clear writes itself into the conversation it starts, ahead of any prompt.
function startedByClear(head: Record<string, any>[]) {
  const content = head.find((e) => e.type === 'user' && !e.isMeta && !e.isSidechain)?.message?.content;
  return typeof content === 'string' && content.startsWith('<command-name>/clear</command-name>');
}

const blocks = (entry: Record<string, any>): Record<string, any>[] =>
  entry.type === 'assistant' && !entry.isSidechain && Array.isArray(entry.message?.content) ? entry.message.content : [];

const MENU_TOOL_NAME = 'AskUserQuestion';
const ASK_TOOL_NAMES = new Set([ASK_TOOL_NAME, ...OLD_MCP_SERVER_NAMES.map((n) => `mcp__${n}__${ASK_TOOL}`)]);
const ARTIFACT_TOOL_NAMES = new Set([ARTIFACT_TOOL_NAME, ...OLD_MCP_SERVER_NAMES.map((n) => `mcp__${n}__${ARTIFACT_TOOL}`)]);

// An ask_human call stays open until the user sends a prompt after it.
function latestAsk(entries: Record<string, any>[]): ToolCall | null {
  let ask: ToolCall | null = null;
  for (const entry of entries) {
    const call = blocks(entry).findLast((b) => b.type === 'tool_use' && ASK_TOOL_NAMES.has(b.name));
    if (call) ask = { toolUseId: call.id, input: call.input ?? {}, at: Date.parse(entry.timestamp) || Date.now() };
    else if (ask && promptText(entry)) ask = null;
  }
  return ask;
}

// The latest round of questions, posted with ask_questions or written as text; like a question, it stays open until
// the developer's next prompt, through whatever Claude writes after it.
function latestRound(entries: Record<string, any>[]): RoundRead | null {
  let round: RoundRead | null = null;
  for (const entry of entries) {
    if (round && promptText(entry)) round = null;
    if (entry.message?.model === '<synthetic>' || entry.isApiErrorMessage) continue;
    const at = Date.parse(entry.timestamp) || Date.now();
    for (const b of blocks(entry)) {
      if (b.type === 'tool_use' && b.name === ROUND_TOOL_NAME) {
        round = { key: String(b.id), at, source: 'tool', input: b.input ?? {} };
      } else if (b.type === 'text') {
        const prose = proseRound(String(b.text ?? ''));
        if (prose) round = { key: String(entry.uuid), at, source: 'prose', ...prose };
      }
    }
  }
  return round;
}

const artifactCalls = (entries: Record<string, any>[]): ToolCall[] =>
  entries.flatMap((e) => blocks(e).filter((b) => b.type === 'tool_use' && ARTIFACT_TOOL_NAMES.has(b.name))
    .map((b) => ({ toolUseId: b.id, input: b.input ?? {}, at: Date.parse(e.timestamp) || Date.now() })));

const CLAUDE_AI_PAGE = /https:\/\/claude\.ai\/(?:code\/)?artifact\/[\w-]+/;
const DOCS_BATCH = /^mcp__.*Claude_Docs__batch$/;

// A claude.ai page Claude published or opened with the Artifact tool, or a Claude Doc it created. A new page's
// address is only in the call's result.
function claudeAiPage(b: Record<string, any>): { verb: string; title: string | null } | null {
  if (b.name === 'Artifact' && ['publish', 'open'].includes(b.input?.action ?? 'publish')) {
    return { verb: b.input?.action === 'open' ? 'Opened the artifact' : 'Published the artifact', title: b.input?.title ?? null };
  }
  if (DOCS_BATCH.test(b.name) && b.input?.container?.create) return { verb: 'Created the Claude Doc', title: b.input.container.create.name ?? null };
  return null;
}

const resultBlocks = (entry: Record<string, any>): Record<string, any>[] =>
  entry.type === 'user' && !entry.isSidechain && Array.isArray(entry.message?.content) ? entry.message.content.filter((b: any) => b.type === 'tool_result') : [];

// The links in what Claude wrote: its messages, the questions it asked through ask_human and the claude.ai pages it made.
function links(entries: Record<string, any>[]): Found[] {
  const pages = new Map<string, NonNullable<ReturnType<typeof claudeAiPage>>>();
  return entries.flatMap((e) => {
    const at = Date.parse(e.timestamp) || Date.now();
    const pageLinks = resultBlocks(e).flatMap((b): Found[] => {
      const page = pages.get(String(b.tool_use_id));
      const url = page && !b.is_error ? resultText(e, b).match(CLAUDE_AI_PAGE)?.[0] : null;
      if (!page || !url) return [];
      const title = page.title ?? e.toolUseResult?.title ?? null;
      const context = title ? `${page.verb} "${title}"` : page.verb;
      return [{ url, text: title, context, message: context, at }];
    });
    return [...pageLinks, ...blocks(e).flatMap((b) => {
      if (b.type === 'text') return linksIn(String(b.text ?? ''), at);
      if (b.type !== 'tool_use') return [];
      if (ASK_TOOL_NAMES.has(b.name)) return linksIn(`${b.input?.title ?? ''}\n${b.input?.details ?? ''}`, at);
      const page = claudeAiPage(b);
      if (page) pages.set(String(b.id), page);
      return [];
    })];
  });
}

function turns(entries: Record<string, any>[]): Turn[] {
  return entries.flatMap((e): Turn[] => {
    const prompt = promptText(e, 4000);
    if (prompt) return [{ id: e.uuid, role: 'developer', text: prompt }];
    if (e.message?.model === '<synthetic>' || e.isApiErrorMessage) return [];
    const text = blocks(e).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    return text ? [{ id: e.uuid, role: 'claude', text: text.slice(0, MAX_MESSAGE) }] : [];
  });
}

const MAX_ERROR = 2000;

const errorKind = (e: Record<string, any>): TurnError['kind'] =>
  e.message?.stop_reason === 'refusal' ? 'refusal'
  : e.apiError === 'model_requires_usage_credits' ? 'model'
  : e.error === 'rate_limit' ? 'limit'
  : e.error === 'authentication_failed' ? 'login' : 'other';

// Claude Code writes the error in place of the reply; the next prompt, or a reply after a retry, clears it.
function turnError(entries: Record<string, any>[]): TurnError | null {
  const e = entries.findLast((e) => promptText(e) || (blocks(e).length && (e.isApiErrorMessage || e.message?.model !== '<synthetic>')));
  if (!e?.isApiErrorMessage) return null;
  const text = blocks(e).filter((b) => b.type === 'text').map((b) => String(b.text)).join('\n').trim();
  return { at: Date.parse(e.timestamp) || Date.now(), kind: errorKind(e), text: text.slice(0, MAX_ERROR) };
}

// Claude logs each request it sends, so the model and effort show what it runs on now, after any /model or /effort.
function settings(entries: Record<string, any>[]) {
  const request = entries.findLast((e) => e.type === 'api-request' && String(e.querySource ?? '').startsWith('repl_main_thread'))?.params;
  const model = request?.model ?? entries.findLast((e) => e.type === 'assistant' && !e.isSidechain && e.message?.model && e.message.model !== '<synthetic>')?.message.model;
  return { model: model ?? null, effort: request?.output_config?.effort ?? null };
}

// The tokens Claude's latest request sent, which is how much of the context window the conversation fills; a compaction
// after it leaves it unknown until the next reply.
function context(entries: Record<string, any>[]) {
  const e = entries.findLast((e) => e.isCompactSummary || e.subtype === 'compact_boundary' || (blocks(e).length && e.message?.usage && e.message.model !== '<synthetic>'));
  const u = e?.message?.usage;
  if (!u || e.isCompactSummary) return null;
  return (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
}

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

const promptImages = (entry: Record<string, any>): { media_type: string; data: string }[] => {
  const content = promptContent(entry);
  return Array.isArray(content)
    ? content.filter((b: any) => b.type === 'image' && b.source?.type === 'base64' && IMAGE_TYPES.has(b.source.media_type)).map((b: any) => b.source)
    : [];
};

// Each prompt with what Claude wrote after its last tool call in answer to it, so the narration between tool calls
// stays out; a question or menu does not count as a tool call, as the text before it is for the developer. What
// closed a turn stays through the tool calls of the turns that a background task or another session starts after it.
// What comes before the first prompt has no prompt.
function replies(entries: Record<string, any>[], max?: number) {
  const out: { entry: Record<string, any> | null; prompt: string | null; reply: string[]; artifacts: string[] }[] = [{ entry: null, prompt: null, reply: [], artifacts: [] }];
  let closed = 0;
  for (const e of entries) {
    const prompt = e.isCompactSummary ? null : promptText(e, max) ?? (promptImages(e).length ? '' : null);
    if (prompt !== null) {
      out.push({ entry: e, prompt, reply: [], artifacts: [] });
      closed = 0;
    } else if (e.message?.model !== '<synthetic>' && !e.isApiErrorMessage) {
      const { reply, artifacts } = out.at(-1)!;
      for (const b of blocks(e)) {
        if (b.type === 'text' && String(b.text ?? '').trim()) reply.push(String(b.text).trim());
        else if (b.type === 'tool_use' && ARTIFACT_TOOL_NAMES.has(b.name)) artifacts.push(String(b.id));
        if (b.type === 'tool_use' && !ASK_TOOL_NAMES.has(b.name) && b.name !== ROUND_TOOL_NAME && b.name !== MENU_TOOL_NAME) reply.length = closed;
      }
      if (e.message?.stop_reason === 'end_turn') closed = reply.length;
    }
  }
  return out;
}

const transcriptLines = (file: string) => createInterface({ input: createReadStream(file), crlfDelay: Infinity });

const lastChars = (text: string, max: number) => (text.length > max ? `…${text.slice(-max)}` : text);

const timeOf = (entry: Record<string, any>) => Date.parse(entry.timestamp) || Date.now();

// Claude Code logs a message typed while Claude works when it is typed, as an enqueue, and as a prompt only once Claude
// takes it in; task notifications and messages from other sessions wait in the same queue, in tags.
function queuedPrompt(entries: Record<string, any>[]): Unanswered | null {
  const queue: { content: unknown; at: number }[] = [];
  for (const e of entries) {
    if (e.type !== 'queue-operation') continue;
    if (e.operation === 'enqueue') queue.push({ content: e.content, at: timeOf(e) });
    else if (e.operation === 'dequeue') queue.shift();
    else if (queue.some((q) => q.content === e.content)) queue.splice(queue.findIndex((q) => q.content === e.content), 1);
  }
  const last = queue.findLast((q) => typeof q.content === 'string' && q.content.trim() && !fromElsewhere(q.content));
  return last ? { text: typed(String(last.content)).slice(0, MAX_PROMPT), at: last.at, queued: true } : null;
}

// The latest turn's reply, or the turn before while the current one has none, with the prompt it answers; and the
// latest prompt while it has no reply.
function lastReply(entries: Record<string, any>[]) {
  const all = replies(entries, MAX_PROMPT);
  const last = all.findLast((r) => r.reply.length);
  const { entry, prompt, reply } = all.at(-1)!;
  return {
    lastMessage: last ? lastChars(last.reply.join('\n\n'), MAX_MESSAGE) : null,
    lastPrompt: last?.prompt || null,
    unanswered: queuedPrompt(entries) ?? (entry && prompt && !reply.length ? { text: prompt, at: timeOf(entry) } : null),
  };
}

// The whole conversation, read only when asked for, as it can run to many megabytes.
export async function exchanges(file: string): Promise<Exchange[]> {
  const entries: Record<string, any>[] = [];
  try {
    for await (const line of transcriptLines(file)) {
      try {
        entries.push(JSON.parse(line));
      } catch {
        // a partly written last line
      }
    }
  } catch (err) {
    if (vanished(err)) return [];
    throw err;
  }
  return replies(entries, MAX_EXCHANGE_TEXT).flatMap(({ entry, prompt, reply, artifacts }) => entry && prompt !== null ? [{
    id: String(entry.uuid),
    at: Date.parse(entry.timestamp) || 0,
    prompt,
    images: promptImages(entry).length,
    reply: reply.length ? lastChars(reply.join('\n\n'), MAX_EXCHANGE_TEXT) : null,
    artifacts,
  }] : []);
}

// Picture `n` of the prompt `entry`, found by its id without parsing the lines around it.
export async function promptImage(file: string, entry: string, n: number) {
  try {
    for await (const line of transcriptLines(file)) {
      if (!line.includes(`"uuid":"${entry}"`)) continue;
      try {
        const e = JSON.parse(line);
        if (e.uuid !== entry) continue;
        const image = promptImages(e)[n];
        return image ? { type: image.media_type, data: Buffer.from(image.data, 'base64') } : null;
      } catch {
        return null;
      }
    }
  } catch (err) {
    if (!vanished(err)) throw err;
  }
  return null;
}

export function describeTool(tool: Record<string, any>) {
  const input = tool.input ?? {};
  const name = String(tool.name).replace(/^mcp__(.+?)__/, '$1: ');
  const detail = String(input.description ?? input.file_path?.split('/').at(-1) ?? input.pattern ?? input.url ?? input.skill ?? input.command ?? '');
  return detail ? `${name} · ${detail}` : name;
}

export function parseMenu(toolUseId: string, input: any): Menu | null {
  if (!toolUseId || !Array.isArray(input?.questions) || !input.questions.length) return null;
  return {
    toolUseId,
    questions: input.questions.map((q: any) => ({
      question: String(q.question ?? ''),
      header: String(q.header ?? ''),
      multiSelect: !!q.multiSelect,
      options: Array.isArray(q.options) ? q.options.map((o: any) => ({ label: String(o.label ?? ''), description: o.description })) : [],
    })),
    at: Date.now(),
  };
}

const toolResults = (entries: Record<string, any>[]) =>
  entries.flatMap((e) => (e.type === 'user' && Array.isArray(e.message?.content) ? e.message.content : [])
    .filter((b: Record<string, any>) => b.type === 'tool_result').map((b: Record<string, any>) => String(b.tool_use_id)));

// The current turn started at the developer's last prompt; its step is Claude's latest block since then, null until
// Claude has written one.
function activity(entries: Record<string, any>[]): Activity | null {
  const start = entries.findLastIndex((e) => promptText(e));
  if (start < 0) return null;
  const block = entries.slice(start + 1).map((e) => blocks(e).at(-1)).findLast(Boolean);
  const step = !block ? null : block.type === 'tool_use' ? tildeIn(describeTool(block), homedir()) : block.type === 'thinking' ? 'Thinking' : 'Writing';
  return { step: step && step.split('\n')[0].slice(0, 140), since: Date.parse(entries[start].timestamp) || Date.now() };
}

// Background commands and agents Claude started and has not been told have ended, by what each was started to do. A
// long wait can push the start out of the tail, so the tasks still open at the last read carry over.
function background(entries: Record<string, any>[], carried: readonly [string, string][] = []): [string, string][] {
  const calls = new Map<string, string>();
  const open = new Map(carried);
  for (const entry of entries) {
    for (const b of blocks(entry)) if (b.type === 'tool_use') calls.set(b.id, tildeIn(describeTool(b), homedir()));
    const r = entry.type === 'user' && !entry.isSidechain ? entry.toolUseResult : null;
    if (r && typeof r === 'object') {
      const id = r.backgroundTaskId ?? (r.status === 'async_launched' ? r.agentId : null);
      const use = Array.isArray(entry.message?.content) ? entry.message.content.find((b: any) => b.type === 'tool_result')?.tool_use_id : null;
      if (id) open.set(String(id), calls.get(use) ?? 'a task');
      if (r.task_id) open.delete(String(r.task_id));
    }
    if (entry.type !== 'user' && entry.type !== 'queue-operation') continue;
    const content = entry.message?.content ?? entry.content;
    const texts = typeof content === 'string' ? [content] : Array.isArray(content) ? content.filter((c) => c.type === 'text').map((c) => String(c.text)) : [];
    for (const t of texts) {
      if (t.startsWith('<task-notification>')) open.delete(t.match(/<task-id>([^<]+)<\/task-id>/)?.[1] ?? '');
    }
  }
  return [...open];
}

// A command may first change into the repository it is for: `cd <dir> && …` or `cd <dir>; …`.
const ENV_PREFIX = String.raw`^\s*(?:cd\s+("[^"]+"|'[^']+'|[^\s;&]+)\s*(?:&&|;)\s*)?(?:\w+=\S*\s+)*`;
const WATCH_PR = new RegExp(`${ENV_PREFIX}\\S*pr-to-green/watch-pr\\.sh\\s+(\\d+)(?:\\s+"([^"]*)")?`);
const CREATE_PR = new RegExp(`${ENV_PREFIX}az repos pr create\\b`, 'm');
const REPOSITORY_ARG = /\s(?:--repository|-r)\s+("[^"]+"|'[^']+'|\S+)/;
const RESULT_LINE = /^(RUNNING|PASSED|FAILED|CLOSED|ERROR)\b.*$/m;

const unquote = (s: string) => s.replace(/^(["'])(.*)\1$/, '$2');

// Where the command ran: the folder it changed into, else the session's working directory then.
const dirOf = (entry: Record<string, any>, cd: string | undefined) => {
  const cwd = typeof entry.cwd === 'string' ? entry.cwd : null;
  if (!cd) return cwd;
  return cwd ? resolve(cwd, unquote(cd)) : isAbsolute(unquote(cd)) ? unquote(cd) : null;
};

const resultText = (entry: Record<string, any>, block: Record<string, any>) =>
  entry.toolUseResult?.stdout ?? (typeof block.content === 'string' ? block.content : block.content?.map?.((c: any) => c.text ?? '').join('\n') ?? '');

export type PrRead = Meta['prs'][number];

// Follows the pr-to-green skill: each PR it creates or watches, by id, with the last result its watch-pr.sh reported,
// where the command ran and the repository az named, so the PR can be told to its repository.
async function prFlows(entries: Record<string, any>[]): Promise<{ flows: PrRead[]; greenWatches: string[] }> {
  const flows: PrRead[] = [];
  // The PR being opened, until az says its id.
  let opening: PrRead | null = null;
  const creators = new Map<string, PrRead>();
  // The watcher of each PR: its tool call, its background task and the file it wrote when it ended.
  const watchers = new Map<PrRead, { call: string; task: string | null; output: string | null }>();
  const open = (at: string) => {
    if (!opening) flows.push(opening = { id: null, result: null, watching: false, at: Date.parse(at) || Date.now(), dir: null, repository: null });
    return opening;
  };
  const withId = (id: number, at: string) => {
    const known = flows.find((f) => f.id === id);
    if (known) return known;
    const f = open(at);
    f.id = id;
    opening = null;
    return f;
  };
  for (const entry of entries) {
    for (const b of blocks(entry)) {
      if (b.type !== 'tool_use') continue;
      if (b.name === 'Skill' && String(b.input?.skill ?? '').endsWith('pr-to-green') && !flows.length) open(entry.timestamp);
      const command = b.name === 'Bash' ? String(b.input?.command ?? '') : '';
      const watch = command.match(WATCH_PR);
      if (watch) {
        const f = withId(Number(watch[2]), entry.timestamp);
        Object.assign(f, { result: watch[3] ?? f.result, watching: true, dir: dirOf(entry, watch[1]) ?? f.dir });
        watchers.set(f, { call: b.id, task: null, output: null });
        continue;
      }
      const create = command.match(CREATE_PR);
      if (create) {
        const f = open(entry.timestamp);
        f.dir = dirOf(entry, create[1]) ?? f.dir;
        const repository = command.match(REPOSITORY_ARG)?.[1];
        if (repository) f.repository = unquote(repository);
        creators.set(b.id, f);
      }
    }
    if (!flows.length || entry.type !== 'user') continue;
    const content = entry.message?.content;
    if (typeof content === 'string' && content.startsWith('<task-notification>')) {
      for (const [f, w] of watchers) {
        if (!content.includes(`<tool-use-id>${w.call}</tool-use-id>`)) continue;
        f.watching = false;
        w.output = content.match(/<output-file>([^<]+)<\/output-file>/)?.[1] ?? null;
      }
    }
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b.type !== 'tool_result') continue;
      const text = resultText(entry, b);
      const created = creators.get(b.tool_use_id);
      // Without az's full JSON, its id is renamed "id" by a --query such as {id:pullRequestId}, or reduced by --query or a
      // script to the first number on the first line.
      const id = created && Number(text.match(/"pullRequestId":\s*(\d+)/)?.[1] ?? text.match(/"id":\s*(\d+)/)?.[1] ?? text.match(/^\s*(\d+)\b/)?.[1]);
      if (created && id) {
        const repository = created.repository ?? text.match(/"repository":\s*\{[^{}]*?"name":\s*"([^"]+)"/)?.[1] ?? null;
        const f = created.id === null && !flows.some((o) => o.id === id) ? created : withId(id, entry.timestamp);
        if (f !== created && created.id === null) flows.splice(flows.indexOf(created), 1);
        if (opening === created) opening = null;
        Object.assign(f, { id, dir: f.dir ?? created.dir, repository: f.repository ?? repository });
      }
      for (const [f, w] of watchers) {
        if (b.tool_use_id !== w.call) continue;
        const task = entry.toolUseResult?.backgroundTaskId ?? (text.includes('running in background') ? text.match(/with ID: (\S+)/)?.[1] : null);
        if (task) {
          w.task = String(task);
        } else if (!text.includes('running in background')) {
          f.watching = false;
          f.result = text.match(RESULT_LINE)?.[0] ?? f.result;
        }
      }
    }
  }
  for (const [f, w] of watchers) {
    if (!w.output) continue;
    const out = await readFile(w.output, 'utf8').catch(() => '');
    f.result = out.match(RESULT_LINE)?.[0] ?? f.result;
  }
  const greenWatches = [...watchers].flatMap(([f, w]) => (f.watching && w.task && /^PASSED\b/.test(f.result ?? '') ? [w.task] : []));
  return { flows, greenWatches };
}

async function prMeta(tail: Record<string, any>[], cached: Meta | undefined) {
  const { flows, greenWatches } = await prFlows(tail);
  return { prs: flows, greenWatches: flows.length ? greenWatches : cached?.greenWatches ?? [] };
}

const vanished = (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT';

// A transcript deleted between its stat and its read reads as none.
const unlessVanished = <T>(read: Promise<T>) => read.catch((err) => {
  if (vanished(err)) return null;
  throw err;
});

const isPrompt = (e: Record<string, any>) => promptText(e);

function listed(head: Record<string, any>[], tail: Record<string, any>[], mtime: number) {
  const entries = [...head, ...tail];
  report(transcriptProblems(entries), versionOf(entries));
  return {
    mtime,
    title: entries.findLast((e) => e.type === 'custom-title')?.customTitle ?? entries.findLast((e) => e.type === 'ai-title')?.aiTitle ?? null,
    firstPrompt: head.map((e) => promptText(e)).find(Boolean) ?? null,
    interactive: (head.find((e) => e.entrypoint)?.entrypoint ?? 'cli') === 'cli',
  };
}

function remember<T>(cache: Map<string, T>, max: number, file: string, value: T) {
  cache.delete(file);
  cache.set(file, value);
  if (cache.size > max) cache.delete(cache.keys().next().value!);
  return value;
}

// Listing a worktree's conversations reads only what the list shows, and keeps it apart from the transcripts the
// board follows, so many worktrees do not push those out.
type Listed = ReturnType<typeof listed>;
const listCache = new Map<string, Listed>();
const MAX_LISTED = 5000;

async function readListed(file: string, mtime: number): Promise<Listed | null> {
  const meta = metaCache.get(file);
  if (meta?.mtime === mtime) return meta;
  const hit = listCache.get(file);
  if (hit?.mtime === mtime) return remember(listCache, MAX_LISTED, file, hit);
  const read = await unlessVanished(readEntriesWhole(file, isPrompt));
  return read && remember(listCache, MAX_LISTED, file, listed(read.head, read.tail, mtime));
}

async function readMeta(file: string, mtime: number): Promise<Meta | null> {
  const cached = metaCache.get(file);
  if (cached?.mtime === mtime) return remember(metaCache, MAX_CACHED, file, cached);
  const read = await unlessVanished(readEntries(file, isPrompt));
  if (!read) return null;
  const { head, tail } = read;
  const meta = {
    ...listed(head, tail, mtime),
    cleared: startedByClear(head),
    ...lastReply(tail),
    activity: activity(tail),
    background: background(tail, cached?.background),
    toolResults: toolResults(tail),
    ask: latestAsk(tail),
    round: latestRound(tail),
    artifacts: artifactCalls(tail),
    links: links(tail),
    ...await prMeta(tail, cached),
    turns: turns(tail),
    turnError: turnError(tail),
    ...settings(tail),
    context: context(tail),
  };
  return remember(metaCache, MAX_CACHED, file, meta);
}

export function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The process may end between the check that it is Claude and the signal; false when it was gone.
export function signal(pid: number, sig: NodeJS.Signals = 'SIGTERM') {
  try {
    process.kill(pid, sig);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw err;
  }
}

const words = (s: string) => s.trim().split(/\s+/).join(' ');

// `lstart` is ps's start time of the process, read in UTC as procStart is written.
export const sameStart = (procStart: unknown, lstart: string | undefined) => !procStart || (typeof procStart === 'string' && words(procStart) === lstart);

// A crashed Claude leaves its file behind and macOS reuses pids, so the process must also
// have started when the file says. procStart is written in UTC.
async function startTimes(pids: number[]) {
  if (!pids.length) return new Map<number, string>();
  const { stdout } = await run('/bin/ps', ['-o', 'pid=,lstart=', '-p', pids.join(',')], { env: { ...process.env, TZ: 'UTC' } })
    .catch((err) => ({ stdout: String(err.stdout ?? '') }));
  return new Map(stdout.split('\n').filter((l) => l.trim()).map((l) => {
    const [pid, ...start] = l.trim().split(/\s+/);
    return [Number(pid), start.join(' ')];
  }));
}

export interface LiveProcess {
  pid: number;
  cwd: string;
  status: 'busy' | 'idle' | 'waiting' | undefined;
  waitingFor: string | null;
}

// Claude Code keeps one ~/.claude/sessions/<pid>.json per running process, with its live status.
export async function liveConversations(): Promise<Map<string, LiveProcess>> {
  const dir = join(CLAUDE_DIR, 'sessions');
  const files = await readdir(dir).catch(() => []);
  const infos = (await Promise.all(files.filter((f) => /^\d+\.json$/.test(f)).map(async (f) => {
    try {
      const info = JSON.parse(await readFile(join(dir, f), 'utf8'));
      report(sessionFileProblems(info), info.version ?? null);
      const interactive = info.kind === 'interactive' && (info.entrypoint ?? 'cli') === 'cli';
      return info.sessionId && info.cwd && interactive && alive(info.pid) ? [info] : [];
    } catch {
      return []; // being rewritten
    }
  }))).flat();
  const started = await startTimes(infos.map((i) => i.pid));
  const live = new Map<string, LiveProcess>();
  for (const info of infos) {
    if (!started.has(info.pid) || !sameStart(info.procStart, started.get(info.pid))) continue;
    // Since Claude Code 2.1.314 an idle session with a shell command still running in the background reports "shell".
    const status = info.status === 'shell' ? 'idle' : info.status;
    live.set(info.sessionId, { pid: info.pid, cwd: info.cwd, status, waitingFor: info.waitingFor ?? null });
  }
  return live;
}

// One Claude process as it is now: its ~/.claude/sessions file, and from ps when it started, its tty and its process
// group beside the one in the foreground of that tty.
export interface LiveState {
  file: Record<string, unknown> | null;
  ps: { start: string; tty: string | null; pgid: number; tpgid: number } | null;
}

async function sessionFile(pid: number) {
  const file = join(CLAUDE_DIR, 'sessions', `${pid}.json`);
  for (let tries = 2; ; tries--) {
    const text = await readFile(file, 'utf8').catch(() => null);
    if (text === null) return null;
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (tries === 1) return null; // being rewritten
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

export async function liveState(pid: number): Promise<LiveState> {
  const [file, { stdout }] = await Promise.all([
    sessionFile(pid),
    run('/bin/ps', ['-o', 'pgid=,tpgid=,tty=,lstart=', '-p', String(pid)], { env: { ...process.env, TZ: 'UTC' } }).catch(() => ({ stdout: '' })),
  ]);
  const [pgid, tpgid, tty, ...start] = stdout.trim().split(/\s+/);
  const ps = start.length ? { start: start.join(' '), tty: tty && tty !== '??' ? `/dev/${tty}` : null, pgid: Number(pgid), tpgid: Number(tpgid) } : null;
  return { file, ps };
}

export async function listConversations(cwd: string, live: Map<string, LiveProcess>, limit = 15): Promise<Conversation[]> {
  const dir = await projectDir(cwd);
  const files = (await readdir(dir).catch(() => [])).filter((f) => f.endsWith('.jsonl'));
  const stats = await Promise.all(files.map(async (f) => {
    const s = await stat(join(dir, f)).catch(() => null);
    return s && s.size > 0 ? { file: join(dir, f), id: f.slice(0, -'.jsonl'.length), mtime: s.mtimeMs } : null;
  }));
  const newest = stats.filter((s) => !!s).sort((a, b) => b.mtime - a.mtime);
  const conversations: Conversation[] = [];
  for (const s of newest) {
    if (conversations.length >= limit) break;
    const meta = await readListed(s.file, s.mtime);
    if (!meta?.interactive || !(meta.firstPrompt || meta.title)) continue;
    conversations.push({ id: s.id, title: meta.title, firstPrompt: meta.firstPrompt, updatedAt: Math.round(s.mtime), livePid: live.get(s.id)?.pid ?? null });
  }
  return conversations;
}

// Where the hooks said each conversation's transcript is, and how it started; the folder name is guessed only without.
const hooked = new Map<string, { transcript: string | null; source: string | null; at: number }>();
const HOOKED_MS = 10 * 60_000;

export const guessedTranscriptFile = async (cwd: string, id: string) => join(await projectDir(cwd), `${id}.jsonl`);

export const transcriptFile = async (cwd: string, id: string) => hooked.get(id)?.transcript ?? guessedTranscriptFile(cwd, id);

export function hookedConversation(id: string, seen: { transcript?: string | null; source?: string | null }, now = Date.now()) {
  const known = hooked.get(id);
  hooked.set(id, { transcript: seen.transcript ?? known?.transcript ?? null, source: seen.source ?? known?.source ?? null, at: now });
}

// Forgets the conversations no task has and no Claude runs, once their hooks have been quiet a while: a hook comes
// before the sync finds its Claude.
export function forgetHooked(kept: (id: string) => boolean, now = Date.now()) {
  for (const [id, h] of hooked) if (now - h.at > HOOKED_MS && !kept(id)) hooked.delete(id);
}

// The SessionStart hook's source, when it ran for this conversation: 'clear' for one that /clear started.
export const startSource = (id: string) => hooked.get(id)?.source ?? null;

export async function fileMeta(file: string) {
  const s = await stat(file).catch(() => null);
  return s ? readMeta(file, s.mtimeMs) : null;
}

export const conversationMeta = async (cwd: string, id: string) => fileMeta(await transcriptFile(cwd, id));
