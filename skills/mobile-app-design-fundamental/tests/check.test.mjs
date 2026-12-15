// Regression suite for scripts/check.mjs. Run from anywhere: node --test <skill>/tests/check.test.mjs
// Each checker run spawns its own headless Chrome; the runs start together and the tests await them.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const SKILL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECKER = path.join(SKILL, 'scripts', 'check.mjs');
const RUN_TIMEOUT = 240_000;
const TEST_TIMEOUT = RUN_TIMEOUT + 30_000;

// Same discovery as check.mjs findChrome()
function findChrome() {
  if (process.env.CHROME_PATH) return fs.existsSync(process.env.CHROME_PATH) ? process.env.CHROME_PATH : null;
  const c = {
    win32: [
      `${process.env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env['PROGRAMFILES(X86)']}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env['PROGRAMFILES(X86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${process.env.PROGRAMFILES}\\Microsoft\\Edge\\Application\\msedge.exe`,
    ],
    darwin: [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ],
    linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium', '/usr/bin/microsoft-edge'],
  }[process.platform] || [];
  return c.find((p) => p && fs.existsSync(p)) || null;
}
const CHROME = findChrome();
const NODE_OK = typeof WebSocket !== 'undefined';
const SKIP = !CHROME ? 'Chrome / Edge / Chromium not found (set CHROME_PATH)'
  : !NODE_OK ? `check.mjs needs Node 22+ (this is ${process.versions.node})` : false;

// Rule labels exactly as check.mjs prints them (its RULES table); keyed by the ids phase-review.md uses
const LABEL = {
  noShell: 'device shell installed',
  shell: 'device shell',
  overflow: 'overflow / clipping',
  truncated: 'truncated text (ellipsis)',
  scrollbars: 'no visible scrollbars',
  pinned: 'pinned bars stay on screen when the screen scrolls',
  modalInert: 'an open sheet makes the page behind inert',
  selectGesture: 'gesture regions do not select text',
  selectChrome: 'controls are not text-selectable',
  selectText: 'text is not selectable by default',
  buttonType: 'buttons in a group share one label style',
  fixed: 'fixed UI inside the phone',
  covered: 'no text under bars or the status bar',
  safe: 'safe area 16px',
  targets: 'touch targets ≥ 48',
  stretched: 'controls are as tall as their content (no stretched buttons)',
  targetsOverlap: 'touch targets apart',
  targetsGap: 'small touch targets 8px apart',
  inputZoom: 'form fields ≥ 16px (no iOS zoom on focus)',
  nonSemanticClick: 'clickable elements are buttons or links',
  focus: 'keyboard focus is visible',
  selectMotion: 'a selection change animates (segmented, tabs, filter chips, radio cards)',
  contrast: 'text contrast (WCAG AA)',
  grid: '4px grid',
  type: 'type scale',
  vunits: 'no viewport units / width media queries in app CSS',
  hover: 'no :hover in app CSS',
  tiers: 'colour tiers (no primitives in components)',
  rawColour: 'raw colour literals in app CSS',
  pulse: 'nothing loops but progress (no pulsing dots or badges)',
  glow: 'no glow or coloured shadows',
  stripe: 'no one-side accent stripes',
  glass: 'no glass panels (backdrop blur on one bar at most)',
  gradientText: 'no gradient text',
  emoji: 'no emoji as icons',
  rhythm: 'list rhythm: cards 8px apart, rows touch, one gap per list',
  eyebrow: 'no eyebrow labels above headings',
  sections: 'sections clearly apart (32, 24 dense, 3x the item gap)',
  textScale: 'text follows the user font size',
};

// "STATUS  label (n)" then indented detail lines -> { rule: { status, details[] } }
function parse(stdout) {
  const rules = {};
  let cur = null;
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(/^(PASS|WARN|FAIL|SKIP)\s+(.*)$/);
    if (m) {
      const rest = m[2];
      const id = Object.keys(LABEL).find((k) => rest === LABEL[k] || rest.startsWith(`${LABEL[k]} (`));
      cur = id ? (rules[id] = { status: m[1], details: [] }) : null;
      if (!id && rest.startsWith('content text styles')) rules.textStyles = { status: m[1], details: [rest] };
    } else if (cur && /^\s{8}\S/.test(line)) cur.details.push(line.trim());
    else cur = null;
  }
  return rules;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'madf-test-'));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

const runs = new Map();
// Memoised: every run starts on first use, and all are started up front (below) so they overlap
function check(name, target, ...args) {
  if (runs.has(name)) return runs.get(name);
  const out = path.join(tmpRoot, name);
  const report = path.join(tmpRoot, `${name}.md`);
  const p = new Promise((resolve) => {
    // cwd = the skill folder: the checker then serves from there, so fixtures reach ../../assets
    const child = spawn(process.execPath, [CHECKER, target, '--out', out, '--report', report, ...args], { cwd: SKILL });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const t = setTimeout(() => child.kill(), RUN_TIMEOUT);
    child.on('close', (code, signal) => {
      clearTimeout(t);
      resolve({ code, signal, stdout, stderr, report, rules: parse(stdout) });
    });
  });
  runs.set(name, p);
  return p;
}
// the matrix tests run --full (every viewport); the quick-mode tests below run the default
const RUNS = {
  demo: () => check('demo', 'assets/shell/demo.html', '--full'),
  demoClick: () => check('demo-click', 'assets/shell/demo.html', '--full', '--click', '#open-filter'),
  bad: () => check('bad', 'tests/fixtures/bad.html', '--full', '--click', '#open-pop'),
  noShell: () => check('no-shell', 'tests/fixtures/no-shell.html', '--full'),
  // quick (default): two states, the second only at 360; serial vs parallel must agree
  quick: () => check('quick', 'assets/shell/demo.html', '--states', '?a,?b'),
  quickFilter: () => check('quick-filter', 'assets/shell/demo.html', '--states', '?a,?b', '--filter', 'b'),
  badQuick: () => check('bad-quick', 'tests/fixtures/bad.html', '--click', '#open-pop'),
  badSerial: () => check('bad-serial', 'tests/fixtures/bad.html', '--click', '#open-pop', '--jobs', '1'),
  // a route-path state (resolved from the origin, not appended as a query) and the #app root fallback
  modal: () => check('modal', 'tests/fixtures/modal.html', '--routes', '/tests/fixtures/modal.html?open', '--only', 'native'),
};
if (!SKIP) Object.values(RUNS).forEach((r) => r());

const opts = { skip: SKIP, timeout: TEST_TIMEOUT };
const ran = (r) => assert.ok(r.code === 0 || r.code === 1, `checker crashed (exit ${r.code}${r.signal ? `, ${r.signal}` : ''}):\n${r.stderr}\n${r.stdout}`);
const quiet = (r) => {
  ran(r);
  const noisy = r.stdout.split(/\r?\n/).filter((l) => /^(FAIL|WARN|SKIP)\b/.test(l));
  assert.deepEqual(noisy, [], `expected every rule to PASS:\n${r.stdout}`);
  assert.equal(r.code, 0, r.stdout);
  for (const id of Object.keys(LABEL)) assert.equal(r.rules[id]?.status, 'PASS', `${id} missing or not PASS`);
};
// the rule is reported at `status` with a detail line containing every needle
const reports = (r, id, status, ...needles) => {
  const rule = r.rules[id];
  assert.ok(rule, `rule "${LABEL[id]}" not in the output:\n${r.stdout}`);
  assert.equal(rule.status, status, `${id}: ${rule.status}, expected ${status}\n${rule.details.join('\n')}`);
  assert.ok(rule.details.some((d) => needles.every((n) => d.includes(n))),
    `${id}: no detail line with ${JSON.stringify(needles)}:\n${rule.details.join('\n')}`);
};

// ---------------------------------------------------------------- known-good page

test('demo.html passes every rule', opts, async () => quiet(await RUNS.demo()));

test('demo.html passes with the filter sheet open (--click "#open-filter")', opts, async () => {
  const r = await RUNS.demoClick();
  quiet(r);
  assert.match(r.stdout, /native-412\+click\(#open-filter\)=native/);
  assert.match(r.stdout, /frame-1366x768\+click\(#open-filter\)=frame/);
});

test('--report writes the printed output as markdown', opts, async () => {
  const r = await RUNS.demo();
  const md = fs.readFileSync(r.report, 'utf8');
  assert.equal(md, `\`\`\`\n${r.stdout.replace(/\r\n/g, '\n').trimEnd()}\n\`\`\`\n`);
});

// ---------------------------------------------------------------- bad.html: one violation per rule

const BAD = [
  // [rule, status, ...substrings of one detail line]
  ['grid', 'FAIL', 'paddingTop 5px', 'div.bad-grid'],
  ['grid', 'FAIL', 'borderBottomRightRadius 5px', 'div.bad-radius'], // every corner, not only the top-left
  ['targets', 'FAIL', 'button.bad-small-a', '32×32'],
  ['targets', 'FAIL', 'summary.bad-summary', '"More"'],
  ['targets', 'FAIL', 'button.hit.bad-hit-dead', '×40'], // pointer-events: none on the pseudo-element
  ['targets', 'FAIL', 'button.hit.bad-hit-shifted', '×44'], // inset with height: 100% moves the box 4px up, does not grow it
  ['targets', 'FAIL', 'button.hit.bad-hit-clipped', '×40'], // overflow: hidden clips it (Vuetify 4 .v-btn)
  ['targetsGap', 'WARN', 'button.bad-small-a', 'button.bad-small-b', 'only 4px apart'],
  ['targetsOverlap', 'WARN', 'button.btn.bad-overlap-a', 'button.btn.bad-overlap-b', 'hit areas overlap'],
  ['stretched', 'FAIL', 'button.btn.bad-stretched', 'px tall for ~48px of content'],
  ['selectMotion', 'FAIL', 'fieldset.seg.bad-seg', '"Static period"', 'no motion'],
  ['hover', 'FAIL', '.bad-hover:hover'],
  ['vunits', 'FAIL', '.bad-vh', '100vh'],
  ['vunits', 'FAIL', '.bad-vi', '50vi'],
  ['vunits', 'FAIL', '@media (600px < width)'],
  ['tiers', 'FAIL', '.bad-primitive uses a primitive/brand token'],
  ['tiers', 'FAIL', '--bad-card-ink skips the semantic tier', '--p-neutral-900'],
  ['rawColour', 'WARN', '.bad-raw {', 'border-'],
  ['contrast', 'FAIL', 'p.bad-contrast', '1.00:1'],
  ['contrast', 'FAIL', 'p.bad-faded'],
  ['inputZoom', 'FAIL', 'input.bad-input', 'is 14px'],
  ['nonSemanticClick', 'WARN', 'div.bad-click', 'cursor: pointer'],
  ['focus', 'WARN', 'button.btn.bad-focus', 'no focus indicator'],
  ['focus', 'WARN', 'button.btn.bad-focus-late', 'no focus indicator'],
  ['fixed', 'FAIL', 'div#bad-pop', '(top layer) escapes the phone', 'frame-1366x768+click(#open-pop)'],
  ['type', 'FAIL', '15px is not in the type scale', 'p.bad-type'],
  ['overflow', 'FAIL', 'p.bad-clip', 'clips its text'],
  ['truncated', 'WARN', 'p.bad-ellipsis', 'truncated with ellipsis'],
  ['scrollbars', 'FAIL', 'div.bad-scrollbar', 'vertical scrollbar'],
  ['pinned', 'FAIL', 'form.bad-composer', 'is only on screen once main.screen is scrolled to the end'],
  ['selectGesture', 'FAIL', 'div.bad-grab', 'touch-action: none'],
  ['selectChrome', 'WARN', 'button.btn.bad-select', '"Selectable button"'],
  ['selectText', 'WARN', 'p.bad-select-text', '"Selectable paragraph"'],
  ['buttonType', 'FAIL', 'different label styles', 'button.btn.text-body-large 16px/400 vs a.btn.text-label-large 14px/500'],
  ['safe', 'FAIL', 'p.bad-edge', '"Edge text" 0px /'],
  ['covered', 'FAIL', 'p.bad-under', 'is hidden under header.app-bar'],
  ['covered', 'FAIL', 'p.bad-under', 'sits under the status bar'],
  // the generated look (anti-patterns.md 26-36) and list / section spacing
  ['pulse', 'FAIL', 'span.bad-pulse', 'animates forever'],
  ['glow', 'FAIL', 'div.bad-glow', 'box-shadow'],
  ['stripe', 'FAIL', 'div.bad-stripe', '4px stripe on one side'],
  ['glass', 'FAIL', 'div.bad-glass', 'backdrop-filter'],
  ['gradientText', 'FAIL', 'p.bad-gradient-text', 'gradient text'],
  ['emoji', 'FAIL', 'button.btn.bad-emoji', 'emoji as an icon'],
  ['rhythm', 'FAIL', 'ul.bad-cards (3 cards) 16px apart', 'cards sit 8px apart'],
  ['rhythm', 'FAIL', 'ul.bad-rowgap (3 rows)', 'gaps and dividers together'],
  ['rhythm', 'FAIL', 'ul.bad-uneven (3 rows)', 'uneven gaps 8, 16px'],
  ['eyebrow', 'WARN', 'p.bad-eyebrow', 'is an eyebrow above h2'],
  ['sections', 'WARN', 'section.bad-sec-a → section.bad-sec-b only 0px apart'],
];

test('bad.html fails (exit 1)', opts, async () => {
  const r = await RUNS.bad();
  ran(r);
  assert.equal(r.code, 1, r.stdout);
});

for (const [id, status, ...needles] of BAD) {
  test(`bad.html: ${id} reports ${needles[0]}`, opts, async () => reports(await RUNS.bad(), id, status, ...needles));
}

test('bad.html: near misses stay quiet', opts, async () => {
  const r = await RUNS.bad();
  ran(r);
  const details = Object.values(r.rules).flatMap((x) => x.details);
  for (const needle of [
    'ok-', // .ok-cqi, .ok-container, .ok-active, .ok-rest, .ok-textarea, .ok-checkbox, .ok-check-label, .ok-role, .ok-hairline
    'cqi', 'cqb', // container units are not viewport units
    '@container', // container queries are not width media queries
    ':active',
    'textarea', // a 16px textarea does not zoom
    'checkbox', // a checkbox is not a text field
    'Div with a role', // role="button" + tabindex is a control
    'terms of use', // an inline text link is exempt from the target size
    'visually-hidden', 'Saved:', 'Skip back', // a .visually-hidden live region and skip link (overflow, safe, targets, contrast)
    'Fluid hero', // clamp() + cqi type is exempt from the type scale
    ':has(', // :root:has(meta[name=color-scheme]) is a root: its tokens are not app rules (tiers, rawColour)
    'dvh', // a token-shaped inline <style> is a token sheet: no viewport-unit rule
    'header.app-bar blurs', // one blurred bar over the scroller is fine (glass)
    'Section C', // two sections 32px apart (sections)
  ]) assert.ok(!details.some((d) => d.includes(needle)), `"${needle}" should not be reported:\n${details.filter((d) => d.includes(needle)).join('\n')}`);
  // rawColour prints 3 locations only: the count proves .bad-raw's 4 border longhands are all it found
  // (not the :root:has() tokens, nor .ok-nested-var's literal inside a nested var() fallback)
  assert.match(r.stdout, /raw colour literals in app CSS \(4 declarations, 1 distinct values\)/);
  // the bad page is otherwise sound: the shell is in place and in the right mode everywhere
  assert.equal(r.rules.shell.status, 'PASS', r.rules.shell.details.join('\n'));
  assert.equal(r.rules.noShell.status, 'PASS');
  assert.equal(r.rules.textScale.status, 'PASS');
});

// Regression: an absolute ::before hit area inside an overflow: hidden button raised scrollHeight,
// and overflow read the button as clipped text.
test('bad.html: a pseudo hit area clipped by its button is not clipped text', opts, async () => {
  const r = await RUNS.bad();
  ran(r);
  assert.ok(!r.rules.overflow.details.some((d) => d.includes('bad-hit-clipped')), r.rules.overflow.details.join('\n'));
});

// Regressions: inHScroller() once treated overflow-y:auto scrollers as horizontal and skipped these.
test('bad.html: text flush with the edge inside a vertical scroller fails the safe area', opts, async () => {
  reports(await RUNS.bad(), 'safe', 'FAIL', 'p.bad-edge-scroller');
});
test('bad.html: clipped text inside a vertical scroller fails overflow', opts, async () => {
  reports(await RUNS.bad(), 'overflow', 'FAIL', 'p.bad-clip-scroller', 'clips its text');
});
// an ellipsis turns the clipping FAIL into the truncated WARN; clipping without one stays FAIL
test('bad.html: ellipsis truncation is not an overflow FAIL', opts, async () => {
  const r = await RUNS.bad();
  assert.ok(!r.rules.overflow.details.some((d) => d.includes('bad-ellipsis')), r.rules.overflow.details.join('\n'));
});
// WCAG 1.4.10 Reflow: a native 320×640 run on the first state only (not repeated for --click states)
test('bad.html: the 320px reflow run is native, first state only', opts, async () => {
  const r = await RUNS.bad();
  assert.match(r.stdout, /native-320=native/);
  assert.doesNotMatch(r.stdout, /native-320\+click/);
});

// ---------------------------------------------------------------- quick mode, --filter, --jobs

test('quick (default): every state at 360, the first also at 320, 200% text, dark and the frame', opts, async () => {
  const r = await RUNS.quick();
  quiet(r);
  assert.match(r.stdout, /quick run: 6 renders, 2 states/);
  for (const id of ['native-360_a', 'native-320_a', 'native-360-text200_a', 'native-360-dark_a', 'frame-1366x768_a', 'native-360_b']) {
    assert.match(r.stdout, new RegExp(`${id.replace(/[()+]/g, '\\$&')}=`), `${id} missing`);
  }
  for (const id of ['native-412', 'native-320_b', 'frame-1366x768_b', 'native-430']) assert.doesNotMatch(r.stdout, new RegExp(`${id}[^ ]*=`));
});
test('--filter keeps the matching states; the first kept one gets the first-state coverage', opts, async () => {
  const r = await RUNS.quickFilter();
  quiet(r);
  assert.match(r.stdout, /quick run: 5 renders, 1 state,/);
  assert.match(r.stdout, /native-320_b=/);
  assert.doesNotMatch(r.stdout, /_a=/);
});
test('bad.html in quick mode still fails the per-screen rules', opts, async () => {
  const r = await RUNS.badQuick();
  ran(r);
  assert.equal(r.code, 1, r.stdout);
  for (const [id, status, needle] of [['grid', 'FAIL', 'paddingTop 5px'], ['targets', 'FAIL', 'button.bad-small-a'], ['type', 'FAIL', '15px'],
    ['overflow', 'FAIL', 'p.bad-clip'], ['contrast', 'FAIL', 'p.bad-contrast'], ['textScale', 'PASS', '']]) {
    if (status === 'PASS') assert.equal(r.rules[id]?.status, 'PASS', `${id}\n${r.stdout}`);
    else reports(r, id, status, needle);
  }
});
test('--jobs 1 and parallel runs report the same', opts, async () => {
  const [a, b] = await Promise.all([RUNS.badQuick(), RUNS.badSerial()]);
  const sum = (r) => Object.fromEntries(Object.entries(r.rules).map(([k, v]) => [k, `${v.status} ${v.details.length}`]));
  assert.deepEqual(sum(b), sum(a));
});

// ---------------------------------------------------------------- no-shell.html: hand-made frame

test('no-shell.html: no kit, squashed phone, 100vh and px text', opts, async () => {
  const r = await RUNS.noShell();
  ran(r);
  assert.equal(r.code, 1, r.stdout);
  reports(r, 'noShell', 'WARN', 'no [data-device-shell]');
  reports(r, 'shell', 'FAIL', 'the phone is squashed', '[frame-1366x768]');
  reports(r, 'vunits', 'FAIL', '#app', 'max-block-size: 100vh');
  reports(r, 'textScale', 'WARN', 'sizes are not in rem/em');
});

// ---------------------------------------------------------------- modal.html: a library-style sheet

test('modal.html: a route-path state opens the sheet; the live page behind and a nested dialog warn', opts, async () => {
  const r = await RUNS.modal();
  ran(r);
  // the sheet only opens at ?open: a warning proves the path state was loaded as a path
  reports(r, 'modalInert', 'WARN', 'focusable elements behind the open div.sheet are not inert', 'button.btn.behind');
  reports(r, 'modalInert', 'WARN', 'div.inner is a dialog inside the dialog div.sheet');
  // what the scrim covers is behind the modal, not text hidden under a bar
  assert.equal(r.rules.covered?.status, 'PASS', r.stdout);
});
test('modal.html: without [data-app-root] the root falls back to #app', opts, async () => {
  const r = await RUNS.modal();
  assert.doesNotMatch(r.stdout + r.stderr, /no app root|is missing or still empty/);
  assert.ok(r.rules.targets, r.stdout);
});
test('modal.html: the Vuetify theme <style id="vuetify-theme-stylesheet"> is library CSS, not raw colours', opts, async () => {
  const r = await RUNS.modal();
  assert.equal(r.rules.rawColour?.status, 'PASS', r.stdout);
});
