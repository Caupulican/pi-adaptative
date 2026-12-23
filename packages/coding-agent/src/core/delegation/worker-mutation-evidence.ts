/**
 * Records host-observed workspace evidence at physical execution boundaries. Completed writes and
 * operations with unknown effects have distinct representations throughout review and recovery.
 */

import { randomUUID } from "node:crypto";
import path from "node:path";
import type { WorkerClaim, WorkerHostFinding, WorkerRequest } from "../../kernel/autonomy-contracts.ts";
import { safeRealpathSync } from "../../kernel/path-scope.ts";
import { readOnlyShellPrograms } from "../../kernel/tool-contracts/read-only-shell-policy.ts";
import { toPosixPath } from "../../kernel/utils/paths.ts";
import { hostFindingBlockerLine, uncertainWorkerMutationFinding } from "../autonomy/host-findings.ts";
import {
	CODEMODE_EXECUTE_TOOL_NAME,
	codeModeMayHaveChanged,
	isReadOnlyCodeModeReport,
	readCodeModeChangedPaths,
} from "../codemode/receipt.ts";
import { STABLE_SHELL_TOOL_NAME } from "../execution/default-tool-surface.ts";
import { isLaneProcessTool } from "../execution/lane-tool-surface.ts";
import type { AttemptRuntimeState } from "../orchestration/task-runtime-state.ts";
import type { OrchestrationHome } from "../storage/agent-paths.ts";
import { boundedText } from "../util/bounded-line.ts";
import { isRecordObject } from "../util/value-guards.ts";
import { readWorkerActionMutationProgress } from "./worker-action-journal.ts";
import type { AppliedActionsReport } from "./worker-actions.ts";
import {
	collectBoundedWorkerClaimChangedFiles,
	MAX_WORKER_CLAIM_BLOCKER_CHARS,
	MAX_WORKER_CLAIM_BLOCKERS,
} from "./worker-claim.ts";
import type { WorkerConversation } from "./worker-conversation-store.ts";
import type { WorkerRunOutcome } from "./worker-runner.ts";
import { boundHostFindings } from "./worker-write-overlap.ts";

type MutationProgressStore = Pick<
	WorkerConversation,
	"getMutationProgress" | "recordChangedFile" | "recordNativeWriteProgress" | "recordUncertainMutation"
>;

export function normalizeMutationPath(cwd: string, rawPath: string): string {
	const absolutePath = path.resolve(cwd, rawPath);
	let canonicalPath = absolutePath;
	try {
		canonicalPath = safeRealpathSync(absolutePath);
	} catch {
		// A write may create the file after this observation.
	}
	return toPosixPath(path.relative(cwd, canonicalPath));
}

function writeTarget(cwd: string, toolName: string, args: unknown): string | undefined {
	if ((toolName !== "write" && toolName !== "edit") || !isRecordObject(args)) {
		return undefined;
	}
	const rawPath = args.path;
	if (typeof rawPath !== "string" || rawPath.length === 0) return undefined;
	return normalizeMutationPath(cwd, rawPath);
}

function isNonMutatingShellCall(args: unknown): boolean {
	if (!isRecordObject(args) || typeof args.command !== "string") return false;
	const trimmed = args.command.trim();
	return trimmed.length > 0 && readOnlyShellPrograms(trimmed, "posix") !== undefined;
}

/** A physically started operation can invalidate a report even if it failed or the carrier later failed. */
export function mayInvalidateWorkerReport(
	tool: string,
	args: unknown,
	details: unknown,
	shellReadOnly = false,
): boolean {
	if (tool === "edit" || tool === "write") return true;
	if (tool === CODEMODE_EXECUTE_TOOL_NAME) {
		if (!isRecordObject(details)) return true;
		const report = isRecordObject(details.codeMode) ? details.codeMode : details;
		if (codeModeMayHaveChanged(details) || details.readOnlyExecute === false || report.readOnly === false)
			return true;
		if (report.readOnly === true) return false;
		if (Array.isArray(report.tools)) return !isReadOnlyCodeModeReport(report.tools, report.settledMutations);
		// Only a compact failure receipt can attest to read-only execution without a nested report.
		return (
			details.codeMode !== undefined ||
			details.kind !== "codemode_execute" ||
			details.readOnlyExecute !== true ||
			details.settledMutations !== 0
		);
	}
	return (
		isLaneProcessTool(tool) && (tool !== STABLE_SHELL_TOOL_NAME || (!shellReadOnly && !isNonMutatingShellCall(args)))
	);
}

interface WorkerMutationEvidenceOptions {
	attemptId: string;
	cwd: string;
	shellReadOnly: boolean;
	store: MutationProgressStore;
	onOwnedWrite?(path: string): void;
	onPossibleMutation?(): void;
	onPersistenceFailure(message: string): void;
}

export interface NativeWriteCompletion {
	/** Present only when the exact attempted mutation path was durably recorded. */
	readonly recordedPath?: string;
}

export class WorkerMutationEvidence {
	readonly changedFiles: Set<string>;
	private readonly options: WorkerMutationEvidenceOptions;
	private readonly inFlight = new Map<string, { writeId: string; target: string } | "process" | "carrier">();
	private uncertain: boolean;
	private uncertaintyPersisted: boolean;

	constructor(options: WorkerMutationEvidenceOptions) {
		this.options = options;
		const progress = options.store.getMutationProgress(options.attemptId);
		this.changedFiles = new Set(progress.changedFiles);
		this.uncertain = this.uncertaintyPersisted = progress.uncertain;
	}

	start(toolCallId: string, toolName: string, args: unknown): void {
		const target = writeTarget(this.options.cwd, toolName, args);
		if (target !== undefined) {
			const writeId = randomUUID();
			// Record intent before file I/O so an abruptly interrupted process can still report it.
			this.options.store.recordNativeWriteProgress(this.options.attemptId, writeId);
			this.inFlight.set(toolCallId, { writeId, target });
			this.options.onPossibleMutation?.();
		} else if (toolName === CODEMODE_EXECUTE_TOOL_NAME) {
			this.inFlight.set(toolCallId, "carrier");
		} else if (mayInvalidateWorkerReport(toolName, args, undefined, this.options.shellReadOnly)) {
			// The observer runs immediately before physical execution and may refuse it.
			if (!this.uncertaintyPersisted) this.options.store.recordUncertainMutation(this.options.attemptId);
			this.uncertain = this.uncertaintyPersisted = true;
			this.inFlight.set(toolCallId, "process");
			this.options.onPossibleMutation?.();
		}
	}

	/** Describes a successful native write, including its path when durable evidence is available. */
	end(toolCallId: string, result: unknown): NativeWriteCompletion | undefined {
		const write = this.inFlight.get(toolCallId);
		if (!write) return undefined;
		this.inFlight.delete(toolCallId);
		if (write === "carrier") {
			const details = (result as { details?: unknown } | undefined)?.details;
			if (mayInvalidateWorkerReport(CODEMODE_EXECUTE_TOOL_NAME, undefined, details))
				this.options.onPossibleMutation?.();
			for (const rawPath of readCodeModeChangedPaths(details)) {
				const target = normalizeMutationPath(this.options.cwd, rawPath);
				if (this.changedFiles.has(target)) continue;
				this.recordChangedFile(target);
				this.options.onOwnedWrite?.(target);
			}
			return undefined;
		}
		// A new request may have captured a report after admission but before this operation finished.
		this.options.onPossibleMutation?.();
		if (write === "process") return undefined;
		if (!result || (result as { isError?: boolean }).isError === true) {
			this.noteUncertainty();
			return undefined;
		}
		this.changedFiles.add(write.target);
		let recordedPath: string | undefined;
		try {
			recordedPath = this.options.store.recordNativeWriteProgress(
				this.options.attemptId,
				write.writeId,
				write.target,
			);
		} catch (error) {
			this.uncertain = true;
			this.options.onPersistenceFailure(`Worker changed-file progress could not be persisted: ${String(error)}`);
		}
		this.options.onOwnedWrite?.(write.target);
		return { recordedPath };
	}

	restoreActions(options: Omit<Parameters<typeof readWorkerActionMutationProgress>[0], "cwd" | "attemptId">): void {
		try {
			const progress = readWorkerActionMutationProgress({
				...options,
				cwd: this.options.cwd,
				attemptId: this.options.attemptId,
			});
			for (const path of progress.changedFiles) this.changedFiles.add(path);
			if (progress.uncertain) this.noteUncertainty();
		} catch (error) {
			this.noteUncertainty();
			this.options.onPersistenceFailure(`Worker action progress could not be read: ${String(error)}`);
		}
	}

	recordActions(report: AppliedActionsReport): void {
		for (const filePath of report.changedFiles) this.recordChangedFile(filePath);
		if (report.inspectionRequired.length > 0) this.noteUncertainty();
	}

	seal(): void {
		if (this.inFlight.size > 0) {
			this.inFlight.clear();
			this.uncertain = true;
			this.options.onPossibleMutation?.();
		}
		this.persistUncertainty();
	}

	finding(): WorkerHostFinding | undefined {
		return this.uncertain ? uncertainWorkerMutationFinding() : undefined;
	}

	private recordChangedFile(filePath: string): void {
		this.changedFiles.add(filePath);
		try {
			this.options.store.recordChangedFile(this.options.attemptId, filePath);
		} catch (error) {
			this.options.onPersistenceFailure(`Worker changed-file progress could not be persisted: ${String(error)}`);
		}
	}

	private noteUncertainty(): void {
		this.uncertain = true;
		this.persistUncertainty();
	}

	private persistUncertainty(): void {
		if (!this.uncertain || this.uncertaintyPersisted) return;
		try {
			this.options.store.recordUncertainMutation(this.options.attemptId);
			this.uncertaintyPersisted = true;
		} catch (error) {
			this.options.onPersistenceFailure(`Worker mutation uncertainty could not be persisted: ${String(error)}`);
		}
	}
}

/** Apply host observations after report review. Preserve any earlier refusal as the primary reason. */
export function applyWorkerHostFindings(
	outcome: WorkerRunOutcome,
	findings: readonly WorkerHostFinding[],
): WorkerRunOutcome {
	if (findings.length === 0) return outcome;
	const bounded = boundHostFindings(findings);
	return {
		...outcome,
		accepted: false,
		...(outcome.accepted
			? {
					reasonCode: "worker_host_findings",
					acceptance: {
						outcome: "ask-user" as const,
						gate: "worker_host_findings",
						reasonCode: "worker_host_findings",
						message: boundedText(findings.map(hostFindingBlockerLine).join("; "), MAX_WORKER_CLAIM_BLOCKER_CHARS),
					},
				}
			: {}),
		claim: {
			...outcome.claim,
			parentReviewRequired: true,
			hostFindings: bounded,
			blockers: [...bounded.map(hostFindingBlockerLine), ...(outcome.claim.blockers ?? [])].slice(
				0,
				MAX_WORKER_CLAIM_BLOCKERS,
			),
		},
	};
}

/** Interrupted claims share the same review fields regardless of how the execution stopped. */
export function interruptedWorkerMutationFields(
	changedFiles: Iterable<string>,
	findings: readonly WorkerHostFinding[],
): Pick<WorkerClaim, "changedFiles" | "hostFindings" | "blockers" | "parentReviewRequired"> {
	const { values: paths, overflowed } = collectBoundedWorkerClaimChangedFiles([...changedFiles]);
	const uncertainty = uncertainWorkerMutationFinding();
	const isUncertainty = (finding: WorkerHostFinding): boolean =>
		finding.code === uncertainty.code && finding.text === uncertainty.text;
	// Keep the host's unknown mutation fact ahead of overlap details, with one copy even after replay.
	const hostFindings = boundHostFindings(
		overflowed || findings.some(isUncertainty)
			? [uncertainty, ...findings.filter((finding) => !isUncertainty(finding))]
			: findings,
	);
	return {
		changedFiles: paths,
		...(hostFindings.length > 0 ? { hostFindings, blockers: hostFindings.map(hostFindingBlockerLine) } : {}),
		...(paths.length > 0 || hostFindings.length > 0 ? { parentReviewRequired: true } : {}),
	};
}

/** Unleased cancellation recovers its exact attempt's progress without creating a fenced worker result. */
export function retainCancelledWorkerMutationClaim(options: {
	attempt: AttemptRuntimeState;
	hasClaim(): boolean;
	openConversation(): WorkerConversation | undefined;
	journal?: { orchestrationHome: OrchestrationHome; parentSessionId: string };
	saveClaim(claim: WorkerClaim, request?: WorkerRequest, options?: { cwd?: string; attemptId?: string }): void;
	warn(message: string): void;
}): boolean {
	const { attempt } = options;
	if (
		attempt.status !== "cancelled" ||
		attempt.result ||
		!attempt.agentId ||
		!attempt.executionStartedAt ||
		attempt.dispatch.executionKind === "managed-process" ||
		options.hasClaim()
	)
		return true;
	let conversation: WorkerConversation | undefined;
	try {
		conversation = options.openConversation();
	} catch (error) {
		options.warn(`Worker conversation for canceled attempt ${attempt.attemptId} is unavailable: ${String(error)}`);
	}
	try {
		const progress = conversation?.getMutationProgress(attempt.attemptId);
		const authority = attempt.dispatch.executionContract?.worker.authority;
		const allowedTools = attempt.grant?.allowedTools ?? authority?.toolNames ?? [];
		const unavailable =
			!progress?.matched &&
			allowedTools.some((tool) => tool === "write" || tool === "edit" || isLaneProcessTool(tool));
		const cwd = authority?.cwd ?? conversation?.getResumeContext().cwd;
		let actions: ReturnType<typeof readWorkerActionMutationProgress> | undefined;
		let journalUnavailable = false;
		if (
			options.journal &&
			cwd &&
			(attempt.grant?.capabilities ?? authority?.capabilities)?.includes("filesystem.write")
		) {
			try {
				actions = readWorkerActionMutationProgress({
					...options.journal,
					cwd,
					taskId: attempt.taskId,
					attemptId: attempt.attemptId,
				});
			} catch (error) {
				journalUnavailable = true;
				options.warn(
					`Worker action evidence for canceled attempt ${attempt.attemptId} is unavailable: ${String(error)}`,
				);
			}
		}
		const changedFiles = [...(progress?.changedFiles ?? []), ...(actions?.changedFiles ?? [])];
		const uncertain = progress?.uncertain || actions?.uncertain || unavailable || journalUnavailable;
		if (!uncertain && changedFiles.length === 0) return true;
		const findings = uncertain ? [uncertainWorkerMutationFinding()] : [];
		options.saveClaim(
			{
				requestId: attempt.taskId,
				terminalAttemptId: attempt.attemptId,
				status: "cancelled",
				summary: "Canceled by the parent before the worker reported.",
				...interruptedWorkerMutationFields(changedFiles, findings),
				createdAt: attempt.updatedAt,
			},
			undefined,
			{ cwd, attemptId: attempt.attemptId },
		);
		return true;
	} catch (error) {
		options.warn(`Could not retain canceled worker mutation evidence for ${attempt.attemptId}: ${String(error)}`);
		return false;
	}
}
