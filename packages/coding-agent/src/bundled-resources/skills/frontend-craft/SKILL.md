---
name: frontend-craft
description: "Design, build, and audit landing pages, interactive web apps, and HTML reports using semantic CSS tokens, restrained microcopy, interruptible ease-out motion, complete view states, and a zero-install static DOM/CSS gate. Load when creating web UIs, polishing HTML/CSS layouts, auditing accessibility or motion, or comparing design candidates."
triggers: ["design a landing page", "build a landing page", "redesign this page", "review this interface", "frontend design", "ui design", "crie uma landing page", "redesenhe a interface"]
---

# Frontend Craft

## How to use the skill

1. Choose one page archetype before editing: `landing`, `app`, or `report`. Read [archetypes](./references/archetypes.md) for layout and `[data-state]` rules.
2. Use the project's existing design system when it applies. For a new design, consider a palette from [theme index](./assets/themes/INDEX.md) and [reusable primitives](./assets/primitives.css).
3. Follow [copy and motion rules](./references/copy-and-motion.md) so controls explain themselves, numeric columns stay tabular, and transitions use `--ease-out`.
4. When permitted and relevant, use [the static gate](./scripts/frontend-gate.mjs). Use [visual walkthrough](./references/visual-walkthrough.md) when visual review is appropriate and authorized.
5. If the project maintains design decisions, record useful rejected patterns and button verbs in its existing location. The [design memory template](./references/design-memory-template.md) is optional.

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

- For a new design, consider one of the supplied theme sheets. Respect existing project tokens and accessibility requirements.
- Preserve concentric corner radii (`--radius-lg` outer shell -> `--radius-md` cards/menus -> `--radius-sm` buttons/inputs).
- Keep tabular alignment with `.num` (`font-variant-numeric: tabular-nums`) across durations, counts, sizes, costs, and percentages.

### 3. Restrained Copy and Interruptible Motion

- Use consistent action verbs and preserve the project's existing terminology.
- Keep hover feedback `<= 150ms` (`--dur-fast`) over explicit properties (`transform`, `opacity`, border/background tokens) with `--ease-out`.
- Start dialogs/menus at `scale(0.95)` (never `scale(0)`), never transition `all` or layout dimensions, and provide a `prefers-reduced-motion: reduce` rule.

### 4. Zero-Install Gate, Blind Critique, and 3-Variant Escape

```bash
node ./scripts/frontend-gate.mjs path/to/index.html --type app --design DESIGN.md --json
```

- **Static pass:** when Node is available and execution is permitted, the gate reports missing tokens, motion and control issues, and violations in a supplied design file. Use `--audit` for legacy pages that lack theme tokens.
- **Blind review:** when an independent review is authorized, provide rendered HTML or desktop and mobile captures without author rationale.
- **3-variant `--compare`:** when exploring alternatives is useful and authorized, compare distinct candidates side by side.

```bash
node ./scripts/frontend-gate.mjs --compare a.html b.html c.html --out compare.html --type landing
```

## Anti-Patterns

- Substituting gradient hero backdrops, blur cards, or three-level nested boxes for clear typographic hierarchy.
- Using `placeholder` text instead of a real `<label>` or `aria-label` on form fields, or leaving icon-only `<button>` elements unlabelled.
- Animating `width`, `height`, `top`, `left`, `margin`, `padding`, `transition: all`, or `@keyframes` inside `:hover`.
- Showing a bare spinner for waits over one second instead of a geometry-matched `.skeleton`, or wiping user input when an error state appears.
- Ignoring applicable decisions in an existing design record.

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

- [ ] Dynamic panes have the states the task needs, including useful loading, empty and error states.
- [ ] Color, typography and motion follow the project design system and support accessible preferences.
- [ ] Numeric tables/metrics apply `.num` (`tabular-nums`) and no layout shift occurs while streaming or filtering.
- [ ] Report the checks performed and any visual or accessibility review not performed.
- [ ] Preserve useful decisions in the project's existing design record when requested.

## Known Gaps

- Static DOM/CSS parsing checks inline `<style>` and local relative `<link rel="stylesheet">` files; CSS generated solely at runtime via JS or external CDNs requires a live headless browser walkthrough.
- Visual aesthetics (balance, crop framing, overlapping floating bars at specific breakpoints) still need screenshot inspection by a human or fresh blind reviewer.
- Do not install Playwright or browser binaries in a workspace without explicit owner approval.
