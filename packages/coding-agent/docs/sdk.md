> pi can help you use the SDK. Ask it to build an integration for your use case.

# SDK

The SDK provides programmatic access to pi's agent capabilities. Use it to embed pi in other applications, build custom interfaces, or integrate with automated workflows.

**Example use cases:**
- Build a custom UI (web, desktop, mobile)
- Integrate agent capabilities into existing applications
- Create automated pipelines with agent reasoning
- Build custom tools that spawn sub-agents
- Test agent behavior programmatically

See [examples/sdk/](../examples/sdk/) for working examples from basic setup to full control.

## Quick Start

```typescript
import { AuthStorage, createAgentSession, ModelRegistry, ownerSessionStorageRoots, getAgentDir, SessionManager } from "@caupulican/pi-adaptative";

// Set up credential storage and model registry
const authStorage = AuthStorage.create();
const modelRegistry = ModelRegistry.create(authStorage);

const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(getAgentDir())),
  authStorage,
  modelRegistry,
});

session.subscribe((event) => {
  if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

await session.prompt("What files are in the current directory?");
```

## Installation

The SDK is included in this repository's standalone source tree. This is a developer workflow, not the CLI installation path: clone the owned repository and install its development dependencies before building:

```bash
git clone https://github.com/Caupulican/pi-adaptative.git
cd pi-adaptative
npm install --ignore-scripts
npm run build
```

The first-party workspace packages are private and are not installed from npm.

## Core Concepts

### createAgentSession()

The main factory function for a single `AgentSession`.

`createAgentSession()` uses a `ResourceLoader` to supply extensions, skills, prompt templates, themes, and context files. If you do not provide one, it uses `DefaultResourceLoader` with standard discovery.

```typescript
import { createAgentSession, ownerSessionStorageRoots, getAgentDir, SessionManager } from "@caupulican/pi-adaptative";

// Defaults with DefaultResourceLoader
const { session } = await createAgentSession();

// Custom: override specific options
const { session } = await createAgentSession({
  model: myModel,
  tools: ["read", "bash"],
  sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(getAgentDir())),
});
```

### AgentSession

The session manages agent lifecycle, message history, model state, compaction, and event streaming.

```typescript
interface AgentSession {
  // Send a prompt and wait for completion
  prompt(text: string, options?: PromptOptions): Promise<void>;

  // Queue messages during streaming
  steer(text: string): Promise<void>;
  followUp(text: string): Promise<void>;

  // Subscribe to events (returns unsubscribe function)
  subscribe(listener: (event: AgentSessionEvent) => void): () => void;

  // Session info
  sessionFile: string | undefined;
  sessionId: string;

  // Model control
  setModel(model: Model): Promise<void>;
  setThinkingLevel(level: ThinkingLevel): void;
  cycleModel(): Promise<ModelCycleResult | undefined>;
  cycleThinkingLevel(): Promise<ThinkingLevel | undefined>;

  // Notify Pi of an observed reset. For an async redemption, pass the account key captured at confirmation.
  noteSubscriptionUsageReset(provider: string, expectedAccountKey?: string): void;

  // State access
  agent: Agent;
  model: Model | undefined;
  thinkingLevel: ThinkingLevel;
  messages: AgentMessage[];
  isStreaming: boolean;

  // In-place tree navigation within the current session file.
  // Navigating to a user message returns its text in editorText and, when the owner evidence
  // recorded pasted ranges for that exact text, those ranges in pasted (pass them back as PromptOptions.pasted).
  navigateTree(targetId: string, options?: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string }): Promise<TreeNavigationResult>; // { editorText?, pasted?, cancelled, aborted?, summaryEntry? }

  // Compaction
  compact(customInstructions?: string): Promise<CompactionResult>;
  abortCompaction(): void;

  // Abort current operation
  abort(): Promise<void>;

  // Chat or mail transports a deployment wrapper connects; each starts only under the owner's
  // channels.<name> policy (see channels.md)
  registerChannelProvider(provider: ChannelProvider): void;
  channels: SessionChannelsView; // registerChannel, registerScheduler, getStates

  // Read-only snapshot of the session's automatic work (routines, away daemon, host events,
  // drafts, notices, grants, the last 16 runs' offered, omitted and refused tools); builds and
  // writes nothing. formatSessionAutonomyStatus(status) renders it as /status prints it.
  autonomyStatus(): Promise<SessionAutonomyStatus>;

  // Cleanup
  dispose(): void;
}
```

Session replacement APIs such as new-session, resume, fork, and import live on `AgentSessionRuntime`, not on `AgentSession`.

### createAgentSessionRuntime() and AgentSessionRuntime

Use the runtime API when you need to replace the active session and rebuild cwd-bound runtime state.
This is the same layer used by the built-in interactive, print, and RPC modes.

`createAgentSessionRuntime()` takes a runtime factory plus the initial cwd/session target. The factory prepares cwd-bound services and returns a `PreparedAgentSessionRuntime` with `activate(sessionManager)` and `dispose()` methods. Construct the SDK session only inside `activate()`, using the manager supplied to that callback for history reads and session creation.

The runtime prepares resources while the current session remains active, then retires that session before activation. When resuming the same normalized file path, it refreshes the manager from the retired session's final durable history before activation. `prepareAgentSessionRuntime()` owns one-shot activation and cleanup of unused prepared resources; after successful activation, the constructed session owns those resources.

```typescript
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  prepareAgentSessionRuntime,
  getAgentDir,
  ownerSessionStorageRoots,
  SessionManager,
} from "@caupulican/pi-adaptative";

const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd, agentDir });
  return prepareAgentSessionRuntime({
    activate: async (sessionManager) => {
      const activated = await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
      });
      return {
        ...activated,
        services,
        diagnostics: [...services.diagnostics, ...(activated.diagnostics ?? [])],
      };
    },
    dispose: () => services.resourceLoader.dispose?.(),
  });
};

const runtime = await createAgentSessionRuntime(createRuntime, {
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  sessionManager: SessionManager.create(process.cwd(), ownerSessionStorageRoots(getAgentDir())),
});
```

`AgentSessionRuntime` owns replacement of the active runtime across:

- `newSession()`
- `switchSession()`
- `fork()`
- clone flows via `fork(entryId, { position: "at" })`
- `importFromJsonl()`

Important behavior:

- `runtime.session` changes after those operations
- event subscriptions are attached to a specific `AgentSession`, so re-subscribe after replacement
- if you use extensions, call `runtime.session.bindExtensions(...)` again for the new session
- creation returns diagnostics on `runtime.diagnostics`
- if runtime creation or replacement fails, the method throws and the caller decides how to handle it

```typescript
let session = runtime.session;
let unsubscribe = session.subscribe(() => {});

await runtime.newSession();

unsubscribe();
session = runtime.session;
unsubscribe = session.subscribe(() => {});
```

### Running an orchestrator profile in a host application

Use `parseOrchestratorProfileV2` on a decoded JSON object, then compile the validated profile. The Node SDK can run that profile independently of an `AgentSession`. It leaves the session's active `/orchestrator` setting unchanged.

This example transfers a topic between two agents using a local callback. It makes no model or network calls.

```typescript
import {
  compileOrchestratorProfile,
  parseOrchestratorProfileV2,
  runCompiledOrchestratorProfile,
} from "@caupulican/pi-adaptative";

const defaults = {
  modelPolicy: {
    mode: "fixed",
    candidates: [{ provider: "host", modelId: "example", thinkingLevel: "off" }],
  },
  capabilities: [],
  toolNames: [],
};
const profile = compileOrchestratorProfile(parseOrchestratorProfileV2({
  schemaVersion: 2,
  profileId: "review",
  name: "Review",
  description: "Send a topic to a reviewer",
  entryAgent: "planner",
  maxHandoffs: 1,
  agents: {
    planner: { ...defaults, role: "planner", description: "Choose a topic", allowedHandoffs: ["reviewer"] },
    reviewer: { ...defaults, role: "verifier", description: "Receive the topic", allowedHandoffs: [] },
  },
}));

const result = await runCompiledOrchestratorProfile({
  profile,
  input: "Session recovery",
  runAgentTurn: async ({ agent, messages, contextVariables }) => {
    if (agent.id === "planner") {
      return { toolCalls: [{
        name: "handoff",
        arguments: { target: "reviewer", contextPatch: { topic: messages[0]!.content } },
      }] };
    }
    return { text: `Ready to review ${contextVariables.topic}` };
  },
});
if (result.error) throw new Error(result.error.message);
console.log(result.finalText);
```

The runner enforces allowed transfer targets, handoff and turn limits, and a 64 KiB limit on shared JSON context. A call can lower the profile's `maxHandoffs` and each agent's effective turn limit with `maxTurnsPerAgent`. Pass an `AbortSignal` as `signal` to stop scheduling work. Callbacks should honor that signal to cancel work they have already started. The result includes the events, transfer records and final context snapshot.

Your host supplies `runAgentTurn` and chooses any models it calls. It also enforces provider independence, review requirements, costs and permissions. A profile grants no access by itself. Only built-in transfers run without an `executeTool` callback. For ordinary tools, authorize each request in that callback and return a `contextPatch` for shared changes. Direct writes to the store invalidate the pending turn. If you omit the callback, an ordinary tool request produces an error event with code `unknown_tool` and feedback to the agent.

### Prompting and Message Queueing

`PromptOptions` controls prompt expansion, queueing behavior while streaming, and prompt preflight notifications:

```typescript
interface PromptOptions {
  expandPromptTemplates?: boolean;
  images?: ImageContent[];
  streamingBehavior?: "steer" | "followUp";
  source?: InputSource;
  preflightResult?: (success: boolean) => void;
}
```

`preflightResult` is called once per `prompt()` invocation:

- `true` when the prompt was accepted, queued, or handled immediately
- `false` when prompt preflight rejected before acceptance

It fires before `prompt()` resolves. `prompt()` still resolves only after the full accepted run finishes, including retries. Failures after acceptance are reported through the normal event and message stream, not through `preflightResult(false)`.

The `prompt()` method handles prompt templates, extension commands, and message sending:

```typescript
// Basic prompt (when not streaming)
await session.prompt("What files are here?");

// With images
await session.prompt("What's in this image?", {
  images: [{ type: "image", data: "...", mimeType: "image/png" }]
});

// During streaming: must specify how to queue the message
await session.prompt("Stop and do this instead", { streamingBehavior: "steer" });
await session.prompt("After you're done, also check X", { streamingBehavior: "followUp" });
```

**Behavior:**
- **Extension commands** (e.g., `/mycommand`): Execute immediately, even during streaming. They manage their own LLM interaction via `pi.sendMessage()`.
- **File-based prompt templates** (from `.md` files): Expanded to their content before sending or queueing.
- **During streaming without `streamingBehavior`**: Throws an error. Use `steer()` or `followUp()` directly, or specify the option.
- **`preflightResult(true)`**: Means the prompt was accepted, queued, or handled immediately.
- **`preflightResult(false)`**: Means preflight rejected before acceptance.

For explicit queueing during streaming:

```typescript
// Queue a steering message for delivery after the current assistant turn finishes its tool calls
await session.steer("New instruction");

// Wait for agent to finish (delivered only when agent stops)
await session.followUp("After you're done, also do this");
```

Both `steer()` and `followUp()` expand file-based prompt templates but error on extension commands (extension commands cannot be queued).

### Agent and AgentState

The `Agent` class (defined in `src/kernel/agent.ts` within `@caupulican/pi-adaptative`; `AgentState`, `AgentMessage`, `AgentTool`, and `ThinkingLevel` are defined in `src/kernel/types.ts`) handles the core LLM interaction. Access it via `session.agent`.

```typescript
// Access current state
const state = session.agent.state;

// state.messages: AgentMessage[] - conversation history
// state.model: Model - current model
// state.thinkingLevel: ThinkingLevel - current thinking level
// state.systemPrompt: string - system prompt
// state.tools: AgentTool[] - available tools
// state.streamingMessage?: AgentMessage - current partial assistant message
// state.errorMessage?: string - latest assistant error

// Replace messages (useful for branching or restoration)
session.agent.state.messages = messages; // copies the top-level array

// Replace tools
session.agent.state.tools = tools; // copies the top-level array

// Wait for agent to finish processing
await session.agent.waitForIdle();
```

### Events

Subscribe to events to receive streaming output and lifecycle notifications.

```typescript
session.subscribe((event) => {
  switch (event.type) {
    // Streaming text from assistant
    case "message_update":
      if (event.assistantMessageEvent.type === "text_delta") {
        process.stdout.write(event.assistantMessageEvent.delta);
      }
      if (event.assistantMessageEvent.type === "thinking_delta") {
        // Thinking output (if thinking enabled)
      }
      break;
    
    // Tool execution
    case "tool_execution_start":
      console.log(`Tool: ${event.toolName}`);
      break;
    case "tool_execution_update":
      // Streaming tool output
      break;
    case "tool_execution_end":
      console.log(`Result: ${event.isError ? "error" : "success"}`);
      break;
    
    // Message lifecycle
    case "message_start":
      // New message starting
      break;
    case "message_end":
      // Message complete
      break;
    
    // Agent lifecycle
    case "agent_start":
      // Agent started processing prompt
      break;
    case "agent_end":
      // Agent finished (event.messages contains new messages)
      break;
    
    // Turn lifecycle (one LLM response + tool calls)
    case "turn_start":
      break;
    case "turn_end":
      // event.message: assistant response
      // event.toolResults: tool results from this turn
      break;
    
    // Session events (queue, compaction, retry)
    case "queue_update":
      console.log(event.steering, event.followUp);
      break;
    case "compaction_start":
    case "compaction_end":
    case "auto_retry_start":
    case "auto_retry_end":
      break;
  }
});
```

## Options Reference

### Directories

```typescript
const { session } = await createAgentSession({
  // Working directory for DefaultResourceLoader discovery
  cwd: process.cwd(), // default
  
  // Global config directory: the session manager's (its storage roots) when one is given, else this
  agentDir: "~/.pi/agent", // default (expands ~)
});
```

`cwd` is used by `DefaultResourceLoader` for:
- Project extensions (`.pi/extensions/`)
- Project skills:
  - `.pi/skills/`
  - `.agents/skills/` in `cwd` and ancestor directories (up to git repo root, or filesystem root when not in a repo)
- Project prompts (`.pi/prompts/`)
- Context files (`AGENTS.md`, `CLAUDE.md`, or `GEMINI.md` walking up from cwd after opt-in; path-only unless you override)
- Session directory naming

`agentDir` is used by `DefaultResourceLoader` for:
- Global extensions (`extensions/`)
- Global skills:
  - `skills/` under `agentDir` (for example `~/.pi/agent/skills/`)
  - `~/.agents/skills/`
- Global prompts (`prompts/`)
- Global context file (`AGENTS.md`, `CLAUDE.md`, or `GEMINI.md`)
- Settings (`settings.json`)
- Custom models (`models.json`)
- Credentials (`auth.json`)
- Sessions (`sessions/`)

When you pass a custom `ResourceLoader`, `cwd` and `agentDir` no longer control resource discovery. They still influence session naming and tool path resolution.

### Model

```typescript
import { getModel } from "@caupulican/pi-ai";
import { AuthStorage, ModelRegistry } from "@caupulican/pi-adaptative";

const authStorage = AuthStorage.create();
const modelRegistry = ModelRegistry.create(authStorage);

// Find specific built-in model (doesn't check if API key exists)
const opus = getModel("anthropic", "claude-opus-4-5");
if (!opus) throw new Error("Model not found");

// Find any model by provider/id, including custom models from models.json
// (doesn't check if API key exists)
const customModel = modelRegistry.find("my-provider", "my-model");

// Get only models that have valid API keys configured
const available = await modelRegistry.getAvailable();

const { session } = await createAgentSession({
  model: opus,
  thinkingLevel: "medium", // off, minimal, low, medium, high, xhigh
  
  // Models for cycling (Ctrl+P in interactive mode)
  scopedModels: [
    { model: opus, thinkingLevel: "high" },
    { model: haiku, thinkingLevel: "off" },
  ],
  
  authStorage,
  modelRegistry,
});
```

If no model is provided:
1. Tries to restore from session (if continuing)
2. Uses default from settings
3. Falls back to first available model

> See [examples/sdk/02-custom-model.ts](../examples/sdk/02-custom-model.ts)

### API Keys and OAuth

API key resolution priority (handled by AuthStorage):
1. Runtime overrides (via `setRuntimeApiKey`, not persisted)
2. Stored credentials in `auth.json` (API keys or OAuth tokens)
3. Environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.)
4. Fallback resolver (for custom provider keys from `models.json`)

```typescript
import { AuthStorage, ModelRegistry, ownerSessionStorageRoots, getAgentDir } from "@caupulican/pi-adaptative";

// Default: uses ~/.pi/agent/auth.json and ~/.pi/agent/models.json
const authStorage = AuthStorage.create();
const modelRegistry = ModelRegistry.create(authStorage);

const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(getAgentDir())),
  authStorage,
  modelRegistry,
});

// Runtime API key override (not persisted to disk)
authStorage.setRuntimeApiKey("anthropic", "sk-my-temp-key");

// Custom auth storage location
const customAuth = AuthStorage.create("/my/app/auth.json");
const customRegistry = ModelRegistry.create(customAuth, "/my/app/models.json");

const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(getAgentDir())),
  authStorage: customAuth,
  modelRegistry: customRegistry,
});

// No custom models.json (built-in models only)
const simpleRegistry = ModelRegistry.inMemory(authStorage);
```

> See [examples/sdk/09-api-keys-and-oauth.ts](../examples/sdk/09-api-keys-and-oauth.ts)

### System Prompt

Use a `ResourceLoader` to override the system prompt. `DefaultResourceLoader` requires `cwd`, `agentDir`, and the session's `settingsManager`.

```typescript
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  getAgentDir,
  ownerSessionStorageRoots,
  SessionManager,
} from "@caupulican/pi-adaptative";

const cwd = process.cwd();
const agentDir = getAgentDir();
const services = await createAgentSessionServices({
  cwd,
  agentDir,
  resourceLoaderOptions: {
    systemPromptOverride: () => "You are a helpful assistant.",
  },
});

const { session } = await createAgentSessionFromServices({
  services,
  sessionManager: SessionManager.create(cwd, ownerSessionStorageRoots(agentDir)),
});
```

> See [examples/sdk/03-custom-prompt.ts](../examples/sdk/03-custom-prompt.ts)

### Tools

Specify which built-in tools to enable:

- Built-in tool names: `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`
- Default built-ins: `read`, `bash`, `edit`, `write`
- `noTools: "all"` disables all tools
- `noTools: "builtin"` disables default built-ins while keeping extension and custom tools enabled
- `excludeTools` disables specific built-in, extension, or custom tool names after any `tools` allowlist is applied

The `edit` tool returns `details.diff` for Pi's TUI display and `details.patch` as a standard unified patch for SDK consumers.

```typescript
import { createAgentSession } from "@caupulican/pi-adaptative";

// Read-only mode
const { session } = await createAgentSession({
  tools: ["read", "grep", "find", "ls"],
});

// Pick specific tools
const { session } = await createAgentSession({
  tools: ["read", "bash", "grep"],
});

// Disable one tool while keeping the rest available
const { session } = await createAgentSession({
  excludeTools: ["ask_question"],
});
```

#### Tools with Custom cwd

When you pass a custom `cwd`, `createAgentSession()` builds selected built-in tools for that cwd.

```typescript
import { createAgentSession, ownerSessionStorageRoots, getAgentDir, SessionManager } from "@caupulican/pi-adaptative";

const cwd = "/path/to/project";

// Use default tools for custom cwd
const { session } = await createAgentSession({
  cwd,
  sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(getAgentDir()), cwd),
});

// Or pick specific tools for custom cwd
const { session } = await createAgentSession({
  cwd,
  tools: ["read", "bash", "grep"],
  sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(getAgentDir()), cwd),
});
```

> See [examples/sdk/05-tools.ts](../examples/sdk/05-tools.ts)

### Custom Tools

```typescript
import { Type } from "typebox";
import { createAgentSession, defineTool } from "@caupulican/pi-adaptative";

// Inline custom tool
const myTool = defineTool({
  name: "my_tool",
  label: "My Tool",
  description: "Does something useful",
  parameters: Type.Object({
    input: Type.String({ description: "Input value" }),
  }),
  execute: async (_toolCallId, params) => ({
    content: [{ type: "text", text: `Result: ${params.input}` }],
    details: {},
  }),
});

// Pass custom tools directly
const { session } = await createAgentSession({
  customTools: [myTool],
});
```

Use `defineTool()` for standalone definitions and arrays like `customTools: [myTool]`. Inline `pi.registerTool({ ... })` already infers parameter types correctly.

Custom tools passed via `customTools` are combined with extension-registered tools. Extensions loaded by the ResourceLoader can also register tools via `pi.registerTool()`.

If you pass `tools`, include each custom or extension tool name you want enabled, for example `tools: ["read", "bash", "my_tool"]`.

> See [examples/sdk/05-tools.ts](../examples/sdk/05-tools.ts)

### Extensions

Extensions are loaded by the `ResourceLoader`. `DefaultResourceLoader` discovers extensions from `~/.pi/agent/extensions/`, `.pi/extensions/`, and settings.json extension sources.

```typescript
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  getAgentDir,
  ownerSessionStorageRoots,
  SessionManager,
} from "@caupulican/pi-adaptative";

const cwd = process.cwd();
const agentDir = getAgentDir();
const services = await createAgentSessionServices({
  cwd,
  agentDir,
  resourceLoaderOptions: {
    additionalExtensionPaths: ["/path/to/my-extension.ts"],
    extensionFactories: [
      (pi) => {
        pi.on("agent_start", () => {
          console.log("[Inline Extension] Agent starting");
        });
      },
    ],
  },
});

const { session } = await createAgentSessionFromServices({
  services,
  sessionManager: SessionManager.create(cwd, ownerSessionStorageRoots(agentDir)),
});
```

Extensions can register tools, subscribe to events, add commands, and more. See [extensions.md](extensions.md) for the full API.

**Event Bus:** Extensions can communicate via `pi.events`. Pass a shared `eventBus` to `DefaultResourceLoader` if you need to emit or listen from outside:

```typescript
import {
  createAgentSessionServices,
  createEventBus,
  getAgentDir,
} from "@caupulican/pi-adaptative";

const cwd = process.cwd();
const agentDir = getAgentDir();
const eventBus = createEventBus();
const services = await createAgentSessionServices({
  cwd,
  agentDir,
  resourceLoaderOptions: { eventBus },
});

eventBus.on("my-extension:status", (data) => console.log(data));
```

> See [examples/sdk/06-extensions.ts](../examples/sdk/06-extensions.ts) and [docs/extensions.md](extensions.md)

### Skills

```typescript
import {
  createAgentSession,
  createSyntheticSourceInfo,
  DefaultResourceLoader,
  getAgentDir,
  ProjectTrustStore,
  readGlobalProjectTrustDefault,
  resolveProjectTrust,
  SettingsManager,
  type Skill,
} from "@caupulican/pi-adaptative";

const cwd = process.cwd();
const agentDir = getAgentDir();
const projectTrusted = resolveProjectTrust(
  cwd,
  new ProjectTrustStore(agentDir, { readOnly: true }),
  readGlobalProjectTrustDefault(agentDir),
);
const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });

const customSkill: Skill = {
  name: "my-skill",
  description: "Custom instructions",
  filePath: "/path/to/SKILL.md",
  baseDir: "/path/to",
  sourceInfo: createSyntheticSourceInfo("/path/to/SKILL.md", { source: "custom" }),
  disableModelInvocation: false,
};

const loader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  skillsOverride: (current) => ({
    skills: [...current.skills, customSkill],
    diagnostics: current.diagnostics,
  }),
});
await loader.reload();

const { session } = await createAgentSession({
  cwd,
  agentDir,
  settingsManager,
  resourceLoader: loader,
});
```

> See [examples/sdk/04-skills.ts](../examples/sdk/04-skills.ts)

### Project Instructions

Global `~/.pi/agent` instruction files and trusted global/bundled instruction resources remain available by default. Repository `AGENTS.md`/`CLAUDE.md`/`GEMINI.md`, project `.pi/SYSTEM.md`/`.pi/APPEND_SYSTEM.md`, and project-scoped extensions, skills, and prompt templates stay excluded until `projectContextFiles` is `"on-demand"` (per directory overlay, project `.pi/settings.json`, or global settings).

**Confirmed:** explicit file-path arguments do not bypass `projectContextFiles: "off"`. `DefaultResourceLoader` rejects project-local paths supplied through `systemPrompt`, `appendSystemPrompt`, `additionalExtensionPaths`, `additionalSkillPaths`, `additionalPromptTemplatePaths`, path-backed `skillsOverride` or `agentsFilesOverride` entries, `getDiscoverableExtensionPaths()`, `loadSingleExtension()`, `loadIsolatedExtension()`, and extension-contributed skill or prompt paths. Admission runs before file content reads, module imports, or discoverable-list insertion. A blocked explicit system file falls back to global `SYSTEM.md`; an append list falls back to global `APPEND_SYSTEM.md` when filtering leaves no explicit append content.

Path classification checks both the supplied path and its canonical target. A project symlink to an external file and an external alias into the project are both excluded. Repository/project roots, ancestor AGENTS-family files, and ancestor `.pi` resource trees count as project-local. Registering and trusting an external-resource catalog authorizes scanning but does not reclassify a physical project path; physically external catalog resources remain available under the existing resource-profile and extension-import gates.

Already-materialized caller data remains distinct: literal `systemPrompt`/`appendSystemPrompt` content, content-bearing context entries, `PromptTemplate.content`, and inline extension factories require no project-file read and remain available. A path-only context entry or `Skill.filePath` is deferred file input and is filtered. The low-level `loadProjectContextFiles({ includeProject: true })` option is itself the policy choice equivalent to enabling on-demand mode; derive it from your application policy. A fully custom `ResourceLoader` owns its own file-admission behavior. See [Project Instructions](settings.md#project-instructions) for the canonical boundary.

```typescript
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  getAgentDir,
  ownerSessionStorageRoots,
  SessionManager,
} from "@caupulican/pi-adaptative";

const cwd = process.cwd();
const agentDir = getAgentDir();
const services = await createAgentSessionServices({
  cwd,
  agentDir,
  resourceLoaderOptions: {
    agentsFilesOverride: (current) => ({
      agentsFiles: [
        ...current.agentsFiles,
        { path: "/virtual/AGENTS.md", content: "Virtual project instructions" },
      ],
    }),
  },
});

const { session } = await createAgentSessionFromServices({
  services,
  sessionManager: SessionManager.create(cwd, ownerSessionStorageRoots(agentDir)),
});
```

> See [examples/sdk/07-context-files.ts](../examples/sdk/07-context-files.ts)

### Slash Commands

```typescript
import {
  createAgentSession,
  createSyntheticSourceInfo,
  DefaultResourceLoader,
  getAgentDir,
  type PromptTemplate,
  ProjectTrustStore,
  readGlobalProjectTrustDefault,
  resolveProjectTrust,
  SettingsManager,
} from "@caupulican/pi-adaptative";

const cwd = process.cwd();
const agentDir = getAgentDir();
const projectTrusted = resolveProjectTrust(
  cwd,
  new ProjectTrustStore(agentDir, { readOnly: true }),
  readGlobalProjectTrustDefault(agentDir),
);
const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });

const customCommand: PromptTemplate = {
  name: "deploy",
  description: "Deploy the application",
  content: "# Deploy\n\n1. Build\n2. Test\n3. Deploy",
  sourceInfo: createSyntheticSourceInfo("/virtual/deploy.md", { source: "custom" }),
  filePath: "/virtual/deploy.md",
};

const loader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  promptsOverride: (current) => ({
    prompts: [...current.prompts, customCommand],
    diagnostics: current.diagnostics,
  }),
});
await loader.reload();

const { session } = await createAgentSession({
  cwd,
  agentDir,
  settingsManager,
  resourceLoader: loader,
});
```

> See [examples/sdk/08-prompt-templates.ts](../examples/sdk/08-prompt-templates.ts)

### Session Standing

`standing` says what the session is, and so what it may do. Every session-scoped gate (owner memory and history, learning, host duties, bots, workers, owner questions, the fast tier) reads one capability table in `core/session-standing.ts`.

```typescript
// The owner's own session (the default)
await createAgentSession({ standing: { kind: "root" } });

// A worker reporting to a parent: no owner memory writes, no host duties, background requests
await createAgentSession({ standing: { kind: "worker" } });

// A bot's own session: holds its own watches (routine scope "own-watches") and directs workers of its own, nothing else of the root's
await createAgentSession({ standing: { kind: "bot", agentId: "reviewer" } });

// A session a host drives for its own work, with no owner duty (an away channel's turn, a model fitness trial)
await createAgentSession({ standing: { kind: "vehicle" } });
```

By default, `createAgentSession` starts background inputs after registering tools. A host that needs to attach spend or turn observers first can pass `backgroundInputStartup: "host"` and call `session.startBackgroundInputs()` once those observers are ready. Callers that construct `AgentSession` directly use the same method to start worker recovery after initialization.

Pass `standing: { kind: "worker" }` instead of the deprecated `isChildSession: true`, and pass `standing: { kind: "bot", agentId }` instead of the removed `holdsOwnWatches`. Without `standing`, the deprecated `isChildSession: true` makes a worker. When neither is given, the environment variable `PI_CHILD_SESSION=1` makes a worker: a marker for a launcher that starts Pi as a child of its own (an SDK host, or the CLI, which builds its session the same way). Pi never sets it, and an explicit `standing` or `isChildSession` wins over it. In a worker process a root becomes a worker and a vehicle keeps its standing; a bot, whose standing directs workers, is refused there (`resolveSessionStanding` throws), since a worker process's tool ceiling would leave it no tool to direct them with. A worker standing outside a worker process (an SDK child, or `PI_CHILD_SESSION=1`) answers every capability as a worker, including the skill tool without `repair` (it holds no `zoom`/`date`, as the ICM provider offers them only where the session owns the history); the worker process ceilings (its tool surface, its zero-footprint stores) and the usage-reset wait, which a worker process's attempt ladder owns, still follow the process, not the standing.

`sessionCapabilities(standing)` returns the table's row for a standing (`SessionCapabilities`). `directsWorkers` holds for the root and a bot: a bot's session directs workers with the tools it holds (`delegate`, `assign`, `plan`), under the director role in a bot's words, and holds its workers to its own reach (`lendsOwnerReach` is the root's alone). A caller that builds `AgentSession` directly passes the standing itself as `AgentSessionConfig.standing`: the session reads its capabilities from it, and a bot's names the home its own agent definitions and instruction files live in.

Harness notices (a lost watch, System One without an engine, a held outward action) go where the row's `noticeDestination` says: a root keeps them in its transcript, where the owner reads them and the model takes them with the owner's next turn; a bot's session puts the owner's line on the `ownerNoticeLine` its host passes to `createAgentSession` (`OwnerNoticeLine`: the bot's chat, marked unread, never sent to a model), and keeps none without one. A worker or a vehicle keeps none; the states the owner hears of in any session (System One without an engine, a held soul review) reach them there as a warning.

A host that bounds the spend of each run of the session's workers passes `workerRunCostBound` to `createAgentSession` (`ParentExecutionPolicy.runCostBound`): it is asked for each attempt as it starts and answers with a `RunCostBound`, whose `includes` names the attempts of the same run (their spend seeds it); its metered attempts share its `maxCostUsd` over the run's metered spend, priced before each provider request on top of the attempt's own budgets (a metered attempt on a model that declares no price is refused). A subscription attempt is held to no dollar run bound: its plan's usage windows hold it. A bot's host answers with the request the attempt serves and that request's remaining ceiling; absent, a worker is held to its own budgets only.

A session's orchestration state lives in the home its `SessionManager`'s storage roots name (`SessionStorageRoots { agentDir, orchestrationHome }`, read with `getStorageRoots()`): the session's bundle and its lease, its workers' transcripts, the project specialists they build and its fleet queue live there, and a reference by id to a session another home holds is not followed. Every `SessionManager` factory takes the roots (`create`, `open`, `openReadOnly`, `continueRecent`, `forkFrom` and `inMemory`, whose session writes no file but keeps its orchestration state in that home); `ownerSessionStorageRoots(agentDir)` names the owner's (`<agentDir>/state/orchestration`, with its fleet queue under `<agentDir>/state/fleet/queue`). `createAgentSession` takes the home and the agent directory from its manager, takes its bundle lease there and admits the session's own writes against it; an `agentDir` option that names another directory than the manager's roots is refused. A bot's session lives in its own home's roots (`<agentDir>/bots/<id>/orchestration`, its fleet queue under it): its host opens the session `bots/<id>/session.json` records with `SessionManager.openOrStart(path, roots, id, sessionDir, cwd)`, which starts the session under that id when its file is missing or empty and refuses a file of another session.

### Session Management

Sessions use a tree structure with `id`/`parentId` linking, enabling in-place branching.

```typescript
import { join } from "node:path";
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSession,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  prepareAgentSessionRuntime,
  getAgentDir,
  ownerSessionStorageRoots,
  SessionManager,
} from "@caupulican/pi-adaptative";

// In-memory (no persistence)
const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(getAgentDir())),
});

// New persistent session
const { session: persisted } = await createAgentSession({
  sessionManager: SessionManager.create(process.cwd(), ownerSessionStorageRoots(getAgentDir())),
});

// Continue most recent
const { session: continued, modelFallbackMessage } = await createAgentSession({
  sessionManager: SessionManager.continueRecent(process.cwd(), ownerSessionStorageRoots(getAgentDir())),
});
if (modelFallbackMessage) {
  console.log("Note:", modelFallbackMessage);
}

// Open specific file
const { session: opened } = await createAgentSession({
  sessionManager: SessionManager.open("/path/to/session.jsonl", ownerSessionStorageRoots(getAgentDir())),
});

// List sessions
const currentProjectSessions = await SessionManager.list(process.cwd(), getAgentDir());
const allSessions = await SessionManager.listAll(join(getAgentDir(), "sessions"));

// Session replacement API for /new, /resume, /fork, /clone, and import flows.
const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd, agentDir });
  return prepareAgentSessionRuntime({
    activate: async (sessionManager) => {
      const activated = await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
      });
      return {
        ...activated,
        services,
        diagnostics: [...services.diagnostics, ...(activated.diagnostics ?? [])],
      };
    },
    dispose: () => services.resourceLoader.dispose?.(),
  });
};

const runtime = await createAgentSessionRuntime(createRuntime, {
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  sessionManager: SessionManager.create(process.cwd(), ownerSessionStorageRoots(getAgentDir())),
});

// Replace the active session with a fresh one
await runtime.newSession();

// Replace the active session with another saved session
await runtime.switchSession("/path/to/session.jsonl");

// Replace the active session with a fork from a specific user entry.
// Resolves to ForkResult { cancelled, selectedText?, pasted? }: the forked message's text and,
// when the owner evidence recorded them for that exact text, its pasted ranges.
const { selectedText, pasted } = await runtime.fork("entry-id");

// Clone the active path through a specific entry
await runtime.fork("entry-id", { position: "at" });
```

**SessionManager tree API:**

```typescript
import { join } from "node:path";

const sm = SessionManager.open("/path/to/session.jsonl", ownerSessionStorageRoots(getAgentDir()));

// Session listing
const currentProjectSessions = await SessionManager.list(process.cwd(), getAgentDir());
const allSessions = await SessionManager.listAll(join(getAgentDir(), "sessions"));

// Tree traversal
const entries = sm.getEntries();        // All entries (excludes header)
const tree = sm.getTree();              // Full tree structure
const path = sm.getPath();              // Path from root to current leaf
const leaf = sm.getLeafEntry();         // Current leaf entry
const entry = sm.getEntry(id);          // Get entry by ID
const children = sm.getChildren(id);    // Direct children of entry

// Labels
const label = sm.getLabel(id);          // Get label for entry
sm.appendLabelChange(id, "checkpoint"); // Set label

// Branching
sm.branch(entryId);                     // Move leaf to earlier entry
sm.branchWithSummary(id, "Summary...");  // Branch with context summary
sm.createBranchedSession(leafId);       // Extract path to new file
```

> See [examples/sdk/11-sessions.ts](../examples/sdk/11-sessions.ts) and [Session Format](session-format.md)

### Settings Management

```typescript
import {
  createAgentSession,
  getAgentDir,
  ownerSessionStorageRoots,
  ProjectTrustStore,
  readGlobalProjectTrustDefault,
  resolveProjectTrust,
  SessionManager,
  SettingsManager,
} from "@caupulican/pi-adaptative";

// Default: prefer createAgentSessionServices() to resolve project trust automatically,
// or resolve trust explicitly before calling SettingsManager.create().
const cwd = process.cwd();
const agentDir = getAgentDir();
const projectTrusted = resolveProjectTrust(
  cwd,
  new ProjectTrustStore(agentDir, { readOnly: true }),
  readGlobalProjectTrustDefault(agentDir),
);
const { session } = await createAgentSession({
  settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted }),
});

// With overrides
const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
settingsManager.applyOverrides({
  compaction: { enabled: false },
  retry: { enabled: true, maxRetries: 5 },
});
const { session } = await createAgentSession({ settingsManager });

// In-memory (no file I/O, for testing)
const { session } = await createAgentSession({
  settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
  sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(getAgentDir())),
});

// Custom directories
const customCwd = "/custom/cwd";
const customAgentDir = "/custom/agent";
const customTrusted = resolveProjectTrust(
  customCwd,
  new ProjectTrustStore(customAgentDir, { readOnly: true }),
  readGlobalProjectTrustDefault(customAgentDir),
);
const { session } = await createAgentSession({
  cwd: customCwd,
  agentDir: customAgentDir,
  settingsManager: SettingsManager.create(customCwd, customAgentDir, { projectTrusted: customTrusted }),
});
```

**Static factories:**
- `SettingsManager.create(cwd?, agentDir?, options?)` - Load from files (pass `{ projectTrusted }` resolved via `resolveProjectTrust`, or prefer `createAgentSessionServices({ cwd, agentDir })`)
- `SettingsManager.inMemory(settings?)` - No file I/O

**Project-specific settings:**

Settings load from two locations and merge:
1. Global: `~/.pi/agent/settings.json`
2. Project: `<cwd>/.pi/settings.json`

Project overrides global. Nested objects merge keys. Setters modify global settings by default.

**Persistence and error handling semantics:**

- Settings getters/setters are synchronous for in-memory state.
- Setters enqueue persistence writes asynchronously.
- Call `await settingsManager.flush()` when you need a durability boundary (for example, before process exit or before asserting file contents in tests).
- `SettingsManager` does not print settings I/O errors. Use `settingsManager.drainErrors()` and report them in your app layer.

> See [examples/sdk/10-settings.ts](../examples/sdk/10-settings.ts)

### Project Trust and Adaptive Runtime Overrides

- **`projectTrusted`:** Both `CreateAgentSessionOptions` and `CreateAgentSessionServicesOptions` accept `projectTrusted?: boolean` to control whether project-local settings, instructions, and extensions are trusted when `settingsManager` is omitted (prefer `createAgentSessionServices({ cwd, agentDir, projectTrusted })` over calling `SettingsManager.create()` directly without resolving trust). When unset, it resolves via `resolveProjectTrust(cwd, new ProjectTrustStore(agentDir, { readOnly: true }), readGlobalProjectTrustDefault(agentDir))`.
- **`runtimeUpdateController` and Phase B override preservation:** `options.runtimeUpdateController` is passed into Phase B adaptive runtime binding (and exposed on `session.runtimeUpdates` when wired by the session constructor); caller-supplied `options.adaptiveReadiness` and `options.objectiveExecutionController` overrides are preserved when calling `session.attachAdaptiveRuntime(...)`.

## ResourceLoader

Use `DefaultResourceLoader` to discover extensions, skills, prompts, themes, and context files.

```typescript
import {
  DefaultResourceLoader,
  getAgentDir,
  ProjectTrustStore,
  readGlobalProjectTrustDefault,
  resolveProjectTrust,
  SettingsManager,
} from "@caupulican/pi-adaptative";

const agentDir = getAgentDir();
const projectTrusted = resolveProjectTrust(
  cwd,
  new ProjectTrustStore(agentDir, { readOnly: true }),
  readGlobalProjectTrustDefault(agentDir),
);
const loader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted }),
});
await loader.reload();

const extensions = loader.getExtensions();
const skills = loader.getSkills();
const prompts = loader.getPrompts();
const themes = loader.getThemes();
const contextFiles = loader.getAgentsFiles().agentsFiles;
```

## Return Value

`createAgentSession()` returns:

```typescript
interface CreateAgentSessionResult {
  // The session
  session: AgentSession;

  // The session's manager; the session does not expose it
  sessionManager: SessionManager;

  // The current extension runner; a reload replaces it, so call this per use
  getExtensionRunner(): ExtensionRunner;

  // Extensions result (for runner setup)
  extensionsResult: LoadExtensionsResult;
  
  // Warning if session model couldn't be restored
  modelFallbackMessage?: string;

  // Non-fatal startup diagnostics (for example pending extension provider registration errors)
  diagnostics?: readonly AgentSessionRuntimeDiagnostic[];
}

interface LoadExtensionsResult {
  extensions: Extension[];
  errors: Array<{ path: string; error: string }>;
  runtime: ExtensionRuntime;
}
```

## Complete Example

```typescript
import { getModel } from "@caupulican/pi-ai";
import { Type } from "typebox";
import {
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  ModelRegistry,
  ownerSessionStorageRoots,
  SessionManager,
  SettingsManager,
} from "@caupulican/pi-adaptative";

// Set up auth storage (custom location)
const authStorage = AuthStorage.create("/custom/agent/auth.json");

// Runtime API key override (not persisted)
if (process.env.MY_KEY) {
  authStorage.setRuntimeApiKey("anthropic", process.env.MY_KEY);
}

// Model registry (no custom models.json)
const modelRegistry = ModelRegistry.create(authStorage);

// Inline tool
const statusTool = defineTool({
  name: "status",
  label: "Status",
  description: "Get system status",
  parameters: Type.Object({}),
  execute: async () => ({
    content: [{ type: "text", text: `Uptime: ${process.uptime()}s` }],
    details: {},
  }),
});

const model = getModel("anthropic", "claude-opus-4-5");
if (!model) throw new Error("Model not found");

// In-memory settings with overrides
const settingsManager = SettingsManager.inMemory({
  compaction: { enabled: false },
  retry: { enabled: true, maxRetries: 2 },
});

const loader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: "/custom/agent",
  settingsManager,
  systemPromptOverride: () => "You are a minimal assistant. Be concise.",
});
await loader.reload();

const { session } = await createAgentSession({
  cwd: process.cwd(),
  agentDir: "/custom/agent",

  model,
  thinkingLevel: "off",
  authStorage,
  modelRegistry,

  tools: ["read", "bash", "status"],
  customTools: [statusTool],
  resourceLoader: loader,

  sessionManager: SessionManager.inMemory(ownerSessionStorageRoots("/custom/agent")),
  settingsManager,
});

session.subscribe((event) => {
  if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

await session.prompt("Get status and list files.");
```

## Run Modes

The SDK exports run mode utilities for building custom interfaces on top of `createAgentSession()`:

### InteractiveMode

Full TUI interactive mode with editor, chat history, and all built-in commands:

```typescript
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  prepareAgentSessionRuntime,
  getAgentDir,
  InteractiveMode,
  ownerSessionStorageRoots,
  SessionManager,
} from "@caupulican/pi-adaptative";

const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd, agentDir });
  return prepareAgentSessionRuntime({
    activate: async (sessionManager) => {
      const activated = await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
      });
      return {
        ...activated,
        services,
        diagnostics: [...services.diagnostics, ...(activated.diagnostics ?? [])],
      };
    },
    dispose: () => services.resourceLoader.dispose?.(),
  });
};
const runtime = await createAgentSessionRuntime(createRuntime, {
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  sessionManager: SessionManager.create(process.cwd(), ownerSessionStorageRoots(getAgentDir())),
});

const mode = new InteractiveMode(runtime, {
  migratedProviders: [],
  modelFallbackMessage: undefined,
  initialMessage: "Hello",
  initialImages: [],
  initialMessages: [],
});

await mode.run();
```

### runPrintMode

Single-shot mode: send prompts, output result, exit:

```typescript
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  prepareAgentSessionRuntime,
  getAgentDir,
  runPrintMode,
  ownerSessionStorageRoots,
  SessionManager,
} from "@caupulican/pi-adaptative";

const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd, agentDir });
  return prepareAgentSessionRuntime({
    activate: async (sessionManager) => {
      const activated = await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
      });
      return {
        ...activated,
        services,
        diagnostics: [...services.diagnostics, ...(activated.diagnostics ?? [])],
      };
    },
    dispose: () => services.resourceLoader.dispose?.(),
  });
};
const runtime = await createAgentSessionRuntime(createRuntime, {
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  sessionManager: SessionManager.create(process.cwd(), ownerSessionStorageRoots(getAgentDir())),
});

await runPrintMode(runtime, {
  mode: "text",
  initialMessage: "Hello",
  initialImages: [],
  messages: ["Follow up"],
});
```

### runRpcMode

JSON-RPC mode for subprocess integration:

```typescript
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  prepareAgentSessionRuntime,
  getAgentDir,
  runRpcMode,
  ownerSessionStorageRoots,
  SessionManager,
} from "@caupulican/pi-adaptative";

const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd, agentDir });
  return prepareAgentSessionRuntime({
    activate: async (sessionManager) => {
      const activated = await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
      });
      return {
        ...activated,
        services,
        diagnostics: [...services.diagnostics, ...(activated.diagnostics ?? [])],
      };
    },
    dispose: () => services.resourceLoader.dispose?.(),
  });
};
const runtime = await createAgentSessionRuntime(createRuntime, {
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  sessionManager: SessionManager.create(process.cwd(), ownerSessionStorageRoots(getAgentDir())),
});

await runRpcMode(runtime);
```

See [RPC documentation](rpc.md) for the JSON protocol.

## RPC Mode Alternative

For subprocess-based integration without building with the SDK, use the CLI directly:

```bash
pi --mode rpc --no-session
```

See [RPC documentation](rpc.md) for the JSON protocol.

The SDK is preferred when:
- You want type safety
- You're in the same Node.js process
- You need direct access to agent state
- You want to customize tools/extensions programmatically

RPC mode is preferred when:
- You're integrating from another language
- You want process isolation
- You're building a language-agnostic client

## Exports

The main entry point exports:

```typescript
// Factory
createAgentSession
createAgentSessionRuntime
prepareAgentSessionRuntime
AgentSessionRuntime

// Host-managed profiles
parseOrchestratorProfileV2
compileOrchestratorProfile
runCompiledOrchestratorProfile
type OrchestratorProfileV2
type CompiledOrchestratorProfile
type ExecutionProfileRunOptions
type ExecutionRunResult

// Auth and Models
AuthStorage
ModelRegistry

// Resource loading
DefaultResourceLoader
loadProjectContextFiles
type ResourceLoader
createEventBus

// Helpers
defineTool

// Session management
SessionManager
SettingsManager

// Session standing
sessionCapabilities

// Kernel primitives
Agent
type AgentMessage
type AgentState
type AgentTool
type ThinkingLevel
type Tool

// Context threat scanner
scanContextFileThreats
hasInvisibleUnicode
stripInvisibleUnicode
type ThreatScope

// Project rules
SessionProjectRules
SemanticProjectRuleController
DurableOwnerRuleStore
compileRulesFromText
BUILTIN_FILE_CHECKS
detectDynamicImportCall
hasCompletePemBlock
hasSyntaxIndependentCredential
scanTemplateCredentials
scopeChangeEvidence
boundedChange
isBlockingViolation
blocksRuleTransition

// Repo-tier and edge policy
resolveRepoTier
classifyTier1BoundaryOperations
enforceRepoTierBoundary
createSessionBoundaryGates
classifyOutwardEdgeOperations
classifyYoloBoundary
collectEdgeGrants
resolveProjectTrust
readGlobalProjectTrustDefault

// Skills and audit
loadSkills
loadSkillsFromDir
SkillVaultController
SkillCurator
SkillDiscovery
computeSkillHealth
computeCurationProposals
runSkillAudit
createSkillAuditToolDefinition
createSkillAuditTool
createSkillifyToolDefinition
createSkillifyTool
jaccard
tokenize
type SkillSearchResult
type SkillDiscoverySearchResult
type SkillAuditReport
type SkillSummary

// Objective execution, mutation tracking, and work diff
ObjectiveExecutionController
ObjectiveStallDetector
GoalCompatibilityAdapter
SessionObjectiveRuntime
ObjectiveMutationLedger
RepositoryMutationObserver
createRepoGitDelivery
buildDeliveryBundle
composeObjectiveRoute
migrateGoalState
readWorkDiff
readGoalWorkDiff
createSessionWorkEvidenceJournal
WORK_EVIDENCE_CUSTOM_TYPE
type DeliveryArtifact
type DeliveryBundle
type ExecutionLoopMode
type ObjectiveRoute
type RepairWork

// Tool factories
createCodingTools
createReadOnlyTools
createReadTool, createBashTool, createEditTool, createWriteTool
createGrepTool, createFindTool, createLsTool

// Types
type AgentSessionRuntimeDiagnostic
type CreateAgentSessionOptions
type CreateAgentSessionResult
type CreateAgentSessionServicesOptions
type DefaultResourceLoaderOptions
type SessionHostOptions
type ResourceProfileOptions
type InitialRouterPool
type SessionStanding
type SessionCapabilities
type CreateAgentSessionRuntimeFactory
type PreparedAgentSessionRuntime
type SystemOneController
type AdaptiveRuntimeReadiness
type RuntimeUpdateController
type OwnerTextRange
type ExtensionFactory
type ExtensionAPI
type ToolDefinition
type Skill
type PromptTemplate
```

For extension types, see [extensions.md](extensions.md) for the full API.
