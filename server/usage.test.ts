import assert from 'node:assert/strict';
import { mkdtempSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { nextUsage, parseContextPercent, parseUsage, pruneContexts, readContextPercent } from './usage.ts';

test('the status line copy of rate_limits gives both windows, their reset times in ms', () => {
  const text = JSON.stringify({
    at: 1_792_000_000_000,
    rate_limits: { five_hour: { used_percentage: 34.6, resets_at: 1_792_003_600 }, seven_day: { used_percentage: 61, resets_at: 1_792_200_000 } },
  });
  assert.deepEqual(parseUsage(text), {
    fiveHour: { percent: 34.6, resetsAt: 1_792_003_600_000 },
    sevenDay: { percent: 61, resetsAt: 1_792_200_000_000 },
    at: 1_792_000_000_000,
  });
});

test('a window without a percentage is left out, one without a reset time keeps its percentage; no time of reading is the time of the read', () => {
  const text = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 12 }, seven_day: { resets_at: 9 } } });
  assert.deepEqual(parseUsage(text, 5), { fiveHour: { percent: 12, resetsAt: null }, sevenDay: null, at: 5 });
});

test('no windows, no rate_limits or a half-written file give no reading', () => {
  for (const text of ['{"at":1,"rate_limits":{}}', '{"at":1,"rate_limits":null}', '{"at":1}', '{"at":1,"rate_lim', '']) {
    assert.equal(parseUsage(text), null, text);
  }
});

test('a reading without a window keeps that window from the reading before; a reading with neither changes nothing', () => {
  const prev = { fiveHour: { percent: 23, resetsAt: 2_000 }, sevenDay: { percent: 12, resetsAt: 9_000 }, at: 1 };
  const weekly = JSON.stringify({ at: 5, rate_limits: { seven_day: { used_percentage: 13, resets_at: 9 } } });
  assert.deepEqual(nextUsage(prev, weekly), { fiveHour: { percent: 23, resetsAt: 2_000 }, sevenDay: { percent: 13, resetsAt: 9_000 }, at: 5 });
  assert.equal(nextUsage(prev, '{"at":6,"rate_limits":{}}'), prev);
  assert.deepEqual(nextUsage(null, weekly), { fiveHour: null, sevenDay: { percent: 13, resetsAt: 9_000 }, at: 5 });
});

const reading = (used: unknown, usage: Record<string, number> | null) =>
  JSON.stringify({ at: 1, context_window: { context_window_size: 1_000_000, used_percentage: used, total_input_tokens: 249_815, current_usage: usage } });

test('a session\'s status line copy gives the share of the window Claude Code compacts at, as it shows it', () => {
  assert.equal(parseContextPercent(reading(62, { input_tokens: 2, cache_creation_input_tokens: 3_542, cache_read_input_tokens: 246_271, output_tokens: 309 })), 62);
  assert.equal(parseContextPercent(reading(24.6, { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 98_400 })), 24.6);
});

test('a copy from before the first reply or after a /compact, with no current usage, without a share, or half-written gives no reading', () => {
  for (const text of [
    reading(0, null),
    reading(0, { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }),
    reading(null, { input_tokens: 5 }),
    JSON.stringify({ at: 1 }),
    '{"at":1,"context_win',
    '',
  ]) assert.equal(parseContextPercent(text), null, text);
});

test('the reading is read from the file named by the conversation, and a file no status line has written for long is pruned', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'context-'));
  writeFileSync(join(dir, '0b9f6c1e-5d2a-4c7e-9a31-7e2f4b8d6c10.json'), reading(62, { input_tokens: 249_815 }));
  assert.equal(await readContextPercent(dir, '0b9f6c1e-5d2a-4c7e-9a31-7e2f4b8d6c10'), 62);
  assert.equal(await readContextPercent(dir, 'another-conversation'), null);
  assert.equal(await readContextPercent(dir, '../0b9f6c1e-5d2a-4c7e-9a31-7e2f4b8d6c10'), null);

  writeFileSync(join(dir, 'old.json'), reading(10, { input_tokens: 1 }));
  utimesSync(join(dir, 'old.json'), 1_000, 1_000);
  await pruneContexts(dir, 5_000_000);
  assert.deepEqual([existsSync(join(dir, 'old.json')), existsSync(join(dir, '0b9f6c1e-5d2a-4c7e-9a31-7e2f4b8d6c10.json'))], [false, true]);
  await pruneContexts(join(dir, 'missing'), Date.now());
});
