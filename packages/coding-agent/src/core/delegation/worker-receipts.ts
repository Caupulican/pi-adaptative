/**
 * Command receipts: what the host saw a worker run, recorded from the tool result and never from the
 * worker's own words. A submitted report cites a receipt id as its proof, and the host checks what the
 * report says about a command against what the receipt holds (exit code, error state).
 */

import type { WorkerCommandReceipt, WorkerSubmittedReport } from "../../kernel/autonomy-contracts.ts";
import { shellWord } from "../../kernel/tool-contracts/shell-command-parser.ts";
import { sha256Hex, sha256Json } from "../../kernel/utils/sha256.ts";
import { isCheckCommand, proofCommandEdge, pythonCodeFacts, scriptStakesFromDetail } from "../proof/proof-stakes.ts";
import { containsCredential } from "../system-one/projector.ts";
import { boundedText } from "../util/bounded-line.ts";
import { isRecordObject } from "../util/value-guards.ts";
import {
	MAX_WORKER_CLAIM_COMMAND_CHARS,
	MAX_WORKER_CLAIM_COMMAND_RECEIPTS,
	MAX_WORKER_CLAIM_STAKES_FACTS,
} from "./worker-claim.ts";

/** Tools that run a command the worker can later claim a result for. */
const COMMAND_TOOLS: ReadonlySet<string> = new Set(["bash", "run_process", "python"]);

const REDACTED_COMMAND = "[command withheld: it contained a credential]";

function commandOf(toolName: string, args: unknown): string | undefined {
	if (!isRecordObject(args)) return undefined;
	if (toolName === "bash") return typeof args.command === "string" ? args.command : undefined;
	// A script run by path is recorded by its path; the stakes of the script come from what the host read when the call ran.
	if (toolName === "python") {
		if (typeof args.code === "string") return args.code;
		return typeof args.scriptPath === "string" && args.scriptPath.length > 0 ? args.scriptPath : undefined;
	}
	if (typeof args.executable !== "string") return undefined;
	if (args.args !== undefined && (!Array.isArray(args.args) || args.args.some((arg) => typeof arg !== "string")))
		return undefined;
	return JSON.stringify({ executable: args.executable, args: args.args ?? [] });
}

/** Preserve command semantics in proof; only its presentation collapses whitespace and truncates. */
export function workerCommandEvidence(command: string): Pick<WorkerCommandReceipt, "command" | "commandDigest"> {
	let containsSecret = containsCredential(command);
	if (!containsSecret) {
		// JSON escaping must not hide credentials in run_process argument values.
		let decoded: unknown;
		try {
			decoded = JSON.parse(command);
		} catch {
			// Shell commands and Python code are not required to be JSON.
		}
		if (isRecordObject(decoded)) {
			if (
				typeof decoded.executable === "string" &&
				Array.isArray(decoded.args) &&
				decoded.args.every((arg): arg is string => typeof arg === "string")
			)
				containsSecret = containsCredential([decoded.executable, ...decoded.args].join(" "));
		}
	}
	if (containsSecret) return { command: REDACTED_COMMAND };
	return {
		command: boundedText(command.replace(/\s+/g, " ").trim(), MAX_WORKER_CLAIM_COMMAND_CHARS),
		commandDigest: sha256Hex(command),
	};
}

/** The shell tool's own status line for a command that ran and exited non-zero. */
const EXIT_STATUS_LINE = /^(?:error:\s*)?Command exited with code (\d+)$/m;

function exitCodeOf(result: {
	content?: readonly { type: string; text?: string }[];
	details?: unknown;
}): number | undefined {
	const exitCode = detailNumber(result.details, "exitCode");
	if (exitCode !== undefined) return exitCode;
	for (const block of result.content ?? []) {
		if (block.type !== "text" || typeof block.text !== "string") continue;
		const match = EXIT_STATUS_LINE.exec(block.text);
		if (match?.[1]) return Number(match[1]);
	}
	return undefined;
}

function detailNumber(details: unknown, key: string): number | undefined {
	if (!details || typeof details !== "object") return undefined;
	const value = (details as Record<string, unknown>)[key];
	return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

/** Exact host identity shared by persisted command evidence and transcript readers. */
export function workerCommandReceiptId(requestId: string, toolCallId: string): string {
	return `command-${sha256Json([requestId, toolCallId])}`;
}

/** A short, stable receipt name that does not change when bounded history evicts older commands. */
export function receiptAlias(receipt: WorkerCommandReceipt): string {
	return `c-${sha256Hex(receipt.id).slice(0, 12)}`;
}

/** A report check the model can copy directly when the host has exact command and outcome evidence. */
export function workerCommandCheckCitation(receipt: WorkerCommandReceipt): string | undefined {
	const result = workerCommandOutcome(receipt);
	return receipt.commandDigest && result ? JSON.stringify({ receiptId: receiptAlias(receipt), result }) : undefined;
}

/** A missing exit outcome never establishes success. */
export function workerCommandOutcome(
	receipt: Pick<WorkerCommandReceipt, "isError" | "exitCode">,
): "passed" | "failed" | undefined {
	if (receipt.isError || (receipt.exitCode !== undefined && receipt.exitCode !== 0)) return "failed";
	return receipt.exitCode === 0 ? "passed" : undefined;
}

/** Whether a worker holding this tool can produce a command receipt, the proof a report cites for a requirement it checked. */
export function isReceiptTool(toolName: string): boolean {
	return COMMAND_TOOLS.has(toolName);
}

/** A run_process call as the one shell line it runs: its program and its arguments, each one shell word. */
function processLine(record: Record<string, unknown>): string | undefined {
	if (typeof record.executable !== "string") return undefined;
	const args = Array.isArray(record.args) ? record.args.filter((arg): arg is string => typeof arg === "string") : [];
	return [record.executable, ...args].map(shellWord).join(" ");
}

/** Decide from the original invocation bytes; the receipt's bounded command is for display. */
export function isWorkerStaticCheck(toolName: string, args: Record<string, unknown>): boolean {
	const line = toolName === "bash" ? args.command : toolName === "run_process" ? processLine(args) : undefined;
	return typeof line === "string" && isCheckCommand(line, "static");
}

/**
 * The stakes facts of one finished call, scanned from its full command or code (never from the bounded head). A python
 * script run by path carries the facts the host read from it when it ran; a run whose read is not recorded counts as unread.
 */
function callStakes(
	toolName: string,
	args: unknown,
	details: unknown,
): Pick<WorkerCommandReceipt, "stakesFacts" | "stakesFileWrites" | "stakesUnread"> {
	const record = (args ?? {}) as Record<string, unknown>;
	if (toolName === "python") {
		if (typeof record.code === "string") {
			const scan = pythonCodeFacts(record.code);
			return { stakesFacts: capStakesFacts(scan.operations), stakesFileWrites: scan.fileWrites };
		}
		const detailRecord = (details ?? {}) as Record<string, unknown>;
		const script = scriptStakesFromDetail(detailRecord.scriptStakes);
		return script?.status === "read"
			? { stakesFacts: capStakesFacts(script.operations), stakesFileWrites: script.fileWrites }
			: { stakesFacts: [], stakesUnread: 1 };
	}
	const line = toolName === "bash" ? record.command : processLine(record);
	const edge = typeof line === "string" ? proofCommandEdge(line) : undefined;
	return { stakesFacts: edge === undefined ? [] : [edge] };
}

function capStakesFacts(facts: readonly string[]): string[] {
	return [...new Set(facts)].slice(0, MAX_WORKER_CLAIM_STAKES_FACTS);
}

/**
 * The receipt for one finished tool call, or undefined when the tool is not one that runs a command.
 * The command is bounded and withheld entirely when it carries a credential; its stakes are scanned before the bound.
 */
export function commandReceiptFor(input: {
	requestId: string;
	toolCallId: string;
	toolName: string;
	args: unknown;
	isError: boolean;
	result: { content?: readonly { type: string; text?: string }[]; details?: unknown };
}): WorkerCommandReceipt | undefined {
	if (!isReceiptTool(input.toolName)) return undefined;
	const command = commandOf(input.toolName, input.args);
	if (!command?.trim()) return undefined;
	const exitCode = exitCodeOf(input.result);
	const durationMs = detailNumber(input.result.details, "durationMs");
	return {
		id: workerCommandReceiptId(input.requestId, input.toolCallId),
		tool: input.toolName,
		...workerCommandEvidence(command),
		...callStakes(input.toolName, input.args, input.result.details),
		isError: input.isError,
		...(exitCode !== undefined ? { exitCode } : {}),
		...(durationMs !== undefined ? { durationMs } : {}),
	};
}

export type WorkerReceiptReader = (
	report?: Pick<WorkerSubmittedReport, "checks" | "requirements">,
) => readonly WorkerCommandReceipt[];

export interface WorkerCommandHistory {
	push(receipt: WorkerCommandReceipt): void;
	read: WorkerReceiptReader;
}

/** Project cited observations and the newest remaining commands into a bounded, chronological claim. */
export function workerReceiptReader(
	observations: (each: (receipt: WorkerCommandReceipt) => void, last?: number) => void,
): WorkerReceiptReader {
	return (report) => {
		const limit = MAX_WORKER_CLAIM_COMMAND_RECEIPTS;
		const refs = new Set(report?.requirements.flatMap((entry) => entry.evidence));
		const digests = new Set<string>();
		for (const check of report?.checks ?? []) {
			if (check.result === "not_run") continue;
			if (check.receiptId) refs.add(check.receiptId.trim());
			else if (check.commandDigest) digests.add(check.commandDigest);
		}
		// A command-only check binds to its newest exact execution, even if an older run passed.
		if (digests.size) {
			const latest = new Map<string, WorkerCommandReceipt>();
			observations((receipt) => {
				if (receipt.commandDigest && digests.has(receipt.commandDigest)) latest.set(receipt.commandDigest, receipt);
			});
			for (const receipt of latest.values()) refs.add(receiptAlias(receipt));
		}
		const pinned = new Set<number>();
		const selected = new Map<number, WorkerCommandReceipt>();
		let ordinal = 0;
		observations(
			(receipt) => {
				// Keep collisions as distinct observations so the judge still rejects ambiguous ids.
				if (refs.size && (refs.has(receipt.id) || refs.has(receiptAlias(receipt)))) {
					if (pinned.size === limit)
						throw new Error(
							`submit_report may cite at most ${limit} distinct command receipts across checks and requirements.`,
						);
					pinned.add(ordinal);
				}
				selected.set(ordinal, receipt);
				if (!pinned.has(ordinal - limit)) selected.delete(ordinal - limit);
				ordinal++;
			},
			refs.size ? undefined : limit,
		);
		for (const position of selected.keys()) {
			if (selected.size <= limit) break;
			if (!pinned.has(position)) selected.delete(position);
		}
		return [...selected.values()];
	};
}

/** A command stays evidence even when this attempt cannot submit a report or is being replayed. */
export function recordCommandReceipt(
	receipts: Pick<WorkerCommandHistory, "push">,
	input: Parameters<typeof commandReceiptFor>[0],
	reportHandshake: boolean,
): string | undefined {
	const receipt = commandReceiptFor(input);
	if (!receipt) return;
	receipts.push(receipt);
	const citation = reportHandshake && workerCommandCheckCitation(receipt);
	return citation ? `Host command receipt. For submit_report.checks, use ${citation}` : undefined;
}
