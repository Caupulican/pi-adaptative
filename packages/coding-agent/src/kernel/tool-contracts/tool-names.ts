/** Pure Layer 0 tool name constants and read/write action partitions shared across capability policy and domain modules without upward layer edges. */

/** The root session's tool for creating and listing bots. */
export const BOT_TOOL_NAME = "bot";

/** The owner's release of channel reply drafts (`channel-reply-tool.ts`). */
export const CHANNEL_REPLY_TOOL_NAME = "channel_reply";

/** Persistent-bot messaging tool. */
export const BOT_MESSAGE_TOOL_NAME = "bot_message";

/** Task-scoped intrinsic; unlike delegate it cannot launch or control other workers. */
export const TASK_EVENTS_TOOL_NAME = "task_events";

/** Curated knowledge base tool. */
export const KNOWLEDGE_TOOL_NAME = "knowledge";

/** Root memory owns mutation and lifecycle: the root `memory` tool is never a worker's. */
export const ROOT_MEMORY_TOOL_NAME = "memory";

/** Worker read-only memory broker tool. */
export const WORKER_MEMORY_READ_TOOL_NAME = "memory_read";

/** The continuous chat's read-only zoom navigation tool. */
export const CONTINUOUS_CHAT_ZOOM_TOOL_NAME = "zoom";

/** The continuous chat's read-only date navigation tool. */
export const CONTINUOUS_CHAT_DATE_TOOL_NAME = "date";

/** Proactivity preferences tool. */
export const PROACTIVITY_TOOL_NAME = "proactivity";

/** Tool identity shared by registries without loading routine execution dependencies. */
export const ROUTINE_TOOL_NAME = "routine";

/** The task-scoped watch a worker runtime arms for its own wait; it cannot read, change or delete any other routine. */
export const TASK_WATCH_TOOL_NAME = "task_watch";

/** The session's own waits: the model arms, lists, reads and cancels them in any turn (`core/watches/watch-tool.ts`). */
export const WATCH_TOOL_NAME = "watch";

/** System One semantic judgment tool. */
export const SYSTEM_ONE_TOOL_NAME = "systemone" as const;

/** The one read/write partition of the root `memory` tool's actions. The history actions are offered in both memory systems (alone in ICM); `list` and the writes belong to OKF's curated stores. The tool schemas, the capability classifier and reflection's durable-write signal all derive from these lists. */
export const ROOT_MEMORY_HISTORY_ACTIONS = ["history_search", "history_source", "history_expand"] as const;
export type RootMemoryHistoryAction = (typeof ROOT_MEMORY_HISTORY_ACTIONS)[number];
export const ROOT_MEMORY_LIST_ACTION = "list";
/** Actions that only read memory: the curated listing and the history reads. */
export const ROOT_MEMORY_READ_ACTIONS = [ROOT_MEMORY_LIST_ACTION, ...ROOT_MEMORY_HISTORY_ACTIONS] as const;
export const CONTINUOUS_CHAT_NAVIGATION_TOOL_NAMES = [
	CONTINUOUS_CHAT_ZOOM_TOOL_NAME,
	CONTINUOUS_CHAT_DATE_TOOL_NAME,
] as const;
export const WORKER_MEMORY_BROKER_TOOL_NAMES = [
	WORKER_MEMORY_READ_TOOL_NAME,
	...CONTINUOUS_CHAT_NAVIGATION_TOOL_NAMES,
] as const;
export const WORKER_CHAT_NAVIGATION_TOOL_NAME_SET: ReadonlySet<string> = new Set(CONTINUOUS_CHAT_NAVIGATION_TOOL_NAMES);
export const WORKER_MEMORY_BROKER_TOOL_NAME_SET: ReadonlySet<string> = new Set(WORKER_MEMORY_BROKER_TOOL_NAMES);
export const WORKER_ROOT_MEMORY_TOOL_NAMES: ReadonlySet<string> = new Set([ROOT_MEMORY_TOOL_NAME]);

export function lendsMemoryReadTool(surface: readonly string[], tool: string): boolean {
	return (
		WORKER_MEMORY_BROKER_TOOL_NAME_SET.has(tool) &&
		(surface.includes(tool) ||
			surface.includes(ROOT_MEMORY_TOOL_NAME) ||
			surface.includes(CONTINUOUS_CHAT_ZOOM_TOOL_NAME))
	);
}

export function isRootMemoryReadAction(action: unknown): boolean {
	return ROOT_MEMORY_READ_ACTIONS.some((candidate) => candidate === action);
}
