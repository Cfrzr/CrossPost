# DESIGN.md: Crosspost UI rules

These rules apply to every UI change in this repo. If a change breaks a rule, change the rule here first, with a reason.

## 0. What the stack actually is (audit, Dec 20 2026)

| Checked | Found |
|---|---|
| `package.json` | Express 4, multer, dotenv. **No front-end framework, no build step.** |
| Tailwind config | **None.** |
| `globals.css` | **None.** All styles live in `public/styles.css` (135 lines). |
| shadcn/ui | **Not installed.** It needs React and Tailwind, and this app has neither. |
| Components | Plain HTML in `public/index.html` and `public/login.html`, rendered by template-string functions in `public/app.js`. |
| Current tokens | `--bg --card --ink --muted --line --accent --ok --warn --bad`, brand colours `--yt --fb --ig --tt`, `--radius: 14px`. |
| Current violations | Inter font (banned); about 10 competing colours; 14px rounded white cards on every section; a 4-tile channel grid (the "cards in a row" pattern); evenly sized type with no hierarchy. |

**Decision:** stay with vanilla HTML/CSS/JS. The app deploys straight from GitHub to Railway with no build, and that's worth keeping. shadcn/ui is **not** adopted. Section 5 lists the equivalent primitives this repo uses instead.

## 1. Fonts

| Role | Font | Weights | Use |
|---|---|---|---|
| Display | **Bricolage Grotesque** | 200, 800 | Page title, section labels, big numbers (progress %, counts) |
| Body | **Instrument Sans** | 400, 600 | Everything people read: labels, inputs, captions, buttons |
| Mono | **JetBrains Mono** | 400 | Timestamps, file sizes, IDs, error codes, URLs |

Loaded once from Google Fonts in each HTML `<head>`. The stacks fall back to each other, then `sans-serif` / `monospace`.

**Never use:** Inter, Roboto, Open Sans, Arial, Helvetica, system-ui, -apple-system, Segoe UI.

## 2. Colour

A 60 / 30 / 10 split, all as CSS variables (updated Dec 20 2026 at Cameron's request).

```css
:root {
  --dominant:    #7a7266;  /* 60%: taupe. Page background and header */
  --paper:       #ece2d0;  /* 30%: cream. Every content panel */
  --accent:      #29335c;  /* 10%: navy. Primary buttons, active tab, links, progress bars, and all text on cream */
  --accent-ink:  #ece2d0;  /* text on navy */
  --on-dominant: #ffffff;  /* small text on taupe (4.7:1). Cream on taupe only for large type (45px title) */
  --ink:      var(--accent);
  --ink-soft: color-mix(in srgb, var(--accent) 72%, var(--paper));  /* 4.5:1 on cream */
  --rule:     color-mix(in srgb, var(--accent) 18%, var(--paper));
  --wash:     color-mix(in srgb, var(--accent) 6%,  var(--paper));
  --field:    color-mix(in srgb, var(--paper) 45%, white);           /* input backgrounds */
}
```

**Contrast rules:** navy on cream is 9.5:1 (use freely). Cream on taupe is 3.7:1, so it's for large type only. Navy on taupe is 2.6:1: **never put navy text directly on taupe.** Anything readable sits on a cream panel, a navy button, or uses white.

**Status is the only exception.** Status colours appear only on status marks (dot, pill, bar, error text):
`--fail: #a8281a` (5.5:1 on cream). Success is navy plus a ✓.

**Platform brand colours** (`--yt --fb --ig --tt`) appear only inside the small platform badge.

**Banned:** purple or indigo gradients, gradients on light backgrounds, any colour not listed here.

## 3. Spacing and type scale

**8px rhythm.** Every margin, padding, gap and height is a multiple of 8. A 4px half-step is allowed only inside a control (e.g. badge padding).

```css
--s1: 8px; --s2: 16px; --s3: 24px; --s4: 32px; --s6: 48px; --s8: 64px; --s12: 96px;
```

**Type scale: three tiers, each 3× the one below. Weight extremes, no middle weights in display.**

| Tier | Size / line-height | Weight | Font | Use |
|---|---|---|---|---|
| Micro | 13px / 16px | 400, or 600 caps with +0.08em tracking | Body / Mono | Meta, timestamps, labels |
| Text | 15px / 24px | 400 (read), 600 (emphasis, buttons) | Body | All reading and controls |
| Display | 45px / 48px | **200** or **800** | Display | Page title (800), big figures like `64%` (200) |

Micro and Text sit together as the small tier. The jump from Text to Display is the 3× jump. There are no 18, 20, 24 or 32px sizes. If something needs more emphasis than Text, it goes to Display or gets weight 800, not a slightly bigger size.

## 4. Shape, depth and layout

- **Radius:** 0 on structural blocks (sections, header, lists). 8px on inputs and buttons. 999px only for status pills and the toggle.
- **Depth comes from rules and colour fields, not shadows.** Use a 1px `--rule` line between list rows. The dominant-colour header band is the only filled block. The only shadow allowed is on the floating toast.
- **Layout:** taupe page; content lives in square-cornered cream panels (`.panel`). Left-aligned. The Post tab uses an asymmetric two-column grid on desktop (composer about 60%, channels and posts about 40%), stacking to one column under 900px.
- **Navigation:** button-style tabs under the title (`.tab`, `.tab.active`): Post, Workflows, Videos, Release notes. The active tab is navy.
- **Channels** are a vertical list (one row per platform: badge, name, account, action), not tiles.

## 5. Components: reuse these, never hand-roll new ones

shadcn/ui is not available here. These are the repo's primitives, with their shadcn equivalent named for reference. New UI composes them. If a needed primitive is missing, add it here **and** to `public/styles.css` before using it.

| Primitive (shadcn equivalent) | Where it lives | How to use |
|---|---|---|
| Button (`Button`) | `public/styles.css` → `button`, `button.primary`, `button.link`, `a.btn` | `<button class="primary">` = the one accent action per view |
| Input / Textarea / Select (`Input`, `Textarea`, `Select`) | `public/styles.css` → `input, textarea, select` | Wrap in `.field` with a `<span>` label |
| Field (`Label` + control) | `.field`, `.field em` (counter/hint) | `public/index.html` (Title, Description) |
| Switch (`Switch`) | `.switch`, `.slider`, `.switch-label` | Schedule toggle in `public/index.html` |
| Toggle chip (`ToggleGroup`) | `.chip`, `.chip.checked`, `.chip.disabled`; rendered by `renderTargets()` in `public/app.js` | Channel picker |
| Badge (`Badge`) | `.badge.b-youtube / b-facebook / b-instagram / b-tiktok`; `badge(ch)` in `public/app.js` | The only place brand colours appear |
| Status pill (`Badge` variant) | `.status-pill.st-*` | Post-level status |
| Progress (`Progress`) | `.progress > .bar` | Upload and per-channel progress |
| Dropzone | `.drop`, `.drop-empty`, `.file-meta`, `.clear`; `wireDrop()` in `public/app.js` | Video and thumbnail inputs |
| Disclosure (`Collapsible`) | `<details class="options">` | Visibility options |
| Tabs (`Tabs`) | `.tabs`, `.tab`, `.tab.active`; `showTab()` in `public/app.js` | Top navigation, driven by the URL hash |
| Panel (`Card`, flat) | `.panel` in `public/styles.css` | Every content section. Square corners, no shadow |
| Toast (`Sonner`) | `#toast`, `.toast`, `.toast.bad`; `toast(msg, bad)` in `public/app.js` | All transient feedback |
| Connection row | `renderConnections()` in `public/app.js` (moves from `.conn` tile to a list row) | Channels list |
| Post row | `loadPosts()` in `public/app.js` → `.post`, `.results`, `.res`, `.notes` | Queue / history |
| Spinner | `.spin` | Inline "working" mark |

JS helpers to reuse: `api()`, `esc()`, `badge()`, `toast()`, `fmtTime()`, `fmtSize()` in `public/app.js`.

## 6. Forbidden patterns

- Three (or four) rounded cards in a row, for channels, stats or anything else.
- Centred-everything heroes or centred page titles.
- Soft 0.1-opacity drop shadows on blocks. The toast is the only shadow.
- Card-inside-card nesting.
- Emoji as icons (✓ and ✕ as status marks are the exception).
- Grey-on-grey low-contrast text. Body text must meet WCAG AA against `--paper`.
- Any font or colour not declared in sections 1–2.

## 7. Before shipping any UI change

0. Add an entry to `public/releases.json` (newest first).

1. Only tokens from sections 2–3 are used. Grep for hex codes outside `:root`.
2. Every spacing value is a multiple of 8.
3. Nothing from section 6 appears.
4. Take a screenshot at 1280px and 390px wide, and look at both.
