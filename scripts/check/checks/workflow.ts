import assert from 'node:assert/strict';
import { logged, openNewTask, openSheetOf, pastePng, pickRepo, POSTED_MS, sidewaysScroll, stateOf, tiles, toastsOf, type Check } from '../helpers.ts';
import { until } from '../cdp.ts';
import { BOARD_HANDOFF } from '../../../server/rpi.ts';

const EXPORT_DIR = '.pitwall/artifacts/invoice-export';
const OUTLINE = `${EXPORT_DIR}/05-structure-outline-invoice-export.md`;

const chips = () => Object.fromEntries([...document.querySelectorAll<HTMLElement>('[data-tile]')]
  .map((t) => [t.dataset.session, t.querySelector('[data-workflow-chip]')?.textContent ?? null]));

const strip = () => [...document.querySelectorAll<HTMLElement>('#task-sheet [data-phase-strip] li')].map((li) => `${li.textContent}:${li.dataset.state}`);

const listed = () => [...document.querySelectorAll<HTMLElement>('#task-sheet nav[aria-label="Documents"] button')]
  .map((b) => [b.querySelector('strong')?.textContent, b.querySelector('span')?.textContent?.split(' · ')[0], b.getAttribute('aria-current') === 'true']);

const modelShown = () => document.querySelector<HTMLSelectElement>('#new-task [data-more-options] select')?.selectedOptions[0]?.textContent ?? null;

const modelIs = (want: string) => document.querySelector<HTMLSelectElement>('#new-task [data-more-options] select')?.selectedOptions[0]?.textContent === want;

const pickModel = (value: string) => {
  const select = document.querySelector<HTMLSelectElement>('#new-task [data-more-options] select')!;
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
};

const headingIs = (want: string) => document.querySelector('#task-sheet [data-document-body] h1')?.textContent === want;
const bodyText = () => document.querySelector<HTMLElement>('#task-sheet [data-document-body]')?.innerText ?? '';

const guideOpen = () => !!document.querySelector<HTMLDialogElement>('dialog#rpi-guide')?.open;
const guideClosed = () => !document.querySelector<HTMLDialogElement>('dialog#rpi-guide')?.open;
const guideMarks = () => {
  const here = (attr: string) => [...document.querySelectorAll<HTMLElement>(`dialog#rpi-guide [${attr}][data-here]`)].map((el) => el.getAttribute(attr));
  const chip = document.querySelector<HTMLElement>('dialog#rpi-guide [data-guide-flow] li[data-here]');
  return { phase: here('data-guide-phase'), design: here('data-guide-design'), flow: here('data-guide-flow'), chip: chip?.textContent ?? null };
};
const focusOn = (selector: string) => !!document.activeElement?.matches(selector);
const guideModels = () => ({
  task: document.querySelector('dialog#rpi-guide [data-guide-task-model]')?.textContent ?? null,
  rows: [...document.querySelectorAll('dialog#rpi-guide [data-guide-model-row]')].map((tr) => {
    const cells = [...tr.querySelectorAll('td')];
    return `${cells[0].textContent}: ${cells[1].textContent}`;
  }),
});
const OPENER = '#task-sheet [data-rpi-guide-open]';

export const workflow: Check[] = [
  {
    name: 'RPI.1 New task › More › Workflow is None until RPI is picked; with RPI the task starts on one /rpi command naming its task directory, .pitwall/artifacts/<branch with / as ->, the hint says where its documents go, and the choice is kept for the next New task and a reload. The model starts at Opus with None and at Fable with RPI, following the workflow until one is picked, which then stays until the task is created',
    async run({ page, mock, shot }) {
      await page.goto(`${mock.url}/`);
      await page.until('the tiles', tiles);
      await openNewTask(page);
      const picked = () => document.querySelector<HTMLInputElement>('#new-task [data-workflow] input:checked')?.parentElement?.textContent ?? null;
      assert.equal(await page.until('the Workflow choice', picked), 'None');
      await page.until('Opus with None', modelIs, 'Opus 5.5');
      await page.type('Add a CSV export of the invoices\nFinance wants a month per file.');
      await pickRepo(page, 'billing');
      await page.click('dialog#new-task input[placeholder="fix-login-redirect"]');
      await page.type('csv-export');
      await page.click('dialog#new-task input[placeholder="csv-export"]');
      await page.type('feature/csv-export');
      assert.equal(await page.eval(() => !!document.querySelector('#new-task [data-workflow-hint]')), false, 'no hint without a workflow');
      await page.click('#new-task [data-workflow] label', 'RPI');
      assert.equal(await page.until('the RPI hint', () => document.querySelector('#new-task [data-workflow-hint]')?.textContent ?? null),
        'Starts Claude on /rpi with the prompt; its documents go to .pitwall/artifacts/feature-csv-export, which git is told to ignore.');
      await page.until('Fable with RPI', modelIs, 'Fable 5.1');
      await shot('new-task-rpi');
      await page.key('Enter', { meta: true });
      const [created] = await logged(mock, 'the new task', (e) => e.method === 'POST' && e.path === '/api/worktrees');
      assert.deepEqual([created.body.workflow, created.body.prompt, created.body.branch, created.body.model], ['rpi', 'Add a CSV export of the invoices\nFinance wants a month per file.', 'feature/csv-export', 'fable']);
      const id = await page.until('its page', () => /^\/s\/([^/]+)\/overview$/.exec(location.pathname)?.[1] ?? null);
      assert.equal((await stateOf(mock, id)).firstPrompt,
        '/rpi:rpi Add a CSV export of the invoices; task directory: .pitwall/artifacts/feature-csv-export\nFinance wants a month per file.', 'shown without the note to rpi');

      await openNewTask(page);
      assert.equal(await page.until('the choice kept', picked), 'RPI');
      await page.key('Escape');
      await page.goto(`${mock.url}/`);
      await page.until('the tiles', tiles);
      await openNewTask(page);
      assert.equal(await page.until('the choice kept over a reload', picked), 'RPI');
      await page.until('Fable again', modelIs, 'Fable 5.1');
      await page.click('#new-task [data-workflow] label', 'None');
      await page.until('Opus again with None', modelIs, 'Opus 5.5');
      await shot('new-task-none');
      await page.eval(pickModel, 'sonnet');
      await page.click('#new-task [data-workflow] label', 'RPI');
      await page.until('the RPI hint again', () => !!document.querySelector('#new-task [data-workflow-hint]'));
      assert.equal(await page.eval(modelShown), 'Sonnet 5.5', 'a model picked stays when the workflow changes');
      await page.click('#new-task [data-workflow] label', 'None');
      await page.click('dialog#new-task textarea');
      await page.type('No workflow');
      await page.click('dialog#new-task input[placeholder="fix-login-redirect"]');
      await page.type('plain-task');
      await page.key('Enter', { meta: true });
      const [plain] = await logged(mock, 'the plain task', (e) => e.method === 'POST' && e.path === '/api/worktrees' && e.body.name === 'plain-task');
      assert.deepEqual([plain.body.workflow, plain.body.model], [undefined, 'sonnet']);
      const other = await page.until('its page', () => /^\/s\/([^/]+)\/overview$/.exec(location.pathname)?.[1] ?? null);
      assert.equal((await stateOf(mock, other)).firstPrompt, 'No workflow');
      await openNewTask(page);
      await page.until('Opus for the next task', modelIs, 'Opus 5.5');
    },
  },
  {
    name: 'RPI.2 a Wall tile names the phase its rpi documents are at in a quiet chip, Implement 1/3 for the outline one phase in and Research for the PRD flow at research; a task without documents has none and no Documents tab, and 5 does nothing there',
    scenario: 'workflow',
    async run({ page, mock, shot }) {
      await page.goto(`${mock.url}/`);
      await page.until('the tiles', tiles);
      await page.until('the chips', () => document.querySelectorAll('[data-tile] [data-workflow-chip]').length === 2);
      const shown = await page.eval(chips);
      assert.equal(shown['s-export'], 'RPI · Implement 1/3');
      assert.equal(shown['s-search-page'], 'RPI · Research');
      assert.equal(Object.entries(shown).filter(([, v]) => v).length, 2, 'only the RPI tasks');
      await shot('wall-rpi-chips');
      await openSheetOf(page, mock, 's-cart');
      assert.equal(await page.eval(() => [...document.querySelectorAll('#task-sheet [role="tab"]')].some((t) => t.textContent?.startsWith('Documents'))), false);
      assert.equal(await page.eval(() => !!document.querySelector('#task-sheet [data-phase-strip]')), false);
      await page.key('5');
      assert.equal(await page.eval(() => location.pathname), '/s/s-cart/overview');
    },
  },
  {
    name: 'RPI.3 Overview and Documents show the phase strip; 5 opens Documents on the current phase\'s document, the list in workflow order with types; Markdown renders without its front matter, a Mermaid diagram is drawn (Mermaid loads only then, from the board), a relative link opens the research in the tab, the mockup opens in a sandboxed frame and the image beside the documents shows',
    scenario: 'workflow',
    async run({ page, mock, shot, themes, holds }) {
      await openSheetOf(page, mock, 's-export');
      const phases = ['Questions:done', 'Research:done', 'Design discussion:done', 'Outline:done', 'Implement1/3:current'];
      await page.until('the strip on Overview', () => !!document.querySelector('#task-sheet [data-phase-strip] li'));
      assert.deepEqual(await page.eval(strip), phases);
      await shot('overview-rpi');
      assert.equal(await page.eval(() => [...document.querySelectorAll('#task-sheet [role="tab"]')].find((t) => t.textContent?.startsWith('Documents'))?.textContent), 'Documents (5) 5');
      const mermaid = () => page.requests.filter((u) => /\/assets\/mermaid/.test(u)).length;
      assert.equal(mermaid(), 0, 'no Mermaid on Overview');

      await page.key('5');
      await page.until('Documents', () => location.pathname === '/s/s-export/documents' && !!document.querySelector('#task-sheet [data-document-body] h1'));
      assert.deepEqual(await page.eval(listed), [
        ['Original Request: Invoice CSV export', 'Request', false],
        ['Research Questions: Invoice CSV export', 'Research questions', false],
        ['Research: Invoice CSV export', 'Research', false],
        ['Design Discussion: Invoice CSV export', 'Design discussion', false],
        ['Outline: Invoice CSV export', 'Outline', true],
        ['diagram-export-states.svg', 'Image', false],
        ['mockup-export-dialog.html', 'Mockup', false],
      ]);
      assert.deepEqual(await page.eval(strip), phases, 'the strip on Documents too');
      const body = await page.eval(bodyText);
      assert.match(body, /Implementation Overview/);
      assert.doesNotMatch(body, /identifier: acme/, 'no front matter');
      assert.equal(mermaid(), 0, 'no Mermaid for a document without a diagram');

      await page.click('#task-sheet nav[aria-label="Documents"] button', 'Design Discussion');
      await page.until('the design discussion', headingIs, 'Design Discussion: Invoice CSV export');
      const image = await page.until('the image beside it', () => {
        const img = document.querySelector<HTMLImageElement>('#task-sheet [data-document-body] img[alt="The export\'s states"]');
        return img?.complete && img.naturalWidth ? img.getAttribute('src') : null;
      });
      assert.equal(image, `/api/sessions/s-export/documents/${EXPORT_DIR}/diagram-export-states.svg`);
      await page.click('#task-sheet [data-document-body] a', 'the research');
      await page.until('the research, opened in the tab', (path: string) => document.querySelector('#task-sheet [data-document-body] h1')?.textContent === 'Research: Invoice CSV export' &&
        location.pathname === path, `/s/s-export/documents/${encodeURIComponent(`${EXPORT_DIR}/03-research-invoice-export.md`)}`);
      const diagram = await page.until('the diagram drawn', () => {
        const img = document.querySelector<HTMLImageElement>('#task-sheet [data-document-body] img[data-diagram]');
        return img?.complete && img.naturalWidth > 100 ? { pre: !!document.querySelector('#task-sheet [data-document-body] pre code')?.textContent?.includes('sequenceDiagram') } : null;
      });
      assert.deepEqual(diagram, { pre: false }, 'the code block gave way to the diagram');
      await page.eval(() => document.querySelector('#task-sheet [data-document-body] img[data-diagram]')!.setAttribute('data-kept', ''));
      await mock.post('/mock/patch', { id: 's-cart', patch: { lastMessage: 'Another task moved on meanwhile.' } });
      await holds('the document to stay as drawn while the board changes around it', 1500,
        () => page.eval(() => !!document.querySelector('#task-sheet [data-document-body] img[data-diagram][data-kept]')));
      assert.ok(mermaid() > 0, 'Mermaid loaded for the diagram');
      assert.deepEqual(page.requests.filter((u) => new URL(u).hostname !== '127.0.0.1' && !u.startsWith('data:')), [], 'nothing from another host');
      await themes(async () => {
        await page.until('the diagram drawn in this scheme', () => !!document.querySelector<HTMLImageElement>('#task-sheet [data-document-body] img[data-diagram]')?.naturalWidth);
        await shot('documents-research');
      });

      await page.click('#task-sheet nav[aria-label="Documents"] button', 'Design Discussion');
      await page.until('the design discussion', headingIs, 'Design Discussion: Invoice CSV export');
      await page.click('#task-sheet [data-document-body] a', 'the export dialog mockup');
      const frame = await page.until('the mockup in a sandboxed frame', () => {
        const f = document.querySelector('#task-sheet iframe');
        return f && { sandbox: f.getAttribute('sandbox'), src: f.getAttribute('src')?.split('?')[0] };
      });
      assert.deepEqual(frame, { sandbox: 'allow-scripts', src: `/api/sessions/s-export/documents/${EXPORT_DIR}/mockup-export-dialog.html` });
      const served = await fetch(`${mock.url}${frame.src}`);
      assert.match(served.headers.get('content-security-policy') ?? '', /default-src 'none'/);
      assert.match(await served.text(), /Export invoices/);
      await page.click('#task-sheet [data-phase-strip] a', 'Research');
      await page.until('a phase of the strip opens its document', headingIs, 'Research: Invoice CSV export');
    },
  },
  {
    name: 'RPI.3b the PRD flow\'s strip names its technical design in full, each phase on one line',
    scenario: 'workflow',
    async run({ page, mock, shot }) {
      await openSheetOf(page, mock, 's-search-page');
      await page.until('the strip on Overview', () => !!document.querySelector('#task-sheet [data-phase-strip] li'));
      assert.deepEqual(await page.eval(strip), ['Questions:done', 'Research:current', 'PRD:next', 'Technical design:next', 'Outline:next', 'Implement:next']);
      const heights = await page.eval(() => [...document.querySelectorAll('#task-sheet [data-phase-strip] li')].map((li) => li.getBoundingClientRect().height));
      assert.equal(new Set(heights).size, 1, `one line each: ${heights.join(', ')}`);
      await shot('overview-rpi-prd');
    },
  },
  {
    name: 'RPI.4 a document that changes on disk while it is open shows the change within the board\'s refresh where you were reading; the outline\'s next phase ticked moves the strip and the chip to Implement 2/3',
    scenario: 'workflow',
    async run({ page, mock }) {
      await page.goto(`${mock.url}/s/s-export/documents/${encodeURIComponent(OUTLINE)}`);
      await page.until('the outline', headingIs, 'Outline: Invoice CSV export');
      const outline = await (await fetch(`${mock.url}/api/sessions/s-export/documents/${OUTLINE}`)).text();
      const long = outline.replace('## Open Questions', `${Array.from({ length: 60 }, (_, i) => `Note ${i + 1} on the order of the phases.`).join('\n\n')}\n\n## Open Questions`);
      await mock.post('/mock/document', { id: 's-export', path: OUTLINE, text: long });
      await page.until('the longer outline', () => document.querySelector<HTMLElement>('#task-sheet [data-document-body]')?.innerText.includes('Note 60'));
      const scrolled = await page.eval(() => {
        const el = document.querySelector<HTMLElement>('#task-sheet [data-document-body]')!;
        el.scrollTop = 600;
        return el.scrollTop;
      });
      assert.ok(scrolled > 0);
      await mock.post('/mock/document', { id: 's-export', path: OUTLINE, text: long.replace('- [ ] Phase 2', '- [x] Phase 2') });
      await page.until('the strip at 2 of 3', (s: string) => JSON.stringify([...document.querySelectorAll<HTMLElement>('#task-sheet [data-phase-strip] li')].map((li) => li.textContent).at(-1)) === s, JSON.stringify('Implement2/3'));
      await page.until('the ticked box', () => document.querySelectorAll('#task-sheet [data-document-body] input[type="checkbox"]:checked').length >= 3);
      assert.equal(await page.eval(() => document.querySelector<HTMLElement>('#task-sheet [data-document-body]')!.scrollTop), scrolled, 'the same place');
      await page.goto(`${mock.url}/`);
      await page.until('the chip at 2 of 3', () => document.querySelector('[data-tile][data-session="s-export"] [data-workflow-chip]')?.textContent === 'RPI · Implement 2/3');
    },
  },
  {
    name: 'RPI.4b an outline whose first phase has its checks ticked but its overview box still open, as rpi leaves it until the manual check, counts the phase, Implement under way at 1/3 with Implement the next phase; with no box ticked anywhere Implement is not yet',
    scenario: 'workflow',
    async run({ page, mock }) {
      await page.goto(`${mock.url}/s/s-export/documents/${encodeURIComponent(OUTLINE)}`);
      await page.until('the outline', headingIs, 'Outline: Invoice CSV export');
      const outline = await (await fetch(`${mock.url}/api/sessions/s-export/documents/${OUTLINE}`)).text();
      const awaitingManual = outline.replace('- [x] Phase 1', '- [ ] Phase 1').replaceAll(' ✅', '');
      await mock.post('/mock/document', { id: 's-export', path: OUTLINE, text: awaitingManual });
      const tail = ['Outline:done', 'Implement1/3:current'];
      await page.until('Implement under way', (want: string) => JSON.stringify([...document.querySelectorAll<HTMLElement>('#task-sheet [data-phase-strip] li')].map((li) => `${li.textContent}:${li.dataset.state}`).slice(-2)) === want, JSON.stringify(tail));
      assert.equal(await page.eval(() => document.querySelector<HTMLElement>('#task-sheet [data-phase-strip] li[data-phase="implement"]')!.dataset.explain), 'Under way: 1 of 3 phases of the outline done');
      assert.deepEqual(await page.eval(() => [...document.querySelectorAll<HTMLElement>('#task-sheet [data-next-steps] [data-step]')].map((b) => b.dataset.step)), ['Implement the next phase']);
      await mock.post('/mock/document', { id: 's-export', path: OUTLINE, text: awaitingManual.replace('- [x] `pnpm test csv`', '- [ ] `pnpm test csv`') });
      await page.until('Implement not yet', (want: string) => JSON.stringify([...document.querySelectorAll<HTMLElement>('#task-sheet [data-phase-strip] li')].map((li) => `${li.textContent}:${li.dataset.state}`).slice(-2)) === want, JSON.stringify(['Outline:current', 'Implement0/3:next']));
    },
  },
  {
    name: 'RPI.4c an outline with every phase implemented, each with a check of its own ticked and its overview box open for the manual check, shows Implement 3/3 done, the chip Done and no Implement the next phase',
    scenario: 'workflow',
    async run({ page, mock }) {
      await page.goto(`${mock.url}/s/s-export/documents/${encodeURIComponent(OUTLINE)}`);
      await page.until('the outline', headingIs, 'Outline: Invoice CSV export');
      const outline = await (await fetch(`${mock.url}/api/sessions/s-export/documents/${OUTLINE}`)).text();
      const implemented = outline.replace('- [x] Phase 1', '- [ ] Phase 1').replaceAll(' ✅', '')
        .replace('- [ ] `pnpm test invoices/export`', '- [x] `pnpm test invoices/export`')
        .replace('- [ ] The download opens in a spreadsheet', '#### Automated Verification\n\n- [x] `pnpm build` passes\n\n#### Manual Verification\n\n- [ ] The download opens in a spreadsheet');
      await mock.post('/mock/document', { id: 's-export', path: OUTLINE, text: implemented });
      await page.until('Implement done', (want: string) => JSON.stringify([...document.querySelectorAll<HTMLElement>('#task-sheet [data-phase-strip] li')].map((li) => `${li.textContent}:${li.dataset.state}`).slice(-2)) === want, JSON.stringify(['Outline:done', 'Implement3/3:done']));
      assert.deepEqual(await page.eval(() => [...document.querySelectorAll<HTMLElement>('#task-sheet [data-next-steps] [data-step]')].map((b) => b.dataset.step)), []);
      await page.goto(`${mock.url}/`);
      await page.until('the chip Done', () => document.querySelector('[data-tile][data-session="s-export"] [data-workflow-chip]')?.textContent === 'RPI · Done');
    },
  },
  {
    name: 'RPI.4d Implement straight from the design discussion, with no outline, moves the strip to Implement under way, the Outline skipped, and offers no next step but New RPI cycle, as rpi implements in one run and writes nothing to the folder; it holds after a reload',
    scenario: 'workflow',
    async run({ page, mock }) {
      const dir = '.pitwall/artifacts/direct';
      const doc = (name: string, type: string, title: string) => mock.post('/mock/document', {
        id: 's-export', path: `${dir}/${name}`, text: `---\ntype: ${type}\nflow: design-discussion\n---\n\n# ${title}\n\nText.\n`,
      });
      await doc('01-research-questions-direct.md', 'research-questions', 'Questions');
      await doc('02-research-direct.md', 'research', 'Research');
      await doc('03-design-discussion-direct.md', 'design-discussion', 'Design');
      await page.goto(`${mock.url}/s/s-export/overview`);
      const atDesign = ['Questions:done', 'Research:done', 'Design discussion:current', 'Outline:next', 'Implement:next'];
      await page.until('at the design discussion', (want: string) => JSON.stringify([...document.querySelectorAll<HTMLElement>('#task-sheet [data-phase-strip] li')].map((li) => `${li.textContent}:${li.dataset.state}`)) === want, JSON.stringify(atDesign));
      const nextSteps = () => [...document.querySelectorAll<HTMLElement>('#task-sheet [data-next-steps] [data-step]')].map((b) => b.dataset.step);
      assert.deepEqual(await page.eval(nextSteps), ['Outline', 'Implement']);
      await page.until('enabled', () => !!document.querySelector('#task-sheet [data-next-steps] button:not(:disabled)'));
      await page.click('#task-sheet [data-next-steps] button', 'Implement');
      const [post] = await logged(mock, 'Implement sent', (e) => e.action === 'answer' && e.sessionId === 's-export' && e.body.fresh === true, POSTED_MS);
      assert.equal(post.body.implements, true);
      const implementing = ['Questions:done', 'Research:done', 'Design discussion:done', 'Outline:skipped', 'Implement:current'];
      await page.until('Implement under way', (want: string) => JSON.stringify([...document.querySelectorAll<HTMLElement>('#task-sheet [data-phase-strip] li')].map((li) => `${li.textContent}:${li.dataset.state}`)) === want, JSON.stringify(implementing));
      assert.deepEqual(await page.eval(nextSteps), [], 'no next step');
      assert.ok(await page.eval(() => !!document.querySelector('#task-sheet [data-new-cycle]')), 'New RPI cycle stays');
      await page.goto(`${mock.url}/`);
      await page.until('the chip', () => document.querySelector('[data-tile][data-session="s-export"] [data-workflow-chip]')?.textContent === 'RPI · Implement');
      await page.goto(`${mock.url}/s/s-export/overview`);
      await page.until('still under way after a reload', (want: string) => JSON.stringify([...document.querySelectorAll<HTMLElement>('#task-sheet [data-phase-strip] li')].map((li) => `${li.textContent}:${li.dataset.state}`)) === want, JSON.stringify(implementing));
    },
  },
  {
    name: 'RPI.4e the first three phases run by themselves: the end of the questions\' turn sends /clear and rpi\'s research, the end of the research\'s the flow\'s usual step, a PRD, and the end of the PRD\'s nothing more; each phase is carried on from once, and the strip follows',
    scenario: 'workflow',
    async run({ page, mock }) {
      const dir = '.pitwall/artifacts/auto';
      const typedInto = async () => ((await mock.get('/mock/typed')) as { session: string; text: string }[]).filter((t) => t.session === 's-export').map((t) => t.text.split('\n')[0]);
      const doc = (name: string, type: string) => mock.post('/mock/document', {
        id: 's-export', path: `${dir}/${name}`, text: `---\ntype: ${type}\nflow: prd\n---\n\n# ${type}\n\nText.\n`,
      });
      const turn = async () => {
        await mock.post('/mock/patch', { id: 's-export', patch: { status: 'working', activity: { step: 'Thinking', since: Date.now() } } });
        await mock.post('/mock/patch', { id: 's-export', patch: { status: 'idle', activity: null } });
      };
      await page.goto(`${mock.url}/s/s-export/overview`);
      await doc('00-request-auto.md', 'request');
      await turn();
      await new Promise((done) => setTimeout(done, 1000));
      assert.deepEqual(await typedInto(), [], 'the request alone is not the questions');
      await doc('01-research-questions-auto.md', 'research-questions');
      await turn();
      await until('/clear, then the research', async () => JSON.stringify(await typedInto()) === JSON.stringify(['/clear', `/rpi:rpi research ${dir}; flow: prd`]), POSTED_MS);
      await turn();
      await new Promise((done) => setTimeout(done, 1000));
      assert.equal((await typedInto()).length, 2, 'the questions are carried on from once');
      await doc('02-research-auto.md', 'research');
      await turn();
      await until('/clear, then the PRD', async () => (await typedInto()).at(-1) === `/rpi:rpi make a PRD ${dir}; flow: prd`, POSTED_MS);
      await page.until('the strip at the research', (want: string) => JSON.stringify([...document.querySelectorAll<HTMLElement>('#task-sheet [data-phase-strip] li')].map((li) => `${li.textContent}:${li.dataset.state}`)) === want,
        JSON.stringify(['Questions:done', 'Research:current', 'PRD:next', 'Technical design:next', 'Outline:next', 'Implement:next']));
      await doc('03-prd-auto.md', 'design-prd');
      await turn();
      await new Promise((done) => setTimeout(done, 1000));
      assert.equal((await typedInto()).length, 4, 'the PRD waits for you');
      assert.deepEqual((await stateOf(mock, 's-export')).review.advanced, [`${dir}#questions`, `${dir}#research`]);
    },
  },
  {
    name: 'RPI.5 narrow: Documents lists its entries in a row over the document, with the strip above, and nothing scrolls sideways',
    scenario: 'workflow',
    narrow: true,
    async run({ page, mock, shot }) {
      await page.goto(`${mock.url}/s/s-export/documents`);
      await page.until('the outline', headingIs, 'Outline: Invoice CSV export');
      const list = `nav.${await page.eval(() => document.querySelector('#task-sheet nav[aria-label="Documents"]')!.className.split(' ')[0])}`;
      assert.deepEqual((await page.eval(sidewaysScroll)).filter((el) => el !== list), [], 'only the list scrolls sideways, as a row of tabs');
      assert.ok(await page.eval(() => {
        const nav = document.querySelector('#task-sheet nav[aria-label="Documents"]')!.getBoundingClientRect();
        const body = document.querySelector('#task-sheet [data-document-body]')!.getBoundingClientRect();
        const strip = document.querySelector('#task-sheet [data-phase-strip]')!.getBoundingClientRect();
        return strip.bottom <= nav.top + 1 && nav.bottom <= body.top + 1 && body.right <= innerWidth;
      }));
      await shot('documents-narrow');
    },
  },
  {
    name: 'RPI.6 How RPI works opens one guide from Overview\'s Workflow and from Documents\' strip, with the task\'s flow and phase marked and which model does each phase\'s work, the task\'s own named in its rows; Esc closes only the guide and gives focus back to the control that opened it; nothing comes from another host',
    scenario: 'workflow',
    async run({ page, mock, shot }) {
      await openSheetOf(page, mock, 's-search-page');
      await page.until('the strip on Overview', () => !!document.querySelector('#task-sheet [data-phase-strip] li'));
      await page.click(`#task-sheet section[aria-label="Workflow"] [data-rpi-guide-open]`, 'How RPI works');
      await page.until('the guide', guideOpen);
      assert.deepEqual(await page.eval(guideMarks), { phase: ['research'], design: [], flow: ['prd'], chip: 'Research' });
      assert.equal(await page.eval(() => document.querySelector('dialog#rpi-guide h2')?.textContent), 'How RPI works');
      assert.deepEqual(await page.eval(guideModels), {
        task: 'Opus 5.5',
        rows: [
          'Writes the questions: Opus 5.5 task\'s model', 'rpi\'s research agents look around: Sonnet',
          'rpi\'s research agents answer the questions: Opus', 'Writes the research from what they find: Opus 5.5 task\'s model',
          'Writes the design document: Opus 5.5 task\'s model', 'Writes the outline: Opus 5.5 task\'s model',
          'rpi\'s implementer writes the code: Opus', 'Checks what comes back: Opus 5.5 task\'s model',
        ],
      }, 'the model of each phase, with this task\'s in its rows');
      await shot('rpi-guide');
      await page.eval(() => document.querySelector('#rpi-guide-models')!.scrollIntoView({ block: 'start' }));
      await shot('rpi-guide-models');
      await page.eval(() => document.querySelector('#rpi-guide-flows')!.scrollIntoView({ block: 'start' }));
      await shot('rpi-guide-flows');
      await page.key('Escape');
      await page.until('the guide closed', guideClosed);
      await page.until('focus back on the control', focusOn, `#task-sheet section[aria-label="Workflow"] [data-rpi-guide-open]`);
      assert.equal(await page.eval(() => location.pathname), '/s/s-search-page/overview', 'Esc closed only the guide');

      await openSheetOf(page, mock, 's-export');
      await page.key('5');
      await page.until('Documents', () => location.pathname.startsWith('/s/s-export/documents') && !!document.querySelector('#task-sheet [data-document-body] h1'));
      await page.until('the control by the strip', () => !!document.querySelector('#task-sheet [data-phase-strip] ~ [data-rpi-guide-open]'));
      await shot('documents-rpi-guide-control');
      await page.click('#task-sheet [data-phase-strip] ~ [data-rpi-guide-open]');
      await page.until('the guide', guideOpen);
      assert.deepEqual(await page.eval(guideMarks), { phase: ['implement'], design: [], flow: ['design-discussion'], chip: 'Implement' });
      await page.click('dialog#rpi-guide header button', 'Close');
      await page.until('the guide closed', guideClosed);
      await page.until('focus back on the control', focusOn, '#task-sheet [data-phase-strip] ~ [data-rpi-guide-open]');
      assert.ok((await page.eval(() => location.pathname)).startsWith('/s/s-export/documents'), 'still on Documents');
      assert.deepEqual(page.requests.filter((u) => new URL(u).hostname !== '127.0.0.1' && !u.startsWith('data:')), [], 'nothing from another host');
    },
  },
  {
    name: 'RPI.7 New task shows How RPI works beside the RPI hint; the guide opens over New task with nothing marked but the model New task picked, and Esc closes only the guide, leaving New task open with focus on the control',
    async run({ page, mock, shot }) {
      await page.goto(`${mock.url}/`);
      await page.until('the tiles', tiles);
      await openNewTask(page);
      assert.equal(await page.eval(() => !!document.querySelector('#new-task [data-rpi-guide-open]')), false, 'not with None');
      await page.click('#new-task [data-workflow] label', 'RPI');
      await page.until('the control by the hint', () => !!document.querySelector('#new-task [data-workflow-hint] ~ [data-rpi-guide-open]'));
      await shot('new-task-rpi-guide-control');
      await page.click('#new-task [data-rpi-guide-open]');
      await page.until('the guide', guideOpen);
      assert.deepEqual(await page.eval(guideMarks), { phase: [], design: [], flow: [], chip: null });
      assert.equal((await page.eval(guideModels)).task, 'Fable', 'the model New task starts it on');
      await page.key('Escape');
      await page.until('the guide closed', guideClosed);
      await page.until('focus back on the control', focusOn, '#new-task [data-rpi-guide-open]');
      assert.equal(await page.eval(() => !!document.querySelector<HTMLDialogElement>('dialog#new-task')?.open), true, 'New task stays open');
    },
  },
  {
    name: 'RPI.9 RPI runs in a new worktree only: picking it under Current checkout switches New task to New worktree, picking Current checkout sets the workflow back to None, and the server refuses RPI on the current checkout',
    async run({ page, mock, shot }) {
      await page.goto(`${mock.url}/`);
      await page.until('the tiles', tiles);
      await openNewTask(page);
      const mode = () => document.querySelector<HTMLInputElement>('dialog#new-task input[name="mode"]:checked')?.parentElement?.textContent ?? null;
      const picked = () => document.querySelector<HTMLInputElement>('#new-task [data-workflow] input:checked')?.parentElement?.textContent ?? null;
      await page.click('dialog#new-task label', 'Current checkout');
      await page.until('Current checkout', () => document.querySelector<HTMLInputElement>('dialog#new-task input[name="mode"]:checked')?.parentElement?.textContent === 'Current checkout');
      await page.click('#new-task [data-workflow] label', 'RPI');
      await page.until('New worktree with RPI', () => document.querySelector<HTMLInputElement>('dialog#new-task input[name="mode"]:checked')?.parentElement?.textContent === 'New worktree'
        && !!document.querySelector('dialog#new-task input[placeholder="fix-login-redirect"]') && !!document.querySelector('#new-task [data-workflow-hint]'));
      await shot('new-task-rpi-switches-to-worktree');
      await page.click('dialog#new-task label', 'Current checkout');
      await page.until('None under Current checkout', () => document.querySelector<HTMLInputElement>('#new-task [data-workflow] input:checked')?.parentElement?.textContent === 'None'
        && !document.querySelector('#new-task [data-workflow-hint]'));
      assert.deepEqual([await page.eval(mode), await page.eval(picked)], ['Current checkout', 'None']);
      await page.key('Escape');
      const refused = await fetch(`${mock.url}/api/worktrees`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repoId: 1, name: '', branch: 'main', prompt: 'p', existingBranch: true, workflow: 'rpi' }),
      });
      assert.equal(refused.ok, false);
      assert.match(await refused.text(), /RPI runs in a new worktree/);
    },
  },
  {
    name: 'RPI.8 narrow: the guide fits the window, its header stays in view as it scrolls, and neither the page nor the guide scrolls sideways',
    scenario: 'workflow',
    narrow: true,
    async run({ page, mock, shot }) {
      await openSheetOf(page, mock, 's-export');
      await page.click(OPENER, 'How RPI works');
      await page.until('the guide', guideOpen);
      assert.deepEqual((await page.eval(sidewaysScroll)).filter((el) => el === 'the page' || el.startsWith('dialog.')), [], 'neither the page nor the guide');
      assert.deepEqual(await page.eval(() => {
        const dialog = document.querySelector('dialog#rpi-guide')!;
        const r = dialog.getBoundingClientRect();
        const out = [...dialog.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > r.right + 1).map((e) => e.tagName);
        return { inside: r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, out };
      }), { inside: true, out: [] }, 'inside the window, and its content inside it');
      await shot('rpi-guide-narrow');
      const header = await page.eval(() => {
        const dialog = document.querySelector<HTMLElement>('dialog#rpi-guide')!;
        dialog.scrollTop = dialog.scrollHeight;
        const top = dialog.getBoundingClientRect().top;
        return { scrolled: dialog.scrollTop > 0, header: Math.abs(dialog.querySelector('header')!.getBoundingClientRect().top - top) <= 2 };
      });
      assert.deepEqual(header, { scrolled: true, header: true });
      await shot('rpi-guide-narrow-end');
    },
  },
  {
    name: 'RPI.10 New RPI cycle, beside the next steps, waits for the end of a turn; its dialog lists uncommitted changes and reads Continue anyway, the send is held 5 s with Undo, which keeps the request, then /clear and the rpi command in .pitwall/artifacts/<branch>-2 go out; once that cycle writes its first document, the earlier one folds under Earlier cycles',
    scenario: 'workflow',
    clock: 'fast',
    async run({ page, mock, shot }) {
      const typedInto = async (id: string) => ((await mock.get('/mock/typed')) as { session: string; text: string }[]).filter((t) => t.session === id).map((t) => t.text);
      const NEW_DIR = '.pitwall/artifacts/invoice-export-2';
      const BUTTON = '#task-sheet [data-new-cycle]';
      const dialogOpen = () => !!document.querySelector<HTMLDialogElement>('dialog#new-cycle')?.open;

      await page.goto(`${mock.url}/s/s-search-page/overview`);
      await page.until('the button in Overview', (b: string) => !!document.querySelector(b), BUTTON);
      assert.deepEqual(await page.eval((b: string) => {
        const button = document.querySelector<HTMLButtonElement>(b)!;
        return [button.textContent, button.disabled, button.getAttribute('data-explain')];
      }, BUTTON), ['New RPI cycle', true, 'Claude is at work; this can go once its turn has ended.']);

      await page.goto(`${mock.url}/s/s-export/documents`);
      await page.until('enabled at the end of the turn', (b: string) => !!document.querySelector(`${b}:not(:disabled)`), BUTTON);
      assert.equal(await page.eval(() => document.querySelectorAll('#task-sheet nav[aria-label="Documents"] h3, #task-sheet [data-earlier-cycles]').length), 0, 'one folder, no headings');
      await mock.post('/mock/uncommitted', { id: 's-export', files: ['src/export/csv.ts', 'notes/'] });
      await page.click(BUTTON, 'New RPI cycle');
      await page.until('the dialog', dialogOpen);
      await page.until('focus in the request', () => document.activeElement?.matches('dialog#new-cycle [data-cycle-request]') ?? false);
      assert.deepEqual(await page.until('the uncommitted files', () => {
        const items = [...document.querySelectorAll('dialog#new-cycle [data-uncommitted] li')].map((li) => li.textContent);
        return items.length ? items : null;
      }), ['src/export/csv.ts', 'notes/']);
      assert.deepEqual(await page.eval(() => {
        const start = document.querySelector<HTMLButtonElement>('dialog#new-cycle [data-start-cycle]')!;
        return [start.textContent, start.disabled];
      }), ['Continue anyway ⌘↵', true], 'nothing to send yet');
      assert.match(await page.eval(() => document.querySelector('dialog#new-cycle [data-cycle-hint]')?.textContent ?? ''), /documents in \.pitwall\/artifacts\/invoice-export-2\./);
      await page.type('Add a PDF export\nSame columns as the CSV.');
      await page.eval(pastePng, 'dialog#new-cycle [data-cycle-request]');
      await page.until('the picture uploaded', () => !!document.querySelector('dialog#new-cycle [data-state="ready"]') && !document.querySelector<HTMLButtonElement>('dialog#new-cycle [data-start-cycle]')!.disabled);
      await shot('new-cycle-dialog');
      await page.key('Enter', { meta: true });
      await page.until('the dialog closed', () => !document.querySelector<HTMLDialogElement>('dialog#new-cycle')?.open);
      const [held] = await until('the held toast', () => page.eval(toastsOf, 'undo'));
      assert.equal(held.text.split('\n')[0], `Sending: /clear, then /rpi:rpi Add a PDF export; task directory: ${NEW_DIR}`);
      await page.click('[data-toast][data-kind="undo"] button', 'Undo');
      await page.click(BUTTON, 'New RPI cycle');
      await page.until('the dialog again', dialogOpen);
      assert.deepEqual(await page.until('the request back', () => {
        const field = document.querySelector<HTMLTextAreaElement>('dialog#new-cycle [data-cycle-request]');
        const files = document.querySelectorAll('dialog#new-cycle [data-state="ready"]').length;
        return field?.value && files ? [field.value, files] : null;
      }), ['Add a PDF export\nSame columns as the CSV.', 1]);
      assert.equal((await mock.log()).filter((e) => e.action === 'answer' && e.sessionId === 's-export').length, 0, 'Undo sent nothing');

      const before = (await stateOf(mock, 's-export')).conversation;
      await page.click('dialog#new-cycle [data-start-cycle]', 'Continue anyway');
      const [post] = await logged(mock, 'the new cycle', (e) => e.action === 'answer' && e.sessionId === 's-export', POSTED_MS);
      const [file] = post.body.files;
      assert.deepEqual(post.body, { key: null, text: 'Add a PDF export\nSame columns as the CSV.', files: [file], cycle: true });
      assert.deepEqual(await until('typed', async () => (await typedInto('s-export')).length === 2 && typedInto('s-export')), [
        '/clear',
        `/rpi:rpi Add a PDF export; task directory: ${NEW_DIR}\nSame columns as the CSV.\n\n${file}\n\n${BOARD_HANDOFF}`,
      ]);
      assert.notEqual((await stateOf(mock, 's-export')).conversation, before, 'a new conversation took the task over');

      await mock.post('/mock/patch', { id: 's-export', patch: { status: 'idle', activity: null } });
      await mock.post('/mock/document', { id: 's-export', path: `${NEW_DIR}/01-request-pdf-export.md`, text: '---\ntype: request\n---\n\n# Original Request: A PDF export\n' });
      await page.until('the new cycle current', () => {
        const nav = document.querySelector('#task-sheet nav[aria-label="Documents"]');
        const earlier = nav?.querySelector<HTMLDetailsElement>('[data-earlier-cycles]');
        return !!earlier && !earlier.open && earlier.querySelector('summary')?.textContent === 'Earlier cycles · 1'
          && nav!.querySelector(':scope > section h3')?.textContent === 'invoice-export-2'
          && nav!.querySelector(':scope > section strong')?.textContent === 'Original Request: A PDF export';
      });
      assert.deepEqual(await page.eval(strip), ['Questions:current', 'Research:next', 'Design:next', 'Outline:next', 'Implement:next']);
      await shot('documents-earlier-cycles');
      await page.click('#task-sheet [data-earlier-cycles] summary');
      await page.until('the earlier cycle listed', () => {
        const section = document.querySelector<HTMLElement>('#task-sheet [data-earlier-cycles] section');
        return section?.checkVisibility() && section.querySelector('h3')?.textContent === 'invoice-export' && section.querySelectorAll('button').length > 3;
      });
      await page.click('#task-sheet [data-earlier-cycles] button', 'Outline: Invoice CSV export');
      await page.until('its outline shown', headingIs, 'Outline: Invoice CSV export');
      assert.equal((await mock.get('/api/sessions/s-export/new-cycle')).folder, '.pitwall/artifacts/invoice-export-3');
    },
  },
];
