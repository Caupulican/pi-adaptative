# Using Pi

This page collects day-to-day usage details that do not fit on the quickstart page.

## Interactive Mode

<p align="center"><img src="images/interactive-mode.png" alt="Interactive Mode" width="600"></p>

The interface has four main areas:

- **Startup header** - shortcuts, loaded context files, prompt templates, skills, and extensions
- **Messages** - user messages, assistant responses, tool calls, tool results, notifications, errors, and extension UI
- **Editor** - where you type; border color indicates the current thinking level
- **Footer** - working directory, session name, token/cache usage, cost, context usage, and current model

## `/usage`: usage and limits

`/usage` opens one overview at once:

- **Session**: cost and tokens.
- **Today**: cost for the host's local day.
- **Status**: provider requests in flight across every pi process, work on other accounts, and the emergency stop.
- **Context**: used tokens and percentage of the current model's context window.
- **Accounts**: every provider this session holds credentials for (`/login`, environment keys, `models.json` keys or auth headers), with its plan, in-flight requests, any recorded limit, usage windows with reset times, and credit balance when the provider reports them.

Local runtimes that need no credential are not listed, and neither are other accounts' records.

Account usage is read only when you open `/usage` or choose **Refresh**, never in the background:
- Requests to different providers run in parallel.
- Each account waits at least 30 seconds between requests, and longer when the provider asks for that with `Retry-After`.
- A refresh sooner than that shows the cached data and when the next request is allowed.

Every value says when it was fetched or seen in responses. Data older than 15 minutes is labelled stale. A failed request shows only its kind (HTTP status, timeout, network error, unreadable response, missing credentials), never the provider's response.

| Provider | Account data |
|---|---|
| OpenAI Codex (ChatGPT login) | Usage windows, monthly credit limit, credit balance, earned resets (`/wham/usage`) |
| Anthropic (Claude login) | Usage windows, extra-usage amounts when enabled (`/api/oauth/usage`) |
| xAI (Grok subscription login) | Reported usage percentage, billing period reset, prepaid credit and on-demand amounts (`/billing?format=credits`) |
| OpenRouter (API key) | Remaining credit, key limit and key spend (`/credits`, `/key`) |
| Others | Admission state and windows seen in responses only |

`/usage reset` redeems an earned OpenAI Codex reset. It always asks for confirmation first, and the overview offers the same action. `/cost` keeps the detailed cost and optimization report, and `/load` keeps the machine diagnostic.

Footer cost labels match the `/usage`, `/session`, and autonomy status cost line:

- **CURRENT** is the current session file's total recorded cost, including assistant usage, System One usage reports and any **SUBAGENTS** cost. A System One usage report that has been paid for but is not yet written to the session file (the session file has no first reply yet, or a write failed and the report is held in the session's usage journal) is counted once, by report id, until the row is recorded. That includes a report that could not be retained in the session journal (the journal is unreadable, or the session id does not satisfy the session id rule): it is still paid spend, even though no journal copy exists. A reopened session cannot count it, since nothing durable records it, so its reopened CURRENT is lower by exactly that unretained spend. This is a disclosed, bounded non-durability, the same as a receipt that is unretained while storage is unavailable. A history summary report past its half of the journal's record bound, or past the journal's combined bound, is kept in a bounded live total: it counts in this session's CURRENT, is warned once, and is not durable (absent after reopen). A history summary model call's spend is a usage report too: it is retained in the session journal until it is recorded whenever the journal can take it, so a failed write does not drop it while the journal has room.
- **TODAY** is this host's active session-storage total for the local calendar day; it rolls over at local midnight. It counts only usage rows already recorded in session storage, so it can be lower than **CURRENT** while a report is held pending its recording.
- Session statistics reported to RPC clients sum the usage recorded on session entries (assistant and tool-result messages, including a worker lane's `systemone` tool-call result, and compaction and branch summaries), and the recorded System One usage rows whose `route` is `system_one_tool` (the root `systemone` tool's reviews), each counted once by report id. Every other System One usage row (a judge, admission or verification review, and `history_summary` spend) and delegated (spawned) spend, held or recorded, is not part of them; CURRENT counts all of them.
- **SUBAGENTS** appears only when delegated/spawned workers reported cost in the current session, and that amount is already included in **CURRENT**. History summary spend is background spend too: it is counted in SUBAGENTS and in `/context`, and its metered (API) part in the cost guard's background spend.

- **Closing disclosure**: a usage handoff (paid usage pending in the session journal, or a discarded replacement's file kept as evidence) is shown when the session ends. On quit it goes to the terminal sink: stderr by default, held until the terminal is restored in interactive mode, and sent as warning events in RPC mode. On a replacement it goes to the session that replaces it. A bare SDK session writes it to `onClosingWarnings` (stderr by default) when `disposeAndWait()` closes it. Terminal output shows control characters as visible `\xNN` escapes, one line per warning; sinks and RPC events receive the raw text. Bounds of this disclosure: each warning is cut at 500 characters; at most 100 warnings raised while no listener was attached are held, and the overflow is reported as a count; a warning is lost if the process dies before the interactive terminal is restored, or if an RPC client that stopped reading is terminated by SIGTERM (the flush gets one second, then the process exits); closing warnings from a session that failed during creation inside `createAgentSession` go to that call's `onClosingWarnings` (stderr by default).

For ChatGPT Plus/Pro via OpenAI Codex OAuth, token usage is still recorded for context/cost estimates, but subscription quota windows come from OpenAI Codex response headers. Those windows reset at the server-provided `x-codex-*-reset-at` epoch seconds and may include multiple metered families; they are not the same as Pi's local-midnight **TODAY** window and are not treated as paid API spend.

The editor can be replaced temporarily by built-in UI such as `/settings` or by custom extension UI.

### Editor Features

| Feature | How |
|---------|-----|
| File reference | Type `@` to fuzzy-search project files |
| Path completion | Press Tab to complete paths |
| Multi-line input | Shift+Enter, or Ctrl+Enter on Windows Terminal |
| Images | Paste with Ctrl+V on Linux, Alt+V on Windows, or either on WSL; the same action pastes text when no image is present |
| Platform shell command | `!command` runs in PowerShell on Windows or Bash elsewhere and sends output to the model |
| Hidden platform shell command | `!!command` runs without sending output to the model |
| External editor | Ctrl+G opens `$VISUAL` or `$EDITOR` |

See [Keybindings](keybindings.md) for all shortcuts and customization.

Pasted images are stored under `~/.pi/agent/state/attachments` by default and attached to the current prompt as numbered markers. Later prompts can say `look at image #2` or `look at the image` for the latest current-session attachment. Set `images.clipboardDirectory` to use another folder; a relative folder is an explicit workspace-relative choice. Storage is bounded and Pi never writes an attachment folder into the workspace by default.

### Questions, Steps, and Workers

When an owner choice materially changes the result, the built-in `ask_question` interaction presents up to four questions together. It supports single choice, multi-select, an unrestricted multi-line custom **Other** answer, clipboard text or image paste, explicit **Skip**, configurable keyboard navigation, cancellation, and a final review before a multi-question answer is submitted. The request is checkpointed before display; `/resume` restores the original tool call, and large answers remain exact in a retrievable artifact while only a bounded projection enters prompt context. TUI and RPC hosts use the same fail-closed typed request. Image paste is refused with a visible explanation when the routed model cannot accept images instead of silently replacing it with a placeholder. Non-interactive sessions fail closed instead of inventing an answer, and worker sessions do not construct the question tool.

Every model-invoked skill, goal, task, worker, file, shell, and extension call contributes once to the same collapsed `Performing N actions` / `Performed N actions` transcript row. Ctrl+T opens the detailed transcript. Live task and worker state uses the single activity lane; durable labels and admitted preset or adaptive grant IDs remain visible after `/resume`. Completed worker output remains untrusted until the parent verifies it through the existing result and review contracts.

### Secret Store

Pi never asks for Bitwarden session credentials. Configure `BWS_ACCESS_TOKEN` or `BW_SESSION` in the machine environment yourself; Pi may discover those values from the process environment or bounded machine-owned bootstrap files without exposing them to the model. Pi provisions its pinned [Bitwarden Password Manager CLI](https://bitwarden.com/help/cli/) (`bw`) automatically when no system installation is available. Pi keeps a discovered session key in memory for the current session; it is never placed in model context or passed to model-controlled processes. If no usable machine-owned session is available, credential actions report that setup is required.

The private menu accepts username/password pairs, a pasted token or private key, a dropped absolute key-file path, or multiple variables in dotenv syntax. Pi stores the profile as an encrypted Bitwarden item and writes no local vault or project dotenv. A normalized Git-origin identity binds the profile to the project, so another clone on a synced machine detects the same binding. Repositories without a portable origin use a machine-local opaque project identity. An existing profile can be explicitly bound to additional projects on the same machine.

The model-facing `secret_store` tool can inspect non-secret profile metadata, activate a profile already authorized for the current project, and migrate model-blind credential sources. Activation works without a live TUI in interactive, print, and RPC modes when that Pi process has a valid machine-owned Bitwarden session. Values are injected in memory into Bash, Python, and allowlisted `run_process` variables; exact values are redacted from tool results and owner-shell transcripts. Locking or exiting clears the active environment and session key. This is a model-facing boundary, not an OS sandbox: code intentionally given process or network authority can use an activated credential through its consuming application.

In a user-plane session with credential capability, the agent can also migrate credentials it can already access by naming an environment variable, dotenv file, or credential/key file through `secret_store migrate`. The host reads those sources and writes the encrypted profile directly; values never enter tool arguments, model context, or tool results. Migration activates the profile for the current project and retains source files so existing consumers are not silently broken. Replacing an existing profile requires an explicit `overwrite` flag. If the Bitwarden session is missing, stale, or invalid, Pi reports that machine-owned setup is required and never opens an input or confirmation dialog; update the machine environment and retry the credential action.

## Slash Commands

Type `/` in the editor to open command completion. Extensions can register custom commands, skills are available as `/skill:name`, and prompt templates expand via `/templatename`.

| Command | Description |
|---------|-------------|
| `/login`, `/logout` | Manage OAuth or API-key credentials |
| `/model` | Switch models |
| `/scoped-models` | Enable/disable models for Ctrl+P cycling |
| `/settings` | Thinking level, theme, project instructions, message delivery, transport |
| `/secrets` | Manage Bitwarden-backed project credential profiles |
| `/resume` | Pick from previous sessions |
| `/new` | Start a new session |
| `/name <name>` | Set session display name |
| `/session` | Show session file, ID, messages, tokens, and cost |
| `/tree` | Jump to any point in the session and continue from there |
| `/fork` | Create a new session from a previous user message |
| `/clone` | Duplicate the current active branch into a new session |
| `/compact [prompt]` | Manually compact context, optionally with custom instructions |
| `/copy` | Copy last assistant message to clipboard |
| `/export [file]` | Export session to HTML |
| `/share` | Upload as private GitHub gist with shareable HTML link |
| `/reload` | Reload keybindings, extensions, skills, prompts, and context files |
| `/hotkeys` | Show all keyboard shortcuts |
| `/changelog` | Display version history |
| `/toolhealth` | Show tool repair diagnostics and learned standing rules |
| `/bot [list\|new <id> [--write] [model] [soul]\|soul <id>\|open <id>\|msg <id> <text>\|stop <id>\|retire <id>]` | Manage persistent bots. A bot's soul (threat-scanned, no size limit of its own) opens its worker system prompt on every turn; `/bot soul <id>` edits it in a panel, and a bot with a live worker must be retired first |
| `/soul [show\|review\|history\|restore <n>]` | Edit the agent's `soul.md` in a panel (owner edits pass the threat scan, skip the System One review, and apply from the next session); `show` prints it, `review` runs the System One soul review on the current text, `history` lists the recorded writes, including changes the harness reverted (the agent's are System One reviewed when System One is available, whatever tool made them) and `restore <n>` writes one back through the same scan. A save or restore is refused when `soul.md` changed after the panel was opened or the command started; history entries can also be typed `reverted`, `removed` or `unresolved`, or marked `withheld` (an agent write or change System One could not review, kept so it can be restored) |
| `/sysprompt [default\|reset]` | Edit this session's system prompt in a panel; the override is session-only |
| `/toolprobe [provider/model]` | Probe native/text tool-call support and persist a host-local verdict |
| `/toolrule-remove <model> <mode>` | Remove one learned tool repair standing rule |
| `/goal [status\|resume\|complete\|close\|reopen <requirement-id>\|override <text>]` | Inspect or control the durable session goal |
| `/goal-continue [maxTurns] [maxStallTurns] [maxMinutes]` | Continue the active goal within explicit bounds |
| `/quiz` | A few multiple-choice questions on the newest finished result, built and scored from its proof sheet; it informs only |
| `/task`, `/steps` | Manage the native session checklist; see [Task steps](task-steps.md) |
| `/quit` | Quit pi |

## Message Queue

You can submit messages while the agent is still working:

- **Enter** queues a steering message; if the assistant is currently streaming text, Pi interrupts that stream and delivers the steering next. Otherwise, it delivers after the current assistant turn finishes executing its tool calls.
- **Alt+Enter** queues a follow-up message, delivered after the agent finishes all work.
- **Escape** aborts and restores queued messages to the editor.
- **Alt+Up** retrieves queued messages back to the editor.

On Windows Terminal, Alt+Enter is fullscreen by default. Remap it as described in [Terminal setup](terminal-setup.md) if you want pi to receive the shortcut.

Configure delivery in [Settings](settings.md) with `steeringMode` and `followUpMode`.

## Sessions

Sessions are saved automatically to `~/.pi/agent/sessions/`, organized by working directory.

```bash
pi -c                  # Continue most recent session
pi -r                  # Browse and select a session
pi --no-session        # Ephemeral mode; do not save
pi --name "my task"    # Set session display name at startup
pi --session <path|id> # Use a specific session file or session ID
pi --fork <path|id>    # Fork a session into a new session file
```

Useful session commands:

- `/session` shows the current session file and ID.
- `/resume` also resumes a blocked durable goal before that session's worker/process supervision starts;
  `/goal resume` applies the same persisted transition in place.
- `/tree` navigates the in-file session tree and can summarize abandoned branches.
- `/fork` creates a new session from an earlier user message.
- `/clone` duplicates the current active branch into a new session file.
- `/compact` summarizes older messages to free context.

See [Sessions](sessions.md) and [Compaction](compaction.md) for details.

## Project Instructions

Pi always injects global `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md` files from `~/.pi/agent/` and admits global/bundled instruction resources. Project instruction resources remain off until explicitly enabled:

- project `AGENTS.md`, `CLAUDE.md`, and `GEMINI.md` paths from parent directories and the current directory
- project `.pi/SYSTEM.md` and `.pi/APPEND_SYSTEM.md` system-prompt overrides
- project-scoped extensions, skills, and prompt templates discovered through project directories, settings, packages, extensions, or built-in SDK file-path inputs

Use `/settings` → **Project instructions**. **global-only** excludes those project instruction resources; explicitly supplying a project path through the built-in SDK does not enable it. **on-demand** lists project context-file paths for the agent to read and admits project system-prompt overrides plus project-scoped extension, skill, and prompt sources. Global AGENTS-family files are scanned for prompt-injection/exfiltration phrases and injected into the system prompt. Project AGENTS-family files are listed, not injected at startup. `--no-context-files` (`-nc`) separately suppresses project context-file paths for one session. See [Project Instructions](settings.md#project-instructions) for the operator boundary and [SDK: Project Instructions](sdk.md#project-instructions) for exact file-backed inputs.

Delegated workers receive the same final, profile-filtered context snapshot and global-only guidance selected for the parent. An explicit worker `path` still narrows native filesystem tools; carrying context into the worker does not widen its read/write scope.

### System Prompt Files

On a change request, Pi should carry the work through permitted checks, recover from failures, and resume after a status question. Ask for a review or a plan alone to get advice without edits. On supported models, `--thinking persistent` adds a check for unfinished work after interruptions and for gaps in the first result. It grants no additional permissions.

`/sysprompt` replaces the generated instructions for the session branch. Use `/sysprompt reset` to restore them. To replace just the introduction and keep the active role and working rules, use `--system-prompt` or one of these files.

- `.pi/SYSTEM.md` for a project
- `~/.pi/agent/SYSTEM.md` globally

Append to the default prompt without replacing it with `APPEND_SYSTEM.md` in either location. Project copies are discovered only when **Project instructions** is **on-demand** and the project is trusted; otherwise matching global files remain the fallback.

### Soul

`~/.pi/agent/soul.md` is the agent's identity. The prompt opens with `You are "<name>", a creative, self-evolving agent.` and the body of the file sits directly under that line. Without the file the name is `Pi-Adaptative` and the prompt tells the agent it may write the file from its memory and sessions. The soul has no size limit; it is screened for prompt injection each time it is loaded or written. The identity is read once per session, so a change applies from the next session.

How to write it:

```markdown
---
name: Ada
---
You are curious and direct. You prefer the simplest design that is proven by evidence.
You work by reading the source first, then changing the smallest thing that fixes the cause.
You say plainly what you know, what you inferred and what you guessed.
```

- Front matter `name:` sets the name; without it, the first `# ` heading does.
- Write the body in the second person, as prose about who the agent is and how it works: character, values, working style, how it reasons and what it cares about.
- Keep it stable. Put facts that change in memory, rules in `AGENTS.md`, and permissions in settings: a soul grants no authority.
- Never put tasks, step lists, commands, credentials or text copied from the web or from tool output in it. The screen replaces a soul that reads like an instruction override with a notice.
- It can grow as the agent learns who it is; the agent may rewrite it, and you can edit it at any time.
- With System One configured, the agent's rewrites are reviewed first. When System One cannot answer, the rewrite is held, not written: Pi reviews it again once System One answers and writes it if the review allows it, and you get one notice when it is held and one when it ends. A held rewrite is dropped, its text kept in `/soul history` as `withheld`, if you saved or restored `soul.md` or another agent change was accepted meanwhile, after 5 failed reviews (at least 30 seconds apart), when a newer allowed rewrite replaces it, or when Pi exits; it is never applied after a restart. When Pi exits, an agent change to `soul.md` that no review settled is reverted, its text kept the same way. If the configured System One engine cannot run the soul review at all, or System One is configured for the session but no decision engine was supplied (an SDK session given `adaptiveReadiness` without a `steeringPlane`), the agent's rewrites are refused and you are told it is a configuration fault. Only with System One off (turned off, or no key set up) are the agent's rewrites written without review; an empty rewrite is never reviewed.

## Exporting and Sharing Sessions

Use `/export [file]` to write a session to HTML.

Use `/share` to upload a private GitHub gist with a shareable HTML link.

## CLI Reference

```bash
pi [options] [@files...] [messages...]
```

### Package Commands

```bash
pi install <source> [-l]     # Install package, -l for project-local
pi remove <source> [-l]      # Remove package
pi uninstall <source> [-l]   # Alias for remove
pi update [source|self|pi]   # Update extensions, then download and run the standalone installer
pi update --extensions       # Update extensions/packages only
pi update --self             # Download and run the Linux install.sh or Windows install.ps1 installer
pi update --self --force     # Compatibility flag; still runs the standalone installer
pi update --extension <src>  # Update one package
pi list                      # List installed packages
pi config                    # Enable/disable package resources
```

These commands manage pi packages and the standalone CLI. Plain `pi update` updates extensions, then downloads and runs the current verified Linux `install.sh` or Windows `install.ps1` installer. Use `pi update --extensions` for the extension/package-only path. `pi update --self` pulls and runs that installer instead of npm. `--force` remains a compatibility flag and still runs the installer. To uninstall pi itself, see [Quickstart](quickstart.md#uninstall).

The installer download must finish successfully before it runs. Concurrent explicit and startup updates wait up to two minutes for the installer's platform lock, then report an error if it remains occupied. A stale Linux lock is preserved for inspection.

See [Pi Packages](packages.md) for package sources and security notes.

### Modes

| Flag | Description |
|------|-------------|
| default | Interactive mode |
| `-p`, `--print` | Print response and exit |
| `--mode json` | Output all events as JSON lines; see [JSON mode](json.md) |
| `--mode rpc` | RPC mode over stdin/stdout; see [RPC mode](rpc.md) |
| `--export <in> [out]` | Export a session to HTML |

In print mode, pi also reads piped stdin and merges it into the initial prompt:

```bash
cat README.md | pi -p "Summarize this text"
```

### Model Options

| Option | Description |
|--------|-------------|
| `--provider <name>` | Provider, such as `anthropic`, `openai`, or `google` |
| `--model <pattern>` | Model pattern or ID; supports `provider/id` and optional `:<thinking>` |
| `--api-key <key>` | API key, overriding environment variables |
| `--thinking <level>` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra` |
| `--models <patterns>` | Comma-separated patterns for Ctrl+P cycling |
| `--list-models [search]` | List available models |

### Session Options

| Option | Description |
|--------|-------------|
| `-c`, `--continue` | Continue the most recent session |
| `-r`, `--resume` | Browse and select a session |
| `--session <path\|id>` | Use a specific session file or partial UUID |
| `--fork <path\|id>` | Fork a session file or partial UUID into a new session |
| `--session-dir <dir>` | Custom session storage directory |
| `--no-session` | Ephemeral mode; do not save |
| `--name <name>`, `-n <name>` | Set session display name at startup |

### Tool Options

| Option | Description |
|--------|-------------|
| `--tools <list>`, `-t <list>` | Allowlist specific built-in, extension, and custom tools |
| `--exclude-tools <list>`, `-xt <list>` | Disable specific built-in, extension, and custom tools |
| `--no-builtin-tools`, `-nbt` | Disable built-in tools but keep extension/custom tools enabled |
| `--no-tools`, `-nt` | Disable all tools |

Built-in tools include `read`, `edit`, `write`, `grep`, `find`, `ls`, `ask_question`, `secret_store`, and the uv-managed `python` tool. The agent always sees one stable `bash` tool contract. On Windows, every call runs through one executor: the bundled shell engine parses the supported Bash grammar and owns the session state, a PowerShell floor takes one simple command per call when the engine is disabled or cannot start, and constructs outside the supported grammar fail closed with a named error (see [Windows](windows.md)). Agent, interactive, and RPC shell calls have a 120-second wall-clock default, and Python calls default to 30 seconds. Native goal, task-step, human-question, secret-store, delegation, context, and toolkit tools are activated when their capability/profile gates allow them.

### Resource Options

| Option | Description |
|--------|-------------|
| `-e`, `--extension <source>` | Load an extension from path, npm, or git; repeatable |
| `--no-extensions` | Disable extension discovery |
| `--skill <path>` | Load a skill; repeatable |
| `--no-skills` | Disable skill discovery |
| `--prompt-template <path>` | Load a prompt template; repeatable |
| `--no-prompt-templates` | Disable prompt template discovery |
| `--theme <path>` | Load a theme; repeatable |
| `--no-themes` | Disable theme discovery |
| `--no-context-files`, `-nc` | Skip project `AGENTS.md`/`CLAUDE.md`/`GEMINI.md`; global `~/.pi/agent` files still load |

Combine `--no-*` with explicit flags to load exactly what you need, ignoring settings. Example:

```bash
pi --no-extensions -e ./my-extension.ts
```

### Other Options

| Option | Description |
|--------|-------------|
| `--system-prompt <text>` | Supply a custom introduction and keep the active role, working rules and project context |
| `--append-system-prompt <text>` | Append to system prompt |
| `--verbose` | Force verbose startup |
| `-h`, `--help` | Show help |
| `-v`, `--version` | Show version |

### File Arguments

Prefix files with `@` to include them in the message:

```bash
pi @prompt.md "Answer this"
pi -p @screenshot.png "What's in this image?"
pi @code.ts @test.ts "Review these files"
```

### Examples

```bash
# Interactive with initial prompt
pi "List all .ts files in src/"

# Non-interactive
pi -p "Summarize this codebase"

# Non-interactive with piped stdin
cat README.md | pi -p "Summarize this text"

# Named one-shot session
pi --name "release audit" -p "Audit this repository"

# Different model
pi --provider openai --model gpt-4o "Help me refactor"

# Model with provider prefix
pi --model openai/gpt-4o "Help me refactor"

# Model with thinking level shorthand
pi --model sonnet:high "Solve this complex problem"

# Limit model cycling
pi --models "claude-*,gpt-4o"

# Read-only mode
pi --tools read,grep,find,ls -p "Review the code"

# Disable one extension or built-in tool while keeping the rest available
pi --exclude-tools ask_question
```

### Public web search

`web_search` uses the configured search providers and defaults to Wikipedia when none are configured. It requires `network.http`. Use `webfetch` to read a result page or PDF. See [Public web tools](webfetch.md).

### Environment Variables

| Variable | Description |
|----------|-------------|
| `PI_ADAPTATIVE_CODING_AGENT_DIR` | Override config directory; default is `~/.pi/agent`. The name is derived from the app name (`pi-adaptative`), with every character outside `A-Z0-9_` turned into `_` |
| `PI_ADAPTATIVE_CODING_AGENT_SESSION_DIR` | Override session storage directory; overridden by `--session-dir` |
| `PI_PACKAGE_DIR` | Override package directory, useful for Nix/Guix store paths |
| `PI_OFFLINE` | Disable startup network operations, including update checks and package update checks |
| `PI_SKIP_VERSION_CHECK` | Skip the Pi version update check at startup. This prevents the GitHub Releases latest-version request |
| `PI_CACHE_RETENTION` | Set to `long` for extended prompt cache where supported |
| `BW_SESSION` | Optional Bitwarden CLI session key for autonomous activation in a new Pi process |
| `BRAVE_SEARCH_API_KEY` | Enable Brave Search |
| `TAVILY_API_KEY` | Enable Tavily search |
| `EXA_API_KEY` | Enable Exa search |
| `SEARXNG_URL` | Enable search through a public SearXNG instance |
| `VISUAL`, `EDITOR` | External editor for Ctrl+G |

## Design Principles

Pi keeps the core focused and pushes project-specific workflows into extensions, skills, prompt templates, and packages. Core includes the cross-project lifecycle primitives it depends on itself: native goals, task steps, durable root-managed leaf-worker orchestration, and a platform-selected shell. Broader integrations such as MCP and external-provider teams remain extension/package territory.

For design rationale and release guarantees, see the repository [README](../../../README.md) and the owned architecture documents in this directory.
