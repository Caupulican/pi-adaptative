import type { ToolCall, ToolResultMessage } from "@caupulican/pi-ai";
import type { SessionManager } from "../../kernel/node.ts";
import { awaitPreflight } from "../../kernel/preflight.ts";
import { ownerMessagesNewestFirst } from "../../kernel/turn-origin.ts";
import { isPassingTestVerification, retainedVerificationDetails } from "../../kernel/verification-obligations.ts";
import type { CodeModeTraceEntry } from "../codemode/receipt.ts";
import { textContentPrefix } from "../context/message-text.ts";
import type { BackgroundToolTaskRecord } from "../execution/background-tool-task-controller.ts";
import { findBackgroundToolTask } from "../execution/background-tool-task-views.ts";
import type {
	GoalEvidenceResolverDeps,
	GoalToolEvidenceResolution,
	GoalUserEvidenceResolution,
} from "../execution/runtime-ports.ts";
import { redactKnownSecrets, redactTokenShapes } from "../security/secret-text.ts";
import { isPlainRecord } from "../util/value-guards.ts";

import { commandWithoutLabel, matchesCommand, matchesTraceCommand, producingCommand } from "./command-evidence.ts";
import { resolveNativeGoalFileEvidence } from "./file-evidence.ts";
import { requirementKey } from "./goal-acceptance.ts";
import type { GoalEvidenceKind, GoalEvidenceOutcome, GoalEvidenceRef, GoalState, Requirement } from "./goal-state.ts";
import { isExplicitRequirementCheckContract } from "./requirement-checks.ts";
import { resolvedGoalEvidenceObservation } from "./requirement-coverage.ts";

export { producingCommand, pythonCallLanguage } from "./command-evidence.ts";

type EvidenceTask = Pick<
	BackgroundToolTaskRecord,
	"taskId" | "toolCallId" | "goalId" | "status" | "piVerification" | "output"
>;

/** Live evidence reader shared by goal tools and the completion reviewer's canonical projection. */
export function createSessionGoalEvidenceReader(ports: {
	manager(): SessionManager;
	tasks(): readonly BackgroundToolTaskRecord[];
	isBuiltin(toolName: string): boolean;
}) {
	const resolve = (uri: string, kind: "tool" | "test", observe = false) =>
		resolveSessionToolEvidence(ports.manager(), ports.tasks(), uri, kind, ports.isBuiltin, observe);
	return {
		resolve,
		observe: (evidence: GoalEvidenceRef) => resolvedGoalEvidenceObservation(evidence, resolve),
	};
}

/** Deterministic coverage is available when the owner stated exactly the command and outcome being measured. */
export function ownerSpecifiedRequirementCheck(
	sessionManager: Pick<SessionManager, "getBranch" | "getSessionId">,
	goal: GoalState | undefined,
	requirement: Requirement,
): boolean {
	if (!goal || !isExplicitRequirementCheckContract(requirement)) return false;
	const current = goal.requirements.find((item) => item.id === requirement.id);
	if (!current || requirementKey(current) !== requirementKey(requirement)) return false;
	const prefix = `${sessionManager.getSessionId()}/`;
	const initial = goal.ownerSourceId?.startsWith(prefix) ? goal.ownerSourceId.slice(prefix.length) : undefined;
	return [initial, goal.amendmentOwnerEntryId].some(
		(entryId) =>
			entryId !== undefined &&
			resolveSessionUserEvidence(sessionManager, requirement.text, `user-message:${entryId}`).verified,
	);
}

function boundedRedacted(text: string, limit: number): string {
	const safe = redactTokenShapes(redactKnownSecrets(text));
	return safe.length > limit ? `${safe.slice(0, limit)} [truncated]` : safe;
}

function toolObservation(call: ToolCall, output: string | undefined, nested?: CodeModeTraceEntry): string {
	const id = nested ? `${call.id}#${nested.n}` : call.id;
	const operation = nested
		? (nested.command ?? nested.tool)
		: (producingCommand(call) ?? JSON.stringify(call.arguments ?? {}));
	return [
		`Tool ${nested?.tool ?? call.name}, receipt ${id}, completed successfully.`,
		`Operation: ${boundedRedacted(operation, 1024)}`,
		`Observed output: ${output ? boundedRedacted(output, 4096) : "(no text retained)"}`,
	].join("\n");
}

/** Verify provenance of a complete quoted user statement against the active branch (excludes custom messages). */
export function resolveSessionUserEvidence(
	sessionManager: Pick<SessionManager, "getBranch">,
	summary: string,
	uri?: string,
): GoalUserEvidenceResolution {
	const quote = summary.trim();
	const locator = uri?.trim();
	const entryId = locator?.replace(/^user-message:/, "");
	if (locator && !entryId) return { verified: false, reason: "the user-message locator is missing its entry id" };
	if (!quote) return { verified: false, reason: "quote the complete user statement" };
	for (const turn of ownerMessagesNewestFirst(sessionManager.getBranch(), entryId)) {
		if (textContentPrefix(turn.content).trim() === quote) return { verified: true, messageEntryId: turn.id };
	}
	return { verified: false, reason: "no user message on the active branch matches the complete quoted statement" };
}

const MAX_COMMAND_EXCERPT_CHARS = 60;
const MAX_SUGGESTED_CALLS = 3;
const NESTED_CALL_ID_RE = /^(.+)#([1-9]\d*)$/u;

function findTerminalToolResult(
	branch: ReturnType<SessionManager["getBranch"]>,
	callIndex: number,
	callId: string,
): ToolResultMessage | undefined {
	for (let index = branch.length - 1; index > callIndex; index--) {
		const entry = branch[index];
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === callId) {
			return entry.message;
		}
	}
	return undefined;
}

function codeModeTraceOf(
	result: ToolResultMessage | undefined,
	isBuiltinTool: (toolName: string) => boolean,
): readonly CodeModeTraceEntry[] | undefined {
	if (!result || !isBuiltinTool("execute") || result.toolName !== "execute") return undefined;
	if (!isPlainRecord(result.details) || result.details.kind !== "codemode_execute") return undefined;
	const codeMode = result.details.codeMode;
	if (!isPlainRecord(codeMode) || !Array.isArray(codeMode.trace)) return undefined;
	return codeMode.trace as readonly CodeModeTraceEntry[];
}

function* callsNewestFirst(branch: ReturnType<SessionManager["getBranch"]>) {
	for (let index = branch.length - 1; index >= 0; index--) {
		const row = branch[index];
		if (row.type !== "message" || row.message.role !== "assistant") continue;
		const content = row.message.content;
		for (let i = content.length - 1; i >= 0; i--) {
			const call = content[i];
			if (call?.type === "toolCall") yield { call, index };
		}
	}
}

const traceExcerpt = (command: string) =>
	command.length > MAX_COMMAND_EXCERPT_CHARS ? `${command.slice(0, MAX_COMMAND_EXCERPT_CHARS)}…` : command;

/** Error message naming the newest bash/python calls (including execute trace entries) when a citation misses. */
function unmatchedCommandReason(
	branch: ReturnType<SessionManager["getBranch"]>,
	isBuiltinTool: (toolName: string) => boolean,
): string {
	const suggestions: string[] = [];
	for (const { call, index } of callsNewestFirst(branch)) {
		if (call.name === "execute") {
			const trace = codeModeTraceOf(findTerminalToolResult(branch, index, call.id), isBuiltinTool) ?? [];
			for (let i = trace.length - 1; i >= 0 && suggestions.length < MAX_SUGGESTED_CALLS; i--) {
				const item = trace[i];
				if (typeof item?.command === "string")
					suggestions.push(`${call.id}#${item.n} (${traceExcerpt(item.command)})`);
			}
		} else {
			const command = producingCommand(call);
			if (command !== undefined) suggestions.push(`${call.id} (${traceExcerpt(command)})`);
		}
		if (suggestions.length === MAX_SUGGESTED_CALLS) break;
	}
	const base = "no producing call matches this id or exact command on the active branch";
	return suggestions.length === 0
		? `${base}; no bash or python call is recorded on it`
		: `${base}; cite one of the most recent calls: ${suggestions.join(", ")}`;
}

/** Resolve a tool/test evidence locator on the active branch; receipts require a builtin producing tool. */
export function resolveSessionToolEvidence(
	sessionManager: Pick<SessionManager, "getBranch">,
	backgroundTasks: readonly EvidenceTask[],
	uri: string,
	kind: "tool" | "test",
	isBuiltinTool: (toolName: string) => boolean,
	observe = false,
): GoalToolEvidenceResolution {
	const fail = (reason: string): GoalToolEvidenceResolution => ({ verified: false, reason });
	const locator = uri.trim();
	if (!locator) return fail("cite a producing toolCallId or its exact command");
	const task = findBackgroundToolTask(backgroundTasks, locator);
	const callId = task?.toolCallId ?? locator;
	const labeledCommand = commandWithoutLabel(uri);
	const branch = sessionManager.getBranch();
	let call: ToolCall | undefined;
	let callIndex = -1;
	let nested: CodeModeTraceEntry | undefined;
	// An exact call id takes precedence over a nested id, then the literal command and finally a labeled command.
	const nestedId = NESTED_CALL_ID_RE.exec(callId);
	search: for (const selection of ["id", "nested-id", "command", "labeled-command"] as const) {
		if (task && selection !== "id") break;
		if (selection === "nested-id" && !nestedId) continue;
		const labeled = selection === "labeled-command";
		if (labeled && labeledCommand === uri) continue;
		const target = labeled ? labeledCommand : uri;
		for (const { call: part, index } of callsNewestFirst(branch)) {
			if (selection === "nested-id" && part.name !== "execute") continue;
			if (selection === "id") {
				if (part.id !== callId) continue;
			} else if (part.name === "execute") {
				const byId = selection === "nested-id" && nestedId;
				if (byId && part.id !== byId[1]) continue;
				const result = findTerminalToolResult(branch, index, part.id);
				if (!result) {
					if (byId) return fail("the producing execute call has no terminal result on the active branch");
					continue;
				}
				if (byId && result.toolName !== part.name) return fail("the result does not match the called tool");
				const backgroundResult = result.details && typeof result.details === "object" && "taskId" in result.details;
				const trace = codeModeTraceOf(result, isBuiltinTool);
				nested = byId
					? trace?.find((item) => item.n === Number(byId[2]))
					: trace?.findLast((item) => matchesTraceCommand(item, target, labeled));
				if (backgroundResult && (byId || nested))
					return fail("the background task's authoritative outcome is unavailable");
				if (!nested) {
					if (byId) return fail(`no nested call #${byId[2]} was recorded on ${part.id}`);
					continue;
				}
			} else if (
				(labeled && part.name === "python") ||
				!matchesCommand(producingCommand(part), target, part.name === "python")
			)
				continue;
			call = part;
			callIndex = index;
			break search;
		}
	}
	if (!call) return fail(unmatchedCommandReason(branch, isBuiltinTool));
	if (nested) {
		const entry = nested;
		const builtinEntry = isBuiltinTool(entry.tool);
		if (
			kind === "test" &&
			(entry.outcome !== "ok" ||
				!builtinEntry ||
				!isPassingTestVerification(entry.piVerification) ||
				entry.piVerification.originTaskId !== undefined)
		)
			return fail("the producing nested call has no trusted passing verification receipt");
		return {
			verified: true,
			toolCallId: `${call.id}#${entry.n}`,
			outcome: entry.outcome === "ok" ? "succeeded" : "failed",
			...(observe && builtinEntry && entry.outcome === "ok"
				? { observation: toolObservation(call, entry.outputExcerpt, entry) }
				: {}),
		};
	}
	// Only the host's builtin definition of the producing tool may prove a verification (see the function's note).
	const builtinProducer = isBuiltinTool(call.name);
	const background = task ?? findBackgroundToolTask(backgroundTasks, call.id);
	if (background) {
		if (background.status === "running") return fail(`the producing background task is ${background.status}`);
		const verification = builtinProducer ? retainedVerificationDetails(background)?.piVerification : undefined;
		if (
			kind === "test" &&
			(background.status !== "completed" ||
				!isPassingTestVerification(verification) ||
				verification.originTaskId !== background.taskId)
		)
			return fail("the background task has no trusted passing verification receipt");
		return {
			verified: true,
			toolCallId: call.id,
			outcome: background.status === "completed" ? "succeeded" : background.status,
			...(observe && builtinProducer && background.status === "completed"
				? { observation: toolObservation(call, background.output) }
				: {}),
		};
	}
	const result = findTerminalToolResult(branch, callIndex, call.id);
	if (!result) return fail("the producing call has no terminal result on the active branch");
	if (result.toolName !== call.name) return fail("the result does not match the called tool");
	// Background placeholders and status observations are not completed foreground operations.
	if (result.details && typeof result.details === "object" && "taskId" in result.details)
		return fail("the background task's authoritative outcome is unavailable");
	const verification = builtinProducer ? retainedVerificationDetails(result.details)?.piVerification : undefined;
	if (kind === "test") {
		const directPass =
			!result.isError && isPassingTestVerification(verification) && verification.originTaskId === undefined;
		if (!directPass) {
			const trace = !result.isError ? codeModeTraceOf(result, isBuiltinTool) : undefined;
			const passes = (trace ?? []).filter(
				(i) =>
					isBuiltinTool(i.tool) &&
					i.outcome === "ok" &&
					isPassingTestVerification(i.piVerification) &&
					i.piVerification.originTaskId === undefined,
			);
			const hasFail = trace?.some(
				(i) =>
					(i.piVerification !== undefined &&
						(!isPassingTestVerification(i.piVerification) || i.outcome !== "ok")) ||
					(i.outcome !== "ok" &&
						passes.some((p) => typeof p.command === "string" && matchesTraceCommand(i, p.command))),
			);
			if (passes.length === 0 || hasFail)
				return fail("the producing call has no trusted passing verification receipt");
		}
	}
	return {
		verified: true,
		toolCallId: call.id,
		outcome: result.isError ? "failed" : "succeeded",
		...(observe && builtinProducer && !result.isError
			? { observation: toolObservation(call, textContentPrefix(result.content)) }
			: {}),
	};
}

/** Validate an evidence ref's `uri` against session records or the filesystem; undefined if uncheckable. */
export async function resolveEvidenceVerified(
	kind: GoalEvidenceKind,
	uri: string | undefined,
	summary: string,
	deps: GoalEvidenceResolverDeps,
	signal?: AbortSignal,
): Promise<{ verified: boolean | undefined; uri?: string; reason?: string; outcome?: GoalEvidenceOutcome }> {
	if (kind === "file" && uri)
		return awaitPreflight(
			() =>
				deps.resolveFileEvidence
					? deps.resolveFileEvidence(uri, signal)
					: resolveNativeGoalFileEvidence(uri, deps.cwd?.() ?? process.cwd(), signal),
			signal,
		);
	if (kind === "user") {
		const r = deps.resolveUserEvidence?.(summary, uri);
		if (!r) return { verified: false, reason: "user-statement verification is unavailable" };
		return r.verified
			? { verified: true, uri: `user-message:${r.messageEntryId}` }
			: { verified: false, reason: r.reason };
	}
	const trimmedUri = uri?.trim();
	if (!trimmedUri) return { verified: undefined };
	if (kind === "tool" || kind === "test") {
		const r = deps.resolveToolEvidence?.(uri!, kind);
		if (!r) return { verified: false, reason: "session evidence verification is unavailable" };
		return r.verified
			? { verified: true, uri: r.toolCallId, outcome: r.outcome }
			: { verified: false, reason: r.reason };
	}
	if (kind === "worker") {
		if (!deps.getLaneRecords || !deps.getWorkerClaimSnapshots) return { verified: false };
		const laneId = trimmedUri;
		const record = deps.getLaneRecords().find((candidate) => candidate.laneId === laneId);
		if (!record) return { verified: false };
		const claim = deps.getWorkerClaimSnapshots().find((candidate) => candidate.requestId === laneId);
		if (!claim) return { verified: false };
		// Unreviewed mutations (parentReviewRequired && !parentReviewedAt) cannot verify true.
		if (claim.parentReviewRequired === true && claim.parentReviewedAt === undefined) return { verified: false };
		// Host verdict can refuse a worker's completion claim; absent/`accepted`/`unverified` pass through.
		const verdict = claim.hostVerdict?.verdict;
		if (verdict === "needs_more" || verdict === "rejected" || verdict === "blocked") return { verified: false };
		return { verified: claim.status === "completed" };
	}
	return { verified: undefined };
}
