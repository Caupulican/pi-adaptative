import { Type } from "typebox";
import { Value } from "typebox/value";
import { isRecordObject } from "../util/value-guards.ts";
import { type CollaborationAgent, CollaborationBackendError, type CollaborationPane } from "./backend.ts";
import { NATIVE_PI_SOURCE_PATTERN } from "./native-pi-protocol.ts";

export const HERDR_SESSION_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const herdrHandle = Type.String({ minLength: 1, maxLength: 256, pattern: "^[A-Za-z0-9][A-Za-z0-9:_-]*$" });
export const herdrSequence = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
export const HERDR_STOPPED_STATES: readonly string[] = Object.freeze(["idle", "done", "blocked"]);

export function isHerdrOccupantChange(event: unknown): event is "pane_exited" | "pane_closed" | "pane_agent_detected" {
	return event === "pane_exited" || event === "pane_closed" || event === "pane_agent_detected";
}

export function isHerdrStopped(status: unknown): boolean {
	return typeof status === "string" && HERDR_STOPPED_STATES.includes(status);
}

const paneSchema = Type.Object({
	pane_id: herdrHandle,
	terminal_id: herdrHandle,
	workspace_id: herdrHandle,
	tab_id: herdrHandle,
});
const agentSchema = Type.Intersect([
	paneSchema,
	Type.Object({
		name: Type.Optional(Type.Union([Type.String({ maxLength: 256 }), Type.Null()])),
		agent: Type.Optional(Type.Union([Type.String({ maxLength: 256 }), Type.Null()])),
		agent_status: Type.Union([
			Type.Literal("idle"),
			Type.Literal("working"),
			Type.Literal("blocked"),
			Type.Literal("done"),
			Type.Literal("unknown"),
		]),
		interactive_ready: Type.Optional(Type.Boolean()),
		launch_pending: Type.Optional(Type.Boolean()),
		state_change_seq: Type.Optional(herdrSequence),
		revision: herdrSequence,
		state_labels: Type.Optional(
			Type.Object({
				blocked: Type.Optional(Type.String({ maxLength: 2000 })),
				idle: Type.Optional(Type.String({ maxLength: 80 })),
			}),
		),
	}),
]);

export function malformedHerdrResponse(): never {
	throw new CollaborationBackendError("invalid_response", "Malformed Herdr response; no mutation will be replayed.");
}

export function herdrRecord(value: unknown): Record<string, unknown> {
	if (!isRecordObject(value)) return malformedHerdrResponse();
	return value;
}

/**
 * A Herdr server error envelope (`{ code, message }`) as a backend error that keeps the server's own code
 * (`pane_not_found`, `server_not_running`, `agent_blocked`, ...), so callers decide on what the server said: only
 * `pane_not_found` proves a pane absent, and only `agent_blocked` has a documented pre-input guarantee. An envelope
 * without a well-formed code is `backend_error`. `request` names the request kind in the message.
 */
export function herdrServerError(error: unknown, request: string): CollaborationBackendError {
	const code =
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof error.code === "string" &&
		/^[a-z_]{1,64}$/.test(error.code)
			? error.code
			: "backend_error";
	return new CollaborationBackendError(
		code,
		`Herdr rejected the ${request} (${code}).`,
		code === "agent_blocked" ? "not-submitted" : "unknown",
	);
}

export function parseHerdrPane(value: unknown): CollaborationPane {
	if (!Value.Check(paneSchema, value)) return malformedHerdrResponse();
	return {
		paneId: value.pane_id,
		terminalId: value.terminal_id,
		workspaceId: value.workspace_id,
		tabId: value.tab_id,
	};
}

export function parseHerdrAgent(value: unknown): CollaborationAgent {
	if (!Value.Check(agentSchema, value)) return malformedHerdrResponse();
	const fresh = !value.launch_pending && (value.state_change_seq ?? 0) > 0 && value.agent_status !== "unknown";
	return {
		...parseHerdrPane(value),
		name: value.name ?? undefined,
		kind: value.agent ?? undefined,
		status: value.agent_status,
		// Shell-launched wrappers have no Herdr ManagedAgentPhase. Admission names them only
		// after a fresh expected-kind stopped report; the native prompt API also checks foreground identity.
		interactiveReady:
			value.agent === "pi"
				? fresh && NATIVE_PI_SOURCE_PATTERN.test(value.state_labels?.idle ?? "")
				: value.interactive_ready === true || Boolean(value.name && value.agent && fresh),
		launchPending: value.launch_pending ?? false,
		stateChangeSequence: value.state_change_seq ?? 0,
		revision: value.revision,
		...(value.agent_status === "blocked" && value.state_labels?.blocked
			? { question: value.state_labels.blocked }
			: {}),
	};
}

export function parseHerdrAgentReply(reply: unknown): CollaborationAgent {
	return parseHerdrAgent(herdrRecord(reply).agent);
}

export function herdrTarget(value: string): string {
	if (!Value.Check(herdrHandle, value))
		throw new CollaborationBackendError(
			"invalid_target",
			"An explicit collaboration identity is required.",
			"not-submitted",
		);
	return value;
}
