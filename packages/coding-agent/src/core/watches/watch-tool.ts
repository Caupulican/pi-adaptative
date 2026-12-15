/**
 * The `watch` tool: the session's model arms, lists, reads and cancels its own waits (`session-watch-service.ts`) in any
 * turn, the owner's or one a result, an event, a goal continuation or a wake started. Who armed a watch is not asked of
 * the turn's opener: the arming is stamped with the authority of the turn it runs in (`turnAuthorityOf`), a code fact
 * that governs plan trust and which wakes carry external excerpts. The bounds are numbers the
 * service holds (one-shot, a deadline within a day, the session's slots); a command's or page's check is admitted by the
 * session's gate as a sub-call of the arming call. A bot's own session and a worker reach the same service through
 * `task_watch` (`task-watch-tool.ts`).
 */
import { StringEnum } from "@caupulican/pi-ai";
import { type Static, Type } from "typebox";
import { defineTool, type ToolDefinition } from "../extensions/types.ts";
import {
	MAX_ROUTINE_ID_CHARS,
	MAX_ROUTINE_ID_PATTERN,
	MAX_ROUTINE_PROMPT_CHARS,
} from "../routines/routine-contract.ts";
import { WATCH_TOOL_NAME } from "../routines/routine-tool-names.ts";
import { MAX_AGENT_ARMED_WATCHES, MAX_AGENT_WATCH_HORIZON_MS } from "../routines/routine-watch-arming.ts";
import { WATCH_CONDITION_SHAPES, watchConditionSchema } from "../routines/watch-contract.ts";
import {
	operationFailureReason,
	operationTextResult,
	operationJsonResult as result,
} from "../tools/operation-result.ts";
import { GITHUB_WATCH_SHAPES, githubWatchSourceSchema } from "./github-watch-source.ts";
import { parseSessionWatchSource, type SessionWatchSource } from "./session-watch-ledger.ts";
import type { SessionWatchView } from "./session-watch-service.ts";

/** One watch the session arms for itself: what to wait on, the plan, the end time and the tool call that arms it. */
export interface OwnWatchRequest {
	readonly watchId: string;
	readonly purpose?: string;
	readonly onFire: string;
	readonly condition: SessionWatchSource;
	readonly expiresAt: number;
	/** Tell the owner each result on the phone besides waking the session. */
	readonly tellOwner?: boolean;
	/** The id of the open goal requirement the wait stands for. */
	readonly forRequirement?: string;
	readonly parentToolName: string;
}

/**
 * The session's own watches as its tools reach them, under the current turn's authority: an arming is stamped with it, and
 * a list, get or cancel reaches only the watches armed at that authority or below (`callerHoldsWatch`).
 */
export interface SessionWatchPort {
	arm(watch: OwnWatchRequest, toolCallId: string, signal?: AbortSignal): Promise<SessionWatchView>;
	list(): SessionWatchView[];
	get(watchId: string): SessionWatchView | undefined;
	cancel(watchId: string, signal?: AbortSignal): SessionWatchView;
	/**
	 * Cancels a watch the session itself armed for its own wait (a bot's own session's `task_watch`), never a worker's: one
	 * in its ledger, or a routine watch an earlier build armed under that id.
	 */
	cancelOwn(watchId: string, signal?: AbortSignal): Promise<void>;
	now(): number;
}

const DEADLINE_PATTERN = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/u;
const HORIZON_HOURS = MAX_AGENT_WATCH_HORIZON_MS / 3_600_000;

/** How long a deadline such as `45m`, `2h` or `1h30m` waits, in ms; the service bounds it by the horizon. */
export function watchDeadlineMs(deadline: string): number {
	const match = DEADLINE_PATTERN.exec(deadline.trim());
	const [, hours, minutes, seconds] = match ?? [];
	const ms = (Number(hours ?? 0) * 3_600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0)) * 1_000;
	if (!match || ms <= 0) throw new Error(`deadline "${deadline}" is not a duration such as 45m, 2h or 1h30m`);
	return ms;
}

const planText = (description: string) =>
	Type.String({ minLength: 1, maxLength: MAX_ROUTINE_PROMPT_CHARS, description });

const parameters = Type.Object(
	{
		action: StringEnum(["arm", "list", "get", "cancel"] as const),
		watchId: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: MAX_ROUTINE_ID_CHARS,
				pattern: MAX_ROUTINE_ID_PATTERN,
				description: "Your name for the watch; arm, get and cancel take it.",
			}),
		),
		source: Type.Optional(Type.Union([...watchConditionSchema.anyOf, ...githubWatchSourceSchema.anyOf])),
		purpose: Type.Optional(planText("What the wait is for, in a line; read back with the event.")),
		onFire: Type.Optional(
			planText(
				"How to verify the result and continue the authorized task. A match grants no new authority. A wake that carries an external excerpt has third-party authority.",
			),
		),
		tellOwner: Type.Optional(
			Type.Boolean({
				description: "Also tell the owner the result on their phone (fired, deadline passed, or failing).",
			}),
		),
		forRequirement: Type.Optional(
			Type.String({
				minLength: 1,
				description:
					"The id of the open goal requirement this wait stands for. While the watch is live the goal's continuation waits on it instead of prompting you; once it ends you are told to act on its result.",
			}),
		),
		deadline: Type.Optional(
			Type.String({
				pattern: DEADLINE_PATTERN.source,
				description: `How long to wait, as 45m, 2h or 1h30m, at most ${HORIZON_HOURS}h; when it passes first you are woken with what the watch last saw.`,
			}),
		),
	},
	{ additionalProperties: false },
);

type WatchArgs = Static<typeof parameters>;

function required<T>(value: T | undefined, field: string, action: string): T {
	if (value === undefined) throw new Error(`${action} needs ${field}`);
	return value;
}

/** A plan text as the ledger keeps it: trimmed, and never empty. */
function plan(value: string, field: string): string {
	const text = value.trim();
	if (text.length === 0) throw new Error(`${field} is empty`);
	return text;
}

const WAIT_GUIDANCE =
	"For an external job (CI, release, deploy, process, port or file), arm a watch with a deadline and keep working, talk to the owner or end the turn. Use ci for a commit in this checkout or github_run with the repository and run ID for another checkout. Never block a turn polling with gh run watch or sleep loops.";
const DESCRIPTION = [
	"Wait on your own work through host checks with no model calls.",
	WAIT_GUIDANCE,
	`arm needs watchId, source, onFire and deadline (45m, 2h or 1h30m, at most ${HORIZON_HOURS}h). Optional purpose describes the wait and tellOwner sends the result to the owner's phone.`,
	"Pass forRequirement with the open goal requirement that depends on this wait, so its continuation waits and tells you to act when the watch ends.",
	`Condition sources are ${WATCH_CONDITION_SHAPES}. GitHub sources are ${GITHUB_WATCH_SHAPES}.`,
	"Conditions fire once on becoming true after the initial baseline. A deadline wakes you with the last observation.",
	"Commands run in your working directory, admitted as your shell calls are, and pages as your fetch calls are, both at arming and every check. An owner-session wait reports the match without command output or page text. Check current status separately and continue under existing grants.",
	`Arm in any turn, including a result, event, goal continuation or wake. A wake may arm the next. At most ${MAX_AGENT_ARMED_WATCHES} watches may be live in this session.`,
	"The host automatically watches commits you push, runs started by gh workflow run or a release script, and pushed version tags. It gives you the id and tells the owner the result. Arm no second watch for those.",
	"list shows live and recently ended watches, get reads one, and cancel stops a live one without waking anyone. A caller reaches watches armed at its own authority or below. Wakes steer the running turn or start a new one after it ends.",
].join(" ");

/** The session's `watch` tool. The port is read at the call, since the session's watch service is built with its store. */
export function createWatchTool(getPort: () => SessionWatchPort | undefined): ToolDefinition {
	return defineTool({
		name: WATCH_TOOL_NAME,
		label: "Watch",
		neverDefer: true,
		description: DESCRIPTION,
		promptGuidelines: [WAIT_GUIDANCE],
		parameters,
		async execute(toolCallId, input: WatchArgs, signal) {
			try {
				signal?.throwIfAborted();
				const port = getPort();
				if (!port) throw new Error("Watches are unavailable in this session");
				const { action } = input;
				if (action === "list") return result({ watches: port.list() });
				const watchId = required(input.watchId, "watchId", action);
				if (action === "get") {
					const watch = port.get(watchId);
					if (!watch) throw new Error(`No watch ${watchId} in this session`);
					return result({ watch });
				}
				if (action === "cancel") return result({ watch: port.cancel(watchId, signal) });
				const watch = await port.arm(
					{
						watchId,
						...(input.purpose === undefined ? {} : { purpose: plan(input.purpose, "purpose") }),
						onFire: plan(required(input.onFire, "onFire", action), "onFire"),
						condition: parseSessionWatchSource(required(input.source, "source", action)),
						...(input.tellOwner === true ? { tellOwner: true } : {}),
						...(input.forRequirement === undefined ? {} : { forRequirement: input.forRequirement.trim() }),
						expiresAt: port.now() + watchDeadlineMs(required(input.deadline, "deadline", action)),
						parentToolName: WATCH_TOOL_NAME,
					},
					toolCallId,
					signal,
				);
				return result({ watch });
			} catch (error) {
				const reason = operationFailureReason(error);
				return operationTextResult(`Watch ${input.action} failed: ${reason}`, true);
			}
		},
	}) as ToolDefinition;
}
