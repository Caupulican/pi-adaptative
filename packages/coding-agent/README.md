> New issues and PRs from new contributors are auto-closed by default. Maintainers review auto-closed issues daily. See [CONTRIBUTING.md](../../CONTRIBUTING.md).

---

# Pi Adaptative

Pi Adaptative is an independent, reliability-first coding-agent harness. It keeps compatible CLI, SDK, extension, session, and provider workflows while adding bounded adaptive behavior, stronger tool recovery, and evidence-gated orchestration.

## Purpose

The standalone release is installed and used as `pi`. Its scope is deliberately broad where reliability requires it:

- reload supported runtime changes while working;
- make source-backed self-modifications with validation;
- scope loaded resources through profiles when needed;
- keep per-repo configuration out of the repo by using user-level state;
- ship native Linux and Windows binaries with verified SHA-256 checksums and rollback-safe installers;
- give end users a complete CLI installation and update path without npm or Node.js.

## Compatibility mode

`pi-adaptative` keeps Pi-compatible CLI, SDK, settings, skills, prompt templates, themes, extensions, and package loading where practical. Adaptive features are additive. Legacy settings such as `disabledResources` still work as aliases for profile blocks.

Pi Adaptative runs in four modes: interactive, print or JSON, RPC for process integration, and an SDK for embedding in your own apps. It remains extensible with TypeScript [Extensions](#extensions), [Skills](#skills), [Prompt Templates](#prompt-templates), [Themes](#themes), and [Pi Packages](#pi-packages).

## Table of Contents

- [Quick Start](#quick-start)
- [Providers & Models](#providers--models)
- [Interactive Mode](#interactive-mode)
  - [Editor](#editor)
  - [Commands](#commands)
  - [Keyboard Shortcuts](#keyboard-shortcuts)
  - [Message Queue](#message-queue)
- [Sessions](#sessions)
  - [Branching](#branching)
  - [Compaction](#compaction)
- [Settings](#settings)
- [Context Files](#context-files)
- [Customization](#customization)
  - [Prompt Templates](#prompt-templates)
  - [Skills](#skills)
  - [Extensions](#extensions)
  - [Themes](#themes)
  - [Pi Packages](#pi-packages)
- [Programmatic Usage](#programmatic-usage)
- [Philosophy](#philosophy)
- [CLI Reference](#cli-reference)

---

## Quick Start

Pi Adaptative is distributed as a standalone release for Linux and Windows on x64 or
arm64. Every release ships a platform deployment script, a matching binary archive,
and `SHA256SUMS`; the installer verifies the archive before activation.

```bash
curl -fsSL https://github.com/Caupulican/pi-adaptative/releases/latest/download/install.sh | sh
```

The Linux installer selects the native archive, verifies its SHA-256 digest, stages
the release, and activates it after the binary passes its version check. It manages
the `pi` launcher outside the repository. On Windows, use the native PowerShell
installer:

```powershell
irm https://github.com/Caupulican/pi-adaptative/releases/latest/download/install.ps1 | iex
```

The Windows installer provides the same verified, rollback-safe deployment for
`pi.exe`. End users do not need npm or Node.js. To update an installed Pi release,
pull and run the current platform deployment script with:

```bash
pi update --self
```

This command runs `install.sh` on Linux or `install.ps1` on Windows. `pi update pi`
is an equivalent self-update target. Plain `pi update` updates extensions/packages
and then updates the standalone Pi release; use `pi update --extensions` for an
extensions/packages-only update.

Authenticate with an API key:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
pi
```

Or use your existing subscription:

```bash
pi
/login  # Then select provider
```

Then just talk to pi. By default, pi gives the model four tools: `read`, `write`, `edit`, and `bash`. The model uses these to fulfill your requests. Add capabilities via [skills](#skills), [prompt templates](#prompt-templates), [extensions](#extensions), or [pi packages](#pi-packages).

**Platform notes:** [Windows](docs/windows.md) | [tmux](docs/tmux.md) | [Terminal setup](docs/terminal-setup.md) | [Shell aliases](docs/shell-aliases.md)

---

## Providers & Models

For each built-in provider, pi maintains a list of tool-capable models, updated with every release. Authenticate via subscription (`/login`) or API key, then select any model from that provider via `/model` (or Ctrl+L).

Pi does not have a single global "active provider" for running agents. Credentials are stored per provider, and each Pi process/session keeps its own selected model. That means you can log in to both subscriptions and run multiple instances side by side:

```bash
# Terminal 1: ChatGPT Plus/Pro subscription via Codex
pi --provider openai-codex --name chatgpt-worker

# Terminal 2: Claude Pro/Max subscription
pi --provider anthropic --name claude-worker
```

You can also spell the model explicitly, e.g. `pi --model openai-codex/gpt-5.5` and `pi --model anthropic/claude-opus-4-8`. The friendly CLI provider alias `chatgpt` maps to `openai-codex`; `claude` maps to `anthropic`.

**Subscriptions:**
- Anthropic Claude Pro/Max
- OpenAI ChatGPT Plus/Pro (Codex)
- GitHub Copilot
- Command Code

**API keys:**
- Anthropic
- OpenAI
- Fugu
- Azure OpenAI
- DeepSeek
- Google Gemini
- Google Vertex
- Amazon Bedrock
- Mistral
- Groq
- Cerebras
- Cloudflare AI Gateway
- Cloudflare Workers AI
- xAI
- OpenRouter
- Vercel AI Gateway
- ZAI
- OpenCode Zen
- OpenCode Go
- Fireworks
- Together AI
- Kimi For Coding
- MiniMax
- Xiaomi MiMo
- Xiaomi MiMo Token Plan (China)
- Xiaomi MiMo Token Plan (Amsterdam)
- Xiaomi MiMo Token Plan (Singapore)

See [docs/providers.md](docs/providers.md) for detailed setup instructions.

**Custom providers & models:** Add providers via `~/.pi/agent/models.json` if they speak a supported API (OpenAI, Anthropic, Google). For custom APIs or OAuth, use extensions. See [docs/models.md](docs/models.md) and [docs/custom-provider.md](docs/custom-provider.md).

---

## Interactive Mode

<p align="center"><img src="docs/images/interactive-mode.png" alt="Interactive Mode" width="600"></p>

The interface from top to bottom:

- **Startup header** - Shows shortcuts (`/hotkeys` for all), loaded AGENTS.md files, prompt templates, skills, and extensions
- **Messages** - Your messages, assistant responses, tool calls and results, notifications, errors, and extension UI
- **Editor** - Where you type; border color indicates thinking level
- **Footer** - Working directory, session name, total token/cache usage, cost, context usage, current model

The editor can be temporarily replaced by other UI, like built-in `/settings` or custom UI from extensions (e.g., a Q&A tool that lets the user answer model questions in a structured format). [Extensions](#extensions) can also replace the editor, add widgets above/below it, a status line, custom footer, or overlays.

### Editor

| Feature | How |
|---------|-----|
| File reference | Type `@` to fuzzy-search project files |
| Path completion | Tab to complete paths |
| Multi-line | Shift+Enter (or Ctrl+Enter on Windows Terminal) |
| Images | Ctrl+V to paste (Alt+V on Windows), or drag onto terminal |
| Bash commands | `!command` runs and sends output to LLM, `!!command` runs without sending |

Standard editing keybindings for delete word, undo, etc. See [docs/keybindings.md](docs/keybindings.md).

### Commands

Type `/` in the editor to trigger commands. [Extensions](#extensions) can register custom commands, [skills](#skills) are available as `/skill:name`, and [prompt templates](#prompt-templates) expand via `/templatename`.

| Command | Description |
|---------|-------------|
| `/login [provider]`, `/logout [provider]` | Configure or remove provider authentication |
| `/model` | Switch models |
| `/scoped-models` | Enable/disable models for Ctrl+P cycling |
| `/settings` | Thinking level, theme, message delivery, transport |
| `/usage` | Inspect session tokens, costs, context and available account limits |
| `/usage reset` | Choose an available OpenAI Codex subscription credit and confirm a rate limit reset |
| `/orchestrator`, `/orchestrator list` | Inspect the active profile or list available profiles |
| `/orchestrator use <id> [--project]`, `/orchestrator clear [--project]` | Select or clear a profile globally or for a trusted project |
| `/cowork`, `/cowork open`, `/cowork close` | Inspect review status, request a lazygit diff window or close Pi-managed windows |
| `/cowork auto`, `/cowork manual`, `/cowork off` | Set the review window opening mode |
| `/resume` | Pick from previous sessions |
| `/new` | Start a new session |
| `/name <name>` | Set session display name |
| `/session` | Show session info (file, ID, messages, tokens, cost) |
| `/tree` | Jump to any point in the session and continue from there |
| `/fork` | Create a new session from a previous user message |
| `/clone` | Duplicate the current active branch into a new session |
| `/compact [prompt]` | Manually compact context, optional custom instructions |
| `/copy` | Copy last assistant message to clipboard |
| `/export [file]` | Export session to HTML file |
| `/share` | Upload as private GitHub gist with shareable HTML link |
| `/reload` | Reload keybindings, extensions, skills, prompts, and context files (themes hot-reload automatically) |
| `/hotkeys` | Show all keyboard shortcuts |
| `/changelog` | Display version history |
| `/quit` | Quit pi |

**Usage resets** apply to the signed-in Codex account even when another model is active. After you confirm, Esc dismisses the progress display and redemption continues.

To try an **orchestrator profile**, run `/orchestrator use balanced-swarm --project`. Pi also bundles `budget-fleet`, `cross-provider-verify` and `solo-fast`. A trusted project's selection overrides the global selection. For duplicate profile IDs, Pi prefers global definitions, then trusted project definitions, then bundled ones.

Profiles supply routing and peer review defaults and set model candidates and limits for new workers. Explicit settings and model pins take priority. Workers stay within the parent's permissions. Only the host can start direct Swarm handoffs.

For **live review**, run `/cowork open` in the root session. If lazygit or a supported terminal is unavailable, Pi reports the configuration file it prepared. Use `/cowork accept` to accept blocked changes in the current repository. `/cowork clear-blocks` clears all session blocks and releases a review hold.

Ask Pi to use the **`visualize` tool** in a normal prompt. Try “Show these timings as a terminal bar chart and comparison table” or “Save these results as an interactive offline HTML chart and give me the file link.”

### Keyboard Shortcuts

See `/hotkeys` for the full list. Customize via `~/.pi/agent/keybindings.json`. See [docs/keybindings.md](docs/keybindings.md).

**Commonly used:**

| Key | Action |
|-----|--------|
| Ctrl+C | Clear editor |
| Ctrl+C twice | Quit |
| Escape | Cancel/abort |
| Escape twice | Open `/tree` |
| Ctrl+L | Open model selector |
| Ctrl+P / Shift+Ctrl+P | Cycle scoped models forward/backward |
| Shift+Tab | Cycle thinking level |
| Ctrl+O | Expand or collapse non-action inline details |
| Ctrl+Shift+H | Load deferred session history into the chat |
| Ctrl+T | Open the action transcript with tool details |
| Shift+PageUp | Show or hide thinking blocks (hidden by default) |

### Message Queue

Submit messages while the agent is working:

- **Enter** queues a *steering* message; if the assistant is currently streaming text, Pi interrupts that stream and delivers the steering next, otherwise it delivers after the current assistant turn finishes executing its tool calls
- **Alt+Enter** queues a *follow-up* message, delivered only after the agent finishes all work
- **Escape** aborts and restores queued messages to editor
- **Alt+Up** retrieves queued messages back to editor

On Windows Terminal, `Alt+Enter` is fullscreen by default. Remap it in [docs/terminal-setup.md](docs/terminal-setup.md) so pi can receive the follow-up shortcut.

Configure delivery in [settings](docs/settings.md): `steeringMode` (default `"all"`: every queued steer reaches the next model turn together) and `followUpMode` (default `"one-at-a-time"`, waits for a response) can each be `"one-at-a-time"` or `"all"`. `transport` selects provider transport preference (`"sse"`, `"websocket"`, or `"auto"`) for providers that support multiple transports.

---

## Sessions

Sessions are stored as JSONL files with a tree structure. Each entry has an `id` and `parentId`, enabling in-place branching without creating new files. See [docs/session-format.md](docs/session-format.md) for file format.

### Management

Sessions auto-save to `~/.pi/agent/sessions/` organized by working directory.

```bash
pi -c                  # Continue most recent session
pi -r                  # Browse and select from past sessions
pi --no-session        # Ephemeral mode (don't save)
pi --name "my task"    # Set session display name at startup
pi --session <path|id> # Use specific session file or ID
pi --fork <path|id>    # Fork specific session file or ID into a new session
```

Use `/session` in interactive mode to see the current session ID before reusing it with `--session <id>` or `--fork <id>`.

### Branching

**`/tree`** - Navigate the session tree in-place. Select any previous point, continue from there, and switch between branches. All history preserved in a single file.

<p align="center"><img src="docs/images/tree-view.png" alt="Tree View" width="600"></p>

- Search by typing, fold/unfold and jump between branches with Ctrl+←/Ctrl+→ or Alt+←/Alt+→, page with ←/→
- Filter modes (Ctrl+O): default → no-tools → user-only → labeled-only → all
- Press Shift+L to label entries as bookmarks and Shift+T to toggle label timestamps

**`/fork`** - Create a new session file from a previous user message on the active branch. Opens a selector, copies the active path up to that point, and places the selected prompt in the editor for modification.

**`/clone`** - Duplicate the current active branch into a new session file at the current position. The new session keeps the full active-path history and opens with an empty editor.

**`--fork <path|id>`** - Fork an existing session file or partial session UUID directly from the CLI. This copies the full source session into a new session file in the current project.

### Compaction

Long sessions can exhaust context windows. Compaction summarizes older messages while keeping recent ones.

**Manual:** `/compact` or `/compact <custom instructions>`

**Automatic:** Enabled by default. Triggers on context overflow (recovers and retries) or when approaching the limit (proactive). Configure via `/settings` or `settings.json`.

Compaction is lossy. The full history remains in the JSONL file; use `/tree` to revisit. Customize compaction behavior via [extensions](#extensions). See [docs/compaction.md](docs/compaction.md) for internals.

---

## Settings

Use `/settings` to modify common options, or edit JSON files directly:

| Location | Scope |
|----------|-------|
| `~/.pi/agent/settings.json` | Global (all projects) |
| `.pi/settings.json` | Project (overrides global) |

See [docs/settings.md](docs/settings.md) for all options.

### Automatic durable learning

ICM is the default memory system: memory files and pipeline references are read on demand, and past conversations are searched on demand through the `memory` tool's history actions, nothing loaded automatically. Automatic legacy reflection, the curated USER/MEMORY/OKF stores and automatic memory retrieval require explicit `memorySystem: "okf"` selection. The opt-in summary hierarchy works in both systems. See [Memory system](docs/settings.md#memory-system) and [Memory and history recall](docs/memory.md).

In OKF mode, completed work with corrective, durable or complex-task evidence can make a root-session reflection cue due. After foreground work closes, Pi may start one dedicated reflection turn using the session's active model, history and tools. The provider-only cue reaches the model in that turn. Open work, interruption, cancellation and disposal prevent it from starting, and an internal turn cannot schedule another reflection turn. Root-turn and version-change markers alone start no model call. The cue asks the active model to revalidate durable intent, corrections, repeated patterns, reusable procedures, and verified project knowledge. Canonical project truth belongs in OKF; preferences, compact hot facts, and reusable procedures route to USER, MEMORY, and skills respectively.

Pi records the installed runtime version and durable-memory policy in `~/.pi/agent/state/durable-learning-state.json`. First observation, runtime changes, and policy changes schedule evidence-gated review; version movement alone never authorizes a semantic write. State is bounded, lock-serialized, and root-only. Child and worker sessions create no durable-learning state footprint. Unsupported or oversized state remains byte-preserved and read-only while ordinary turns continue.

Disable automatic reflection with `autoLearn.enabled: false`, `autoLearn.reflectionReview: false`, `PI_NATIVE_REFLECTION=0`, or `PI_AUTO_LEARN_CHILD=1`. It also requires the root session to own learning. State retention, claims, and recovery follow the bounded durable-learning configuration under the agent state directory. `/auto-learn run` explicitly launches a bounded read-only background learner using the configured learner model and concurrency limit. Its proposals return to the main session for evaluation.

Working preferences are learned from the owner's own words: each owner prompt is recorded as evidence, a `memory` write to `USER.md` cites it (scope, explicit or inferred basis, quoted sources), the host verifies the citations and counts independent observations, an explicit supported preference applies at once, an inferred pattern needs two independent owner observations and never overrides an explicit line, and everything else stays an audited candidate. Handoffs to in-process workers and Herdr teams receive the applicable preferences upfront. Working preferences stored in `USER.md` reach the model in the same session they change: the static memory block stays frozen for prompt-cache stability, and a committed `USER.md` mutation is delivered to the next provider request as one `user_persona` record (bounded to the memory prompt budget in whole lines, recorded once per revision, carried across compaction, explicitly cleared when the file and the installed block agree again or memory is disabled). Every projection of `USER.md` (root prompt, worker `memory_read` snapshot, the record) is headed by the same rule: prior working preferences guide method, style and decision defaults within the current handoff; current owner instructions and task-specific constraints win; preferences never create grants. A managed memory file that drifted from its managed revision is reported once per revision at session start with the `/memory accept` and `/memory restore` commands; see [docs/settings.md](docs/settings.md#context-memory).

### Update checks

At startup, Pi Adaptative checks the latest GitHub Release at
`https://api.github.com/repos/Caupulican/pi-adaptative/releases/latest` for a newer version.
Disable this check with `PI_SKIP_VERSION_CHECK=1`. Use `--offline` or `PI_OFFLINE=1` to disable
startup network operations, including update checks and package update checks.

Runtime orchestration, recovery, and learning telemetry stays local. See [docs/telemetry.md](docs/telemetry.md) for its trust boundaries, locations, and retention rules.

---

## Context Files

Pi Adaptative discovers `AGENTS.md`, `CLAUDE.md`, and `GEMINI.md` context files from:
- `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md` in `~/.pi/agent/` (global) — always loaded into the system prompt
- Parent directories and the current directory — listed by path after opt-in (`/settings` → **Project instructions**), then read on demand, not injected at startup

Use the global file for standing instructions. A repo `AGENTS.md` is off until you opt in for that directory: `/settings` → **Project instructions** → **on-demand**. Then the agent sees the path and can read it. **global-only** excludes project instruction carriers even when a built-in SDK option explicitly supplies their path; trusted global/bundled resources remain available. `--no-context-files` (`-nc`) separately skips project context-file paths for that session. See [Project Instructions](docs/settings.md#project-instructions) for the canonical boundary.

### System Prompt

Replace the default system prompt with `.pi/SYSTEM.md` (project) or `~/.pi/agent/SYSTEM.md` (global). Append without replacing via `APPEND_SYSTEM.md`.

---

## Customization

### Prompt Templates

Reusable prompts as Markdown files. Type `/name` to expand.

```markdown
<!-- ~/.pi/agent/prompts/review.md -->
Review this code for bugs, security issues, and performance problems.
Focus on: {{focus}}
```

Place in `~/.pi/agent/prompts/`, `.pi/prompts/`, or a [pi package](#pi-packages) to share with others. See [docs/prompt-templates.md](docs/prompt-templates.md).

### Skills

On-demand capability packages following the [Agent Skills standard](https://agentskills.io). Startup reads retain bounded frontmatter metadata only. A compact `skill` tool searches that metadata, loads one exact match, then the host injects its body request-locally until idle expiry or unload. Stable prompts contain only the vault rule, never the skill catalog or bodies. `/skill:name` selects a skill explicitly through the same lifecycle.

```markdown
<!-- ~/.pi/agent/skills/my-skill/SKILL.md -->
# My Skill
Use this skill when the user asks about X.

## Steps
1. Do this
2. Then that
```

Place in `~/.pi/agent/skills/`, `~/.agents/skills/`, `.pi/skills/`, or `.agents/skills/` (from `cwd` up through parent directories) or a [pi package](#pi-packages) to share with others. See [docs/skills.md](docs/skills.md).

### Extensions

<p align="center"><img src="docs/images/doom-extension.png" alt="Doom Extension" width="600"></p>

TypeScript modules that extend pi with custom tools, commands, keyboard shortcuts, event handlers, and UI components.

```typescript
export default function (pi: ExtensionAPI) {
  pi.registerTool({ name: "deploy", ... });
  pi.registerCommand("stats", { ... });
  pi.on("tool_call", async (event, ctx) => { ... });
}
```

The default export can also be `async`. pi waits for async extension factories before startup continues, which is useful for one-time initialization such as fetching remote model lists before calling `pi.registerProvider()`.

**What's possible:**
- Custom tools (or replace built-in tools entirely)
- Sub-agents and plan mode
- Custom compaction and summarization
- Permission gates and path protection
- Custom editors and UI components
- Status lines, headers, footers
- Git checkpointing and auto-commit
- SSH and sandbox execution
- MCP server integration
- Make pi look like Claude Code
- Games while waiting (yes, Doom runs)
- ...anything you can dream up

Place in `~/.pi/agent/extensions/`, `.pi/extensions/`, or a [pi package](#pi-packages) to share with others. See [docs/extensions.md](docs/extensions.md) and [examples/extensions/](examples/extensions/).

### Themes

Built-in: `dark`, `light`. Themes hot-reload: modify the active theme file and pi immediately applies changes.

Place in `~/.pi/agent/themes/`, `.pi/themes/`, or a [pi package](#pi-packages) to share with others. See [docs/themes.md](docs/themes.md).

### Pi Packages

Bundle and share extensions, skills, prompts, and themes via npm or git. Review third-party package source before installing it.

> **Security:** Pi packages run with full system access. Extensions execute arbitrary code, and skills can instruct the model to perform any action including running executables. Review source code before installing third-party packages.

```bash
pi install npm:@foo/pi-tools
pi install npm:@foo/pi-tools@1.2.3      # pinned version
pi install git:github.com/user/repo
pi install git:github.com/user/repo@v1  # tag or commit
pi install git:git@github.com:user/repo
pi install git:git@github.com:user/repo@v1  # tag or commit
pi install https://github.com/user/repo
pi install https://github.com/user/repo@v1      # tag or commit
pi install ssh://git@github.com/user/repo
pi install ssh://git@github.com/user/repo@v1    # tag or commit
pi remove npm:@foo/pi-tools
pi uninstall npm:@foo/pi-tools          # alias for remove
pi list
pi update                               # update extensions/packages, then update the standalone Pi release
pi update --extensions                  # update extensions/packages only
pi update --self                        # pull and run the current platform deployment script
pi update --self --force                # pull and run the current platform deployment script
pi update npm:@foo/pi-tools             # update one package
pi config                               # enable/disable extensions, skills, prompts, themes
```

Pi Adaptative's standalone deployment scripts are the authoritative CLI update path.
`pi update --self` and `pi update pi` pull the current `install.sh` or `install.ps1`
from the latest GitHub release and run it. The script selects the native x64 or arm64
archive, verifies its SHA-256 digest against `SHA256SUMS`, and activates the release
only after the staged binary passes its version check. Plain `pi update` updates
extensions/packages and then updates Pi; `pi update --extensions` updates
extensions/packages only. npm and Node.js are for source development and third-party
extension/package workflows, not for end-user CLI installation or updates.

A managed standalone install installs GitHub's latest stable release by itself when that release is newer; the session that finds it keeps the previous binary until the next start; a source checkout does not replace itself.

Packages install to `~/.pi/agent/git/` (git) or `~/.pi/agent/npm/` (npm). Use `-l` for project-local installs (`.pi/git/`, `.pi/npm/`). Git `@ref` values are pinned tags or commits; pinned packages are skipped by `pi update`, so use `pi install git:host/user/repo@new-ref` to move an existing package to a new ref. Git packages install dependencies with `npm install --omit=dev` by default, so runtime deps must be listed under `dependencies`; when `npmCommand` is configured, git packages use plain `install` for compatibility with wrappers. If you use a Node version manager and want package installs to reuse a stable npm context, set `npmCommand` in `settings.json`, for example `["mise", "exec", "node@24", "--", "npm"]`.

Create a package by adding a `pi` key to `package.json`:

```json
{
  "name": "my-pi-package",
  "keywords": ["pi-package"],
  "pi": {
    "extensions": ["./extensions"],
    "skills": ["./skills"],
    "prompts": ["./prompts"],
    "themes": ["./themes"]
  }
}
```

Without a `pi` manifest, pi auto-discovers from conventional directories (`extensions/`, `skills/`, `prompts/`, `themes/`).

See [docs/packages.md](docs/packages.md).

---

## Programmatic Usage

### SDK

The SDK remains available to source-workspace consumers, but the first-party
packages are private and are not published to npm. See the source setup in
[docs/sdk.md](docs/sdk.md) before using these imports.

```typescript
import {
  AuthStorage,
  createAgentSession,
  getAgentDir,
  ModelRegistry,
  ownerSessionStorageRoots,
  SessionManager,
} from "@caupulican/pi-adaptative";

const authStorage = AuthStorage.create();
const modelRegistry = ModelRegistry.create(authStorage);
const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(getAgentDir())),
  authStorage,
  modelRegistry,
});

await session.prompt("What files are in the current directory?");
```

For advanced multi-session runtime replacement, use `createAgentSessionRuntime()` and `AgentSessionRuntime`.

See [docs/sdk.md](docs/sdk.md) and [examples/sdk/](examples/sdk/).

### RPC Mode

For non-Node.js integrations, use RPC mode over stdin/stdout:

```bash
pi --mode rpc
```

RPC mode uses strict LF-delimited JSONL framing. Clients must split records on `\n` only. Do not use generic line readers like Node `readline`, which also split on Unicode separators inside JSON payloads.

See [docs/rpc.md](docs/rpc.md) for the protocol.

---

## Philosophy

Pi Adaptative keeps execution observable and bounded. Tool calls pass validation and scoped recovery; background work reports terminal state to its owning session; session and compaction state is persisted with bounded retention; and project resources are explicit. Extensions, skills, prompt templates, themes, and packages provide the variation without making those guarantees optional. Detailed behavior and limits live in the owned documentation under `docs/`.

---

## CLI Reference

```bash
pi [options] [@files...] [messages...]
```

### Package Commands

```bash
pi install <source> [-l]     # Install package, -l for project-local
pi remove <source> [-l]      # Remove package
pi uninstall <source> [-l]   # Alias for remove
pi update [source|self|pi]   # Update extensions/packages, then update the standalone Pi release
pi update --extensions       # Update extensions/packages only
pi update --self             # Pull and run the current platform deployment script
pi update --self --force     # Pull and run the current platform deployment script
pi update --extension <src>  # Update one package
pi list                      # List installed packages
pi config                    # Enable/disable package resources
```

### Modes

| Flag | Description |
|------|-------------|
| (default) | Interactive mode |
| `-p`, `--print` | Print response and exit |
| `--mode json` | Output all events as JSON lines (see [docs/json.md](docs/json.md)) |
| `--mode rpc` | RPC mode for process integration (see [docs/rpc.md](docs/rpc.md)) |
| `--export <in> [out]` | Export session to HTML |

In print mode, pi also reads piped stdin and merges it into the initial prompt:

```bash
cat README.md | pi -p "Summarize this text"
```

### Model Options

| Option | Description |
|--------|-------------|
| `--provider <name>` | Provider (anthropic, openai, openai-codex, google, etc.); without `--model`, selects that provider's default model |
| `--model <pattern>` | Model pattern or ID (supports `provider/id` and optional `:<thinking>`) |
| `--api-key <key>` | API key (overrides env vars) |
| `--thinking <level>` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` |
| `--models <patterns>` | Comma-separated patterns for Ctrl+P cycling |
| `--list-models [search]` | List available models |

### Session Options

| Option | Description |
|--------|-------------|
| `-c`, `--continue` | Continue most recent session |
| `-r`, `--resume` | Browse and select session |
| `--session <path\|id>` | Use specific session file or partial UUID |
| `--fork <path\|id>` | Fork specific session file or partial UUID into a new session |
| `--session-dir <dir>` | Custom session storage directory |
| `--no-session` | Ephemeral mode (don't save) |
| `--name <name>`, `-n <name>` | Set session display name at startup |

### Tool Options

| Option | Description |
|--------|-------------|
| `--tools <list>`, `-t <list>` | Allowlist specific tool names across built-in, extension, and custom tools |
| `--exclude-tools <list>`, `-xt <list>` | Disable specific tool names across built-in, extension, and custom tools |
| `--no-builtin-tools`, `-nbt` | Disable built-in tools by default but keep extension/custom tools enabled |
| `--no-tools`, `-nt` | Disable all tools by default |

Available built-in tools: `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`

### Resource Options

| Option | Description |
|--------|-------------|
| `-e`, `--extension <source>` | Load extension from path, npm, or git (repeatable) |
| `--no-extensions` | Disable extension discovery |
| `--skill <path>` | Load skill (repeatable) |
| `--no-skills` | Disable skill discovery |
| `--prompt-template <path>` | Load prompt template (repeatable) |
| `--no-prompt-templates` | Disable prompt template discovery |
| `--theme <path>` | Load theme (repeatable) |
| `--no-themes` | Disable theme discovery |
| `--no-context-files`, `-nc` | Skip project `AGENTS.md`/`CLAUDE.md`/`GEMINI.md`; global `~/.pi/agent` files still load |

Combine `--no-*` with explicit flags to load exactly what you need, ignoring settings.json (e.g., `--no-extensions -e ./my-ext.ts`).

### Other Options

| Option | Description |
|--------|-------------|
| `--system-prompt <text>` | Replace default prompt (context files and skills still appended) |
| `--append-system-prompt <text>` | Append to system prompt |
| `--verbose` | Force verbose startup |
| `-h`, `--help` | Show help |
| `-v`, `--version` | Show version |

### File Arguments

Prefix files with `@` to include in the message:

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

# Model with provider prefix (no --provider needed)
pi --model openai/gpt-4o "Help me refactor"

# Model with thinking level shorthand
pi --model sonnet:high "Solve this complex problem"

# Limit model cycling
pi --models "claude-*,gpt-4o"

# Read-only mode
pi --tools read,grep,find,ls -p "Review the code"

# Disable one extension or built-in tool while keeping the rest available
pi --exclude-tools ask_question

# High thinking level
pi --thinking high "Solve this complex problem"
```

### Environment Variables

| Variable | Description |
|----------|-------------|
| `PI_ADAPTATIVE_CODING_AGENT_DIR` | Override config directory (default: `~/.pi/agent`) |
| `PI_ADAPTATIVE_CODING_AGENT_SESSION_DIR` | Override session storage directory (overridden by `--session-dir`) |
| `PI_PACKAGE_DIR` | Override package directory (useful for Nix/Guix where store paths tokenize poorly) |
| `PI_OFFLINE` | Disable startup network operations, including update checks and package update checks |
| `PI_SKIP_VERSION_CHECK` | Skip the Pi Adaptative GitHub Releases version check at startup |
| `PI_CACHE_RETENTION` | Set to `long` for extended prompt cache (Anthropic: 1h, OpenAI: 24h) |
| `VISUAL`, `EDITOR` | External editor for Ctrl+G |

---

## Contributing & Development

See [CONTRIBUTING.md](../../CONTRIBUTING.md) for guidelines and [docs/development.md](docs/development.md) for setup, forking, and debugging.

---

## License

MIT

## Repository packages

The core implementation is maintained in this repository under `packages/ai`, `packages/tui`, and the kernel in `packages/coding-agent/src/kernel`. These workspace packages are private implementation dependencies of the standalone release.
