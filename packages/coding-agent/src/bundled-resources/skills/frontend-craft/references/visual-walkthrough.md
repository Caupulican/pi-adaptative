# Visual Verification and Browser Walkthrough

Run checks in order of cost and certainty. Never rely on unverified HTML edits.

## Step 1: Zero-Install Static Gate (`scripts/frontend-gate.mjs`)

Run immediately after writing or modifying HTML/CSS (works offline with pure Node.js):

```bash
node ./scripts/frontend-gate.mjs path/to/page.html --type app --design DESIGN.md
```

Fix every `error` (`R00`, `R01`, `M01`–`M04`, `C01`–`C02`, `D01`–`D04`) before moving to visual checks. Use `--audit` when inspecting an existing external page that does not yet adopt theme tokens (`R00`).

## Step 2: Live Browser Walkthrough (Optional when Playwright Is Present)

When the target workspace has Playwright installed (do not install packages without owner approval):

1. Render against local static HTTP or `file://` in a headless browser at **desktop (`1440x900`)** and **mobile (`390x844`)**.
2. Assert zero `console.error`, zero uncaught `pageerror`, and `document.documentElement.scrollWidth <= window.innerWidth` at both viewports.
3. Capture screenshots for every active `[data-state]` (`ready`, `empty`, `loading`, `error`), plus an open modal/drawer if present.

## Step 3: Fresh Blind Critique (`delegate` / `peer`)

Never review your own layout solely with writer bias. When judging visual finish or diagnosing awkward layout:

- **`peer` text/HTML review:** `peer` accepts bounded text or HTML/CSS source only (it has no filesystem access and cannot inspect images). Ask it to review markup hierarchy, ARIA/control labeling, token discipline, and copy friction without writer rationale.
- **Screenshot visual critique:** Route rendered desktop (`1440x900`) and mobile (`390x844`) PNG screenshots to a vision-capable fresh subagent via `delegate` or present them directly for operator review.

## Step 4: Three-Variant Escape Hatch (`--compare`)

If two repair passes fail to fix layout tension or aesthetic flatness, stop patching incrementally. Produce three genuinely distinct structural candidates (`a.html`, `b.html`, `c.html`) and generate a side-by-side comparison board:

```bash
node ./scripts/frontend-gate.mjs --compare a.html b.html c.html --out compare.html --type landing
```

Inspect `compare.html` side by side on desktop and mobile widths, pick one winner, and delete losing drafts.
