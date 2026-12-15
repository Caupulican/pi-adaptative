---
name: explain-flow
description: "Create a flow film or living diagram of a process, design or plan. Import Mermaid, Graphviz DOT or plan files, then produce an animated HTML page or a video when requested. Use for an animated flow, a flow film or a living diagram."
triggers: ["flow film", "animated process diagram", "living diagram", "animate the workflow", "animated flowchart", "fluxograma animado"]
effects: [external-write, external-binary]
---

# Explain With a Flow Film

## How to use the skill

A flow film shows how work moves, waits, changes and ends. Use it when the requested deliverable calls for an animated flow. A plan or approval request alone does not require a film.

The tool is [scripts/flow-film.mjs](scripts/flow-film.mjs). Write a JSON spec using [the spec reference](references/spec.md). Use the requested or configured writing style for labels.

Use the real source for stations, wires and outcomes. Match the owner's design system when one applies. Run checks and render only within the task's authorized scope.

## North Star

The owner watches one loop and can say what the system does, where it can fail and what is not built yet, and every station, wire and outcome on screen is true to the real source.

## Core Sections

### The mechanism

A process is drawn as a circuit. Stations are joined by wires. Work items travel the wires, wait or are worked on inside stations, and end on a record or go back to where they came from. Everything repeats on one loop, so any frame can be drawn alone and the last frame meets the first. A loop may repeat in rounds: the same circuit runs again, a counter says which round it is, and a rail keeps what earlier rounds landed. Parts that are built but not proven, or only planned, sit in their own bands below, drawn dashed and then dotted. At rest the picture is line and text; a state colour appears only where something happens.

The same beat can show in more than one notation: a line of words or a row of a table lights while the station it names is busy, and a `lanes` shows every stay of the round at once. Use that when the owner must connect the picture to a procedure or to who does what.

Stations are a closed set, each shaped by what it does. Choose by function, not by look:

| Station | What it shows |
| --- | --- |
| `source` | The authors of work: one emitter per author. An item starts here and may come back here. |
| `queue` | Items wait or run side by side in slots, each with its progress. |
| `worker` | One item at a time, in named phases, with a mechanism: `scan` (read, measure), `stamp` (sign, approve), `turn` (build, transform), `braid` (merge, join), `focus` (review, judge). |
| `trial` | Several candidates are made, each is scored, one is kept. The kept one can travel on as a name. |
| `rail` | The record of what landed, newest first. A failure keeps its colour and can carry a mark. With `rounds` over 1 it keeps what the period landed, so the record grows. |
| `sweep` | A check that runs on a schedule. |
| `chain` | Named steps in order; as a list row it carries a tag and a name at the left. Modes: `step`, `fill`, `together`. |
| `tally` | A count shown as boxes, some crossed. By rounds: one box per round, the past crossed, the present lit. |
| `card` | Code, prompt or inspector lines in a framed box. A line lights for a phase or while another station works; with `collectFrom` it gathers matches from a `batch`. |
| `batch` | A row of items swept by a caliper, with matches emitted as beads and the set optionally narrowed across rounds. |
| `slots` | Numbered buffer, cache or heap cells that fill (`write`), exchange (`swap`) or feed later rounds. |
| `note` | Words only. A line can light while a station works, `cues` change the caption at timed beats, and `size` sets a title or closing sentence. |
| `table` | Rows of short facts, or ordered steps with numbers. A row can light while a station works. |
| `series` | One measure with one point per round: what the rounds add up to. It can read a trial's scores. |
| `lanes` | Who works when: one row per station, a bar per stay, on a track for one round, with a playhead at the round's time. It reads the storyboard, so it cannot disagree with the circuit. |

### Procedure

1. Read the real source first (code, config, the plan, the logs). List the stations, the wires and every outcome. Drop what the owner did not ask about.
2. State the arrival question in one sentence ("what happens to a change after it is pushed"). The film answers that question and nothing else.
3. Write the storyboard as journeys: who starts an item, where it goes, how long each stay lasts, and how it ends. Include one journey that fails if the real system can fail.
4. Write the spec. Place stations on the grid, declare a wire for every hop of every journey, give every worker the mechanism that matches its work.
5. For a process that repeats, narrows or carries state across rounds, give the spec `rounds` (and `vars` when an input changes each round). Use `trial` + `series` when rounds score candidates, or `card` + `batch` + `slots` when rounds narrow a scan or reuse state across steps. A `lanes` and a `tally` read the journeys directly, so they cannot disagree with the circuit.
6. When execution is permitted, use `node scripts/flow-film.mjs check <spec.json>` to inspect the timed storyboard and layout findings.
7. When permitted and available, render `sheet` and inspect it for overlap, clipping and misleading motion. Correct the spec as needed.
8. Render the requested output. `html` makes a page with pause and speed controls and `?t=<seconds>` for one instant. `video` produces MP4 and can also produce GIF with `--gif`.
9. When permitted, inspect the video with `ffprobe` and view representative frames. Report checks performed and any unverified output.
10. Reply with the file paths and a reading guide of one to three sentences.

### Start from a diagram or a plan

`node scripts/flow-film.mjs import <file> --out <spec.json>` reads Mermaid (`flowchart`, `graph`, `sequenceDiagram`, `stateDiagram`, alone or in a Markdown fence), Graphviz DOT, and a plan file (the object given to the `plan` tool: a title and steps with `id`, `do`, `uses`, `join`). Nodes become stations, edges become wires, independent branches run side by side while shared stations queue in order, and the command prints what the source notation could not carry. The result is a starting point: check the station kinds, shorten the words, set real timings, then go on from step 6.

### Plans and approval

If a film is requested for a plan, use the actual proposed steps and mark planned work in a `next` or `later` band. State relevant costs, files and risks in words alongside any approval question.

### Theme

The film uses the owner's identity. Pass `--theme-file <the owner's active harness theme file>` so it follows the theme the owner runs, or give the spec a `theme` with the product's own eight colour roles and font. The built-in themes (`matrix`, `paper`) are the harness's own. When the owner shows a reference they like, take its mechanism (how it explains) and restyle it from the owner's system: with the product removed, the result must not read as the reference.

### Scratch location

Artifacts are discardable local files. Write them to `${PI_EXPLAINERS_DIR:-${TMPDIR:-/tmp}/pi-explainers}/<slug>/`, or to the location the owner names. Never place them in tracked docs, and never commit them unless the owner asks. A render longer than 15 seconds runs as a managed background run.

## Anti-Patterns

- Do not invent a station, a wire or an outcome to make the picture look complete. Mark an unknown "unknown".
- Do not show a planned part as running. Fidelity tiers exist to keep that line.
- Do not copy another product's palette, glyphs, words or layout. Reuse the mechanism only.
- A layout check alone cannot prove that a film reads well. Report when visual review was not possible.
- Do not use colour alone to carry meaning: an outcome also has words or a mark.
- Do not put more than one idea in one film. Split a large system into a map and one film per part.

## Examples

- For a requested film of a plan, use the plan's actual steps and show a rejected check when relevant. Run permitted checks and state what the film does not show.
- "Turn this Mermaid flowchart into something better": run `import` on the file, read the notes it prints, replace generic workers with the right mechanisms, shorten the labels, render, and report what the Mermaid source could not carry.
- "Explain our release pipeline as an animation for the site": read the pipeline config, list stages and gates, storyboard one release that passes and one that fails a gate, put the stages that are not built yet in a `later` band, render an MP4 and a GIF, and report the `ffprobe` result.
- "Show how a file gets better round after round": start from [assets/round-loop.json](assets/round-loop.json), a loop that improves by rounds, and replace its stations and words with the real ones: a source, a worker, a trial where the candidates are compared, a worker, and a rail whose marks come from `{round}`. Keep its `rounds`, its round counter and its instruments: a `series` of the trial's scores, a `tally` by rounds and a `lanes`.
- "Compare a cold pass with a warm stateful pass across edits": start from [assets/stateful-workflow.json](assets/stateful-workflow.json), put the shared input in a `card` with `vars`, split left and right into the two `card` call paths, sweep each `batch` into its `collectFrom` card, show heap growth versus `slots` `swap` below, and compare stay durations on one `lanes`.

## Self-Check

- Does every station, wire, phase and outcome come from the source I read, with unknowns marked "unknown"?
- Did I report which checks and visual reviews ran, and what remains unverified?
- Is every part that is not proven or not built in a `next` or `later` band?
- Does the film use the owner's theme and no other product's look?
- Did I say which renderer ran, show the paths, and state what the film does not show?

## Known Gaps

- A PNG, a contact sheet and a video need `ffmpeg` built with librsvg (and libx264 for MP4). Without it the tool still writes the page and SVG frames, and says what is missing. The skill does not install tools.
- The video uses the fonts installed on the machine; the page uses the viewer's. Name a font the owner has when both must match.
- The importer lays a diagram out left to right in one band. A wide graph makes a wide canvas; a graph too wide for one picture must be split by hand.
- Mermaid diagram types other than flowchart, sequence and state are not read. Styling, notes and click handlers are reported, not carried.
- The host offers this skill to the main session only; a worker reports what it found and the main session makes the film.
- A `lanes` draws one bar per stay on one row: a `queue` that holds several items at once shows them one over another, so its row tells when the queue is busy, not how many items it holds.
