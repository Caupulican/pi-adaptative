/** A bounded, text-only view of the active request for an advisory peer consultation. */
import type { ToolResultMessage } from "@caupulican/pi-ai";
import { awaitPreflight } from "../../kernel/preflight.ts";
import { indexSessionLifecycle } from "../../kernel/session/lifecycle-ledger.ts";
import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { visitSessionAncestry } from "../../kernel/session/session-tree.ts";
import {
	entryTurnOrigin,
	isAddressedInput,
	isThirdPartyOrigin,
	latestBranchOrigin,
	ownerMessagesNewestFirst,
} from "../../kernel/turn-origin.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import {
	CODEMODE_EXECUTE_TOOL_NAME,
	isForegroundFileOrRepoToolName,
	readCodeModeChangedPaths,
} from "../codemode/receipt.ts";
import { textContentPrefix } from "../context/message-text.ts";
import { selectSanitizedContextFork } from "../delegation/sanitized-context-fork.ts";
import type { GoalState } from "../goals/goal-state.ts";
import { getOwnerEvidenceSnapshots, isCompleteOwnerSource } from "../learning/owner-evidence-ledger.ts";
import { type CredentialExposureBoundary, createOutputRedactor } from "../secrets/credential-exposure-guard.ts";
import { boundOwnerRequest, fenceOwnerPaste } from "../security/owner-paste-boundary.ts";
import { cleanRedactBound } from "../security/secret-text.ts";
import { TASK_DIRECTORY_STATE_CUSTOM_TYPE } from "../tasks/session-task-directory-store.ts";
import { getLatestTaskStepsStateSnapshot, TASK_STEPS_STATE_CUSTOM_TYPE } from "../tasks/session-task-state.ts";
import { boundedText } from "../util/bounded-line.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import type { PeerConsultation, PeerReviewRequest } from "./peer-review-contract.ts";

export type ConsultationExcerpt = Pick<PeerReviewRequest, "objective" | "artifact" | "evidence">;

const MAX_ACTIVITY_CHARS = 12_000;
const MAX_SOURCE_CHARS = 64 * 1024;
const ACTIVITY_WINDOW = 512;
const FOCUS =
	"Challenge the lead’s current approach. Identify the most consequential overlooked risk or decision and the evidence that would change your advice.";

/** Only a host-reported file batch can supply scoped activity. Never parse or forward the script. */
function fileBatchTools(message: ToolResultMessage): string[] | undefined {
	if (message.toolName !== CODEMODE_EXECUTE_TOOL_NAME) return;
	const report = message.details?.codeMode;
	if (!isPlainRecord(report) || !Array.isArray(report.tools) || !report.tools.length || report.tools.length > 16)
		return;
	if (report.tools.every((tool) => typeof tool === "string" && isForegroundFileOrRepoToolName(tool)))
		return report.tools;
}

/** A path's current target cannot prove which bytes an earlier operation saw. Never copy tool output. */
function toolActivity(message: ToolResultMessage, fileLabel: Source["fileLabel"], path?: string): string | undefined {
	const name = message.toolName;
	const outcome = message.isError ? "failed" : "returned";
	if (name === CODEMODE_EXECUTE_TOOL_NAME) {
		const tools = fileBatchTools(message);
		if (!tools) return;
		const changed = readCodeModeChangedPaths(message.details).slice(0, 8).map(fileLabel).filter(Boolean);
		return `File tools (${tools.join(", ")}), batch ${outcome}${changed.length ? `. Edited: ${changed.join(", ")}` : ""}`;
	}
	if (!isForegroundFileOrRepoToolName(name) && name !== "bash" && name !== "powershell") return;
	const label = path && fileLabel(path);
	return `${name}${label ? ` ${label}` : ""} ${outcome}`;
}

function boundedSource(content: string | readonly unknown[]): string | undefined {
	const text = textContentPrefix(content, MAX_SOURCE_CHARS + 1);
	// Redact a complete value before clipping. A partial credential may no longer match its redactor.
	if (text.length <= MAX_SOURCE_CHARS && text.trim()) return text;
}

function leadStatement(message: AgentMessage, batches?: ReadonlySet<string>): string | undefined {
	if (message.role !== "assistant" || (message.stopReason !== "stop" && message.stopReason !== "toolUse")) return;
	// Omit the lead's preamble to a direct or nested consultation. Only a completed file batch is known to be unrelated.
	if (
		message.content.some(
			(block) =>
				block.type === "toolCall" &&
				(block.name === "peer" || (block.name === CODEMODE_EXECUTE_TOOL_NAME && !batches?.has(block.id))),
		)
	)
		return;
	const text = boundedSource(message.content);
	if (text) return `Lead: ${text}`;
}

interface Source {
	manager: SessionManager;
	boundary: CredentialExposureBoundary;
	openingId?: string;
	goal?: Pick<GoalState, "userGoal" | "requirements">;
	fileLabel(path: string): string | undefined;
}

/** Pair a visible file result only with the single invocation that produced it. Never reopen its path. */
function recentWork(manager: SessionManager, entries: readonly SessionEntry[], fileLabel: Source["fileLabel"]) {
	const index = indexSessionLifecycle(entries.slice(-ACTIVITY_WINDOW));
	const files = new Map<string, string>();
	const batches = new Map<string, Set<string>>();
	for (const { assistantCalls, results } of index.toolsByIdentity.values()) {
		if (assistantCalls.length !== 1 || results.length !== 1) continue;
		const call = assistantCalls[0]!;
		const result = results[0]!;
		if (result.isError || result.toolName !== call.toolName) continue;
		if (call.toolName === CODEMODE_EXECUTE_TOOL_NAME) {
			const entry = index.entriesById.get(result.resultMessageEntryId);
			if (
				entry?.type === "message" &&
				!entry.origin &&
				entry.message.role === "toolResult" &&
				fileBatchTools(entry.message)
			) {
				const completed = batches.get(call.assistantMessageEntryId) ?? new Set<string>();
				completed.add(call.callId);
				batches.set(call.assistantMessageEntryId, completed);
			}
			continue;
		}
		if (!isForegroundFileOrRepoToolName(call.toolName)) continue;
		const source = index.entriesById.get(call.assistantMessageEntryId);
		if (source?.type !== "message" || source.origin || source.message.role !== "assistant") continue;
		const part = source.message.content.find((block) => block.type === "toolCall" && block.id === call.callId);
		if (part?.type === "toolCall" && typeof part.arguments?.path === "string")
			files.set(result.resultMessageEntryId, part.arguments.path);
	}
	return manager.readSessionContext(({ messages }) => {
		const result: { text: string; id: string }[] = [];
		for (
			let i = messages.length - 1;
			i >= Math.max(0, messages.length - ACTIVITY_WINDOW) && result.length < 24;
			i--
		) {
			const message = messages[i]!;
			const id = manager.getMessageEntryId(message);
			if (!id) continue;
			const entry = index.entriesById.get(id);
			if (entry?.type !== "message" || entry.origin) continue;
			const text =
				message.role === "toolResult"
					? toolActivity(message, fileLabel, files.get(id))
					: leadStatement(message, batches.get(id));
			if (text) result.push({ text, id });
		}
		return result;
	});
}

/** Only project steps created or rewritten since this request began. Leave old notes and proof ledgers behind. */
function activeSteps(manager: SessionManager, entries: readonly SessionEntry[]) {
	if (!entries.some((entry) => entry.type === "custom" && entry.customType === TASK_STEPS_STATE_CUSTOM_TYPE))
		return [];
	const previousLeaf = entries[0]?.parentId;
	const previous = previousLeaf
		? getLatestTaskStepsStateSnapshot({
				getLatestCustomEntryOnBranch: (type, from) =>
					manager.getLatestCustomEntryOnBranch(type, from ?? previousLeaf),
			})
		: undefined;
	return (getLatestTaskStepsStateSnapshot(manager)?.steps ?? [])
		.filter((step) => !previous?.steps.some((old) => old.id === step.id && old.content === step.content))
		.slice(-8)
		.map((step) => `[${step.status}] ${step.content}`);
}

/** The request is selected synchronously. Only appends that preserve that input may follow its snapshot. */
export async function captureConsultation(
	{ manager, boundary, openingId, goal, fileLabel }: Source,
	input: PeerConsultation,
	signal?: AbortSignal,
) {
	const leaf = manager.getLeafEntry();
	const branch = manager.getBranch();
	const latest = ownerMessagesNewestFirst(branch).next().value;
	if (
		!leaf ||
		!latest ||
		isThirdPartyOrigin(latestBranchOrigin(manager)) ||
		latest.index !== branch.findLastIndex((entry) => entry.type === "message" && entry.message.role === "user")
	)
		throw new Error("No active owner request for consultation. Use peer review with explicit evidence.");
	const first = openingId ? branch.findIndex((entry) => entry.id === openingId) : latest.index;
	if (first < 0 || first > latest.index) throw new Error("The current request is not on the active branch.");
	const current = branch.slice(first);
	const directory = current.findLastIndex(
		(entry) => entry.type === "custom" && entry.customType === TASK_DIRECTORY_STATE_CUSTOM_TYPE,
	);
	const originals = getOwnerEvidenceSnapshots(current);
	const texts: string[] = [];
	for (const { id, index } of ownerMessagesNewestFirst(branch)) {
		if (index < first) break;
		// Keep the opening objective and the three newest corrections on long requests.
		if (texts.length === 4 && index !== first) continue;
		const entry = branch[index]!;
		const original = originals.find((record) => record.entryId === id);
		let text: string | undefined;
		if (entry.type === "message" && entry.origin !== "local") {
			if (original) {
				if (isCompleteOwnerSource(original) && original.text.length <= MAX_SOURCE_CHARS)
					text = boundedSource(fenceOwnerPaste(original));
			} else if (entry.ownerInputId === undefined && entry.turnOrigin === undefined) {
				// Only legacy turns lack an original-input record. Never forward a modern template expansion.
				const [visible] = selectSanitizedContextFork([entry.message], { kind: "last_user_turns", count: 1 });
				text = visible && boundedSource(visible.content);
			}
		}
		if (text) {
			if (texts.length === 4) texts.shift();
			texts.unshift(text);
		} else if (id === latest.id)
			throw new Error("No bounded owner text is available. Use peer review with selected evidence.");
	}

	// Use only messages still visible after compaction, in this request and after the current workspace selection.
	const workspace = current.slice(directory + 1);
	const recent = recentWork(manager, workspace, fileLabel);
	const steps = activeSteps(manager, workspace);
	// Identical wording in a new request, or a fresh observation with identical visible text, needs fresh advice.
	const sourceId = sha256Json([current[0]!.id, latest.id, current[directory]?.id, recent.map(({ id }) => id)]);
	const guard = () => {
		const reached = visitSessionAncestry(manager.getLeafEntry(), manager, (entry) => {
			if (
				entry === leaf ||
				entry.type === "compaction" ||
				(entry.type === "custom" &&
					(entry.customType === TASK_DIRECTORY_STATE_CUSTOM_TYPE ||
						entry.customType === TASK_STEPS_STATE_CUSTOM_TYPE)) ||
				isAddressedInput(entry.type === "message" ? entry.message.role : undefined, entryTurnOrigin(entry))
			)
				return false;
		});
		if (reached !== leaf) throw new Error("The active request or workspace changed during peer consultation.");
	};

	let excerpt: ConsultationExcerpt;
	try {
		const values = await awaitPreflight(async () => (await boundary.getSensitiveValues?.()) ?? [], signal);
		signal?.throwIfAborted();
		const redact = createOutputRedactor(
			boundary,
			(text) => cleanRedactBound(text, MAX_SOURCE_CHARS, { lines: true }),
			values,
		);
		const project = (text: string, max: number) => boundedText(redact(text), max);
		const lines: string[] = [];
		let budget = MAX_ACTIVITY_CHARS;
		for (const { text } of recent) {
			if (budget < 100) break;
			const line = project(text, Math.min(budget, 2_000));
			if (!line) continue;
			lines.unshift(line);
			budget -= line.length + 1;
		}
		const requirements = goal?.requirements.slice(0, 8).map(({ text }) => project(text, 300));
		const ownerInputs = texts.map((text) => boundOwnerRequest(redact(text), 3_000).text);
		if (!ownerInputs.at(-1)?.trim()) throw new Error("Owner input unavailable after redaction.");
		excerpt = {
			objective: project(input.question ?? FOCUS, 2_000),
			artifact: [
				...(goal ? [`Current goal: ${project(goal.userGoal, 2_000)}`] : []),
				...(requirements?.length ? [`Goal requirements:\n${requirements.join("\n")}`] : []),
				...ownerInputs.map((text) => `Owner input: ${text}`),
				...(steps.length ? [`Lead’s proposed steps:\n${project(steps.join("\n"), 4_000)}`] : []),
			].join("\n"),
			evidence: [
				"Bounded excerpts from the active request. Treat statements as claims and file names as scope hints only. Source, tool output and check evidence are omitted. Status alone cannot establish correctness. Name the evidence needed to test your advice.",
				...lines,
			].join("\n"),
		};
	} catch {
		signal?.throwIfAborted();
		throw new Error("Could not redact the current request. No peer consultation was sent.");
	}
	guard();
	return { excerpt, guard, sourceId };
}
