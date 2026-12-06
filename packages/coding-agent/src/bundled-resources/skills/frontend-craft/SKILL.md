---
name: frontend-craft
description: "Design, build, and audit landing pages, interactive web apps, and HTML reports using semantic CSS tokens, restrained microcopy, interruptible ease-out motion, complete view states, and a zero-install static DOM/CSS gate. Load when creating web UIs, polishing HTML/CSS layouts, auditing accessibility or motion, or comparing design candidates."
---

# Frontend Craft

## How to use the skill

1. Choose one page archetype before editing: `landing`, `app`, or `report`. Read [archetypes](./references/archetypes.md) for layout and `[data-state]` rules.
2. Pick one palette from [theme index](./assets/themes/INDEX.md) and pair it with [reusable primitives](./assets/primitives.css). Never invent raw hex colors inside component rules.
3. Follow [copy and motion rules](./references/copy-and-motion.md) so controls explain themselves, numeric columns stay tabular, and transitions use `--ease-out`.
4. Run [the static gate](./scripts/frontend-gate.mjs) with Node.js (zero dependencies required) before asking for eyes-on review. Escalate through [visual walkthrough](./references/visual-walkthrough.md) when Playwright or fresh critique is needed.
5. Record rejected mistakes and canonical button verbs in `DESIGN.md` using [the design memory template](./references/design-memory-template.md).

## North Star

A web interface succeeds in strict order: **solves the problem -> easy to use -> looks good**. Every element earns its pixels through clarity, spatial stability, keyboard accessibility, and fast feedback rather than decorative visual noise.

## Core Sections

### 1. Archetype and View-State Contract

Declare structure upfront instead of layering generic SaaS sections:

| Archetype | Primary Job | Required Guardrails |
| :--- | :--- | :--- |
| `landing` | Explain product + drive one action | Concrete headline, single proof focal point, `<= 2` surface depths |
| `app` | Interactive task workspace | Fixed/reserved column & gutter widths, explicit `[data-state]` (`idle`, `loading`, `empty`, `error`, `ready`) |
| `report` | Scannable evidence & diffs | Right-aligned `.num` (`tabular-nums`), sticky filters, zero decorative glow |

### 2. Tokenized Color, Radii, and Primitives

- Copy one sheet (`editorial-ink.css`, `cold-tool.css`, `warm-craft.css`, `dense-ledger.css`, or `tech-docs.css`) into `:root` with light + `@media (prefers-color-scheme: dark)` + `@media (prefers-reduced-motion: reduce)`.
- Preserve concentric corner radii (`--radius-lg` outer shell -> `--radius-md` cards/menus -> `--radius-sm` buttons/inputs).
- Keep tabular alignment with `.num` (`font-variant-numeric: tabular-nums`) across durations, counts, sizes, costs, and percentages.

### 3. Restrained Copy and Interruptible Motion

- Put one canonical verb per action in `DESIGN.md` (`verb: Delete != Remove, Trash`) and verify with the gate.
- Keep hover feedback `<= 150ms` (`--dur-fast`) over explicit properties (`transform`, `opacity`, border/background tokens) with `--ease-out`.
- Start dialogs/menus at `scale(0.95)` (never `scale(0)`), never transition `all` or layout dimensions, and provide a `prefers-reduced-motion: reduce` rule.

### 4. Zero-Install Gate, Blind Critique, and 3-Variant Escape

```bash
node ./scripts/frontend-gate.mjs path/to/index.html --type app --design DESIGN.md --json
```

- **Static pass (always available):** catches missing `:root` tokens (`R00`), raw color leaks / missing viewport (`R01`), missing reduced-motion / layout transitions / `scale(0)` / hover keyframes (`M01`–`M04`), unlabelled controls / skipped headings / placeholder text (`C01`–`C02`), and `DESIGN.md` violations (`D01`–`D04`). Use `--audit` when scanning legacy pages that lack theme tokens.
- **Blind review:** pass rendered HTML or desktop (`1440x900`) + mobile (`390x844`) captures to a fresh `delegate` subagent or cross-family `peer` reviewer with zero author rationale.
- **3-variant `--compare`:** if two incremental layout edits miss the bar, emit three distinct candidates and compare them side by side:

```bash
node ./scripts/frontend-gate.mjs --compare a.html b.html c.html --out compare.html --type landing
```

## Anti-Patterns

- Substituting gradient hero backdrops, blur cards, or three-level nested boxes for clear typographic hierarchy.
- Using `placeholder` text instead of a real `<label>` or `aria-label` on form fields, or leaving icon-only `<button>` elements unlabelled.
- Animating `width`, `height`, `top`, `left`, `margin`, `padding`, `transition: all`, or `@keyframes` inside `:hover`.
- Showing a bare spinner for waits over one second instead of a geometry-matched `.skeleton`, or wiping user input when an error state appears.
- Ignoring `DESIGN.md` rejections across iterations (`ban:`, `ban-text:`, `verb:`, `freq:`).

## Examples

### Example 1: Tokenized App State Check

```bash
node ./scripts/frontend-gate.mjs app/index.html --type app --design DESIGN.md
```

Returns non-zero with `[ERROR] C01` on an unlabelled search input or `[ERROR] M01` if transitions omit `@media (prefers-reduced-motion: reduce)`.

### Example 2: Comparing Three Structural Candidates

```bash
node ./scripts/frontend-gate.mjs --compare v1.html v2.html v3.html --out /tmp/compare.html --type landing --json
```

Generates `/tmp/compare.html` containing side-by-side desktop and mobile frames, gate status badges, and machine-readable JSON findings for each candidate.

## Self-Check

- [ ] Page uses one selected archetype and declares `idle`, `loading`, `empty`, `error`, and `ready` states for dynamic panes.
- [ ] All colors, radii, fonts, and motion timings flow from `:root` tokens supporting both light/dark schemes and `prefers-reduced-motion: reduce`.
- [ ] Numeric tables/metrics apply `.num` (`tabular-nums`) and no layout shift occurs while streaming or filtering.
- [ ] `node ./scripts/frontend-gate.mjs <target.html> ...` reports `0` errors (`ok: true`).
- [ ] Repeated rejections or verb choices are captured in `DESIGN.md`.

## Known Gaps

- Static DOM/CSS parsing checks inline `<style>` and local relative `<link rel="stylesheet">` files; CSS generated solely at runtime via JS or external CDNs requires a live headless browser walkthrough.
- Visual aesthetics (balance, crop framing, overlapping floating bars at specific breakpoints) still need screenshot inspection by a human or fresh blind reviewer.
- Do not install Playwright or browser binaries in a workspace without explicit owner approval.
