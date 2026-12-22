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

## 2. Colour: warm earthy, light + dark

Research notes behind these choices (Dec 20 2026):
- **Earthy palettes** pair a warm neutral with grounded mid-tones and *one* richer accent (clay, sand, olive, walnut, espresso). [madegooddesigns.com](https://madegooddesigns.com/earthy-color-palette/), [media.io](https://www.media.io/color-palette/earthy-color-palette.html)
- **Elegant minimal UI:** one accent, everything else a neutral ramp; whitespace before borders; hairline 1px borders; small radii (6–12px); type carries hierarchy. [Minimal Clarity kit](https://cdn.jsdelivr.net/npm/@wrongstack/core@0.295.1/design-kits/minimal-clarity/KIT.md)
- **Dark mode:** a "low-light" theme, not black. No pure black or pure white; elevation by lighter surfaces, not shadows; desaturated, lighter accents (saturated ones vibrate); 4.5:1 minimum; let people toggle. [Material Design](https://m2.material.io/design/color/dark-theme), [Toptal](https://www.toptal.com/designers/ui/dark-mode-ui-design-tips), [LogRocket](https://blog.logrocket.com/ux-design/dark-mode-ui-design-best-practices-and-examples/)

| Token | Light | Dark | Role |
|---|---|---|---|
| `--dominant` | `#f3ede3` bone | `#1c1814` charcoal-brown | Page background |
| `--paper` | `#fbf8f2` cream | `#26211c` | Panels (one step "up") |
| `--ink` | `#3a2e25` espresso | `#ede5d8` warm off-white | Text |
| `--ink-soft` | `#6f6153` taupe | `#b2a594` | Secondary text |
| `--accent` | `#a9532f` terracotta | `#d99068` clay | **The one accent**: primary button, progress, focus, new-dot |
| `--strong` | espresso | off-white | Active tab, selected chips (neutral, not accent) |
| `--rule` | `#e3d8c8` | `#3a322a` | Hairlines |
| `--done` | `#5e6b3a` olive | `#a9b57e` sage | Success |
| `--fail` | `#9a2e24` brick | `#e8907e` | Errors only |

Every text colour is ≥ 4.5:1 on both backgrounds (checked: ink 12.4 / 12.8, soft 5.6 / 6.6, accent 5.0 / 6.2).

**Theme switching:** follows the device setting by default. The sun/moon button in the header overrides it, and the choice is saved (`localStorage crosspost.theme`). `/theme.js`, loaded in `<head>`, applies it before paint (inline scripts are blocked by the security policy), so there's no flash.

**Rules:** terracotta is used sparingly; if two things on screen are terracotta, one of them is wrong. Platform brand colours appear only inside badges. No gradients, no purple/indigo, no pure black or white surfaces.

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

- **Radius:** 12px on panels and the tab bar, 8px on inputs, buttons and tabs, 999px only for status pills and the toggle. Lists inside panels are square.
- **Depth comes from surface steps and hairlines, not shadows.** Panels are one step lighter than the page with a 1px `--rule` border. The header has no fill. The only shadow allowed is on the floating toast.
- **Layout:** bone page; content lives in cream panels (`.panel`). Left-aligned. The Post tab uses an asymmetric two-column grid on desktop (composer about 60%, channels and posts about 40%), stacking to one column under 900px.
- **Navigation:** a segmented control under the title (`.tabs-row` > `.tab`): Post, Workflows, Videos, Performance, Release notes (“Notes” on phones). The active tab is filled with `--strong`.
- **Channels** are a vertical list (one row per platform: badge, name, account, action), not tiles.

## 5. Components: reuse these, never hand-roll new ones

shadcn/ui is not available here. These are the repo's primitives, with their shadcn equivalent named for reference. New UI composes them. If a needed primitive is missing, add it here **and** to `public/styles.css` before using it.

| Primitive (shadcn equivalent) | Where it lives | How to use |
|---|---|---|
| Button (`Button`) | `public/styles.css` → `button`, `button.primary`, `button.link`, `a.btn` | `<button class="primary">` = the one accent action per view |
| Input / Textarea / Select (`Input`, `Textarea`, `Select`) | `public/styles.css` → `input, textarea, select` | Wrap in `.field` with a `<span>` label |
| Field (`Label` + control) | `.field`, `.field em` (counter/hint) | `public/index.html` (Title, Description) |
| Switch (`Switch`) | `.switch`, `.slider`, `.switch-label` | Schedule toggle in `public/index.html`, Remember me in `public/login.html` |
| Toggle chip (`ToggleGroup`) | `.chip`, `.chip.checked`, `.chip.disabled`; rendered by `renderTargets()` in `public/app.js` | Channel picker |
| Badge (`Badge`) | `badge(ch)` in `public/app.js`; `.badge.logo` (official logo files in `public/icons/brands/`, see its README) or `.badge.b-*` text fallback | The only place brand marks and colours appear. Only official, unmodified logo files: never redraw or recolour them |
| Status pill (`Badge` variant) | `.status-pill.st-*` | Post-level status |
| Progress (`Progress`) | `.progress > .bar` | Upload and per-channel progress |
| Dropzone | `.drop`, `.drop-empty`, `.file-meta`, `.clear`; `wireDrop()` in `public/app.js` | Video and thumbnail inputs |
| Disclosure (`Collapsible`) | `<details class="options">` | Visibility options |
| Tabs (`Tabs`) | `.tabs`, `.tab`, `.tab.active`; `showTab()` in `public/app.js` | Top navigation, driven by the URL hash |
| Panel (`Card`, flat) | `.panel` in `public/styles.css` | Every content section. Square corners, no shadow |
| Calendar | `.cal`, `.cal-day`, `.cal-item.<status>`, `.cal-open`; `renderCalendar()` in `public/app.js` | Workflows tab. Entries are flat strips with a left rule, never cards |
| Numbers table | `.ptable` (stacks on phones), `.meter` | Performance tab |
| Bar chart | `.chart`; `renderGrowth()` in `public/app.js` | Stacked by platform with `--c-<platform>` tokens (not the brand colours), always with the legend |
| Open-account bar | `.open-bar`, `.open-bar.changes`; `renderOpenBar()` in `public/app.js` | Every page while an admin has someone's account open |
| User row | `.user-row`; `userRow()` in `public/app.js` | Admin page |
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
