# Interactive Workbench

Human interactive sessions use a full-screen Workbench with the selected terminal theme, including Matrix. Unattended sessions retain their transcript layout.

The status band starts with one activity row. It shows the work in progress and its elapsed time, for example `● Working (8s)` or `● Bash (8s)`. The marker pulses and built-in working, thinking and subagent labels have a quiet accent sweep. Explicit `delegate wait` / `wait_many` calls show that the root is awaiting subagents. Extension indicators use the same row, and retries, admission waits and requests for input keep their own labels. Set `PI_REDUCE_MOTION=1` to keep the marker and text still while the clock continues to update.

## Screen layout

The conversation has the largest share of the screen. A title above it names the plan, goal, session or folder. An empty title takes no space. The **Decision graph** or **Chats** can share the conversation row when there is content and enough width. A message you wrote has an accent at its left edge. A routed answer names its author when the model changes.

The lower panel keeps current activity, the editor and session status together. The branch and pull request appear on the left, with the model and its thinking level on the right. `Shift+Tab` changes the thinking level. The editor starts with a short prompt and hints for shortcuts, commands, files and shell input. Press `?` on an empty editor or use `/hotkeys` for the keyboard guide. The guide reflects configured bindings. Optional extension widgets yield to active work and input as space shrinks.

In a small terminal, the active dialog can take the whole screen. Pickers use the available rows for the active choice and search input first. In `/settings`, press `Tab` when a page count appears to read the rest of a long description. Page Up and Page Down move by the visible choices. A project trust decision needs enough room to show the project path and the action.

### Arranging work

The work area contains the **Work plan** and **Team** inspector and an **Execution** pane. The default stacked layout gives work about 35% of available rows and reserves six conversation rows when space permits. Below 80 columns the work panes stack. An empty work area gives its space back to the conversation. New output scrolls inside its pane.

| Action | Default control |
| --- | --- |
| Switch between stacked and column layouts | `Alt+P` or the **Stacked** chip when in columns |
| Collapse or expand the work area | `Alt+O` or click its divider |
| Change work height | `Alt+=`, `Alt+-` or drag the divider |
| Hide or show the inspector | `Alt+I`, **Hide** or **Show plan** |
| Maximize Execution and restore the previous layout | `Alt+X`, **Maximize** or **Restore** |
| Change inspector or conversation width | Drag the divider between the panes |
| Hide or show the left pane | `Alt+G` |
| Narrow or widen the left pane | `Alt+,` or `Alt+.` |
| Switch graph view or return to the current step | `Alt+L` or `Alt+F` respectively |

The first manual height adjustment replaces the automatic split with a saved row count. The inspector starts at 30% and adjusts from 20% to 45%. The `workbench` settings persist `rows`, `collapsed`, `inspector`, `inspectorFraction`, `layout`, `conversationFraction`, `executionMaximized`, `previews`, `leftPane`, `graph`, `graphFraction` and `graphView`. A narrow or empty pane can temporarily give up its column without losing that preference.

### Reading the work

The status line identifies the session model. If a different model writes a reply, a single line above it identifies the model and route. This byline appears on the first routed reply after a user message and when the responding model changes. The saved `reply_route` restores it on resume.

Execution keeps the last cycle visible until fresh evidence arrives. The call bar names the tool, what ran and, where relevant, its producer. Output below the bar has a separate surface and line numbers. A diff keeps its own numbers. Shell output can link existing paths relative to the session folder or to a folder named by the command. A command with no output takes one row.

- Click a call bar to fold or unfold the result. Long previews show twelve lines and a control for the remaining preview. Scrolling up keeps the call and its position in view as new results arrive. The pane follows again at the bottom.
- A completed batch can contain errors or refusals. A warning identifies those outcomes even if the preview omits their detail. An interrupted action with uncertain execution and one that never ran have different labels. These summaries leave the recorded output intact.
- The check mark means the operation reported success. A dot marks an unconfirmed result. A running background task contributes to the background count until it finishes. A write preview can show the submitted text as a diff only after a successful receipt.
- The Execution heading counts actions and file changes. The `!` marker flags problems in the current cycle. A muted count records earlier error results and resets on session replacement. Use `/verification` and `/verify` to check what still blocks completion.
- Workspace changes appear together above the diff. The graph holds routine System One evaluations. A failed evaluation gets its own entry until a later verdict replaces it.
- A finished plan and idle team each fold to one row. Long plans prioritize blocked, failed, active and pending steps and show the hidden count. A retired worker leaves the active team while its binding and transcript remain available through `delegate list` and `transcript`.

The **Team** block is a hierarchy read from live state on every frame. **Decider** comes first: `◆ System One` with what it is judging and a running clock while an evaluation is in flight, or `◇` with its last verdict and label, or `ready` / `off`, or `no engine` on the warning tone when System One is configured for the session but no decision engine was supplied; beneath it who holds control (`decides next` while CONTROL is S1, `waiting for you` while a question is open, `root executes` otherwise). **Executors** follow: the root first (`●` while it is running, with its active model and current action) and then the standing members: persistent **Teams**, persistent **Bots** (the same list the Chats list draws, with each bot's state) and the **Subagents** lanes, specialists before workers. The members stay listed whichever pane the left side shows; while the Decision graph is drawn (it carries System One and the root) the block lists the members alone. **Routing** appears only while a routed choice is live: the router's choice for the root (`<tier> via model-router → <model> for root`) and each running worker's pinned profile (`profile <id> → <model> for <label>`); nothing is credited to the router that it did not choose.

## Mission Control

Press `Ctrl+Q` to open Mission Control. With retained workers, it shows one current assignment per specialist under Brain. The hierarchy follows agent parentage. Plan dependency order remains in the work overview. Each worker row shows its task, state, model and recorded spend when available.

Only workers executing an assignment count as **running**. A running worker can be using a tool or waiting for a provider response. The count alone cannot tell you how many models are generating tokens simultaneously.

| State | What it means |
|---|---|
| `queued` | The assignment is waiting to start. Press `Tab` to see the reason when available, such as a dependency or a file another worker is writing. |
| `leased` | The scheduler has reserved the assignment for a worker. Execution has yet to start. |
| `running` | The worker is executing the assignment. |
| `suspended` | Execution has paused, possibly until a retry is due. |
| `resuming` | Pi has received a resume request and is waiting for a fresh lease. |
| `awaiting verification` | The worker submitted a result and an independent check is pending. |

The Work overview counts retained specialists with no open assignment as `idle`. If a specialist starts another assignment while its previous result awaits verification, the live count includes that specialist once under the new assignment. The earlier result remains in task history.

Use `Up` and `Down` to select a worker, then `Enter` to inspect it. `PageUp`, `PageDown`, `Home` and `End` move through the tree. With Workbench mouse capture enabled, click a worker in the Team block or the Mission Control tree to open that assignment directly. Dragging selects text without opening a worker. A replaced assignment must be selected again.

`Tab` switches between the tree and the full goal, plan, verification and background-work overview. With no retained workers, the overview opens directly. `Escape` returns from worker details to the tree, and another `Escape` closes the inspector. `Ctrl+Q` closes the inspector from either view. `C` or `Alt+A` opens the persistent bot and team chat selector. In the tree, `Enter` inspects the selected worker.

For a native in-process worker, details show its available read and write scope, tools, working directory, isolation, recorded file changes, artifacts, verification and blockers. File changes come from retained outcome evidence. The conversation uses bounded pages of at most 32 messages and 48 KiB. It shows text and tool-call names, omits thinking blocks, and refreshes on worker events. It does not provide a token stream.

| Key in worker details | Action |
|---|---|
| `Up`, `Down`, `PageUp`, `PageDown`, `Home`, `End` | Scroll the current details page |
| `Left`, `Right` | Read the previous or next conversation page when available |
| `U` | Refresh the current conversation page |
| `M` | Compose a worker message, then `Enter` to send or `Escape` to discard |
| `I` | Request an interrupt for running or leased work, then `Enter` to confirm |
| `R` | Resume a suspended worker, then `Enter` to confirm |
| `F` | Focus an available managed Herdr worker pane |
| `B` | Request the recorded caller pane from Pi when a return binding is available |

Native worker messages, interrupts and resumes go through the existing worker lifecycle controls and permission checks. Each operation is pinned to the inspected session, task, agent and attempt. An assignment change disables its controls until it is selected again. These controls do not grant new filesystem or tool permissions.

Managed external CLI workers retain their conversations and input in their own terminals. Mission Control offers pane navigation for admitted `current-pane` collaboration jobs with verified bindings. Detached `managed-workspace` jobs use the existing [Herdr reattachment flow](pi-collaboration.md#peer-communication-and-reattachment). Focus checks the recorded controller and pane occupants before and after navigation. Herdr's focus operation is not atomic with those checks, so an uncertain result is reported and is never treated as verified focus.

After entering a worker terminal, use Herdr to select Pi again. `B` is handled by the Pi inspector only and is not a global shortcut inside another CLI. [Native collaboration permissions](pi-collaboration.md#ownership) still apply. A worktree separates working copies and does not confine an external CLI process.

## Decision graph

The pane left of the conversation is System One's live dashboard: it shows what the loop needed, what it did, where it is and what comes next, composed from canonical state on every frame — the operator projection and its **stage log**, the System One evaluation ledger, the router's foreground snapshot, lane records, the task's steps and the goal's requirements, verification obligations, the cycle's receipts, the lane's background tools and the questions asked. It is a projection, not a second state machine. Its running clocks tick on the lane's one-second ticker while the graph carries one; the only timer the graph owns is the animator's single 50 ms interval, which exists only while something moves (a carrier in flight, an unsettled spring) and is cleared when everything rests. The title's meta names the current stage and, after a repair, its loop (`build · loop 2`); with no stage it is blank (idle says nothing) or reads `delivered`.

The stage log derives one of ten stages from each published projection — `understand`, `plan`, `build`, `dispatch` (a non-root actor executing), `observe` (System One reviewing evidence), `verify`, `clarify` (a question to you), `repair` (a repair-class reason code or a block), `deliver`, `done` — and records every transition with its time, so a stage that runs twice keeps the accumulated time of its closed visits, while the ticking clock is only the current visit and starts again when that stage is entered. Entering `repair` increments the loop number. An idle session is not a stage: with no objective and no turn running, the log opens nothing, the graph reads "No task yet" and no clock runs; a turn without a goal is recorded as one `build` pass by the root, closed when the turn ends; a paused, limited or cancelled objective is idle the same way. Rows the placeholder projection wrote before this rule (`understand` with `no_objective`) stay in the ledger and are left out when it is read. Transitions are written to the agent directory's decision ledger (`state/decision-ledger.sqlite`, keyed by session id and working directory, append-only: rows settle, they are never deleted), Closed visits keep their durations across a restart. An open visit does not: the next read restarts that clock, so time the process was down is not counted as work. Sessions opened in the same directory never share a row. Every System One evaluation the session runs — the recording engine, the steering plane's checkpoints and System One's stage validations — starts and settles in the same ledger with its kind, consequence, model, outcome, verdict and bounded reasons.

Three views, switched by the one pill in the pane's title (it names the current view and steps List, Diagram, Lanes on click, at a fixed width so it never moves under the pointer) or `Alt+L`, and persisted (`workbench.graphView`, `diagram` by default):

- **List**: only the stages that occurred, in the order they were first entered. A closed stage shows its accumulated time and pass count. The current stage shows this visit's clock, which starts over when the stage is entered again, and names the loop (`build · loop 2`, `← now`); then the participants with their models, the routed choices, the evidence and check counts, the judge's last verdict and the `next →` action. A click on a stage (or on its node in the Diagram: the exact node under the pointer, not its row) opens its detail — the note, the reason code, the operator events recorded while the stage was open (at most six), and the evaluation in flight — and a second click closes it.
- **Lanes**: a live sequence diagram of the flow trace. The lifeline header stays pinned at the top of the pane while the arrows scroll beneath it (a pane too short for its header shows the header only). Lifelines run down the pane: you, System One, root and each worker by name (workers the width cannot hold fold into one `+N more` lifeline, least recently active first). A hand-over is an arrow between two lifelines, running spans are activation bars on a lifeline, and a settled System One judgment carries its result and a short ledger handle after the label (`verify (stall) #a1b2`). State survives without color: a settled edge is solid (`─`), an in-flight one dashed (`┄`), a claimed one (a delegation whose worker lane is still waiting) dotted (`·`), and an outcome is a label mark (`✗` failed, `!` needs review, `×` cancelled). Layout is cell-based and orthogonal, so it holds under wide ambiguous glyph width (`PI_AMBIGUOUS_WIDTH=wide`) at 48, 80 and 120 columns.
- **Motion**: Lanes draws one carrier glyph riding an arrow while it is in flight and for 600 ms after it settles; an arrow open for more than four seconds falls back to its static dashed form with the carrier stepping once per second on the work area's existing one-second clock. The Diagram's only motion is its focus bar (below). Motion is bounded: a single 50 ms timer exists only while something moves, each frame renews a short lease while a spring is unsettled, and the timer is cleared when everything rests. `PI_REDUCE_MOTION=1` draws no carriers and the focus bar jumps.
- **Diagram**: a drawing composed per task, never a fixed skeleton, built the way the handwired library builds interfaces: the model becomes one declarative tree of boxes, one pure layout function (a Clay-style row/column engine with fixed, fit and grow sizing, integer terminal cells, water-fill growth) places every box, and the placed boxes are painted onto a cell canvas whose line drawing merges junctions into tees and crossings. Cards: `YOU` (once a question was asked), `SYSTEM ONE` with what the decider is doing and its last verdict, the plan and loop (a card titled `loop N` or `↺ loop N` after a repair, one line per stage that occurred with this visit's clock on the current one), one card per participant (the root on its active model, each specialist and worker with its route, a capability being synthesized, a background tool), the `EVIDENCE` and `CHECKS` cards, and the goal's yes/no outcome with the repair loop and `next →`. Siblings sit side by side when the width holds them and stack when it does not, always joined by orthogonal edges with a bus; the edge into the current card takes the accent tone. Clicks are answered per node from the canvas's hit map, and only a node whose stage has detail is clickable. Motion is two springs (the top and bottom of a focus bar on the left edge) that slide and stretch the bar from the node the loop left to the one it entered; all motion state is one spring table owned by the pane, cleared when the objective changes or the pane was hidden.

The left pane shows either the Decision graph or the Chats list (Brain, persistent teams and bots); the **Chats** pill on the graph's title and the **Graph** pill on the Chats title switch between them. `Alt+G` hides or restores the whole left pane (`workbench.leftPane`), and `▾` on either title hides it. Existing `workbench.graph` settings still apply; the **Graph** pill shows the graph again. While the left pane draws nothing because the operator hid it, the conversation header offers **Show chats** or **Show graph**, naming what a click opens at the current width. Each side needs its own width beside a 60-column conversation (the graph 48 columns, so a 110-column zone; the Chats list 26, so 88); a side that cannot fit, or has nothing to draw, falls back to the other, and the pane folds, keeping both settings, only when neither fits. Like the work area, the graph takes no width until it has something to draw: a stage that ran, an open plan step or check, a peer finding or doubt, a question to you, a turn in flight or a flow event. A fresh session is the conversation alone; the graph appears with its first turn (the only moment the chat re-wraps for it) and stays for the session, and a resumed session shows it from the start because the stage log rehydrates from the decision ledger. With the mouse captured the wheel scrolls the pane (it re-centres on the current step only when that step changes, so your scroll holds; `Alt+F` or **Follow current** re-centres it at once), and dragging the rule between the graph and the conversation resizes it (25%–50% of the zone, `workbench.graphFraction`; a drag that returns to its origin restores the previous width and nothing persists until release).

## Operator POV bar

A single row at the top of the status band combines live activity with operator context. The clock and activity label come from the activity lane. The rest comes from the session's operator projection, the router, the semantic plane, and session metrics:

```text
● Ready for operator instructions                                          42 tok/s   $0.083   ◷ 4:32   [███▓▓▓▓▓░░░+░░░░!░░|] 38.4%
```

- **Activity** (left): the live subject and clock, plus the current plan step, concurrency and queue controls as space allows. When no activity is visible, the phase takes its place. A blocker or input request takes priority over metrics. At very narrow widths an alert can replace the live clock. A routine build caption is not repeated. A custom working indicator uses the same row: only its first visible line is shown when it wraps.
- **⇢ route**: shown only when something other than the session's own choice picked the model (`manual:<model>`, `<tier> via model-router`, `escalated→<model> via model-router`); the default (direct) is silence. The model itself is on the status line.
- **Worker counts** show the [current assignments](#mission-control) by state. For example, `⚙ 2 running · 1 queued` means two workers are executing and one is waiting to start.
- **peer findings**: `N peer findings` on the warning tone, only when there are some.
- **◎ n/m**: an unfinished goal, as the count of satisfied requirements over all of them (`◎` alone while it has none), on the accent tone while it runs and the warning tone while it is paused, blocked or usage limited. Nothing else is written; the activity lane names the goal (`goal`, `goal paused`). It is kept as long as a failed CI, the last facts to drop.
- **System One**: named in words and only when it is doing or needing something: `◆ System One judging` while an evaluation runs, `System One degraded · <reason>` when the last one failed, `System One no engine` when it is configured for the session but no decision engine was supplied, `System One · N uncertain` while uncertain judgments are open. A healthy, idle or off System One says nothing.
- **watching n**: the session's live watch routines (armed conditions waiting on a file, process, port, command or page), the count muted after its dim label (`monitorando n` in pt-BR), drawn only while there is at least one; it drops early.
- **CI**: the last continuous-integration run of the branch's pushed commit (the verdict the pre-push watcher records in `<git-common-dir>/pi-ci/<branch>.json`), shown only when it needs attention: `CI running` or `CI failed`. A passing or unknown run is not drawn. A watcher that died and left its record `pending` is detected (its recorded pid is gone, or an old record without one outlived any CI run) and not drawn as running. While the session's CI event source is active (`proactivity.ciEvents`, default on), it observes that revision and records the finished run's outcome, so the bar never says `running` for a run that finished. The bar itself reads only the local record.
- **tok/s**: output tokens per second of the latest run, over the time assistant messages were streaming (tool time is not generation), updated as each message ends.
- **$**: the session's canonical current cost, with `(sub $…)` for spawned cost when present.
- **◷ m:ss**: the time left on the provider's prompt cache for the last request, ticking each second, then `◷ cold`; shown only for providers with a published cache lifetime (Anthropic's 5 minutes, or one hour with long retention), never guessed.
- **gauge**: the context window as a 20-cell bar in block shades (cached `█`, used `▓`, free `░`, the same family as the thinking meter) and its percentage. Marks show where compaction acts: with self-compaction on, notice `+`, warning `!` and forced `|`; otherwise the one automatic-compaction trigger the session is configured with, as `|`.

The activity or phase leads on the left. Secondary facts anchor to the right. On a narrow terminal, these facts give up space first so the live clock or an actionable alert remains readable.

The conversation viewport never emits the OSC 133 prompt-zone marks that the inline transcript components carry: a terminal may treat one as "a prompt starts here" and move the cursor to column 0, which corrupted framed rows in Herdr, and the alternate screen has no scrollback for those marks to navigate.

## Reading and copying

**Shell scrollback and session history are separate.** The full-screen workbench runs in the terminal's alternate screen. The shell and its saved lines return when you leave Pi. A repaint leaves those lines alone. Use Conversation or Transcript to read earlier Pi output while the workbench is open.

By default `workbench.mouse` is `"on"`. The wheel scrolls the pane under the pointer, including the open action transcript. Drag inside a pane to select and copy text on release. Right-click pastes text into the editor. `Alt+M` gives the terminal its native selection and paste controls and persists that choice. The status line shows the configured key for taking the mouse back when space allows. Other dialogs temporarily release the mouse. Terminal emulators vary in how they handle the wheel on the alternate screen.

- In **Conversation**, use `Alt+PageUp` and `Alt+PageDown` to travel without changing editor history. Scrolling up enters **Reading**. `Ctrl+End` or **Latest ↓** returns to live output.
- In **Execution**, `Ctrl+PageUp` and `Ctrl+PageDown` page through the retained previews. Reaching the last page resumes following new evidence.
- Use `Ctrl+T` or the **Transcript** control for actions and results. The transcript keeps its own position. Use the wheel, arrow keys, Page Up, Page Down, Home or End. Escape closes it and returns to the conversation where you left it.
- On the root branch, both readers can fetch earlier saved pages. The conversation skips pages containing only hidden actions. A loading label indicates a pending read. Reversing direction cancels stale travel. If a page fails to load, another scroll can retry it. An individual archived record over 96 KiB can appear as a placeholder.
- A short conversation sits immediately above the editor. While reading, the workbench tracks the entry at the top through incoming messages, live history eviction, wrapping and same-branch compaction. A branch change starts a new view.
- Selection starts when the pointer moves. The visible text then stays still while work continues. `Ctrl+X` copies that selection again. The session tree handles its own copy shortcut.
- A run with a failed check ends with its answer and a warning (`Verification remains unresolved …`). The **Checks** block shows the command and directory for each recorded failure. Later answers appear normally, but unresolved checks block `goal complete`. Use `/verify` to list them and `/verify show <id>` to inspect one. A passing rerun clears the same check. You can also dismiss known checks with `/verify dismiss <id|all> [note]`. Pi records dismissals in the conversation and never counts them as passing tests.
- `/verification` lists semantic findings. A goal refusal names the command for each kind of blocker, even if a check and a finding share an ID. If you turn off System One during a session, you can still inspect retained findings and use `/verification waive <id> <reason>`. The waiver records a decision without running the evaluator or creating proof.
- If the verification history fills up and loses some failure IDs, `/verify` shows `_verification_overflow`. This warning still blocks completion after reruns or `/verify dismiss all`. To acknowledge the missing IDs, use `/verify dismiss _verification_overflow [note]`. This clears only the warning.
- `Alt+C` copies conversation prose and answered questions from the active chat. For the root it includes saved branch history beyond the visible window. Switching to a bot or team changes the copy source. An outdated copy is discarded if its target changes. Copies above 10 MiB are refused. Use `/export` for a larger root transcript.
- `/peer status` separates saved reviews that need a decision from attempts with no saved report. An unfinished attempt can block a repeat review of the same work. Check whether it is still running before deciding how to resolve it.
- Questions open in the editor slot. The active option, its title and its help stay visible as space permits. A request that stopped before reaching the user does not create a waiting prompt.

The keybinding manager owns `app.conversation.*`, `app.transcript.*`, `app.execution.*`, `app.inspector.toggle`, `app.workbench.*`, `app.graph.*` and `app.mouse.toggle`. The active editor or modal owns its own input.

Terminal-native selection cannot notify the application to pause; the application-owned drag selection (mouse captured) does pause. Clipboard transport uses the existing platform clipboard/OSC 52 adapter; remote terminal support varies.

## Talking while it works

- Enter while the model is working queues **steering** for the next model turn after the running tool batch. The default sends all queued steering together. With `steeringMode` set to `"one-at-a-time"`, one message goes through per turn. Type `>>` before a **follow-up** or use `Alt+Enter` where the terminal passes it through. Follow-ups wait until the run ends.
- Use `>> /new project` to send those words as a follow-up. Only a direct `/new project` starts a session.
  Text addressed to `@root` or `@brain` also stays a message. History and restored drafts keep that distinction.
  Submit a skill or prompt template directly to expand it. A slash after `>>` or a root address stays literal.
  Alt+Enter still runs registered extension commands during compaction.
- The live row shows how many messages are queued and when they can go. Controls follow the active chat and current operation.
- When **Send now** is available, Enter on an empty editor interrupts the current turn and submits the queued messages together, steering first and then follow-ups, including images. The combined message stays literal. Extension commands stay queued separately. The log records `Operation aborted (send now)`.
- If submission fails before delivery, return to Root to recover the original draft and images. Switching sessions before submission leaves the unsent messages with the original session. If delivery is uncertain, check the original session before resending.
- `Escape` still interrupts and restores the queued text to the editor without sending it; `Alt+Up` recalls queued text for editing.
- During compaction the queue waits. Send now becomes available again only when the active chat can accept those messages.

## File effects and limits

Edit diffs, written content, command results and failures appear above conversation. Routine reads stay in the action transcript. Explicit user shell commands remain visible in the upper band.

After foreground `bash` or `python` tools finish, a read-only Git observation can reveal silent file effects. It is an event-triggered workspace comparison, not a watcher, completion detector, attribution mechanism, or proof of a clean worktree. Unchanged pre-existing changes are excluded when a baseline is available. If execution overlaps the initial snapshot, the UI says that displayed changes may predate the task. Current patches may include prior or concurrent edits.

Observations are bounded to 128 dirty paths, 32 diff paths, 256 KiB per Git response, two seconds per Git command, and 64 KiB per small-file read. Larger files use metadata. Ignored files and changes outside the current working directory are not observed. Non-Git directories and budget failures produce a notice instead of a clean-workspace claim. File effects arriving after completion still update the folded receipt.

Conversation rendering visits visible entries lazily and retains up to 2 MiB of derived row-cache text. Saved history is loaded by page as the reader moves. A page can contain up to 32 records or 512 KiB. An individual visible message can still be expensive to format. Execution retains a bounded number of previews per cycle. Set `workbench.previews` between 4 and 200. The default is 24.

## Verification

The harness includes terminal repaint, saved-history navigation, pane layout, selector, clipboard routing, queue and tool-result contracts. The [workbench review and acceptance guide](../../../docs/UI_POLISH_workbench.md) covers emulator-specific checks for keyboard, wheel, selection, images, theme contrast and shell scrollback.
