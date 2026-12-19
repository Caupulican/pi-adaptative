import { harnessLog } from "../../kernel/harness-log.ts";
import type { AgentTool } from "../../kernel/index.ts";
import { awaitPreflight } from "../../kernel/preflight.ts";
import { createExecutionContext, type ExecutionContext } from "../../kernel/utils/paths.ts";
import type { WorkerExecutionContract, WorkerProfileExecutionContract } from "../orchestration/contracts.ts";
import { parseWorkerExecutionContract } from "../orchestration/worker-execution-contract.ts";
import { createNativeTaskDirectoryBackend } from "../tasks/native-task-directory-backend.ts";
import { createTaskDirectoryValidator } from "../tasks/task-directory-validation.ts";

const WORKER_DIRECTORY_PREFLIGHT_TIMEOUT_MS = 10_000;

export function workerPreflightSignal(owner?: AbortSignal, caller?: AbortSignal): AbortSignal {
	const deadline = AbortSignal.timeout(WORKER_DIRECTORY_PREFLIGHT_TIMEOUT_MS);
	if (!owner) return caller ? AbortSignal.any([deadline, caller]) : deadline;
	return AbortSignal.any(caller ? [owner, deadline, caller] : [owner, deadline]);
}

/** Fixed nonce used only to ask the directory backend for a comparable workspace identity. */
const WORKER_SPECIALIST_NAMESPACE_NONCE = "pi-worker-specialist-namespace-v1";

/** Captures native worker directory identity before durable dispatch and checks the saved identity on execution. */
export class WorkerDirectoryAdmission {
	private readonly backend = createNativeTaskDirectoryBackend();
	private readonly validate = createTaskDirectoryValidator(this.backend, this.backend.validateAttachment);

	/** Fixed task binding: validate before each call, while the core owns invocation receipt identity. */
	bindTool(tool: AgentTool, input: ExecutionContext): AgentTool {
		const executionContext = createExecutionContext(input);
		return {
			...tool,
			execute: tool.execute.bind(tool),
			bindInvocation: async (id, args, signal) => {
				await this.validateContext(executionContext, workerPreflightSignal(signal));
				signal?.throwIfAborted();
				// A host-supplied backend still owns its executor, context, and lease. Do not replace
				// them with the native directory metadata or acquire the backend lease twice.
				if (tool.bindInvocation) return tool.bindInvocation(id, args, signal);
				return {
					executionContext,
					execute: tool.execute.bind(tool),
					failureRecovery: tool.failureRecovery,
					pathAuthority: this.backend,
					release() {},
				};
			},
		};
	}

	async capture(
		contract: WorkerExecutionContract,
		sessionId: string,
		signal: AbortSignal,
	): Promise<WorkerExecutionContract> {
		const captureProfile = async (
			profile: WorkerProfileExecutionContract,
		): Promise<WorkerProfileExecutionContract> => {
			if (profile.executionContext) {
				await this.validateContext(profile.executionContext, signal);
				return profile;
			}
			const cwd = profile.authority.cwd;
			if (!cwd) {
				harnessLog.warn("workers", "a worker's directory is unknown; dispatch refused", {
					profileId: profile.profile.profileId,
				});
				throw new Error("Worker directory is unknown; explicitly select a directory before dispatch");
			}
			return { ...profile, executionContext: await this.contextForDirectory(cwd, sessionId, signal) };
		};
		const worker = await captureProfile(contract.worker);
		const verifier = contract.verifier ? await captureProfile(contract.verifier) : undefined;
		return parseWorkerExecutionContract({ ...contract, worker, ...(verifier ? { verifier } : {}) });
	}

	/**
	 * A validated execution context for `cwd`, the same identity `capture` records for a worker's directory. Used to
	 * move a fresh worker into its own worktree lane before admission, so the contract pins the lane.
	 */
	async contextForDirectory(cwd: string, sessionId: string, signal: AbortSignal): Promise<ExecutionContext> {
		const attachmentId = await this.backend.createAttachmentId(cwd, undefined, signal);
		const executionContext = createExecutionContext({
			attachment: {
				workspaceId: "worker",
				attachmentId,
				root: cwd,
				flavor: this.backend.flavor,
				caseSensitive: this.backend.flavor !== "win32",
			},
			cwd,
			sessionId,
			generation: 0,
		});
		await this.validateContext(executionContext, signal);
		return executionContext;
	}

	/**
	 * Stable namespace key for one physical workspace, as the existing directory backend spells it.
	 * An attachment id is opaque and its default nonce is per-attachment, so specialization comparison
	 * asks the backend for a COMPLETE id under one fixed nonce instead of interpreting a captured one.
	 */
	async namespaceKey(root: string, signal?: AbortSignal): Promise<string> {
		const deadline = new AbortController();
		const timer = setTimeout(
			() => deadline.abort(new Error("Worker workspace identity timed out")),
			WORKER_DIRECTORY_PREFLIGHT_TIMEOUT_MS,
		);
		const bounded = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
		try {
			return await awaitPreflight(
				() => this.backend.createAttachmentId(root, WORKER_SPECIALIST_NAMESPACE_NONCE, bounded),
				bounded,
			);
		} finally {
			clearTimeout(timer);
		}
	}

	async validateContext(context: ExecutionContext, signal: AbortSignal): Promise<void> {
		await awaitPreflight(() => this.validate(context, signal), signal);
	}

	async validateWorker(
		contract: WorkerExecutionContract | undefined,
		signal: AbortSignal,
		legacyCwd?: string,
	): Promise<void> {
		const context = contract?.worker.executionContext;
		if (!context) {
			// Historical contracts cannot prove a physical identity they never recorded. Preserve
			// their existing path-based recovery, but only when the controller supplies the cwd
			// resolved by current authority admission. A malformed/new binding never enters here.
			if (!contract || !legacyCwd)
				throw new Error(
					"Worker directory identity is unavailable; explicitly dispatch a fresh worker in the selected directory",
				);
			if (contract.worker.authority.cwd && contract.worker.authority.cwd !== legacyCwd)
				throw new Error("Legacy worker directory differs from its admitted cwd");
			await awaitPreflight(() => this.backend.resolveDirectory(legacyCwd, signal), signal);
			signal.throwIfAborted();
			return;
		}
		await this.validateContext(context, signal);
	}
}
