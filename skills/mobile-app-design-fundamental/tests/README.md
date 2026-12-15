# Checker regression suite

Tests for `scripts/check.mjs`, `scripts/check-tokens.mjs` and the device shell. Node's built-in test runner, no installs. Needs Node 22+ and Chrome,
Edge or Chromium (the same discovery as the checker, `CHROME_PATH` included); without them every
test is skipped with the reason.

```sh
cd skills/mobile-app-design-fundamental && node --test tests/check-tokens.test.mjs tests/check.test.mjs tests/shell.test.mjs
# or, from anywhere (a directory argument is read as a file by Node 22+; name the files)
node --test skills/mobile-app-design-fundamental/tests/check.test.mjs
# the token checker alone (no browser, under a second)
node --test skills/mobile-app-design-fundamental/tests/check-tokens.test.mjs
```

Four checker runs start in parallel (one headless Chrome each); the suite takes about 15–20 s.
Screenshots and `--report` files go to a temp folder that is removed afterwards. The checker is
spawned with the skill folder as its cwd, so it serves that folder and the fixtures reach
`../../assets/tokens.css` and `../../assets/shell/`.

The tests read the checker's printed output: one `PASS|WARN|FAIL|SKIP  <rule label>` line per rule,
then its detail lines. They match on the rule labels (the `RULES` table in `check.mjs`) and on the
class names in the fixtures. Renaming a label means updating `LABEL` in `check.test.mjs`.

## What runs

| Run | Expects |
|---|---|
| `assets/shell/demo.html` | exit 0, every rule PASS; the `--report` file equals the printed output |
| `demo.html --click "#open-filter"` | exit 0, every rule PASS, the click states ran (native and frame) |
| `fixtures/bad.html --click "#open-pop"` | exit 1, each violation below reported at its level |
| `fixtures/no-shell.html` | exit 1, the no-kit rules |
| `fixtures/modal.html` | a route-path state (`--routes /tests/fixtures/modal.html?open`), the `#app` root fallback, `modalInert` (live page behind an `aria-modal` sheet, a nested dialog role) and Vuetify's theme `<style id>` ignored |

## `fixtures/bad.html`

A shelled page where every rule-breaking element has a `.bad-*` class (or `#bad-pop`) and every
near miss an `.ok-*` class.

| Rule | Violation |
|---|---|
| grid | `.bad-grid` padding 5px; `.bad-radius` a 5px `border-end-end-radius` only (all four corners are checked) |
| targets | `.bad-small-a` / `-b` buttons 32×32; `summary.bad-summary` 24 tall |
| targetsGap (WARN) | the same two, 4px apart |
| targetsOverlap (WARN) | `.bad-overlap-b` slides 16px under `.bad-overlap-a` |
| hover | `.bad-hover:hover` |
| viewport-units | `.bad-vh` 100vh, `.bad-vi` 50vi, `@media (600px < width)` |
| tiers | `.bad-primitive` uses `var(--p-neutral-500)`; `:root --bad-card-ink: var(--p-neutral-900)` |
| rawColour (WARN) | `.bad-raw` border-color `#ff00aa` |
| contrast | `.bad-contrast`: canvas-coloured text on the canvas (1:1), light and dark; `.bad-faded`: readable colour at `opacity: 0.25` |
| input-zoom | `input.bad-input` at 14px |
| non-semantic-click (WARN) | `div.bad-click` with `cursor: pointer` |
| focus (WARN) | `.bad-focus:focus-visible { outline: none }`, the first control tabbed to, and `.bad-focus-late`, the 12th |
| fixed (top layer) | `#bad-pop` popover with its own insets pinned to the window corner; opened by `--click "#open-pop"`, escapes the phone at 1366×768 |
| type | `.bad-type` at 15px |
| targets (hit area) | 40px `.hit` buttons whose pseudo-element hit area does not reach 48: `.bad-hit-dead` (`pointer-events: none`), `.bad-hit-shifted` (`inset` against `height: 100%`, 44 tall), `.bad-hit-clipped` (`overflow: hidden`); `.ok-hit` reaches 48 |
| overflow | `.bad-clip` clips its text (in the fixed `.tray`) |
| truncated (WARN) | `.bad-ellipsis`: one line cut with `text-overflow: ellipsis` (not an overflow FAIL) |
| scrollbars | `.bad-scrollbar`: a 3rem scroller that sets `scrollbar-width: auto` back |
| select-gesture | `.bad-grab`: `touch-action: none` with `user-select: text` put back (`.ok-grab` keeps the shell's default) |
| select-chrome (WARN) | `button.bad-select` with `user-select: text` |
| pinned | `form.bad-composer`: a chat composer left at the end of the `main.screen` scroller, only on screen once scrolled to the end |
| select-text (WARN) | `p.bad-select-text` with `user-select: text`; `p.ok-copy` is opted in with `data-selectable` and passes |
| button-type (FAIL) | `.bad-btn-pair`: a `<button>` and a button-styled `<a>` side by side with different label sizes |
| safe-area | `.bad-edge` flush with the left edge (in the fixed `.tray`) |
| covered | `.bad-under` under the app bar (native) and the status bar (frame) |
| pulse | `.bad-pulse`: a dot with an infinite animation; `.ok-spinner` loops inside `role="progressbar"` |
| glow | `.bad-glow`: a brand-coloured 32px halo; `.ok-float` uses `--shadow-float` |
| stripe | `.bad-stripe`: a 4px inline-start border; `.ok-stripe` has the same with `aria-current` |
| glass | `.bad-glass`: `backdrop-filter` on a card; the blurred `.app-bar` is the one allowed bar |
| gradientText | `.bad-gradient-text`: `background-clip: text` over a gradient |
| emoji | `button.bad-emoji` "🚀 Mulai"; `.ok-emoji` is a reaction marked `data-emoji` |
| rhythm | `.bad-cards` 16px apart (`.ok-cards` 8); `.bad-rowgap` rows with a gap and dividers (`.ok-rows` touch); `.bad-uneven` 8 then 16 |
| eyebrow (WARN) | `.bad-eyebrow` above an `h2`; `.ok-eyebrow` is marked `data-eyebrow` |
| sections (WARN) | `.bad-sec-a` / `.bad-sec-b` touch; the `.ok-sections` pair is 32px apart |

Near misses that must stay quiet: `50cqi` / `100cqb`, an `@container` query, an `:active` rule, a
`:not(:hover)` rule, a 16px `textarea`, a native checkbox whose 48px `<label>` is the target (UA
box and margins off the grid), a 48px button with a 1px border (50px outside), a `div` with
`role="button" tabindex="0"`, an inline text link, a `.visually-hidden` live region and skip
link (the modern-web-guidance recipe: overflow, safe area, targets and contrast skip them),
`.ok-fluid` hero type in `clamp()` with `cqi` (exempt from the type scale, its line height still
on the grid), a `:root:has(> head > meta[name="color-scheme"]…)` token block (a root: no tiers or
rawColour), `.ok-nested-var` (a literal only inside a nested `var()` fallback), and a second inline
`<style>` that holds only root custom properties (a token sheet by shape: its `100dvh` is not
reported). The shell, no-shell and text-scale rules must PASS. The run also covers the native
320×640 reflow size (WCAG 1.4.10), on the first state only.

`.bad-edge-scroller` and `.bad-clip-scroller` are the same violations inside the vertical
scroller (`main.screen`, `overflow-y: auto`). They guard a fixed bug: the browser computes
`overflow-x: auto` for any element whose `overflow-y` is not `visible`, so `inHScroller()` once
skipped everything inside a scrolling screen. It now counts only ancestors that really scroll
sideways.

## `fixtures/no-shell.html`

No device shell: a hand-made 412px phone with `max-block-size: 100vh` and text in px.

| Rule | Expected |
|---|---|
| noShell (WARN) | no `[data-device-shell]` |
| shell | the root changes ratio between 1440×900 and 1366×768 (squash) |
| viewport-units | `#app { max-block-size: 100vh }` |
| textScale (WARN) | the median text stays 16px at 200% text |

## `shell.test.mjs`

Drives Chrome itself over CDP (no `check.mjs`), with its own small static server.
- `fixtures/popover-anchor.html`: a `.menu` popover keeps its own inset (the shell's popover rules
  are zero specificity), and a modal `.drawer { inset: 0 }` stays confined to the phone in frame
  mode, while closing (`[data-dsh-closing]`) and on a wide native viewport.
- `fixtures/meta-scheme.html`: system scheme × `<meta name="color-scheme">` × `data-theme` ×
  `data-statusbar` → the computed `color-scheme`, the status bar ink and the canvas colour.

## Skill evals (`evals/`)

`evals/` checks the skill itself, not the checker: does it fire on mobile web UI work, and does the
answer carry its rules? Six cases should fire (CSS review, home stat grid, settings, a Rupiah form,
a QRIS scanner, small chips; two prompts in Indonesian) and four should not (an Express route, a
Python CSV script, a desktop-only admin table, a git question). Each case has outcome graders
(`regex`, `llm`) beside a `tool_used: Skill` trigger check. The should-fire check is reported only;
the should-not check (`max: 0`, `arm: both`) counts in the score.

```sh
cd skills/mobile-app-design-fundamental
claude plugin eval . --no-publish            # 10 cases × 3 runs × 2 arms (with and without the skill)
claude plugin eval . --case "no-*" --runs 1  # a quick look at the should-not cases
```

Each run is a full Claude session on your own account, so the full suite costs real money; use
`--case`, `--runs` and `--max-cost-usd` while iterating. Results go to `evals/results/` (ignored).
