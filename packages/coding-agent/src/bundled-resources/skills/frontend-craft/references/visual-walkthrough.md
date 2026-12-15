# Visual Verification and Browser Walkthrough

Choose checks appropriate to the change and the owner's authorization. Report any behavior or appearance that remains unverified.

## Step 1: Zero-Install Static Gate (`scripts/frontend-gate.mjs`)

When execution is permitted and the gate fits the project, it can inspect local HTML and CSS with Node.js.

```bash
node ./scripts/frontend-gate.mjs path/to/page.html --type app --design DESIGN.md
```

Review findings against the project design system. Use `--audit` for an existing page that does not adopt the supplied theme tokens. Supply `--design` only when a design record exists and applies.

## Step 2: Live Browser Walkthrough (Optional when Playwright Is Present)

When browser execution is authorized and Playwright is available, choose relevant states and viewport sizes.

1. Render against local static HTTP or `file://` in a headless browser at **desktop (`1440x900`)** and **mobile (`390x844`)**.
2. Assert zero `console.error`, zero uncaught `pageerror`, and `document.documentElement.scrollWidth <= window.innerWidth` at both viewports.
3. Capture screenshots for every active `[data-state]` (`ready`, `empty`, `loading`, `error`), plus an open modal/drawer if present.

## Step 3: Fresh Blind Critique (`delegate` / `peer`)

An independent review can help assess visual finish or awkward layout when the owner authorizes it.

- **`peer` text/HTML review:** `peer` accepts bounded text or HTML/CSS source only (it has no filesystem access and cannot inspect images). Ask it to review markup hierarchy, ARIA/control labeling, token discipline, and copy friction without writer rationale.
- **Screenshot visual critique:** Route rendered desktop (`1440x900`) and mobile (`390x844`) PNG screenshots to a vision-capable fresh subagent via `delegate` or present them directly for operator review.

## Step 4: Three-Variant Escape Hatch (`--compare`)

When alternatives would help and the work is authorized, compare distinct candidates with the gate.

```bash
node ./scripts/frontend-gate.mjs --compare a.html b.html c.html --out compare.html --type landing
```

When visual inspection is permitted, review the comparison at relevant viewport widths and keep the selected design.
