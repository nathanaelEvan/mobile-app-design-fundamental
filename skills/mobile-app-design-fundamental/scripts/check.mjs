#!/usr/bin/env node
/*
  check.mjs — mobile-app-design-fundamental
  Renders a mobile web app in headless Chrome as a phone (native) and on desktop (frame), and
  reports the fundamentals: 4px grid, safe area, touch targets, type scale, overflow, scrollbars,
  text selection on controls, viewport units, hover, colour tiers, stretched controls, selection
  motion (an option is pressed in each radio group / tablist and put back), the generated look
  (pulsing dots, glow, side stripes, glass, gradient text, emoji icons, eyebrows), list and section
  spacing, and the device shell. Node 22+, Chrome / Edge / Chromium. No installs.

  node check.mjs <url | html file[?query]> [--out dir] [--root selector] [--report file.md]
                 [--states "/,/detail,?screen=home"] [--type-sizes 57,45,36,32,28,24,22,16,14,12,11]
                 [--only native|frame] [--ignore-css regex] [--click "selector[;selector…]"] [--focus-tabs n]
                 [--full] [--jobs n] [--filter regex]

  Quick by default: every state at 360×800, the smallest common phone, where layouts break first;
  the first state also at 320 (reflow), 360 with 200% text, 360 dark and the 1366×768 desktop frame.
  --full runs the whole matrix on every state (412, 360, 430, 360 at 200% text, dark, 1366 frame; plus 320,
  tablet and 1440 on the first): before a release or a hand-over, not on every build.
  --jobs: runs in parallel, one tab each (default 4). Every run gets its own browser context, so it
  starts with empty storage: put any seed (?demo) in each state's URL, never rely on an earlier run.
  --filter keeps only the states whose entry matches the regex (--filter buku: the routes a change
  touched); the first kept state gets the extra first-state coverage. A --click selector that
  matches none of the kept states is noted and skipped instead of stopping the run.

  --states audits several screens of one app. An entry that starts with "/" is a route path, resolved
  against the URL's origin ("/buku?demo" → http://host/buku?demo: history-routed apps, Vue Router's
  createWebHistory); "?query" or "&query" is appended to the URL; "#hash" replaces its hash.
  --routes is the same list under another name. Without either, only the landing screen is audited
  by the DOM rules (stylesheet rules cover all CSS): list every route, or most screens go unchecked.
  --root defaults to [data-app-root], else #app when no [data-app-root] exists.
  --ignore-css skips third-party stylesheets for the stylesheet rules (viewport units, hover, tiers,
  raw colours); matched against the sheet URL, Vite's data-vite-dev-id and the <style> element's id
  (Vuetify's runtime theme sheet is <style id="vuetify-theme-stylesheet">).
  Default: node_modules|vuetify|@mdi|fonts\.googleapis
  --click opens UI before auditing: for every state, each selector (split on ";", so a selector may
  hold commas) is pressed once on a fresh load, the UI is left to settle (DOM quiet, animations
  done) and the screen is audited again as an extra state, e.g. native-412+click(#open-filter).
  The selector is looked up in the app root first, then the document.
  A selector that matches nothing on a state is skipped there; one that matches on no state stops
  the run (route-specific sheets can share one --click list).
  --focus-tabs: how many controls the focus-ring rule tabs through per full run (default 16).
*/
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------- args

if (typeof WebSocket === 'undefined') {
  console.error(`check.mjs needs Node 22+ (global WebSocket); this is Node ${process.versions.node}`);
  process.exit(2);
}

const argv = process.argv.slice(2);
const BOOL_FLAGS = new Set(['--full']);
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : def; };
const target = argv.find((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--') && !BOOL_FLAGS.has(argv[i - 1])));
if (!target) {
  console.log('usage: node check.mjs <url | html file[?query]> [--out dir] [--root selector] [--report file.md] [--states list] [--type-sizes list] [--only native|frame] [--ignore-css regex] [--click "sel;sel"] [--focus-tabs n] [--full] [--jobs n] [--filter regex]');
  process.exit(2);
}
const [, TARGET_PATH, TARGET_QUERY] = target.match(/^([^?#]*)(.*)$/);
const ALL_STATES = (opt('states', '') || opt('routes', '') || '').split(',').map((s) => s.trim()).filter(Boolean);
const FILTER = opt('filter', null);
let filterRe = null;
try { filterRe = FILTER ? new RegExp(FILTER) : null; } catch (e) { console.error(`bad --filter: ${e.message}`); process.exit(2); }
const STATES = filterRe ? ALL_STATES.filter((st) => filterRe.test(st)) : ALL_STATES;
if (filterRe && !STATES.length) { console.error(`--filter ${FILTER}: no state matches (states: ${ALL_STATES.join(', ') || 'none'})`); process.exit(2); }
const FULL = argv.includes('--full');
const JOBS = Math.max(1, parseInt(opt('jobs', '4'), 10) || 4);
const withState = (url, state) => {
  if (!state) return url;
  if (state.startsWith('/')) return new URL(state, url).href; // a route path, from the origin
  if (state.startsWith('#')) return url.replace(/#.*$/, '') + state;
  const q = state.replace(/^[?&]/, '');
  const [base, hash = ''] = url.split('#');
  return `${base}${base.includes('?') ? '&' : '?'}${q}${hash ? `#${hash}` : ''}`;
};
const OUT = path.resolve(opt('out', '.mobile-design-check'));
// default: the shell's [data-app-root]; without one, #app (Vue / Vite's mount point)
const ROOT_SEL = opt('root', ':is([data-app-root], #app:not(:has([data-app-root])))');
const REPORT = opt('report', null);
const ONLY = opt('only', null);
const TYPE_SIZES = (opt('type-sizes', '57,45,36,32,28,24,22,16,14,12,11')).split(',').map(Number);
const IGNORE_CSS = opt('ignore-css', 'node_modules|vuetify|@mdi|fonts\\.googleapis');
const CLICKS = (opt('click', '') || '').split(';').map((s) => s.trim()).filter(Boolean);
const FOCUS_TABS = Math.max(1, parseInt(opt('focus-tabs', '16'), 10) || 16); // controls the focus-ring rule tabs through, per full run
try { new RegExp(IGNORE_CSS); } catch (e) { console.error(`bad --ignore-css: ${e.message}`); process.exit(2); }

// every: runs on every state (and every --click state); the rest run on the first state only (extra
// coverage that does not change per screen). full: the run that also does grid, type, stylesheets,
// contrast and focus for its state. WCAG 1.4.10 Reflow is tested at 320 CSS px (a small phone, or
// 1280px zoomed to 400%).
const SCENARIOS_FULL = [
  { id: 'native-412', w: 412, h: 915, mobile: true, expect: 'native', full: true, every: true },
  { id: 'native-360', w: 360, h: 800, mobile: true, expect: 'native', every: true },
  { id: 'native-320', w: 320, h: 640, mobile: true, expect: 'native' },
  { id: 'native-430', w: 430, h: 932, mobile: true, expect: 'native', every: true },
  { id: 'native-360-text200', w: 360, h: 800, mobile: true, expect: 'native', fontPx: 32, every: true }, // worst case: smallest phone, 200% text
  { id: 'native-412-dark', w: 412, h: 915, mobile: true, expect: 'native', dark: true, contrast: true, every: true },
  { id: 'native-tablet-834x1194', w: 834, h: 1194, mobile: true, expect: 'native' },
  { id: 'frame-1440x900', w: 1440, h: 900, mobile: false, expect: 'frame' },
  { id: 'frame-1366x768', w: 1366, h: 768, mobile: false, expect: 'frame', every: true },
];
// quick (default): the smallest common phone on every state, where overflow, truncation and target
// collisions show first; the first state also gets reflow, 200% text, dark and the desktop frame
const SCENARIOS_QUICK = [
  { id: 'native-360', w: 360, h: 800, mobile: true, expect: 'native', full: true, every: true },
  { id: 'native-320', w: 320, h: 640, mobile: true, expect: 'native' },
  { id: 'native-360-text200', w: 360, h: 800, mobile: true, expect: 'native', fontPx: 32 },
  { id: 'native-360-dark', w: 360, h: 800, mobile: true, expect: 'native', dark: true, contrast: true },
  { id: 'frame-1366x768', w: 1366, h: 768, mobile: false, expect: 'frame' },
];
const SCENARIOS = (FULL ? SCENARIOS_FULL : SCENARIOS_QUICK).filter((s) => !ONLY || s.expect === ONLY);

// ---------------------------------------------------------------- serve a file target

async function resolveTarget() {
  if (/^https?:\/\//.test(target)) return { url: target };
  const file = path.resolve(TARGET_PATH);
  if (!fs.existsSync(file)) throw new Error(`not found: ${TARGET_PATH}`);
  // serve over HTTP so stylesheets are readable (file:// sheets are cross-origin to the page)
  const relCwd = path.relative(process.cwd(), file);
  const inside = relCwd && !relCwd.startsWith('..') && !path.isAbsolute(relCwd);
  const base = inside ? process.cwd() : path.dirname(file);
  const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
    '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp',
    '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };
  const server = http.createServer((req, res) => {
    const p = path.join(base, decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (!p.startsWith(base) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': types[path.extname(p)] || 'application/octet-stream' });
    fs.createReadStream(p).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const rel = path.relative(base, file).split(path.sep).map(encodeURIComponent).join('/');
  return { url: `http://127.0.0.1:${server.address().port}/${rel}${TARGET_QUERY}`, server };
}

// ---------------------------------------------------------------- chrome + CDP

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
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
  const hit = c.find((p) => p && fs.existsSync(p));
  if (!hit) throw new Error('Chrome, Edge or Chromium not found; set CHROME_PATH');
  return hit;
}

async function launch() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'madf-'));
  const proc = spawn(findChrome(), ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--mute-audio',
    // parallel tabs (--jobs): background tabs must not throttle timers or rAF (settle, appReady)
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    // containers (Docker, CI) give /dev/shm 64MB: Chrome crashes on large screenshots without this
    ...(process.platform === 'linux' ? ['--disable-dev-shm-usage'] : []),
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  // awaited before exit: Chrome holds the profile until it is gone, so remove it only after that
  let closing = null;
  const close = () => closing ??= (async () => {
    try { ws?.close(); } catch {}
    if (proc.exitCode === null && proc.signalCode === null) {
      const gone = new Promise((r) => proc.once('exit', r));
      proc.kill();
      await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))]);
    }
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  })();
  let ws = null;
  try {
    const wsUrl = await new Promise((res, rej) => {
      let buf = '';
      const t = setTimeout(() => rej(new Error('Chrome did not start')), 20000);
      proc.stderr.on('data', (d) => {
        buf += d;
        const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) { clearTimeout(t); res(m[1]); }
      });
      proc.on('exit', () => rej(new Error('Chrome exited early')));
    });
    ws = new WebSocket(wsUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  } catch (e) {
    await close();
    throw e;
  }
  let id = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) {
      const p = pending.get(d.id); pending.delete(d.id);
      d.error ? p.rej(new Error(`${p.method}: ${d.error.message}`)) : p.res(d.result);
    } else for (const l of listeners) l(d);
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const n = ++id; pending.set(n, { res, rej, method });
    ws.send(JSON.stringify({ id: n, method, params, sessionId }));
  });
  const waitFor = (method, sessionId, ms = 30000) => new Promise((res, rej) => {
    const t = setTimeout(() => { listeners.delete(l); rej(new Error(`timeout waiting for ${method}`)); }, ms);
    const l = (d) => { if (d.method === method && d.sessionId === sessionId) { clearTimeout(t); listeners.delete(l); res(d.params); } };
    listeners.add(l);
  });
  return { send, waitFor, close };
}

// Resolves once the app has mounted into the root and the DOM has been quiet for 300ms (an SPA's
// index.html ships an empty root; auditing it then would pass everything). false after 10s.
function appReady(rootSel) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let last = t0;
    const mo = new MutationObserver(() => { last = performance.now(); });
    mo.observe(document, { childList: true, subtree: true, characterData: true });
    const tick = () => {
      const now = performance.now();
      const mounted = (document.querySelector(rootSel)?.childElementCount ?? 0) > 0;
      if ((mounted && now - last >= 300) || now - t0 > 10000) { mo.disconnect(); resolve(mounted); return; }
      setTimeout(tick, 50);
    };
    tick();
  });
}

// Resolves once no finite animation or transition is running (a sheet sliding up, a fade), or
// after 3s. Infinite ones (spinners) are ignored.
function settle() {
  const deadline = performance.now() + 3000;
  const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  return (async () => {
    for (;;) {
      await frames();
      const running = document.getAnimations().filter((a) => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime));
      const left = deadline - performance.now();
      if (!running.length || left <= 0) return;
      await Promise.race([Promise.allSettled(running.map((a) => a.finished)), new Promise((r) => setTimeout(r, left))]);
    }
  })();
}

// --click: find the element, bring it into view and say where to press. ok: false when it is
// covered or has no box (the caller then falls back to element.click()).
function locateClick({ rootSel, sel }) {
  let e;
  try { e = document.querySelector(rootSel)?.querySelector(sel) || document.querySelector(sel); } catch (err) { return { error: `bad selector (${err.message})` }; }
  if (!e) return { error: 'no element matches' };
  e.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  const b = e.getBoundingClientRect();
  const x = b.left + b.width / 2, y = b.top + b.height / 2;
  const hit = b.width > 0 && b.height > 0 ? document.elementFromPoint(x, y) : null;
  window.__madfClick = e;
  return { x, y, ok: !!hit && (hit === e || e.contains(hit)) };
}

// Focus ring. phase 'snap': record how every focusable in the app looks unfocused, then blur.
// phase 'check': does the focused element show an indicator (an outline, or any change to the
// element, its ::before / ::after, its children or its parent, e.g. a box-shadow ring or a state layer)?
function focusProbe({ rootSel, phase }) {
  const root = document.querySelector(rootSel);
  const PROPS = ['outlineStyle', 'outlineWidth', 'outlineColor', 'boxShadow', 'backgroundColor', 'borderTopColor', 'borderBottomColor',
    'borderTopWidth', 'color', 'opacity', 'textDecorationLine'];
  const take = (cs) => PROPS.map((p) => cs[p]).join('|');
  // the parent too: a field's ring is often drawn on its wrapper (.search:has(input:focus-visible))
  const sig = (e) => [take(getComputedStyle(e)), take(getComputedStyle(e, '::before')), take(getComputedStyle(e, '::after')),
    ...[...e.children].slice(0, 6).map((c) => take(getComputedStyle(c))),
    e.parentElement && e.parentElement !== root ? take(getComputedStyle(e.parentElement)) : ''].join('/');
  if (phase === 'snap') {
    const FOC = 'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable]';
    window.__madfFocus = new Map([...root.querySelectorAll(FOC)].map((e) => [e, sig(e)]));
    document.activeElement?.blur?.();
    return window.__madfFocus.size;
  }
  return settle().then(() => {
    const e = document.activeElement;
    if (!e || e === document.body || e === document.documentElement || !root.contains(e)) return null;
    let s = e.tagName.toLowerCase();
    if (e.id) s += `#${e.id}`;
    const c = [...e.classList].slice(0, 2).join('.');
    if (c) s += `.${c}`;
    const label = (e.getAttribute('aria-label') || e.textContent || e.placeholder || '').trim().replace(/\s+/g, ' ').slice(0, 24);
    const cs = getComputedStyle(e);
    const outline = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0 && !/^(transparent|rgba\([^)]*,\s*0\))$/.test(cs.outlineColor);
    const before = window.__madfFocus?.get(e);
    const changed = before !== undefined && before !== sig(e);
    return { name: s, label, ok: outline || changed };
  });
}

// Selection motion: in each radio group / tablist, press an unselected option and see whether
// anything inside the group starts moving (the thumb sliding over, a state layer fading). A cut
// from one option to the next tells the eye nothing about where the choice went (motion.md).
// The original option is pressed again afterwards. Router tabs (links) are skipped: they navigate.
function selectionMotionProbe({ rootSel }) {
  const root = document.querySelector(rootSel);
  const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const visible = (e) => { const cs = getComputedStyle(e); return cs.display !== 'none' && cs.visibility !== 'hidden' && e.getClientRects().length > 0; };
  const groups = [...root.querySelectorAll('fieldset, [role="radiogroup"], [role="tablist"]')]
    .filter((g) => visible(g) && !g.closest('[inert]') && !g.disabled)
    .slice(0, 4);
  const name = (e) => { let s = e.tagName.toLowerCase(); const c = [...e.classList].slice(0, 2).join('.'); return c ? `${s}.${c}` : s; };
  return (async () => {
    const out = [];
    for (const g of groups) {
      let opts, isOn, press;
      if (g.matches('[role="tablist"]')) {
        opts = [...g.querySelectorAll('[role="tab"]')].filter((o) => visible(o) && !o.matches('a[href]') && o.getAttribute('aria-disabled') !== 'true');
        isOn = (o) => o.getAttribute('aria-selected') === 'true';
        press = (o) => o.click();
      } else {
        const radios = [...g.querySelectorAll('input[type="radio"]')].filter((r) => !r.disabled);
        if (radios.length < 2 || new Set(radios.map((r) => r.name)).size > 1) continue;
        opts = radios;
        isOn = (o) => o.checked;
        press = (o) => (o.labels?.[0] || o).click();
      }
      if (opts.length < 2) continue;
      const was = opts.find(isOn), next = opts.find((o) => !isOn(o));
      if (!was || !next) continue;
      g.scrollIntoView({ block: 'center', behavior: 'instant' });
      await frames();
      press(next);
      await frames();
      const moving = document.getAnimations().some((a) => {
        const t = a.effect?.target;
        return t && (g === t || g.contains(t)) && (a.playState === 'running' || a.playState === 'pending');
      });
      press(was);
      await frames();
      if (!moving) {
        const label = (g.querySelector('legend')?.textContent || g.getAttribute('aria-label') || '').trim().slice(0, 24);
        out.push(`${name(g)}${label ? ` "${label}"` : ''} switches its selection with no motion: slide one indicator from the old option to the new one, or fade the selected state in (motion.md)`);
      }
    }
    await new Promise((r) => setTimeout(r, 600)); // let the restore settle before anything else reads the screen
    return out;
  })();
}

// ---------------------------------------------------------------- in-page audit

function audit({ rootSel, typeSizes, full, contrast, ignoreCss }) {
  const R = { buttonType: [], stretched: [], selectMotion: [], grid: [], safe: [], targets: [], targetsOverlap: [], targetsGap: [], type: [], typeCount: null, overflow: [], truncated: [], vunits: [], hover: [],
    pulse: [], glow: [], stripe: [], glass: [], gradientText: [], emoji: [], eyebrow: [], rhythm: [], sections: [],
    scrollbars: [], pinned: [], modalInert: [], selectGesture: [], selectChrome: [], selectText: [], tiers: [], rawColour: [], shell: [], fixed: [], covered: [], noShell: [], contrast: [], inputZoom: [], nonSemanticClick: [], info: {} };
  const root = document.querySelector(rootSel);
  if (!root) return { fatal: `no app root: no element matches ${rootSel}` };
  // a dev-server error page is not the app: auditing it would report the error box, not the screen
  const overlay = document.querySelector('vite-error-overlay');
  if (overlay) {
    const msg = (overlay.shadowRoot?.querySelector('.message, .message-body')?.textContent || '').trim().replace(/\s+/g, ' ');
    return { fatal: `the Vite error overlay is showing (fix the build first): ${msg.slice(0, 200)}` };
  }
  const html = document.documentElement;
  const scale = window.DeviceShell?.scale ?? 1;
  const fontScale = parseFloat(getComputedStyle(html).fontSize) / 16;
  const rr = root.getBoundingClientRect();
  R.info = { shell: html.dataset.shell || '(none)', scale: +scale.toFixed(3), fontScale, root: [Math.round(rr.width), Math.round(rr.height)] };

  const name = (e) => {
    let s = e.tagName.toLowerCase();
    if (e.id) s += `#${e.id}`;
    const c = [...e.classList].slice(0, 2).join('.');
    if (c) s += `.${c}`;
    return s;
  };
  const visible = (e) => { const cs = getComputedStyle(e); return cs.display !== 'none' && cs.visibility !== 'hidden' && e.getClientRects().length > 0; };
  const els = [...root.querySelectorAll('*')].filter(visible);
  // a sideways scroller: overflow-y: auto computes overflow-x to auto too, so it must really scroll sideways
  const inHScroller = (e) => { for (let n = e.parentElement; n && n !== root; n = n.parentElement) { const o = getComputedStyle(n).overflowX; if ((o === 'auto' || o === 'scroll') && n.scrollWidth > n.clientWidth + 1) return true; } return false; };
  const ownText = (e) => [...e.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim());
  const scrollers = [root, ...els].filter((e) => /(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 1);
  const scrollerOf = (e) => scrollers.filter((s) => s.contains(e) && s !== e).pop();
  const clippedByAncestor = (e) => { for (let n = e.parentElement; n && n !== root; n = n.parentElement) if (/(hidden|clip)/.test(getComputedStyle(n).overflowX)) return true; return false; };
  // top layer (modal <dialog>, open popover): positioned against the viewport whatever its ancestors do
  const TOP = [':modal', ':popover-open', '.\\:popover-open']; // the last: the popover polyfill's class
  const isTop = (e) => TOP.some((s) => { try { return e.matches(s); } catch { return false; } });
  const inTop = (e) => { for (let n = e; n; n = n.parentElement) if (isTop(n)) return true; return false; };
  // an open modal makes the rest of the page inert (and dims it): only the modal can be tapped or read
  let modalOpen = false;
  try { modalOpen = !!document.querySelector(':modal'); } catch {}
  // a modal a library draws without the top layer (aria-modal, Vuetify's v-dialog / v-bottom-sheet):
  // its scrim covers the page, so the rules skip what is behind it; modalInert checks the rest is inert
  const SOFT_MODAL = '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], .v-overlay--active.v-dialog > .v-overlay__content';
  const softModals = [...document.querySelectorAll(SOFT_MODAL)].filter((m) => visible(m) && !inTop(m) && !m.parentElement?.closest(SOFT_MODAL));
  const behindModal = (e) => (modalOpen && !inTop(e)) || (softModals.length > 0 && !softModals.some((m) => m.contains(e)));
  // .visually-hidden (clip-path: inset(50%), or the older clip: rect(0 0 0 0), or a 1×1 box that
  // clips): kept for screen readers, never seen. Its text overflows a 1px box on purpose, so the
  // overflow, safe-area, contrast and target rules skip it (a skip link is checked once it shows)
  const vhCache = new Map();
  const isVisuallyHidden = (e) => {
    if (vhCache.has(e)) return vhCache.get(e);
    let out = false;
    if (e && e !== root && e.nodeType === 1) {
      const cs = getComputedStyle(e);
      const clip = cs.clip.match(/^rect\((.*)\)$/);
      const b = e.getBoundingClientRect();
      out = /^inset\(\s*50%/.test(cs.clipPath)
        || (!!clip && cs.position === 'absolute' && clip[1].split(/[\s,]+/).every((v) => parseFloat(v) <= 1))
        || (cs.overflowX !== 'visible' && b.width / scale <= 1.5 && b.height / scale <= 1.5)
        || isVisuallyHidden(e.parentElement);
    }
    vhCache.set(e, out);
    return out;
  };

  // median text size, to tell whether text follows the user's font size (compared across runs)
  const textSizes = els.filter((e) => ownText(e).length).map((e) => parseFloat(getComputedStyle(e).fontSize)).sort((a, b) => a - b);
  R.info.medianFont = textSizes.length ? textSizes[Math.floor(textSizes.length / 2)] : 0;

  // ---- grid (default text size only)
  if (full) {
    const props = ['marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
      'rowGap', 'columnGap', 'borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius', 'lineHeight'];
    const bad = new Map();
    const off = (n) => Number.isFinite(n) && Math.abs(n) > 1.05 && Math.abs(n / 4 - Math.round(n / 4)) > 0.02;
    for (const e of els) {
      const cs = getComputedStyle(e);
      if (e instanceof SVGElement) continue; // icon and illustration internals are drawn, not laid out
      // a native checkbox / radio keeps the UA's box and margins; its hit area is its <label> (targets)
      if (e.matches('input[type="checkbox"], input[type="radio"]') && cs.appearance !== 'none') continue;
      for (const p of props) {
        if (p.startsWith('margin') && isTop(e)) continue; // a modal is centred with auto margins
        const v = cs[p];
        if (!v || v === 'normal' || v.endsWith('%')) continue;
        if (p === 'lineHeight' && !ownText(e).length) continue;
        const n = parseFloat(v);
        if (p.endsWith('Radius')) { const b = e.getBoundingClientRect(); if (n >= Math.min(b.width, b.height) / scale / 2 - 0.5 || n >= 999) continue; }
        if ((p === 'rowGap' || p === 'columnGap') && !/(flex|grid)/.test(cs.display)) continue;
        if (off(n)) { const k = `${p} ${+n.toFixed(2)}px`; if (!bad.has(k)) bad.set(k, []); bad.get(k).push(name(e)); }
      }
      if (e.matches('button, input, select, textarea, [role="button"]')) {
        const h = e.getBoundingClientRect().height / scale;
        // hairline borders are exempt: a 48px control with a 1px border is 50px outside
        const inner = h - (parseFloat(cs.borderTopWidth) || 0) - (parseFloat(cs.borderBottomWidth) || 0);
        // controls only (≤ 64px); card-sized tappables take their content's height
        if (h <= 64 && off(h) && off(inner)) { const k = `control height ${+h.toFixed(2)}px`; if (!bad.has(k)) bad.set(k, []); bad.get(k).push(name(e)); }
      }
    }
    for (const [k, list] of bad) R.grid.push(`${k} — ${[...new Set(list)].slice(0, 3).join(', ')}${list.length > 3 ? ` (+${list.length - 3})` : ''}`);
  }

  // ---- safe area (text closer than 16px to the side edges)
  const edge = 16 * scale - 0.5;
  for (const e of els) {
    const t = ownText(e);
    // navigation bar labels are centred in their slot by design
    if (!t.length || inHScroller(e) || isVisuallyHidden(e) || e.closest('nav, [role="navigation"], [role="tablist"], .dsh-statusbar')) continue;
    const range = document.createRange();
    range.selectNodeContents(e);
    const b = range.getBoundingClientRect();
    if (!b.width) continue;
    if (b.left - rr.left < edge || rr.right - b.right < edge) {
      R.safe.push(`${name(e)} "${e.textContent.trim().slice(0, 32)}" ${Math.round((b.left - rr.left) / scale)}px / ${Math.round((rr.right - b.right) / scale)}px from the edges`);
    }
  }

  // ---- touch targets
  const sel = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="tab"], [role="link"], [role="checkbox"], [role="switch"], [role="menuitem"], [tabindex]:not([tabindex="-1"])';
  const targets = [];
  for (const e of root.querySelectorAll(sel)) {
    if (!visible(e) || e.disabled || behindModal(e) || e.closest('[inert]') || isVisuallyHidden(e)) continue;
    if (e.tagName === 'A' && e.parentElement && e.parentElement.textContent.trim().length > e.textContent.trim().length + 2 && getComputedStyle(e).display === 'inline') continue;
    const b = e.getBoundingClientRect();
    let x0 = b.left, x1 = b.right, y0 = b.top, y1 = b.bottom;
    // a checkbox or radio is pressed through its <label> too: the hit area is the union
    // (modern-web-guidance: the label carries the target size, not the box)
    if (e.matches('input[type="checkbox"], input[type="radio"]')) for (const l of e.labels || []) {
      if (!visible(l)) continue;
      const lb = l.getBoundingClientRect();
      x0 = Math.min(x0, lb.left); x1 = Math.max(x1, lb.right); y0 = Math.min(y0, lb.top); y1 = Math.max(y1, lb.bottom);
    }
    // a hit area drawn by an absolute ::before / ::after: its real box (left/top + used width/height,
    // so `inset` fighting `height: 100%` moves it instead of growing it), only if it takes taps, and
    // clipped by the control's own overflow (Vuetify 4's .v-btn has overflow: hidden) and by any
    // clipping ancestor up to the root (a chip row that scrolls sideways clips vertically too)
    const clips = [];
    for (let a = e; a && a !== root.parentElement; a = a.parentElement) {
      const as = getComputedStyle(a);
      if (as.overflowX === 'visible' && as.overflowY === 'visible') continue;
      const r = a.getBoundingClientRect();
      // an ancestor cuts only on an axis where the control is in view inside it: one scrolled out of
      // view (a chip past the row's end, a button below the fold) comes into view by scrolling, uncut
      const inX = b.left >= r.left - 1 && b.right <= r.right + 1, inY = b.top >= r.top - 1 && b.bottom <= r.bottom + 1;
      clips.push({ r, x: as.overflowX !== 'visible' && (a === e || inX), y: as.overflowY !== 'visible' && (a === e || inY),
                   bl: a.clientLeft * scale, bt: a.clientTop * scale });
    }
    for (const pseudo of ['::before', '::after']) {
      const ps = getComputedStyle(e, pseudo);
      if (ps.content === 'none' || ps.position !== 'absolute' || ps.pointerEvents === 'none') continue;
      const n = (p) => { const v = parseFloat(ps[p]); return Number.isFinite(v) ? v : null; };
      const [l, t, w, h] = [n('left'), n('top'), n('width'), n('height')];
      if (l === null || t === null || w === null || h === null) continue;
      let px0 = b.left + (e.clientLeft + l) * scale, py0 = b.top + (e.clientTop + t) * scale;
      let px1 = px0 + w * scale, py1 = py0 + h * scale;
      for (const c of clips) { // clipped at the padding box
        if (c.x) { px0 = Math.max(px0, c.r.left + c.bl); px1 = Math.min(px1, c.r.right - c.bl); }
        if (c.y) { py0 = Math.max(py0, c.r.top + c.bt); py1 = Math.min(py1, c.r.bottom - c.bt); }
      }
      if (px1 <= px0 || py1 <= py0) continue;
      x0 = Math.min(x0, px0); x1 = Math.max(x1, px1); y0 = Math.min(y0, py0); y1 = Math.max(y1, py1);
    }
    const w = (x1 - x0) / scale, h = (y1 - y0) / scale;
    targets.push({ e, x0, x1, y0, y1, b });
    if (Math.min(w, h) < 47.5) R.targets.push(`${name(e)} "${(e.getAttribute('aria-label') || e.textContent).trim().slice(0, 24)}" ${Math.round(w)}×${Math.round(h)}`);
  }
  const overlaps = new Set(), gaps = new Set();
  for (let i = 0; i < targets.length; i++) for (let j = i + 1; j < targets.length; j++) {
    const a = targets[i], b = targets[j];
    if (a.e.contains(b.e) || b.e.contains(a.e)) continue;
    if (scrollerOf(a.e) !== scrollerOf(b.e)) continue; // one scrolls under the other (a bar): scrolling separates them
    const ox = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0), oy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
    if (ox > 1 && oy > 1) { overlaps.add(`${name(a.e)} ↔ ${name(b.e)} hit areas overlap`); continue; }
    // side by side (or stacked) with a gap under 8px, and at least one visually small in that direction
    const va = a.b, vb = b.b;
    const gx = Math.max(va.left, vb.left) - Math.min(va.right, vb.right), gy = Math.max(va.top, vb.top) - Math.min(va.bottom, vb.bottom);
    let gap = null;
    if (gx >= 0 && gy < 0 && Math.min(va.width, vb.width) / scale < 47.5) gap = gx;
    else if (gy >= 0 && gx < 0 && Math.min(va.height, vb.height) / scale < 47.5) gap = gy;
    if (gap !== null && gap / scale < 7.5) gaps.add(`${name(a.e)} ↔ ${name(b.e)} only ${Math.round(gap / scale)}px apart`);
  }
  R.targetsOverlap.push(...overlaps);
  R.targetsGap.push(...gaps);

  // ---- controls stretched past their content: a button the layout made far taller than its label
  //      (a flex basis meant as a width that became a height when the bar turned into a column; a
  //      column-wrap flex container that measured the row before stretching it). Single-line
  //      controls only: equal-height cards in a row are a choice, a 160px "Buka kamera" pill is not.
  for (const e of root.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"], a[href]')) {
    if (!visible(e) || behindModal(e) || e.closest('[inert]') || isVisuallyHidden(e)) continue;
    const cs = getComputedStyle(e);
    if (cs.display === 'inline' || e.querySelector('img, video, canvas, picture')) continue;
    const range = document.createRange();
    range.selectNodeContents(e);
    const c = range.getBoundingClientRect();
    if (!c.height) continue;
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5;
    if (c.height / scale > lh * 2.6) continue; // more than two lines of content: a card, not a button
    const box = (p) => parseFloat(cs[p]) || 0;
    const natural = Math.max(48, c.height / scale + box('paddingTop') + box('paddingBottom') + box('borderTopWidth') + box('borderBottomWidth'), box('minHeight'));
    const h = e.getBoundingClientRect().height / scale;
    if (h > natural * 1.5 && h - natural >= 24) R.stretched.push(`${name(e)} "${(e.getAttribute('aria-label') || e.textContent || e.value || '').trim().replace(/\s+/g, ' ').slice(0, 24)}" is ${Math.round(h)}px tall for ~${Math.round(natural)}px of content: the layout stretches it (a flex basis turned height in a column bar, column-wrap, align stretch)`);
  }

  // ---- form fields under 16px: iOS Safari zooms the page in on focus (default text size only).
  //      Computed sizes are CSS px: the frame's transform / zoom does not change them.
  if (full) {
    const NO_TEXT = /^(hidden|checkbox|radio|range|color|file|button|submit|reset|image)$/i;
    const fields = [...root.querySelectorAll('input, select, textarea, [contenteditable]:not([contenteditable="false"])')]
      .filter((e) => visible(e) && !(e.tagName === 'INPUT' && NO_TEXT.test(e.type)) && !(e.isContentEditable && e.parentElement?.isContentEditable));
    for (const e of fields) {
      const px = parseFloat(getComputedStyle(e).fontSize);
      if (px < 15.95) R.inputZoom.push(`${name(e)}${e.getAttribute('aria-label') || e.placeholder ? ` "${(e.getAttribute('aria-label') || e.placeholder).trim().slice(0, 24)}"` : ''} is ${+px.toFixed(2)}px (iOS zooms in on focus below 16px)`);
    }
  }

  // ---- clickable without semantics: a pointer cursor or an onclick on a div / span / li / img…
  //      is invisible to the keyboard and to screen readers (default text size only)
  if (full) {
    const CTRL = 'a[href], button, input, select, textarea, label, summary, option, [contenteditable], '
      + '[role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="menuitem"], [role="option"]';
    for (const e of els) {
      if (e instanceof SVGElement && e.tagName.toLowerCase() !== 'svg') continue;
      if (e.matches('[role], [tabindex]') || e.closest(CTRL)) continue; // given semantics, or inside a real control
      const pointer = getComputedStyle(e).cursor === 'pointer';
      if (!pointer && !e.hasAttribute('onclick')) continue;
      // cursor inherits: report the outermost element only
      if (!e.hasAttribute('onclick') && e.parentElement && e !== root && getComputedStyle(e.parentElement).cursor === 'pointer') continue;
      R.nonSemanticClick.push(`${name(e)} "${(e.getAttribute('aria-label') || e.textContent).trim().replace(/\s+/g, ' ').slice(0, 24)}" is clickable (${pointer ? 'cursor: pointer' : 'onclick'}) but not a button or link`);
    }
  }

  // ---- type (default text size only)
  if (full) {
    // fluid display / hero type (tokens.md: clamp() with rem bounds and container units) lands between
    // the scale steps on purpose. Found through the CSSOM: the nearest element up the tree with a
    // font-size (or font) declaration decides; fluid when one of its matching declarations uses
    // clamp() or a cq unit, directly or through a custom property. Spacing stays strict (grid).
    const FLUID = /clamp\(|\d(cqi|cqb|cqw|cqh|cqmin|cqmax)\b/;
    const sizeRules = [];
    const collect = (rules, parent = null) => {
      for (const r of rules) {
        if (r.cssRules && !r.style) { collect(r.cssRules, parent); continue; }
        if (!r.style) continue;
        const own = r.selectorText || null;
        const sel = own ? (parent ? (own.includes('&') ? own.replace(/&/g, `:is(${parent})`) : `:is(${parent}) ${own}`) : own) : parent;
        const v = r.style.getPropertyValue('font-size') || r.style.getPropertyValue('font');
        if (sel && v) sizeRules.push({ sel, v });
        if (sel && r.cssRules?.length) collect(r.cssRules, sel);
      }
    };
    for (const sh of document.styleSheets) { try { collect(sh.cssRules); } catch {} }
    const fluidValue = (v, n) => FLUID.test(v) || [...v.matchAll(/var\(\s*(--[\w-]+)/g)].some(([, p]) => FLUID.test(getComputedStyle(n).getPropertyValue(p)));
    const fluidCache = new Map();
    const fluid = (e) => {
      if (fluidCache.has(e)) return fluidCache.get(e);
      let out = false;
      if (e && e.nodeType === 1) {
        const decl = [e.style.getPropertyValue('font-size') || e.style.getPropertyValue('font'),
          ...sizeRules.filter((x) => { try { return e.matches(x.sel); } catch { return false; } }).map((x) => x.v)].filter(Boolean);
        out = decl.length ? decl.some((v) => fluidValue(v, e)) : fluid(e.parentElement); // none: inherited
      }
      fluidCache.set(e, out);
      return out;
    };
    const styles = new Set(), weights = new Set(), sizes = new Map();
    for (const e of els) {
      if (!ownText(e).length || e.closest('.dsh-statusbar')) continue;
      const cs = getComputedStyle(e);
      const fs = +(parseFloat(cs.fontSize) / fontScale).toFixed(2);
      // the budget counts content styles and weights: app bar and navigation bar labels are chrome
      if (!e.closest('header, nav, [role="banner"], [role="navigation"], [role="tablist"]')) { styles.add(`${fs}/${cs.fontWeight}`); weights.add(cs.fontWeight); }
      if (!typeSizes.some((s) => Math.abs(s - fs) < 0.1) && !fluid(e)) { if (!sizes.has(fs)) sizes.set(fs, []); sizes.get(fs).push(name(e)); }
    }
    for (const [fs, list] of sizes) R.type.push(`${fs}px is not in the type scale — ${[...new Set(list)].slice(0, 3).join(', ')}`);
    R.typeCount = { styles: [...styles], weights: [...weights] };
  }

  // ---- buttons side by side share one label style. A <button> and an <a> styled as a button can
  // render different sizes when an element reset (`button { font: inherit }`) outranks the type
  // class (e.g. utility classes in cascade layers), so compare what actually rendered.
  {
    const looksLikeButton = (e) => {
      const cs = getComputedStyle(e), r = e.getBoundingClientRect();
      if (r.width < 1 || r.height < 32 || !ownText(e).length && !e.innerText?.trim()) return false;
      const filled = cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent';
      const outlined = parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== 'none';
      return filled || outlined;
    };
    const label = (e) => { const t = [...e.querySelectorAll('*')].find((c) => ownText(c).length) || e; const cs = getComputedStyle(t); return `${+(parseFloat(cs.fontSize) / fontScale).toFixed(2)}px/${cs.fontWeight}`; };
    const groups = new Map();
    for (const e of root.querySelectorAll('button, a[href], [role="button"]')) {
      if (!looksLikeButton(e) || !e.parentElement) continue;
      if (!groups.has(e.parentElement)) groups.set(e.parentElement, []);
      groups.get(e.parentElement).push(e);
    }
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      const seen = new Map(list.map((e) => [label(e), e]));
      if (seen.size > 1) R.buttonType.push(`buttons in one group render different label styles: ${[...seen].map(([k, e]) => `${name(e)} ${k}`).join(' vs ')}`);
    }
  }

  // ---- what makes a screen look generated (anti-patterns.md 26-36) and list / section spacing
  //      (tokens.md "Spacing between things"). Default text size only, once per state.
  if (full) {
    const live = (e) => !behindModal(e) && !e.closest('[inert]') && !isVisuallyHidden(e);
    const text = (e) => { const t = (e.getAttribute('aria-label') || e.textContent || '').trim().replace(/\s+/g, ' '); return t.length > 24 ? `${t.slice(0, 24)}…` : t; };
    const said = (e) => { const t = text(e); return t ? ` "${t}"` : ''; };
    const rgbaOf = (v) => {
      const m = v && v.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+)(%)?)?\s*\)/);
      return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : m[5] ? m[4] / 100 : +m[4]] : null;
    };
    const splitTop = (v) => { const out = []; let d = 0, cur = ''; for (const ch of v) { if (ch === '(') d++; else if (ch === ')') d--; if (ch === ',' && !d) { out.push(cur); cur = ''; } else cur += ch; } return [...out, cur].map((s) => s.trim()).filter(Boolean); };

    // pulse: a dot, badge or icon that animates forever. Motion answers an action or a state change;
    // only progress (a spinner, a skeleton) may loop, and it says so with a role or aria-busy
    const LOADING = '[role="progressbar"], progress, [aria-busy="true"], .v-progress-circular, .v-progress-linear, .v-skeleton-loader';
    const pulsing = new Set();
    for (const a of document.getAnimations()) {
      const t = a.effect?.target;
      if (!t || !root.contains(t) || pulsing.has(t) || !visible(t) || !live(t) || t.closest(LOADING)) continue;
      if (a.playState !== 'running' || a.effect.getComputedTiming().iterations !== Infinity) continue;
      pulsing.add(t);
      const host = t.closest('[aria-label], p, span, li, button, a, h1, h2, h3, h4') || t;
      R.pulse.push(`${name(t)}${said(host)} animates forever${a.animationName ? ` (${a.animationName})` : ''}: a status shows as a still dot with a text label and moves once, when it changes (anti-patterns.md 27)`);
    }

    for (const e of els) {
      if (e instanceof SVGElement || !live(e)) continue;
      const cs = getComputedStyle(e);

      // glow: a coloured shadow (any blur), or a big halo with no offset. Material elevation is a
      // neutral shadow that falls down (--shadow-float); a 2px focus ring has no blur and passes
      for (const [prop, list] of [['box-shadow', cs.boxShadow], ['text-shadow', cs.textShadow]]) {
        if (!list || list === 'none') continue;
        const hit = splitTop(list).find((layer) => {
          if (/\binset\b/.test(layer)) return false;
          const c = rgbaOf(layer);
          if (!c || c[3] < 0.15) return false;
          const [x = 0, y = 0, blur = 0] = layer.replace(/rgba?\([^)]*\)/, '').match(/-?[\d.]+px/g)?.map(parseFloat) || [];
          if (blur < 4) return false;
          const coloured = Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]) >= 48;
          return coloured || (x === 0 && y === 0 && blur >= 24);
        });
        if (hit) R.glow.push(`${name(e)}${said(e)} ${prop}: ${hit}: glow is decoration; use the neutral elevation token (--shadow-float) on what floats, nothing elsewhere (anti-patterns.md 29)`);
      }

      // side stripe: a thick border on one side only (a "lazy accent" card). Kept for a state the
      // element carries (current, selected, invalid) and for a blockquote's rule
      const side = (s) => (cs[`border${s}Style`] !== 'none' ? parseFloat(cs[`border${s}Width`]) || 0 : 0);
      const [bl, br, bt, bb] = ['Left', 'Right', 'Top', 'Bottom'].map(side);
      if (Math.max(bl, br) >= 3 && Math.min(bl, br) < 2 && bt < 2 && bb < 2 && e.textContent.trim()
        && !e.matches('blockquote, [aria-current]:not([aria-current="false"]), [aria-selected="true"], [aria-invalid="true"], [aria-checked="true"], [aria-pressed="true"]')) {
        R.stripe.push(`${name(e)}${said(e)} has a ${Math.max(bl, br)}px stripe on one side: keep it only for a state you can name in one word (aria-current, aria-selected, aria-invalid), else remove it (anti-patterns.md 30)`);
      }

      // gradient text
      if ((cs.backgroundClip === 'text' || cs.webkitBackgroundClip === 'text') && /gradient\(/.test(cs.backgroundImage)) {
        R.gradientText.push(`${name(e)}${said(e)} is gradient text (background-clip: text): text is one solid ink colour (anti-patterns.md 5)`);
      }

      // eyebrow: a small label right above a heading. M3 has no overline style; the title says it
      if (ownText(e).length && !e.closest('[data-eyebrow], header, nav, label, legend, button, a, [role="tab"], [role="button"]')
        && !e.matches('h1, h2, h3, h4, h5, h6, [role="heading"]') && parseFloat(cs.fontSize) / fontScale <= 14.01 && e.textContent.trim().length <= 40) {
        const next = e.nextElementSibling || (e.parentElement && e.parentElement.childElementCount === 1 ? e.parentElement.nextElementSibling : null);
        if (next && visible(next) && next.matches('h1, h2, h3, [role="heading"]')) {
          const gap = (next.getBoundingClientRect().top - e.getBoundingClientRect().bottom) / scale;
          if (gap >= -1 && gap <= 24) R.eyebrow.push(`${name(e)}${said(e)} is an eyebrow above ${name(next)}${said(next)}: remove it, or keep it only when it says what the title does not (a chapter, a category) and mark it data-eyebrow (anti-patterns.md 26)`);
        }
      }
    }

    // glass: backdrop blur on a card or panel. One bar or sheet over scrolling content may blur
    const GLASS_OK = 'header, nav, footer, dialog, [role="dialog"], [role="toolbar"], [data-pinned], .v-app-bar, .v-toolbar, .v-bottom-navigation';
    const glassy = els.filter((e) => live(e) && !(e instanceof SVGElement) && (getComputedStyle(e).backdropFilter || 'none') !== 'none');
    const barGlass = glassy.filter((e) => e.matches(GLASS_OK));
    for (const e of glassy) {
      if (e.matches(GLASS_OK) && e === barGlass[0]) continue;
      R.glass.push(`${name(e)}${said(e)} blurs what is behind it (backdrop-filter)${e.matches(GLASS_OK) ? ': one blurred bar per screen' : ''}: use a solid surface; only one bar or sheet over scrolling content may blur (anti-patterns.md 32)`);
    }

    // emoji standing in for icons: on a control, a heading, a label, or leading a line as a bullet.
    // User content that may hold emoji (chat, reviews, reactions) opts out with data-emoji
    const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}️/u;
    const EMOJI_HOST = 'button, a[href], [role="button"], [role="tab"], [role="menuitem"], [role="link"], h1, h2, h3, h4, h5, h6, [role="heading"], nav, label, legend, summary, th';
    const emojiSeen = new Set();
    for (const e of els) {
      const own = ownText(e).map((n) => n.textContent).join(' ').trim();
      if (!own || !EMOJI.test(own) || e.closest('[data-emoji]') || !live(e)) continue;
      const host = e.closest(EMOJI_HOST);
      const leading = EMOJI.test([...own][0] + ([...own][1] || ''));
      if (!host && !leading) continue;
      const at = host && root.contains(host) ? host : e;
      if (emojiSeen.has(at)) continue;
      emojiSeen.add(at);
      R.emoji.push(`${name(at)}${said(at)} uses emoji as an icon: one SVG icon family instead (anti-patterns.md 33); data-emoji marks user content that may hold them`);
    }

    // list rhythm: repeated items in a list. Cards 8px apart (M3 cards: 8dp max), rows touching
    // (0, the row's own padding and an optional hairline separate them), one gap per list, and never
    // gaps and dividers together
    const LIST = 'ul, ol, [role="list"], [role="listbox"], [role="feed"], [role="grid"]';
    const ITEM = 'li, article, [role="listitem"], [role="option"], [role="row"]';
    const SEP = 'hr, [role="separator"]';
    const sig = (c) => `${c.tagName}.${[...c.classList].sort().join('.')}`;
    const bgCache = new Map();
    const effBg = (n) => {
      if (!n || n === document.documentElement) return 'canvas';
      if (bgCache.has(n)) return bgCache.get(n);
      const c = rgbaOf(getComputedStyle(n).backgroundColor);
      const out = c && c[3] > 0 ? c.join() : effBg(n.parentElement);
      bgCache.set(n, out);
      return out;
    };
    const isCard = (c) => {
      const cs = getComputedStyle(c);
      const bg = rgbaOf(cs.backgroundColor);
      const ownBg = !!bg && bg[3] > 0 && bg.join() !== effBg(c.parentElement);
      const boxed = ['Top', 'Right', 'Bottom', 'Left'].every((s) => cs[`border${s}Style`] !== 'none' && parseFloat(cs[`border${s}Width`]) >= 1);
      return ownBg || boxed || cs.boxShadow !== 'none';
    };
    const divided = (c) => {
      const cs = getComputedStyle(c);
      const w = (s) => (cs[`border${s}Style`] !== 'none' ? parseFloat(cs[`border${s}Width`]) || 0 : 0);
      return (w('Top') >= 1 || w('Bottom') >= 1) && w('Left') < 1 && w('Right') < 1;
    };
    const itemGap = new Map(); // list element → its gap, for the section ratio below
    for (const p of [root, ...els]) {
      if (!live(p) || p instanceof SVGElement) continue;
      const kids = [...p.children].filter(visible);
      const items = kids.filter((k) => !k.matches(SEP));
      if (items.length < 3 || !(p.matches(LIST) || items.every((k) => k.matches(ITEM)))) continue;
      const counts = new Map();
      for (const k of items) counts.set(sig(k), (counts.get(sig(k)) || 0) + 1);
      const [top, n] = [...counts].sort((a, b) => b[1] - a[1])[0];
      if (n < 3) continue;
      const alike = items.filter((k) => sig(k) === top);
      const gaps = [];
      for (let i = 1; i < alike.length; i++) {
        const a = alike[i - 1].getBoundingClientRect(), b = alike[i].getBoundingClientRect();
        if (b.top >= a.bottom - 0.5) gaps.push((b.top - a.bottom) / scale);
        else if (b.left >= a.right - 0.5) gaps.push((b.left - a.right) / scale);
      }
      if (!gaps.length) continue;
      const round = [...new Set(gaps.map((g) => Math.round(g)))].sort((a, b) => a - b);
      const gap = round[round.length - 1];
      itemGap.set(p, gap);
      const cards = alike.filter(isCard).length * 2 >= alike.length;
      const lines = kids.some((k) => k.matches(SEP)) || alike.filter(divided).length * 2 >= alike.length;
      const what = `${name(p)} (${alike.length} ${cards ? 'cards' : 'rows'})`;
      if (round[round.length - 1] - round[0] > 1) R.rhythm.push(`${what}: uneven gaps ${round.join(', ')}px: one gap per list`);
      if (cards && gap > 0.5 && lines) R.rhythm.push(`${what}: gaps and dividers together: cards are separated by the 8px gap alone`);
      else if (cards && round.some((g) => Math.abs(g - 8) > 0.5)) R.rhythm.push(`${what} ${round.join(', ')}px apart: cards sit 8px apart (M3 cards: 8dp)`);
      else if (!cards && gap > 0.5 && lines) R.rhythm.push(`${what}: gaps and dividers together: rows touch, a hairline divider (or nothing) separates them`);
      else if (!cards && gap > 0.5) R.rhythm.push(`${what} ${round.join(', ')}px apart: rows touch (0); their padding and an optional hairline divider separate them, or make them cards 8px apart`);
    }

    // sections: the space between two sections reads as a break only when it is clearly larger
    // than the space inside them: 32 (24 on a dense screen), and at least 3× their item gap
    const contentBox = (e) => { const g = document.createRange(); g.selectNodeContents(e); return g.getBoundingClientRect(); };
    for (const p of [root, ...els]) {
      if (!live(p) || p instanceof SVGElement) continue;
      const secs = [...p.children].filter((k) => visible(k) && k.matches('section, [role="region"]'));
      for (let i = 1; i < secs.length; i++) {
        const a = contentBox(secs[i - 1]), b = contentBox(secs[i]);
        if (!a.height || !b.height || b.top < a.bottom - 0.5) continue; // side by side, or overlapping
        const gap = (b.top - a.bottom) / scale;
        const inner = Math.max(0, ...[...itemGap].filter(([l]) => secs[i - 1].contains(l) || secs[i].contains(l)).map(([, g]) => g));
        const need = Math.max(24, inner * 3);
        if (gap < need - 0.5) R.sections.push(`${name(secs[i - 1])} → ${name(secs[i])} only ${Math.round(gap)}px apart: sections 32px apart (24 when dense)${inner ? `, at least 3× the ${inner}px between their items` : ''}`);
      }
    }
  }

  // ---- overflow and clipping
  const se = document.scrollingElement;
  if (se.scrollWidth > se.clientWidth + 1) R.overflow.push(`page scrolls sideways (${se.scrollWidth} > ${se.clientWidth})`);
  for (const e of els) {
    if (inHScroller(e) || (e instanceof SVGElement && e.tagName.toLowerCase() !== 'svg') || clippedByAncestor(e) || inTop(e) || isVisuallyHidden(e)) continue;
    const b = e.getBoundingClientRect();
    if (getComputedStyle(e).position !== 'fixed' && (b.right > rr.right + 1 || b.left < rr.left - 1) && b.width < rr.width * 3) {
      R.overflow.push(`${name(e)} sticks out of the app (${Math.round((b.left - rr.left) / scale)}…${Math.round((b.right - rr.left) / scale)})`);
    }
    if (ownText(e).length) {
      const cs = getComputedStyle(e);
      // scrollWidth/Height also grow for an absolute pseudo-element (a hit area sticking out of an
      // overflow: hidden button): count it as clipping only when the text itself passes the padding box
      const tr = (() => { const g = document.createRange(); g.selectNodeContents(e); return g.getBoundingClientRect(); })();
      const px0 = b.left + e.clientLeft * scale, py0 = b.top + e.clientTop * scale, tol = scale;
      const wide = e.scrollWidth > e.clientWidth + 1 && (tr.left < px0 - tol || tr.right > px0 + e.clientWidth * scale + tol);
      const tall = e.scrollHeight > e.clientHeight + 1 && (tr.top < py0 - tol || tr.bottom > py0 + e.clientHeight * scale + tol);
      if (/(hidden|clip)/.test(cs.overflowX + cs.overflowY) && (wide || tall)) {
        // one line cut short with an ellipsis is a deliberate pattern (a shrunk tab label): it shows it
        // is cut, but the full text must still be reachable (a detail screen, a title, an aria-label)
        if (cs.textOverflow === 'ellipsis' && !tall) R.truncated.push(`${name(e)} "${e.textContent.trim().replace(/\s+/g, ' ').slice(0, 24)}" truncated with ellipsis: check the full text is reachable`);
        else R.overflow.push(`${name(e)} clips its text`);
      }
    }
  }

  // ---- scrollbars: a phone app never shows one, in the desktop frame either. Every scroller hides its
  //      bar (scrollbar-width: none); touch, wheel and keyboard still scroll it. Counted only where it
  //      really scrolls (overflow: scroll always draws a bar), and by the bar's gutter as well, which a
  //      mouse-mode (frame) run lays out and a touch run overlays
  for (const e of [root, ...els]) {
    if (isVisuallyHidden(e)) continue;
    const cs = getComputedStyle(e);
    const sx = cs.overflowX === 'scroll' || (cs.overflowX === 'auto' && e.scrollWidth > e.clientWidth + 1);
    const sy = cs.overflowY === 'scroll' || (cs.overflowY === 'auto' && e.scrollHeight > e.clientHeight + 1);
    if (!sx && !sy) continue;
    const bx = (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.borderRightWidth) || 0);
    const by = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
    const gutter = e.offsetWidth - e.clientWidth - bx >= 1 || e.offsetHeight - e.clientHeight - by >= 1;
    if (cs.scrollbarWidth !== 'none' || gutter) R.scrollbars.push(`${name(e)} shows a ${sy ? 'vertical' : 'horizontal'} scrollbar: set scrollbar-width: none (it still scrolls)`);
  }

  // ---- text selection: a press-and-hold or a drag must never start a text selection on a control or
  //      a gesture region. user-select is not inherited in every engine's computed style: walk up
  const noSelect = (e) => {
    for (let n = e; n && n.nodeType === 1; n = n.parentElement) {
      const cs = getComputedStyle(n);
      const u = cs.userSelect || cs.webkitUserSelect;
      if (u === 'none') return true;
      if (u && u !== 'auto') return false;
    }
    return false;
  };
  const editable = (e) => e.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])') || e.isContentEditable;
  for (const e of els) {
    if (editable(e) || isVisuallyHidden(e)) continue;
    // a gesture region: it owns the drag (touch-action: none) or opts out of the shell's mouse-drag
    const cs = getComputedStyle(e);
    if ((cs.touchAction === 'none' || e.hasAttribute('data-shell-nodrag')) && !noSelect(e)) {
      R.selectGesture.push(`${name(e)} is a drag region (${cs.touchAction === 'none' ? 'touch-action: none' : 'data-shell-nodrag'}) but selects text on hold: add user-select: none (+ -webkit-user-select, -webkit-touch-callout: none)`);
    }
  }
  const CHROME_SEL = 'button, [role="button"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="switch"], [role="checkbox"], [role="radio"], summary, nav a, [role="navigation"] a, [role="tablist"] a, label:has(> input:is([type="checkbox"], [type="radio"]))';
  const chromeSeen = new Set();
  for (const e of els) {
    if (!e.matches(CHROME_SEL) || editable(e) || isVisuallyHidden(e) || !e.textContent.trim()) continue;
    // report the outermost control only (a button inside a [role=option] row is the same press)
    if (e.parentElement?.closest(CHROME_SEL) && root.contains(e.parentElement.closest(CHROME_SEL))) continue;
    if (noSelect(e)) continue;
    const label = e.textContent.trim().replace(/\s+/g, ' ');
    const m = `${name(e)} "${label.length > 24 ? `${label.slice(0, 24)}…` : label}" text is selectable: a long-press selects it instead of pressing (user-select: none on controls)`;
    if (!chromeSeen.has(m)) { chromeSeen.add(m); R.selectChrome.push(m); }
  }
  // any other text: not selectable by default. Fields and [data-selectable] content (opted in through
  // DESIGN.md's Text selection row) are exempt. Outermost element only, at most 10 lines
  const textHits = [];
  for (const e of els) {
    if (e.matches(CHROME_SEL) || e.closest(CHROME_SEL) || e.closest('[data-selectable]') || editable(e) || e.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) continue;
    if (isVisuallyHidden(e) || !ownText(e).length || noSelect(e)) continue;
    if (textHits.some((h) => h.contains(e))) continue;
    textHits.push(e);
  }
  for (const e of textHits.slice(0, 10)) {
    const t = e.textContent.trim().replace(/\s+/g, ' ');
    R.selectText.push(`${name(e)} "${t.length > 24 ? `${t.slice(0, 24)}…` : t}" text is selectable: user-select: none on the app root; mark content the user asked to be copyable data-selectable`);
  }
  if (textHits.length > 10) R.selectText.push(`…and ${textHits.length - 10} more selectable text elements`);

  // ---- text that can never be seen: under a bar or the status bar at the scroll position where it
  //      should be reachable (checked at the top and at the bottom of every vertical scroller)
  // resolved through a real property: the custom property may hold env(), max() or calc()
  const insetTop = (() => {
    const p = document.createElement('div');
    p.style.cssText = 'position:absolute;visibility:hidden;padding-top:var(--app-inset-top, 0px)';
    root.append(p);
    const v = parseFloat(getComputedStyle(p).paddingTop) || 0;
    p.remove();
    return v;
  })();
  const coveredSeen = new Set();
  const OVERLAY = /fixed|sticky|absolute/;
  const checkCovered = () => {
    for (const e of els) {
      if (!ownText(e).length || e.closest('.dsh-statusbar') || isVisuallyHidden(e) || behindModal(e)) continue;
      const range = document.createRange();
      range.selectNodeContents(e);
      const b = range.getBoundingClientRect();
      if (!b.width || b.bottom < rr.top || b.top > rr.bottom || b.left > rr.right || b.right < rr.left) continue;
      const fixedSelf = /fixed|sticky/.test(getComputedStyle(e).position) || e.closest('header, nav');
      const sc = scrollerOf(e);
      const canUp = sc && sc.scrollTop > 1;
      const canDown = sc && sc.scrollTop + sc.clientHeight < sc.scrollHeight - 1;
      const label = `${name(e)} "${e.textContent.trim().slice(0, 28)}"`;
      if (insetTop && !fixedSelf && b.top < rr.top + insetTop * scale - 0.5 && !canUp) {
        coveredSeen.add(`${label} sits under the status bar`); continue;
      }
      const x = Math.min(Math.max(b.left + b.width / 2, rr.left + 1), rr.right - 1);
      const y = Math.min(Math.max(b.top + Math.min(b.height / 2, 8 * scale), rr.top + 1), rr.bottom - 1);
      const hit = document.elementFromPoint(x, y);
      // an open modal or popover covers the page on purpose
      if (!hit || hit === e || e.contains(hit) || hit.contains(e) || (inTop(hit) && !inTop(e))) continue;
      let cover = hit;
      while (cover.parentElement && cover.parentElement !== root && !OVERLAY.test(getComputedStyle(cover).position)) cover = cover.parentElement;
      // a cover is an overlay that stays put while the text's scroller moves (a bar, a tab bar)
      if (!OVERLAY.test(getComputedStyle(cover).position) || cover.contains(e) || (sc && sc.contains(cover))) continue;
      const cb = cover.getBoundingClientRect();
      // a bar anchored to the bottom edge hides what scrolling down reveals, and the reverse at the top
      const coverIsBelow = Math.abs(cb.bottom - rr.bottom) < Math.abs(cb.top - rr.top);
      if ((coverIsBelow && canDown) || (!coverIsBelow && canUp)) continue; // scroll reveals it
      coveredSeen.add(`${label} is hidden under ${name(cover)}`);
    }
  };
  const saved = scrollers.map((s) => s.scrollTop);
  scrollers.forEach((s) => { s.scrollTop = 0; });
  checkCovered();
  scrollers.forEach((s) => { s.scrollTop = s.scrollHeight; });
  checkCovered();
  scrollers.forEach((s, i) => { s.scrollTop = saved[i]; });
  R.covered.push(...coveredSeen);

  // ---- pinned bars (app bar, navigation, a bottom action bar, a chat composer) stay on screen at
  //      both ends of the main scroller. A bar that scrolls away with the content, or only shows once
  //      scrolled to the end, is not pinned. Card headers (inside article / section / li) and bars
  //      narrower than 90% of the app are content, not chrome; data-pinned="false" opts one out
  {
    const main = scrollers.filter((x) => !behindModal(x) && x.scrollHeight - x.clientHeight > 40)
      .sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
    if (main) {
      const BAR = 'header, nav, footer, [role="navigation"], [role="toolbar"], [data-pinned], form:has(textarea), .v-app-bar, .v-bottom-navigation';
      const bars = [root, ...els].filter((e) => e !== root && e.matches(BAR) && e.getAttribute('data-pinned') !== 'false'
        && (e.hasAttribute('data-pinned') || (!e.closest('article, section, li, [role="listitem"], dialog, [role="dialog"]')
          && e.getBoundingClientRect().width >= rr.width * 0.9))
        && !e.parentElement?.closest(BAR) && !behindModal(e) && !inTop(e));
      if (bars.length) {
        const sb = main.style.scrollBehavior, start = main.scrollTop;
        main.style.scrollBehavior = 'auto';
        const measure = () => new Map(bars.map((e) => [e, e.getBoundingClientRect()]));
        main.scrollTop = 0; const atTop = measure();
        main.scrollTop = main.scrollHeight; const atEnd = measure();
        main.scrollTop = start; main.style.scrollBehavior = sb;
        const onScreen = (b) => b.height > 0 && b.top >= rr.top - 1 && b.bottom <= rr.bottom + 1;
        const atEdge = (b) => b.top <= rr.top + rr.height * 0.25 || b.bottom >= rr.bottom - rr.height * 0.25;
        for (const e of bars) {
          const t = atTop.get(e), b = atEnd.get(e);
          if (t.height > rr.height * 0.4) continue;
          if (onScreen(t) && atEdge(t) && !onScreen(b)) R.pinned.push(`${name(e)} scrolls off screen when ${name(main)} scrolls to the end: pin it (keep it outside the scroller, or position: sticky)`);
          else if (onScreen(b) && atEdge(b) && !onScreen(t)) R.pinned.push(`${name(e)} is only on screen once ${name(main)} is scrolled to the end: pin it (keep it outside the scroller, or position: sticky)`);
        }
      }
    }
  }

  // ---- an open sheet / dialog that is not in the top layer: the page behind must be inert (a
  //      screen reader and the keyboard still reach it otherwise), and one dialog role per sheet
  if (softModals.length) {
    const FOC = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"]), [contenteditable]:not([contenteditable="false"])';
    const behind = [...root.querySelectorAll(FOC)].filter((e) => visible(e) && !softModals.some((m) => m.contains(e))
      && !e.closest('[inert], [aria-hidden="true"]') && !e.closest('.v-overlay__scrim'));
    if (behind.length) {
      const eg = behind.slice(0, 3).map((e) => name(e)).join(', ');
      R.modalInert.push(`${behind.length} focusable elements behind the open ${name(softModals[0])} are not inert (${eg}${behind.length > 3 ? ', …' : ''}): make the page behind inert while it is open`);
    }
  }
  for (const d of document.querySelectorAll('dialog, [role="dialog"], [role="alertdialog"]')) {
    const outer = d.parentElement?.closest('dialog, [role="dialog"], [role="alertdialog"]');
    if (outer && visible(d)) R.modalInert.push(`${name(d)} is a dialog inside the dialog ${name(outer)}: one dialog role per sheet (let the library's dialog own it, or pass the label through)`);
  }

  // ---- fixed UI must stay inside the phone
  for (const e of els) {
    if (getComputedStyle(e).position !== 'fixed' || inTop(e)) continue; // top layer: checked below
    const b = e.getBoundingClientRect();
    if (b.left < rr.left - 1 || b.right > rr.right + 1 || b.top < rr.top - 1 || b.bottom > rr.bottom + 1) R.fixed.push(`${name(e)} is fixed to the window, not the app root`);
  }
  // the top layer ignores the shell's containing block; in frame mode it must still sit on the phone
  const screenEl = html.dataset.shell === 'frame' && document.querySelector('.dsh-screen');
  if (screenEl) {
    const s = screenEl.getBoundingClientRect();
    let tops = [];
    tops = [...document.querySelectorAll('dialog, [popover]')].filter(isTop);
    for (const e of tops) {
      if (!visible(e)) continue;
      const b = e.getBoundingClientRect();
      if (b.left < s.left - 1 || b.right > s.right + 1 || b.top < s.top - 1 || b.bottom > s.bottom + 1) R.fixed.push(`${name(e)} (top layer) escapes the phone`);
    }
  }

  // ---- stylesheets: viewport units, width media queries, hover, colour tiers (once)
  if (full) {
    // a number (or a calc paren) right before the unit, so container units (cqi, cqb, cqw…) never match
    const VU = /(?:\d|\))\s*(dvh|svh|lvh|vh|dvw|svw|lvw|vw|dvi|svi|lvi|vi|dvb|svb|lvb|vb|vmin|vmax)\b/;
    const HEX = /#[0-9a-f]{3,8}\b|\b(rgb|rgba|hsl|hsla|oklch|oklab|lab|lch)\(/i;
    // split on top-level commas only: `:root:has(a, b)` is one selector
    const splitSel = (s) => { const out = []; let d = 0, cur = ''; for (const ch of s) { if (ch === '(' || ch === '[') d++; else if (ch === ')' || ch === ']') d--; if (ch === ',' && !d) { out.push(cur); cur = ''; } else cur += ch; } return [...out, cur]; };
    // index just past the parenthesis that closes the one at i
    const closeAt = (s, i) => { for (let d = 0; i < s.length; i++) { if (s[i] === '(') d++; else if (s[i] === ')' && !--d) return i + 1; } return -1; };
    // the document root, however it is spelt: :root, html, :where(:root), :is(html), followed only by
    // conditions on the root itself: [data-theme="dark"], :not(…), :has(> head > meta…), :where(…), :is(…)
    const isRootSel = (sel) => {
      let s = sel.trim();
      const head = s.match(/^(:root|html)(?![\w-])/) || s.match(/^:(where|is)\(\s*(:root|html)\s*\)/);
      if (!head) return false;
      s = s.slice(head[0].length);
      while (s) {
        if (s[0] === '[') { const j = s.indexOf(']'); if (j < 0) return false; s = s.slice(j + 1); continue; }
        const m = s.match(/^:(not|has|is|where)\(/);
        if (!m) return false;
        const j = closeAt(s, m[0].length - 1);
        if (j < 0) return false;
        s = s.slice(j);
      }
      return true;
    };
    // drop var() references whole, fallbacks too, nested ones included: var(--a, var(--b, #fff))
    const stripVars = (v) => { let out = '', i = 0; for (;;) { const k = v.indexOf('var(', i); if (k < 0) return out + v.slice(i); out += v.slice(i, k); const j = closeAt(v, k + 3); if (j < 0) return out; i = j; } };
    const SEMANTIC = /^--(bg|on|icon|outline|accent|shadow|p|brand)-/;
    // tokensOnly: the token file may hold literals, viewport-free values etc.; only the tiers apply
    // parent: the enclosing style rule's selector, for CSS nesting (&:hover, nested @media)
    const walk = (rules, src, tokensOnly, parent = null) => {
      for (const r of rules) {
        if (r.cssRules && r.conditionText !== undefined && r.constructor.name === 'CSSMediaRule') {
          // (min-width: 600px), (width >= 600px), and range syntax with the feature last: (600px < width)
          const c = r.conditionText;
          if (!tokensOnly && (/(min-|max-)?(width|height)\s*[:<>=]/.test(c) || /[<>=]\s*(width|height)\b/.test(c) || /\b(min|max)-(width|height)\b/.test(c))) R.vunits.push(`@media ${r.conditionText} in ${src}`);
          walk(r.cssRules, src, tokensOnly, parent); continue;
        }
        if (r.cssRules && !r.style) { walk(r.cssRules, src, tokensOnly, parent); continue; }
        if (!r.style) continue;
        const own = r.selectorText || null; // null: nested declarations of the parent
        const sel = own ? (parent ? (own.includes('&') ? own.replace(/&/g, parent) : `${parent} ${own}`) : own) : parent;
        if (!sel) continue;
        const text = r.style.cssText;
        const rootRule = splitSel(sel).every(isRootSel);
        if (rootRule) {
          for (let i = 0; i < r.style.length; i++) {
            const p = r.style[i];
            if (!p.startsWith('--') || SEMANTIC.test(p)) continue;
            const ref = r.style.getPropertyValue(p).match(/var\(\s*(--(?:p|brand)-[\w-]*)/);
            if (ref) R.tiers.push(`${p} skips the semantic tier (uses ${ref[1]})`);
          }
        } else if (/var\(--(p|brand)-/.test(text)) R.tiers.push(`${sel} uses a primitive/brand token in ${src}`);
        if (!tokensOnly) {
          if (VU.test(text)) R.vunits.push(`${sel} { ${text.match(new RegExp(`[\\w-]+:[^;]*${VU.source}[^;]*`))?.[0] || 'viewport unit'} } in ${src}`);
          // :not(:hover) styles the resting state, not a hover
          if (own && /:hover\b/.test(own.replace(/:not\((?:[^()]|\([^()]*\))*\)/g, ''))) R.hover.push(`${sel} in ${src}`);
          if (!rootRule) for (let i = 0; i < r.style.length; i++) {
            const p = r.style[i];
            if (!/(color|background|border|outline|fill|stroke|shadow)/.test(p)) continue;
            const v = r.style.getPropertyValue(p);
            if (HEX.test(stripVars(v)) && !/^(transparent|currentcolor|inherit)$/i.test(v.trim())) R.rawColour.push({ at: `${sel} { ${p} } in ${src}`, value: v.trim() });
          }
        }
        if (r.cssRules?.length) walk(r.cssRules, src, tokensOnly, sel);
      }
    };
    // a token sheet by shape, whatever its name (or an inline <style>): every rule sets only custom
    // properties (and color-scheme) on the root, at any depth of @media / @supports / @layer
    const tokenShaped = (rules) => {
      let n = 0;
      const ok = (list) => [...list].every((r) => {
        if (r.style && r.selectorText) {
          n++;
          return !r.cssRules?.length && splitSel(r.selectorText).every(isRootSel)
            && [...r.style].every((p) => p.startsWith('--') || p === 'color-scheme');
        }
        if (r.style) return false; // nested declarations
        if (r.cssRules) return ok(r.cssRules);
        return !/^CSS(Import|FontFace)Rule$/.test(r.constructor.name); // @property, @charset
      });
      return ok(rules) && n > 0;
    };
    const ignore = new RegExp(ignoreCss);
    for (const sh of document.styleSheets) {
      const ids = [sh.href, sh.ownerNode?.dataset?.viteDevId, sh.ownerNode?.getAttribute?.('data-vite-dev-id'), sh.ownerNode?.id].filter(Boolean);
      if (ids.some((x) => /device-shell/.test(x) || ignore.test(x))) continue;
      let rules;
      try { rules = sh.cssRules; } catch { continue; } // cross-origin (fonts)
      const tokens = ids.some((x) => /tokens\.css/.test(x)) || tokenShaped(rules);
      const id = ids[0];
      const src = id ? id.split(/[\\/]/).pop().replace(/\?.*$/, '') : '<style>';
      walk(rules, src, tokens);
    }
    for (const e of [root, ...els]) {
      const st = e.getAttribute('style');
      if (st && VU.test(st)) R.vunits.push(`${name(e)} style="${st.slice(0, 40)}"`);
    }
  }

  // ---- text contrast (WCAG AA) against the effective background colour
  if (full || contrast) {
    const cv = document.createElement('canvas'); cv.width = cv.height = 1;
    const cx = cv.getContext('2d', { willReadFrequently: true });
    const cache = new Map();
    const rgba = (v) => {
      if (cache.has(v)) return cache.get(v);
      let out;
      const m = v.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+)(%)?)?\s*\)$/i);
      if (m) out = [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : m[5] ? m[4] / 100 : +m[4]];
      else if (v === 'transparent') out = [0, 0, 0, 0];
      else { // color(srgb …), oklch(…), lab(…): let the canvas convert it to sRGB
        cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = v; cx.fillRect(0, 0, 1, 1);
        const d = cx.getImageData(0, 0, 1, 1).data; out = [d[0], d[1], d[2], d[3] / 255];
      }
      cache.set(v, out); return out;
    };
    const over = (top, bot) => { const a = top[3]; return [0, 1, 2].map((i) => top[i] * a + bot[i] * (1 - a)).concat(1); };
    const lum = (c) => { const f = (x) => { x /= 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    // the canvas follows the root's used scheme: color-scheme: dark (a data-theme) or light dark + a dark OS
    const scheme = getComputedStyle(html).colorScheme;
    const darkRoot = /dark/.test(scheme) && (!/light/.test(scheme) || matchMedia('(prefers-color-scheme: dark)').matches);
    const canvasBg = darkRoot ? [18, 18, 18, 1] : [255, 255, 255, 1];
    // opacity multiplies down the tree: faded text is fainter than its colour says
    const opacityOf = (e) => { let o = 1; for (let n = e; n; n = n.parentElement) o *= parseFloat(getComputedStyle(n).opacity); return o; };
    // null when an image or gradient sits behind the text (can't tell)
    const bgOf = (e) => {
      const layers = [];
      for (let n = e; n; n = n.parentElement) {
        const cs = getComputedStyle(n);
        if (cs.backgroundImage && cs.backgroundImage !== 'none') return null;
        const c = rgba(cs.backgroundColor);
        if (c[3] > 0) { layers.push(c); if (c[3] >= 1) break; }
      }
      let bg = canvasBg;
      for (let i = layers.length - 1; i >= 0; i--) bg = over(layers[i], bg);
      return bg;
    };
    const seen = new Set();
    for (const e of els) {
      const t = ownText(e);
      if (!t.length || behindModal(e) || isVisuallyHidden(e) || e.closest('.dsh-statusbar, [aria-hidden="true"], :disabled, [aria-disabled="true"]')) continue;
      const range = document.createRange(); range.selectNodeContents(e);
      const rb = range.getBoundingClientRect();
      if (rb.width <= 1 || rb.height <= 1) continue; // visually hidden
      const cs = getComputedStyle(e);
      const bg = bgOf(e);
      if (!bg) continue;
      const c = rgba(cs.color);
      const fg = over([c[0], c[1], c[2], c[3] * opacityOf(e)], bg);
      const L1 = lum(fg), L2 = lum(bg);
      const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
      const px = parseFloat(cs.fontSize), wt = parseInt(cs.fontWeight, 10) || 400;
      const need = px >= 24 || (px >= 18.66 && wt >= 700) ? 3 : 4.5;
      if (ratio < need) {
        const txt = t.map((n) => n.textContent).join(' ').trim().replace(/\s+/g, ' ');
        seen.add(`${name(e)} "${txt.length > 24 ? `${txt.slice(0, 24)}…` : txt}" ${ratio.toFixed(2)}:1 (needs ${need})`);
      }
    }
    R.contrast.push(...seen);
  }

  // ---- shell
  const shellEl = document.querySelector('[data-device-shell]');
  R.info.hasShell = !!shellEl;
  if (!shellEl) {
    // no kit: still catch the classic frame bugs on desktop sizes
    R.noShell.push('no [data-device-shell]: install assets/shell (device-shell.md) for frame and native modes');
    if (innerWidth > 480 && (rr.top < -0.5 || rr.bottom > innerHeight + 0.5 || rr.left < -0.5 || rr.right > innerWidth + 0.5)) {
      R.shell.push(`app root ${Math.round(rr.width)}×${Math.round(rr.height)} is cut off by the ${innerWidth}×${innerHeight} window`);
    }
  }
  if (shellEl && html.dataset.shell === 'frame') {
    const d = shellEl.getBoundingClientRect();
    const W = +shellEl.dataset.width || 412, H = +shellEl.dataset.height || 915;
    const ratio = rr.width / rr.height, want = W / H;
    if (Math.abs(ratio / want - 1) > 0.01) R.shell.push(`screen ratio ${ratio.toFixed(3)} ≠ ${want.toFixed(3)}: the phone is squashed`);
    if (d.top < -0.5 || d.left < -0.5 || d.bottom > innerHeight + 0.5 || d.right > innerWidth + 0.5) R.shell.push('the phone is cut off by the window');
    const sb = shellEl.querySelector('.dsh-statusbar');
    if (!sb || !sb.getClientRects().length) R.shell.push('no status bar in frame mode');
  }
  if (shellEl && html.dataset.shell === 'native') {
    // wide native screens (a tablet in hand): the shell keeps the app a centred 30rem column
    const wantW = innerWidth > 600 ? Math.min(innerWidth, 30 * parseFloat(getComputedStyle(html).fontSize)) : innerWidth;
    if (Math.abs(rr.width - wantW) > 1 || Math.abs(rr.height - innerHeight) > 1) R.shell.push(`native app root is ${Math.round(rr.width)}×${Math.round(rr.height)}, expected ${Math.round(wantW)}×${innerHeight} on a ${innerWidth}×${innerHeight} screen`);
    const sb = shellEl.querySelector('.dsh-statusbar');
    if (sb && sb.getClientRects().length) R.shell.push('the fake status bar shows on a real phone');
  }
  return R;
}

// ---------------------------------------------------------------- run

const RULES = [
  ['noShell', 'WARN', 'device shell installed'],
  ['shell', 'FAIL', 'device shell'],
  ['overflow', 'FAIL', 'overflow / clipping'],
  ['truncated', 'WARN', 'truncated text (ellipsis)'],
  ['scrollbars', 'FAIL', 'no visible scrollbars'],
  ['pinned', 'FAIL', 'pinned bars stay on screen when the screen scrolls'],
  ['modalInert', 'WARN', 'an open sheet makes the page behind inert'],
  ['selectGesture', 'FAIL', 'gesture regions do not select text'],
  ['selectChrome', 'WARN', 'controls are not text-selectable'],
  ['selectText', 'WARN', 'text is not selectable by default'],
  ['fixed', 'FAIL', 'fixed UI inside the phone'],
  ['covered', 'FAIL', 'no text under bars or the status bar'],
  ['safe', 'FAIL', 'safe area 16px'],
  ['targets', 'FAIL', 'touch targets ≥ 48'],
  ['stretched', 'FAIL', 'controls are as tall as their content (no stretched buttons)'],
  ['targetsOverlap', 'WARN', 'touch targets apart'],
  ['targetsGap', 'WARN', 'small touch targets 8px apart'],
  ['inputZoom', 'FAIL', 'form fields ≥ 16px (no iOS zoom on focus)'],
  ['nonSemanticClick', 'WARN', 'clickable elements are buttons or links'],
  ['focus', 'WARN', 'keyboard focus is visible'],
  ['selectMotion', 'FAIL', 'a selection change animates (segmented, tabs, filter chips, radio cards)'],
  ['contrast', 'FAIL', 'text contrast (WCAG AA)'],
  ['grid', 'FAIL', '4px grid'],
  ['type', 'FAIL', 'type scale'],
  ['buttonType', 'FAIL', 'buttons in a group share one label style'],
  ['vunits', 'FAIL', 'no viewport units / width media queries in app CSS'],
  ['hover', 'FAIL', 'no :hover in app CSS'],
  ['tiers', 'FAIL', 'colour tiers (no primitives in components)'],
  ['rawColour', 'WARN', 'raw colour literals in app CSS'],
  ['pulse', 'FAIL', 'nothing loops but progress (no pulsing dots or badges)'],
  ['glow', 'FAIL', 'no glow or coloured shadows'],
  ['stripe', 'FAIL', 'no one-side accent stripes'],
  ['glass', 'FAIL', 'no glass panels (backdrop blur on one bar at most)'],
  ['gradientText', 'FAIL', 'no gradient text'],
  ['emoji', 'FAIL', 'no emoji as icons'],
  ['rhythm', 'FAIL', 'list rhythm: cards 8px apart, rows touch, one gap per list'],
  ['eyebrow', 'WARN', 'no eyebrow labels above headings'],
  ['sections', 'WARN', 'sections clearly apart (32, 24 dense, 3x the item gap)'],
  ['textScale', 'WARN', 'text follows the user font size'],
];

const main = async () => {
  const { url, server } = await resolveTarget();
  fs.mkdirSync(OUT, { recursive: true });
  const b = await launch();
  // Ctrl+C / kill: take Chrome and its temp profile down with us
  const abort = async () => { await b.close(); server?.close(); process.exit(130); };
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  const results = [];
  const started = Date.now();
  let runCount = 0;
  try {
    // one fresh tab in its own browser context per run: empty storage, so parallel runs never see
    // each other's localStorage, and focus emulation so the focus probe works in a background tab
    const openTab = async () => {
      const { browserContextId } = await b.send('Target.createBrowserContext', {});
      const { targetId } = await b.send('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId } = await b.send('Target.attachToTarget', { targetId, flatten: true });
      await b.send('Page.enable', {}, sessionId);
      await b.send('Runtime.enable', {}, sessionId);
      await b.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId).catch(() => {});
      return {
        s: sessionId,
        close: async () => {
          await b.send('Target.closeTarget', { targetId }).catch(() => {});
          await b.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
        },
      };
    };
    // later states (and every --click state): the scenarios marked every
    const later = (sc) => !!sc.every;
    const runs = (STATES.length ? STATES : ['']).flatMap((state, si) => {
      const suffix = state ? state.replace(/[^\w=-]+/g, '_') : '';
      const plain = SCENARIOS.filter((sc) => si === 0 || later(sc))
        .map((sc) => ({ ...sc, id: `${sc.id}${suffix}`, base: sc.id, state, key: state }));
      const clicked = CLICKS.flatMap((click) => SCENARIOS.filter(later)
        .map((sc) => ({ ...sc, full: false, id: `${sc.id}${suffix}+click(${click})`, base: sc.id, state, click, key: `${state}\n${click}` })));
      return [...plain, ...clicked];
    });
    // every state needs one full run (grid, type, stylesheets, contrast, focus), e.g. with --only frame
    for (const key of new Set(runs.map((x) => x.key))) {
      const mine = runs.filter((x) => x.key === key);
      if (!mine.some((x) => x.full)) (mine.find((x) => x.base === 'native-412' || x.base === 'native-360') || mine[0]).full = true;
    }
    const runOne = async (sc, s) => {
      const pageUrl = withState(url, sc.state);
      await b.send('Emulation.setDeviceMetricsOverride', { width: sc.w, height: sc.h, deviceScaleFactor: sc.mobile ? 2 : 1, mobile: sc.mobile }, s);
      await b.send('Emulation.setTouchEmulationEnabled', { enabled: sc.mobile, maxTouchPoints: sc.mobile ? 5 : 1 }, s);
      await b.send('Emulation.setEmulatedMedia', { features: [
        { name: 'pointer', value: sc.mobile ? 'coarse' : 'fine' }, { name: 'hover', value: sc.mobile ? 'none' : 'hover' },
        { name: 'prefers-color-scheme', value: sc.dark ? 'dark' : 'light' },
        { name: 'prefers-reduced-motion', value: sc.dark ? 'reduce' : 'no-preference' },
      ] }, s).catch(() => {});
      await b.send('Page.setFontSizes', { fontSizes: { standard: sc.fontPx || 16, fixed: sc.fontPx ? Math.round(sc.fontPx * 13 / 16) : 13 } }, s).catch(() => {});
      // through about:blank, so every run is a fresh document load: a URL that differs only in its
      // #hash (hash-routed states, or the same hash again) is a same-document navigation that never
      // fires a load event, and would keep the previous run's state
      for (const u of ['about:blank', pageUrl]) {
        const loaded = b.waitFor('Page.loadEventFired', s);
        await b.send('Page.navigate', { url: u }, s);
        await loaded;
      }
      const ready = await b.send('Runtime.evaluate', { expression: `(${appReady.toString()})(${JSON.stringify(ROOT_SEL)})`, awaitPromise: true, returnByValue: true }, s);
      if (ready.result?.value === false) throw new Error(`${sc.id}: ${opt('root', '[data-app-root] (or #app)')} is missing or still empty after 10s (did the app mount? is --root right?)`);
      await b.send('Runtime.evaluate', { expression: 'document.fonts.ready.then(() => new Promise(r => setTimeout(r, 400)))', awaitPromise: true }, s);
      const evaluate = async (expression) => {
        const { result, exceptionDetails } = await b.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, s);
        if (exceptionDetails) throw new Error(`${sc.id}: ${exceptionDetails.exception?.description || exceptionDetails.text}`);
        return result.value;
      };
      if (sc.click) {
        const at = await evaluate(`(${locateClick.toString()})(${JSON.stringify({ rootSel: ROOT_SEL, sel: sc.click })})`);
        // a selector that only exists on some routes is skipped on the others; one that matches on
        // no route at all stops the run (below)
        if (at.error === 'no element matches') return { skipped: true };
        if (at.error) throw new Error(`${sc.id}: --click ${sc.click}: ${at.error}`);
        if (!at.ok) await evaluate('window.__madfClick.click()'); // covered or boxless: a plain DOM click
        else if (sc.mobile) {
          await b.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y }] }, s);
          await b.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, s);
        } else {
          await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y }, s);
          await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', clickCount: 1 }, s);
          await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', clickCount: 1 }, s);
        }
        // the UI reacts (DOM quiet, as on load), then the sheet / dialog finishes animating in
        await evaluate(`(${appReady.toString()})(${JSON.stringify(ROOT_SEL)})`);
        await evaluate(`(${settle.toString()})()`);
      }
      const { result, exceptionDetails } = await b.send('Runtime.evaluate', {
        expression: `(${audit.toString()})(${JSON.stringify({ rootSel: ROOT_SEL, typeSizes: TYPE_SIZES, full: !!sc.full, contrast: !!sc.contrast, ignoreCss: IGNORE_CSS })})`,
        returnByValue: true, awaitPromise: true,
      }, s);
      if (exceptionDetails) throw new Error(`audit failed: ${exceptionDetails.exception?.description || exceptionDetails.text}`);
      const shot = await b.send('Page.captureScreenshot', { format: 'png' }, s);
      fs.writeFileSync(path.join(OUT, `${sc.id.replace(/[^\w=+.()-]+/g, '_')}.png`), Buffer.from(shot.data, 'base64'));
      const r = result.value;
      if (r.fatal) throw new Error(r.fatal);
      // focus ring (full runs, after the screenshot): Tab to the first few controls of the app
      if (sc.full) {
        r.focus = [];
        const probe = (phase) => `(() => { const settle = ${settle.toString()}; return (${focusProbe.toString()})(${JSON.stringify({ rootSel: ROOT_SEL, phase })}); })()`;
        if (await evaluate(probe('snap'))) {
          const seen = new Set();
          for (let i = 0; i < FOCUS_TABS * 2 + 2 && seen.size < FOCUS_TABS; i++) {
            for (const type of ['rawKeyDown', 'keyUp']) {
              await b.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 }, s);
            }
            const f = await evaluate(probe('check'));
            if (!f) continue; // on the page outside the app (the shell), or nothing focused
            const label = `${f.name}${f.label ? ` "${f.label}"` : ''}`;
            if (seen.has(label)) break; // focus wrapped around (a modal with one control)
            seen.add(label);
            if (!f.ok) r.focus.push(`${label} shows no focus indicator when tabbed to`);
          }
        }
      }
      // selection motion (motion on: not the reduced-motion dark runs; once per state, no --click runs)
      if (!sc.dark && !sc.click && !sc.fontPx) r.selectMotion = await evaluate(`(${selectionMotionProbe.toString()})(${JSON.stringify({ rootSel: ROOT_SEL })})`);
      if (r.info.hasShell && r.info.shell !== sc.expect) r.shell.unshift(`expected ${sc.expect} mode, got ${r.info.shell}`);
      return r;
    };
    // a fresh Vite dev server reloads the page once while it optimises dependencies: the document
    // (and its execution context) goes away mid-run. Retry such a run once, after a pause.
    const clickHits = new Set(), clickMisses = {};
    const RELOADED = /context was destroyed|Cannot find context|Inspected target navigated|still empty after|Vite error overlay|timeout waiting for Page\.loadEventFired|audit failed/i;
    const attempt = async (sc) => {
      for (let tries = 0; ; tries++) {
        const tab = await openTab();
        try { return await runOne(sc, tab.s); } catch (e) {
          if (tries || !RELOADED.test(e.message)) throw e;
          await new Promise((res) => setTimeout(res, 1500));
        } finally { await tab.close(); }
      }
    };
    // --jobs runs at a time; results keep the order of `runs`
    const out = new Array(runs.length);
    let next = 0;
    const worker = async () => { while (next < runs.length) { const i = next++; out[i] = await attempt(runs[i]); } };
    await Promise.all(Array.from({ length: Math.min(JOBS, runs.length) }, worker));
    runCount = runs.length;
    for (const [i, sc] of runs.entries()) {
      const r = out[i];
      if (r.skipped) { (clickMisses[sc.click] ??= new Set()).add(sc.state); continue; }
      if (sc.click) clickHits.add(sc.click);
      results.push({ sc, r });
    }
    const never = CLICKS.filter((c) => !clickHits.has(c));
    // with --filter the trigger may live on a route that was filtered out: a note, not a stop
    if (never.length && filterRe) console.log(`note: --click ${never.join('; ')} matched nothing on the filtered states; skipped`);
    else if (never.length) throw new Error(`--click ${never.join('; ')}: no element matches on any state`);
    for (const [c, states] of Object.entries(clickMisses)) {
      if (never.includes(c)) continue;
      const miss = [...states].filter((st) => !results.some((x) => x.sc.click === c && x.sc.state === st));
      if (miss.length) console.log(`note: --click ${c} matched nothing on ${miss.map((st) => st || '(landing)').join(', ')}; skipped there`);
    }
  } finally {
    await b.close();
    server?.close();
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }

  // ---- cross-run rules
  // without the kit: the phone must keep its ratio when the window gets shorter (the squash bug)
  for (const key of new Set(results.map((x) => x.sc.key))) {
    const frames = results.filter((x) => x.sc.key === key && x.sc.expect === 'frame' && !x.r.info.hasShell);
    const ratio = ([w, h]) => w / h;
    const ref = results.find((x) => x.sc.base === 'frame-1440x900' && !x.r.info.hasShell)?.r.info.root;
    for (const f of frames) {
      if (ref && f.sc.base !== 'frame-1440x900' && Math.abs(ratio(f.r.info.root) / ratio(ref) - 1) > 0.01) {
        f.r.shell.push(`app root ${f.r.info.root.join('×')} vs ${ref.join('×')} at 1440×900: the phone is squashed (one axis capped, e.g. max-height: 100vh)`);
      }
    }
  }
  // text must grow with the user's font size (px font sizes ignore it)
  for (const big of results.filter((x) => x.sc.fontPx)) {
    const normal = results.find((x) => x.sc.key === big.sc.key && !x.sc.fontPx && !x.sc.dark && x.sc.w === big.sc.w);
    if (normal?.r.info.medianFont && big.r.info.medianFont / normal.r.info.medianFont < 1.3) {
      big.r.textScale = [`at 200% text the median text is ${big.r.info.medianFont}px vs ${normal.r.info.medianFont}px: sizes are not in rem/em`];
    }
  }

  // ---- report
  const lines = [];
  const log = (l = '') => { console.log(l); lines.push(l); };
  let fails = 0;
  log(`mobile-app-design-fundamental check — ${url}`);
  log(`screenshots: ${OUT}`);
  const nStates = STATES.length || 1;
  log(`${FULL ? 'full' : 'quick'} run: ${runCount} renders, ${nStates} state${nStates > 1 ? 's' : ''}, ${Math.min(JOBS, runCount || 1)} at a time, ${Math.round((Date.now() - started) / 1000)}s${FULL ? '' : ' (--full: every viewport on every state)'}`);
  // rules that only some runs evaluate: SKIP, not PASS, when none of those runs happened
  const FULL_ONLY = new Set(['grid', 'type', 'vunits', 'hover', 'tiers', 'rawColour', 'inputZoom', 'nonSemanticClick', 'focus',
    'pulse', 'glow', 'stripe', 'glass', 'gradientText', 'emoji', 'rhythm', 'eyebrow', 'sections']);
  const didRun = (key) => (FULL_ONLY.has(key) ? results.some((x) => x.sc.full)
    : key === 'contrast' ? results.some((x) => x.sc.full || x.sc.contrast)
      : key === 'textScale' ? results.some((x) => x.sc.fontPx && results.some((y) => y.sc.key === x.sc.key && !y.sc.fontPx && !y.sc.dark && y.sc.w === x.sc.w))
        : results.length > 0);
  for (const [key, level, label] of RULES) {
    if (!didRun(key)) { log(`SKIP  ${label} (no run covers it)`); continue; }
    if (key === 'rawColour') {
      const all = results.flatMap(({ r }) => r.rawColour || []);
      const seen = new Map();
      for (const x of all) if (!seen.has(x.at)) seen.set(x.at, x.value);
      const counts = new Map();
      for (const v of seen.values()) counts.set(v, (counts.get(v) || 0) + 1);
      const status = seen.size ? level : 'PASS';
      log(`${status.padEnd(4)}  ${label}${seen.size ? ` (${seen.size} declarations, ${counts.size} distinct values)` : ''}`);
      if (seen.size) {
        const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([v, n]) => `${v} ×${n}`);
        log(`        most used: ${top.join(' · ')}`);
        for (const at of [...seen.keys()].slice(0, 3)) log(`        ${at}`);
      }
      continue;
    }
    // group the same message across runs: "message [run, run]", or bare when every run has it
    const by = new Map();
    for (const { sc, r } of results) for (const m of r[key] || []) { if (!by.has(m)) by.set(m, []); if (!by.get(m).includes(sc.id)) by.get(m).push(sc.id); }
    const status = by.size ? level : 'PASS';
    if (status === 'FAIL') fails++;
    log(`${status.padEnd(4)}  ${label}${by.size ? ` (${by.size})` : ''}`);
    const where = (ids) => (ids.length === results.length ? '' : ids.length <= 2 ? `  [${ids.join(', ')}]` : `  [${ids.slice(0, 2).join(', ')} +${ids.length - 2}]`);
    const shown = [...by].map(([m, ids]) => `${m}${where(ids)}`);
    for (const h of shown.slice(0, 8)) log(`        ${h}`);
    if (shown.length > 8) log(`        … ${shown.length - 8} more`);
  }
  // the budget is per screen: one line per state that had a full run
  const budgets = results.filter((x) => x.sc.full && x.r.typeCount);
  for (const { sc, r } of budgets) {
    const st = r.typeCount.styles.length, wt = r.typeCount.weights.length;
    const lvl = st > 5 || wt > 2 ? 'WARN' : 'PASS';
    const at = budgets.length > 1 ? ` [${sc.id}]` : '';
    log(`${lvl.padEnd(4)}  content text styles ${st} (≤ 4 + hero; bars excluded), weights ${wt} (≤ 2): ${r.typeCount.styles.join(', ')}${at}`);
  }
  if (results.some((x) => x.r.info.hasShell)) log(`modes: ${results.map(({ sc, r }) => `${sc.id}=${r.info.shell}${r.info.shell === 'frame' ? `@${r.info.scale}` : ''}`).join('  ')}`);
  if (REPORT) { fs.mkdirSync(path.dirname(path.resolve(REPORT)), { recursive: true }); fs.writeFileSync(REPORT, `\`\`\`\n${lines.join('\n')}\n\`\`\`\n`); }
  process.exit(fails ? 1 : 0);
};

main().catch((e) => { console.error(`check failed: ${e.message}`); process.exit(2); });
