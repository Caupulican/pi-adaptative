import { randomUUID } from "node:crypto";
import { sameElements } from "@caupulican/pi-ai/value-guards";
import { Value } from "typebox/value";
import type { SessionManager } from "../../kernel/node.ts";
import type { ToolkitScript } from "../toolkit/script-registry.ts";
import {
	executeToolkitScript,
	prepareToolkitScript,
	type ScriptExecution,
	type ScriptExecutor,
	type ToolkitScriptAuthorizer,
} from "../toolkit/script-runner.ts";
import {
	boundedUtf8Excerpt,
	cloneTaskAutomationContract,
	evaluateOutputContract,
	MAX_AUTOMATION_DESCRIPTION_LENGTH,
	MAX_AUTOMATION_NAME_LENGTH,
	MAX_AUTOMATION_PATH_LENGTH,
	MAX_TASK_AUTOMATIONS,
	TaskAutomationBindingError,
	TaskAutomationBindingSchema,
	type TaskAutomationContextPort,
	type TaskAutomationDefinition,
	type TaskAutomationEvidence,
	type TaskAutomationExecutionResult,
	type TaskAutomationHashPort,
	type TaskAutomationNegativeControlResult,
	type TaskAutomationOperationContract,
	type TaskAutomationState,
	type TaskAutomationStepBinding,
	type TaskAutomationStoragePort,
	type TaskStepLike,
	taskAutomationToToolkitScript,
	validateTaskAutomationContract,
} from "./contracts.ts";
import {
	appendTaskAutomationStateSnapshot,
	cloneTaskAutomationDefinition,
	cloneTaskAutomationState,
	decodeTaskAutomationStateSnapshotPayload,
	isTaskAutomationState,
	recoverAutomationInFlight,
	TASK_AUTOMATION_STATE_CUSTOM_TYPE,
} from "./session-task-automation.ts";
import { defaultTaskAutomationHashPort } from "./task-automation-hash.ts";

export interface AuthorTaskAutomationInput {
	readonly name: string;
	readonly description: string;
	readonly runner: "bash" | "powershell" | "uv";
	readonly path: string;
	readonly contract: TaskAutomationOperationContract;
	readonly binding?: TaskAutomationStepBinding;
	readonly danger?: boolean;
}

/** The host policy refused a script before it ran; `correction` is the policy's own next action, when it gave one. */
export interface TaskAutomationPolicyRefusal {
	readonly correction?: string;
}

export interface ValidateTaskAutomationResult {
	readonly success: boolean;
	readonly state: TaskAutomationDefinition["state"];
	readonly reason?: string;
	readonly evidence?: TaskAutomationEvidence;
	/** Set when the host policy refused the script under validation before it ran. */
	readonly policy?: TaskAutomationPolicyRefusal;
}

export interface RunTaskAutomationResult {
	readonly outcome: "succeeded" | "failed";
	readonly execution?: ScriptExecution;
	readonly error?: string;
	/** Set when the host policy refused the script before it ran. */
	readonly policy?: TaskAutomationPolicyRefusal;
}

export interface TaskAutomationControllerDeps {
	readonly context?: TaskAutomationContextPort;
	readonly getCwd?: () => string;
	readonly storage?: TaskAutomationStoragePort;
	readonly getSessionManager?: () => Pick<SessionManager, "appendCustomEntry" | "getLatestCustomEntryOnBranch"> & {
		readonly getSessionId?: () => string;
	};
	readonly hash?: TaskAutomationHashPort;
	readonly executor?: ScriptExecutor;
	readonly authorize?: ToolkitScriptAuthorizer;
}

interface AutomationScope {
	readonly name: string;
	readonly operationToken: string | undefined;
	readonly generation: number;
	readonly cwd: string;
	readonly sessionId?: string;
	readonly branchId?: string;
}

type AutomationOperationContext = AutomationScope & { readonly operationToken: string };

export class TaskAutomationController {
	private readonly contextPort: TaskAutomationContextPort;
	private readonly storagePort?: TaskAutomationStoragePort;
	private readonly hashPort: TaskAutomationHashPort;
	private readonly executor?: ScriptExecutor;
	private readonly authorize?: ToolkitScriptAuthorizer;
	private readonly getSessionManager?: TaskAutomationControllerDeps["getSessionManager"];
	private state: TaskAutomationState;
	private lastSeenCwd?: string;
	private lastSeenBranchId?: string;
	private lastSeenSessionId?: string;
	private lastAppendedEntryId?: string;

	constructor(deps: TaskAutomationControllerDeps) {
		// A custom store owns revisions even when the session manager supplies the current session ID.
		this.getSessionManager = deps.storage ? undefined : deps.getSessionManager;
		if (deps.context) {
			this.contextPort = deps.context;
		} else if (deps.getCwd) {
			const getCwd = deps.getCwd;
			const getSm = deps.getSessionManager;
			this.contextPort = {
				getCwd,
				getSessionId: getSm
					? () => {
							try {
								const sm = getSm();
								return sm?.getSessionId?.();
							} catch {
								return undefined;
							}
						}
					: undefined,
				getBranchId: undefined,
			};
		} else {
			throw new Error("TaskAutomationController requires either context port or getCwd dependency.");
		}

		if (!deps.storage && !deps.getSessionManager) {
			throw new Error("TaskAutomationController requires either storage port or getSessionManager dependency.");
		}
		this.storagePort = deps.storage;
		this.hashPort = deps.hash ?? defaultTaskAutomationHashPort;
		this.executor = deps.executor;
		this.authorize = deps.authorize;
		this.state = this.loadStateFromStorage();
	}

	private latestCustomEntry() {
		try {
			return this.getSessionManager?.()?.getLatestCustomEntryOnBranch(TASK_AUTOMATION_STATE_CUSTOM_TYPE);
		} catch {
			return undefined;
		}
	}

	private loadStateFromStorage(previous?: TaskAutomationState): TaskAutomationState {
		const cwd = this.contextPort.getCwd();
		const branchId = this.contextPort.getBranchId?.() ?? this.lastSeenBranchId;
		const sessionId = this.contextPort.getSessionId?.() ?? this.lastSeenSessionId;
		const entry = this.latestCustomEntry();
		const retained =
			cwd === this.lastSeenCwd &&
			branchId === this.lastSeenBranchId &&
			sessionId === this.lastSeenSessionId &&
			(!this.getSessionManager || entry?.id === this.lastAppendedEntryId)
				? previous
				: undefined;
		// Only a standalone storage port needs revision polling. Never restore over its own live operation.
		if (
			retained &&
			(this.getSessionManager ||
				retained.automations.some((a) => a.state === "validating" || a.state === "executing"))
		)
			return retained;

		let latest: TaskAutomationState | undefined;
		if (this.storagePort) {
			try {
				latest = this.storagePort.getLatestSnapshot();
			} catch (error) {
				if (retained) return retained;
				throw error;
			}
			if (retained && (!latest || latest.revision === retained.revision)) return retained;
		} else if (entry) {
			// Decode only the entry whose id we observed. A malformed newest entry invalidates older state.
			try {
				latest = decodeTaskAutomationStateSnapshotPayload(entry.data);
			} catch {
				latest = undefined;
			}
		}

		const now = new Date().toISOString();
		const state: TaskAutomationState = {
			version: 1,
			revision: latest?.revision ?? 0,
			automations: latest?.automations.map((a) => recoverAutomationInFlight(a)) ?? [],
			createdAt: latest?.createdAt ?? now,
			updatedAt: latest?.updatedAt ?? now,
		};
		this.lastSeenCwd = cwd;
		this.lastSeenBranchId = branchId;
		this.lastSeenSessionId = sessionId;
		this.lastAppendedEntryId = entry?.id;
		return state;
	}

	private ensureRefreshedScope(): void {
		this.state = this.loadStateFromStorage(this.state);
	}

	private currentOperation(
		opCtx: AutomationScope,
		expectedState?: TaskAutomationDefinition["state"],
	): TaskAutomationDefinition | undefined {
		const current = this.getInternalAutomation(opCtx.name);
		if (!current) return undefined;
		if ((current.generation ?? 1) !== opCtx.generation) return undefined;
		if (current.activeToken !== opCtx.operationToken) return undefined;
		if (expectedState !== undefined && current.state !== expectedState) return undefined;
		if (this.contextPort.getCwd() !== opCtx.cwd) return undefined;
		if (this.contextPort.getSessionId?.() !== opCtx.sessionId) return undefined;
		if (opCtx.branchId !== undefined && this.contextPort.getBranchId?.() !== opCtx.branchId) return undefined;
		return current;
	}

	/**
	 * Single mutation owner: computes candidate state, validates bounds,
	 * appends to storage port first, and mutates in-memory state only after durable append succeeds.
	 */
	private commitMutation(mutator: (current: TaskAutomationState) => TaskAutomationState): TaskAutomationState {
		const now = new Date().toISOString();
		const candidate = mutator(this.state);
		if (candidate.automations.length > MAX_TASK_AUTOMATIONS) {
			throw new Error(`Task automations exceeds maximum limit of ${MAX_TASK_AUTOMATIONS}.`);
		}
		const updatedState: TaskAutomationState = {
			...candidate,
			revision: this.state.revision + 1,
			updatedAt: now,
		};
		if (!isTaskAutomationState(updatedState)) {
			throw new Error("Invalid task automation state mutation violates canonical schema or invariants.");
		}
		// Mutate in-memory state ONLY AFTER durable append succeeds
		if (this.storagePort) {
			this.storagePort.appendSnapshot(updatedState);
		} else {
			const sm = this.getSessionManager?.();
			if (typeof sm?.appendCustomEntry !== "function") {
				throw new Error("SessionManager appendCustomEntry is unavailable; cannot persist task automation state.");
			}
			this.lastAppendedEntryId = appendTaskAutomationStateSnapshot(sm, updatedState);
		}
		this.state = updatedState;
		return updatedState;
	}

	/**
	 * Single consolidated helper for updating an existing automation in the state.
	 * Consolidates transition mutation blocks and eliminates clone duplicates.
	 */
	private updateAutomation(
		name: string,
		updater: (existing: TaskAutomationDefinition) => TaskAutomationDefinition,
	): TaskAutomationDefinition | undefined {
		let updated: TaskAutomationDefinition | undefined;
		const normalized = name.trim().toLowerCase();
		this.commitMutation((current) => {
			const index = current.automations.findIndex((a) => a.name.toLowerCase() === normalized);
			if (index < 0) return current;
			const next = [...current.automations];
			updated = updater(next[index]);
			next[index] = updated;
			return { ...current, automations: next };
		});
		return updated;
	}

	private failValidation(opCtx: AutomationOperationContext, reason: string): ValidateTaskAutomationResult {
		if (this.currentOperation(opCtx)) {
			this.updateAutomation(opCtx.name, (existing) => ({
				...existing,
				state: "failed",
				activeToken: undefined,
				updatedAt: new Date().toISOString(),
			}));
			return { success: false, state: "failed", reason: boundedUtf8Excerpt(reason) };
		}
		const current = this.getInternalAutomation(opCtx.name);
		return {
			success: false,
			state: current?.state ?? "building",
			reason: "Intervening mutation occurred during validation. Obsolete validation discarded.",
		};
	}

	getState(): TaskAutomationState {
		this.ensureRefreshedScope();
		return cloneTaskAutomationState(this.state);
	}

	refresh(): TaskAutomationState {
		this.state = this.loadStateFromStorage();
		return cloneTaskAutomationState(this.state);
	}

	formatContext(maxChars = 2_000): string | undefined {
		this.ensureRefreshedScope();
		if (this.state.automations.length === 0) {
			return undefined;
		}
		const lines: string[] = ["# Task Automations"];
		for (const a of this.state.automations) {
			const boundInfo = a.binding ? ` (bound step: ${a.binding.stepId} [${a.binding.expectedArgs.join(", ")}])` : "";
			const outcome = a.lastExecution ? `last run: ${a.lastExecution.outcome}` : "not run";
			const evidence = a.evidence ? `verified (hash: ${a.evidence.scriptHash.slice(0, 8)})` : "unverified";
			lines.push(
				`- ${a.name} [${a.state}]: path=${a.path}, runner=${a.runner}, ${evidence}, ${outcome}${boundInfo}`,
			);
		}
		const text = lines.join("\n");
		return boundedUtf8Excerpt(text, maxChars);
	}

	getAutomations(): readonly TaskAutomationDefinition[] {
		this.ensureRefreshedScope();
		return this.state.automations.map((a) => cloneTaskAutomationDefinition(a));
	}

	getAutomation(name: string): TaskAutomationDefinition | undefined {
		const found = this.getInternalAutomation(name);
		return found ? cloneTaskAutomationDefinition(found) : undefined;
	}

	private getInternalAutomation(name: string): TaskAutomationDefinition | undefined {
		this.ensureRefreshedScope();
		const normalized = name.trim().toLowerCase();
		return this.state.automations.find((a) => a.name.toLowerCase() === normalized);
	}

	/**
	 * Explicit task-step binding using ONE mandatory binding contract.
	 * Rebinding clears prior execution evidence.
	 */
	bindStep(name: string, binding: TaskAutomationStepBinding): void {
		this.ensureRefreshedScope();
		const normalized = name.trim().toLowerCase();
		const stepId = binding.stepId.trim();
		if (!stepId) {
			throw new Error("Task step id must not be empty.");
		}
		const normalizedBinding: TaskAutomationStepBinding = {
			stepId,
			expectedArgs: [...binding.expectedArgs],
			...(binding.operationIdentity ? { operationIdentity: binding.operationIdentity.trim() } : {}),
		};

		const updated = this.updateAutomation(normalized, (existing) => ({
			...existing,
			binding: normalizedBinding,
			generation: (existing.generation ?? 0) + 1,
			lastExecution: undefined, // Rebinding clears prior execution evidence
			updatedAt: new Date().toISOString(),
		}));

		if (!updated) {
			throw new Error(`Automation "${name}" not found to bind.`);
		}
	}

	/**
	 * Step transition completion invariant check:
	 * 1. Bound step preservation check: cannot drop active unresolved bound steps unless cancelled/completed.
	 * 2. Completed steps check: automation must be in ready state, succeeded, exact argv match, intact hash.
	 */
	assertTaskStepsTransition(previous: readonly TaskStepLike[] | undefined, next: readonly TaskStepLike[]): void {
		this.ensureRefreshedScope();
		const cwd = this.contextPort.getCwd();

		// 1. Bound step preservation check: cannot drop active unresolved bound steps unless cancelled/completed
		if (previous) {
			for (const prevStep of previous) {
				if (prevStep.status === "cancelled" || prevStep.status === "completed") {
					continue; // Explicitly cancelled or completed steps are permitted to disappear
				}
				const isBound = this.state.automations.some((a) => a.binding?.stepId === prevStep.id);
				if (isBound) {
					const nextStep = next.find((s) => s.id === prevStep.id);
					if (!nextStep) {
						throw new TaskAutomationBindingError(
							`Cannot drop active bound task step "${prevStep.id}". Cancel or complete the step explicitly before removing it.`,
						);
					}
				}
			}
		}

		// 2. Completed steps invariant check
		for (const step of next) {
			if (step.status !== "completed") continue;
			const stepId = step.id.trim();

			// Historical check: if the step was already completed in previous, do not block unrelated mutations
			if (previous) {
				const prevStep = previous.find((p) => p.id === stepId);
				if (prevStep && prevStep.status === "completed") {
					continue;
				}
			}

			for (const automation of this.state.automations) {
				if (!automation.binding || automation.binding.stepId !== stepId) continue;

				if (automation.state !== "ready" || automation.lastExecution?.outcome !== "succeeded") {
					throw new TaskAutomationBindingError(
						`Task step "${stepId}" is bound to automation "${automation.name}" which has not executed successfully. Script readiness is not task success; verified execution is required before completion.`,
					);
				}

				// Exact argv check ALWAYS performed, including empty []
				const actualArgs = automation.lastExecution.args ?? [];
				const expectedArgs = automation.binding.expectedArgs;
				if (!sameElements(expectedArgs, actualArgs)) {
					throw new TaskAutomationBindingError(
						`Task step "${stepId}" is bound to automation "${automation.name}" expecting args ${JSON.stringify(expectedArgs)}, but last execution ran with ${JSON.stringify(actualArgs)}.`,
					);
				}

				// Check disk hash integrity
				const diskHash = this.hashPort.computeFileHash(automation.path, cwd);
				if (!diskHash || diskHash !== automation.evidence?.scriptHash) {
					throw new TaskAutomationBindingError(
						`Task step "${stepId}" is bound to automation "${automation.name}" which has not executed successfully. Script readiness is not task success; verified execution is required before completion.`,
					);
				}
			}
		}
	}

	/**
	 * Single-step completion invariant check.
	 */
	verifyStepCompletionAllowed(stepId: string): { allowed: boolean; reason?: string } {
		try {
			this.assertTaskStepsTransition([], [{ id: stepId.trim(), status: "completed" }]);
			return { allowed: true };
		} catch (err) {
			return {
				allowed: false,
				reason: err instanceof Error ? err.message : String(err),
			};
		}
	}

	/**
	 * Author or update a task-local automation specification.
	 * Rejects malformed contracts before persisting.
	 */
	author(input: AuthorTaskAutomationInput): TaskAutomationDefinition {
		this.ensureRefreshedScope();
		const name = input.name.trim().toLowerCase();
		if (!name || name.length > MAX_AUTOMATION_NAME_LENGTH) {
			throw new Error(`Automation name must be non-empty and at most ${MAX_AUTOMATION_NAME_LENGTH} characters.`);
		}
		const description = input.description.trim();
		if (!description || description.length > MAX_AUTOMATION_DESCRIPTION_LENGTH) {
			throw new Error(
				`Automation description must be non-empty and at most ${MAX_AUTOMATION_DESCRIPTION_LENGTH} characters.`,
			);
		}
		const path = input.path.trim();
		if (!path || path.length > MAX_AUTOMATION_PATH_LENGTH) {
			throw new Error(`Automation path must be non-empty and at most ${MAX_AUTOMATION_PATH_LENGTH} characters.`);
		}

		// Deep clone contract to protect against external mutation
		const clonedContract = cloneTaskAutomationContract(input.contract);

		// Reject malformed contract BEFORE persisting
		const contractValidation = validateTaskAutomationContract(clonedContract);
		if (!contractValidation.valid) {
			throw new Error(`Invalid automation contract: ${contractValidation.errors.join("; ")}`);
		}

		const now = new Date().toISOString();
		const cwd = this.contextPort.getCwd();
		const currentHash = this.hashPort.computeFileHash(path, cwd);
		const initialLifecycle = currentHash ? "building" : "specification";

		let resultDefinition: TaskAutomationDefinition | undefined;

		this.commitMutation((current) => {
			const existingIndex = current.automations.findIndex((a) => a.name.toLowerCase() === name);
			const existing = existingIndex >= 0 ? current.automations[existingIndex] : undefined;

			const binding: TaskAutomationStepBinding | undefined = input.binding
				? {
						stepId: input.binding.stepId.trim(),
						expectedArgs: [...input.binding.expectedArgs],
						...(input.binding.operationIdentity
							? { operationIdentity: input.binding.operationIdentity.trim() }
							: {}),
					}
				: existing?.binding;

			const generation = (existing?.generation ?? 0) + 1;

			const definition: TaskAutomationDefinition = {
				name,
				description,
				runner: input.runner,
				path,
				state: initialLifecycle,
				contract: clonedContract,
				binding,
				danger: input.danger ?? false,
				workspaceCwd: cwd,
				generation,
				activeToken: undefined,
				createdAt: existing ? existing.createdAt : now,
				updatedAt: now,
			};

			const nextAutomations = [...current.automations];
			if (existingIndex >= 0) {
				nextAutomations[existingIndex] = definition;
			} else {
				nextAutomations.push(definition);
			}
			resultDefinition = definition;
			return { ...current, automations: nextAutomations };
		});

		return cloneTaskAutomationDefinition(resultDefinition!);
	}

	private async prepareAuthorizedExecution(
		automation: TaskAutomationDefinition,
		args: readonly string[],
		actionLabel: "Validation" | "Execution",
		signal?: AbortSignal,
	) {
		const initial: AutomationScope = {
			name: automation.name,
			cwd: this.contextPort.getCwd(),
			generation: automation.generation ?? 1,
			operationToken: automation.activeToken,
			sessionId: this.contextPort.getSessionId?.(),
			branchId: this.contextPort.getBranchId?.(),
		};
		const initialState = automation.state;

		const prepared = await prepareToolkitScript(
			taskAutomationToToolkitScript(automation),
			args,
			this.authorize,
			signal,
		);
		if (!prepared.authorized) {
			const { refusal } = prepared;
			return {
				authorized: false,
				reason: refusal
					? (refusal.reason ?? `${actionLabel} of script "${automation.name}" denied by host authorizer.`)
					: `${actionLabel} of dangerous script "${automation.name}" requires host authorization, but no authorizer is configured.`,
				policy: refusal ? (refusal.correction ? { correction: refusal.correction } : {}) : undefined,
			} as const;
		}

		// Fence host approval here. Callers must recheck after awaiting this method before claiming the token.
		const current = this.currentOperation(initial, actionLabel === "Execution" ? "ready" : undefined);
		if (!current || (actionLabel === "Execution" && !current.evidence)) {
			return {
				authorized: false,
				policy: undefined,
				reason: `Automation was modified during authorization. ${actionLabel} aborted.`,
			} as const;
		}

		return {
			authorized: true,
			opCtx: { ...initial, operationToken: randomUUID() },
			script: prepared.script,
			args: prepared.args,
			initial,
			initialState,
		} as const;
	}

	async validate(name: string, signal?: AbortSignal): Promise<ValidateTaskAutomationResult> {
		const automation = this.getInternalAutomation(name);
		if (!automation) {
			return { success: false, state: "failed", reason: `Automation "${name}" not found.` };
		}
		if (automation.state === "executing" || automation.state === "validating") {
			return {
				success: false,
				state: automation.state,
				reason: `Automation "${automation.name}" is currently ${automation.state}; concurrent validation rejected.`,
			};
		}

		const cwd = this.contextPort.getCwd();
		const initialHash = this.hashPort.computeFileHash(automation.path, cwd);
		if (!initialHash) {
			return {
				success: false,
				state: "building",
				reason: `Script file "${automation.path}" not found in workspace cwd.`,
			};
		}

		// Reject malformed contract BEFORE spawning any fixture
		const contractValidation = validateTaskAutomationContract(automation.contract);
		if (!contractValidation.valid) {
			return {
				success: false,
				state: "failed",
				reason: `Contract validation failed: ${contractValidation.errors.join("; ")}`,
			};
		}

		const prepared = await this.prepareAuthorizedExecution(
			automation,
			automation.contract.verifier.args ?? [],
			"Validation",
			signal,
		);
		if (!prepared.authorized) {
			return {
				success: false,
				state: "failed",
				reason: prepared.reason,
				...(prepared.policy ? { policy: prepared.policy } : {}),
			};
		}

		signal?.throwIfAborted();
		if (!this.currentOperation(prepared.initial, prepared.initialState)) {
			return {
				success: false,
				state: "failed",
				reason: "Automation was modified during authorization. Validation aborted.",
			};
		}

		const { opCtx, script } = prepared;

		// Transition to validating
		this.updateAutomation(automation.name, (existing) => ({
			...existing,
			state: "validating",
			evidence: undefined,
			lastExecution: undefined,
			activeToken: opCtx.operationToken,
			updatedAt: new Date().toISOString(),
		}));

		let validationSucceeded = false;
		try {
			const verifier = automation.contract.verifier;
			const fixture = { cwd, signal, executor: this.executor };
			const obsolete = {
				success: false,
				state: "building",
				reason: "Intervening mutation occurred during validation. Obsolete validation discarded.",
			} as const;

			// 1. Positive verification run
			const positiveExecution = await executeToolkitScript({
				...fixture,
				script,
				scriptArgs: prepared.args,
				timeoutMs: verifier.timeoutMs ?? 30_000,
			});

			signal?.throwIfAborted();
			if (!this.currentOperation(opCtx)) return obsolete;

			if (positiveExecution.timedOut) {
				return this.failValidation(opCtx, "Verifier execution timed out.");
			}

			if (positiveExecution.exitCode !== 0) {
				const reason = `Verifier exited with code ${positiveExecution.exitCode}, expected 0. stderr: ${positiveExecution.stderr.slice(0, 500)}`;
				return this.failValidation(opCtx, reason);
			}

			// 1. Positive fixture must satisfy declared outputs contract (format & contains)
			const contractOutputCheck = evaluateOutputContract(automation.contract.outputs, positiveExecution.stdout);
			if (!contractOutputCheck.valid) {
				const reason = `Positive fixture stdout did not satisfy contract output requirements: ${contractOutputCheck.error}`;
				return this.failValidation(opCtx, reason);
			}

			// 2. Positive fixture must also satisfy mandatory verifier expectedOutput
			const verifierOutputContract = {
				format: "text" as const,
				description: "verifier output",
				contains: verifier.expectedOutput,
			};
			const verifierOutputCheck = evaluateOutputContract(verifierOutputContract, positiveExecution.stdout);
			if (!verifierOutputCheck.valid) {
				return this.failValidation(
					opCtx,
					`Verifier stdout did not match mandatory expected output "${verifier.expectedOutput}": ${verifierOutputCheck.error}`,
				);
			}

			// 2. Negative controls run (mandatory proof that corrupt/invalid input is rejected)
			const negativeResults: TaskAutomationNegativeControlResult[] = [];
			for (const control of verifier.negativeControls) {
				signal?.throwIfAborted();
				if (!this.currentOperation(opCtx)) return obsolete;

				const checked = await prepareToolkitScript(script, control.args, this.authorize, signal);
				signal?.throwIfAborted();
				if (!this.currentOperation(opCtx)) {
					return {
						success: false,
						state: "building",
						reason: "Intervening mutation occurred during authorization. Obsolete validation discarded.",
					};
				}
				if (!checked.authorized) {
					const refusal =
						checked.refusal?.reason ??
						`Host policy refused negative control fixture for "${control.description}".`;
					const correction = checked.refusal?.correction;
					return this.failValidation(opCtx, correction ? `${refusal} ${correction}` : refusal);
				}

				const controlExecution = await executeToolkitScript({
					...fixture,
					script: checked.script,
					scriptArgs: checked.args,
					timeoutMs: 15_000,
				});

				signal?.throwIfAborted();
				if (!this.currentOperation(opCtx)) return obsolete;

				// Negative control: exit null, timeout, or abort is NEVER passing
				if (controlExecution.timedOut || controlExecution.exitCode === null) {
					const reason = `Negative control "${control.description}" timed out or crashed without an exit code; clean failure required.`;
					return this.failValidation(opCtx, reason);
				}

				if (
					controlExecution.exitCode === 0 ||
					(control.expectedExitCode !== undefined && controlExecution.exitCode !== control.expectedExitCode) ||
					(control.expectedError &&
						!controlExecution.stderr.includes(control.expectedError) &&
						!controlExecution.stdout.includes(control.expectedError))
				) {
					const reason = `Negative control "${control.description}" failed: script unexpectedly succeeded or did not produce expected error on invalid input. Exit: ${controlExecution.exitCode}`;
					return this.failValidation(opCtx, reason);
				}

				negativeResults.push({
					description: control.description,
					args: control.args,
					exitCode: controlExecution.exitCode,
					passed: true,
				});
			}

			// Re-hash script after validation to verify no concurrent disk modifications occurred
			const endHash = this.hashPort.computeFileHash(automation.path, cwd);
			if (!endHash || endHash !== initialHash) {
				const reason = "Script was modified on disk during validation. Validation aborted.";
				return this.failValidation(opCtx, reason);
			}

			// Per-operation fencing
			if (!this.currentOperation(opCtx)) return obsolete;

			const evidence: TaskAutomationEvidence = {
				scriptHash: endHash,
				verifiedAt: new Date().toISOString(),
				verifierExitCode: positiveExecution.exitCode,
				verifierStdout: boundedUtf8Excerpt(positiveExecution.stdout),
				verifierStderr: boundedUtf8Excerpt(positiveExecution.stderr),
				negativeControls: negativeResults,
				workspaceCwd: cwd,
			};

			this.updateAutomation(automation.name, (existing) => ({
				...existing,
				state: "ready",
				evidence,
				workspaceCwd: cwd,
				activeToken: undefined,
				updatedAt: new Date().toISOString(),
			}));

			validationSucceeded = true;
			return { success: true, state: "ready", evidence };
		} finally {
			if (!validationSucceeded) {
				if (this.currentOperation(opCtx)) {
					this.updateAutomation(automation.name, (existing) => ({
						...existing,
						state: "failed",
						activeToken: undefined,
						updatedAt: new Date().toISOString(),
					}));
				}
			}
		}
	}

	/**
	 * Run an admitted task automation using the existing toolkit script runner.
	 * Hash check on disk before and after execution; output contract validated;
	 * fenced by per-operation token and generation.
	 */
	async run(name: string, args: readonly string[], signal?: AbortSignal): Promise<RunTaskAutomationResult> {
		this.ensureRefreshedScope();
		if (signal?.aborted) {
			return {
				outcome: "failed",
				error: "Execution was aborted prior to start.",
			};
		}

		if (!Value.Check(TaskAutomationBindingSchema.properties.expectedArgs, args)) {
			return {
				outcome: "failed",
				error: "Run arguments violate schema bounds (must be array of strings, max length 500 each, max count 64).",
			};
		}

		const automation = this.getInternalAutomation(name);
		if (!automation) {
			return { outcome: "failed", error: `Automation "${name}" not found.` };
		}

		if (automation.state === "validating" || automation.state === "executing") {
			return {
				outcome: "failed",
				error: `Automation "${name}" is currently ${automation.state}; concurrent run rejected.`,
			};
		}

		if (automation.state !== "ready" || !automation.evidence) {
			return {
				outcome: "failed",
				error: `Automation "${name}" is in state "${automation.state}". It must be successfully validated before execution.`,
			};
		}

		// Reject mismatched cwd even if file bytes are identical
		const cwd = this.contextPort.getCwd();
		if (automation.workspaceCwd && automation.workspaceCwd !== cwd) {
			return {
				outcome: "failed",
				error: `Automation "${name}" is scoped to directory "${automation.workspaceCwd}", but current working directory is "${cwd}". Execution rejected.`,
			};
		}
		if (automation.evidence.workspaceCwd && automation.evidence.workspaceCwd !== cwd) {
			return {
				outcome: "failed",
				error: `Automation "${name}" was validated in directory "${automation.evidence.workspaceCwd}", but current working directory is "${cwd}". Execution rejected.`,
			};
		}

		const prepared = await this.prepareAuthorizedExecution(automation, args, "Execution", signal);
		if (!prepared.authorized) {
			return {
				outcome: "failed",
				error: prepared.reason,
				...(prepared.policy ? { policy: prepared.policy } : {}),
			};
		}

		signal?.throwIfAborted();
		const current = this.currentOperation(prepared.initial, prepared.initialState);
		if (!current) {
			return {
				outcome: "failed",
				error: "Automation was modified during authorization. Execution aborted.",
			};
		}

		const { opCtx, script, args: detachedArgs } = prepared;

		const initialHash = this.hashPort.computeFileHash(automation.path, cwd);
		if (!initialHash || initialHash !== current.evidence?.scriptHash) {
			// Hash drift invalidates evidence immediately!
			this.updateAutomation(automation.name, (existing) => ({
				...existing,
				state: "building",
				evidence: undefined,
				activeToken: undefined,
				updatedAt: new Date().toISOString(),
			}));
			return {
				outcome: "failed",
				error: `Script "${automation.path}" has been modified on disk since validation. Verification evidence invalidated; re-validation required.`,
			};
		}

		const runId = randomUUID();
		const startedAt = new Date().toISOString();

		// Fenced commit to executing
		this.updateAutomation(automation.name, (existing) => ({
			...existing,
			state: "executing",
			activeToken: opCtx.operationToken,
			lastExecution: {
				runId,
				exitCode: null,
				stdout: "",
				stderr: "",
				durationMs: 0,
				startedAt,
				completedAt: "",
				outcome: "failed",
				args: [...detachedArgs],
			},
			updatedAt: startedAt,
		}));

		let execution: ScriptExecution | undefined;
		let executionError: Error | undefined;

		try {
			execution = await executeToolkitScript({
				script,
				scriptArgs: detachedArgs,
				cwd,
				signal,
				executor: this.executor,
			});
		} catch (err) {
			executionError = err instanceof Error ? err : new Error(String(err));
		}

		const completedAt = new Date().toISOString();

		// Check per-operation fencing on failure branch
		if (executionError) {
			const boundedError = boundedUtf8Excerpt(executionError.message);
			if (this.currentOperation(opCtx)) {
				this.updateAutomation(automation.name, (existing) => ({
					...existing,
					state: "failed",
					evidence: undefined,
					activeToken: undefined,
					lastExecution: {
						runId,
						exitCode: null,
						stdout: "",
						stderr: boundedError,
						durationMs: 0,
						startedAt,
						completedAt,
						outcome: "failed",
						args: [...detachedArgs],
						error: boundedError,
					},
					updatedAt: completedAt,
				}));
			}
			return { outcome: "failed", error: boundedError };
		}

		// Check per-operation fencing on normal completion
		if (!this.currentOperation(opCtx)) {
			return {
				outcome: "failed",
				execution,
				error: "Intervening mutation occurred during execution. Obsolete execution discarded.",
			};
		}

		// Check post-execution hash
		const endHash = this.hashPort.computeFileHash(automation.path, cwd);
		const hashIntact = endHash === automation.evidence.scriptHash;

		let isSuccess = !execution!.timedOut && execution!.exitCode === 0 && hashIntact && !signal?.aborted;
		let errorMessage: string | undefined;

		if (signal?.aborted) {
			isSuccess = false;
			errorMessage = "Execution aborted.";
		} else if (execution!.timedOut) {
			isSuccess = false;
			errorMessage = "Script execution timed out.";
		} else if (execution!.exitCode !== 0) {
			isSuccess = false;
			errorMessage = execution!.stderr || `Exited with code ${execution!.exitCode}`;
		} else if (!hashIntact) {
			isSuccess = false;
			errorMessage = "Script was modified on disk during execution.";
		}

		// Output contract check using evaluateOutputContract (finite literal check)
		if (isSuccess) {
			const outputCheck = evaluateOutputContract(automation.contract.outputs, execution!.stdout);
			if (!outputCheck.valid) {
				isSuccess = false;
				errorMessage = outputCheck.error;
			}
		}

		const boundedErrorMessage = errorMessage ? boundedUtf8Excerpt(errorMessage) : undefined;

		const executionResult: TaskAutomationExecutionResult = {
			runId,
			exitCode: execution!.exitCode,
			stdout: boundedUtf8Excerpt(execution!.stdout),
			stderr: boundedUtf8Excerpt(execution!.stderr),
			durationMs: execution!.durationMs,
			startedAt,
			completedAt,
			outcome: isSuccess ? "succeeded" : "failed",
			args: [...detachedArgs],
			...(boundedErrorMessage ? { error: boundedErrorMessage } : {}),
		};

		// Fenced commit completion
		this.updateAutomation(automation.name, (existing) => ({
			...existing,
			state: hashIntact ? (isSuccess ? "ready" : "failed") : "building",
			evidence: hashIntact && isSuccess ? existing.evidence : undefined,
			activeToken: undefined,
			lastExecution: executionResult,
			updatedAt: completedAt,
		}));

		return {
			outcome: isSuccess ? "succeeded" : "failed",
			execution,
			...(boundedErrorMessage ? { error: boundedErrorMessage } : {}),
		};
	}

	/**
	 * Return admitted ToolkitScript definitions for all ready automations whose hash is intact
	 * and scoped to the current working directory.
	 */
	getAdmittedScripts() {
		this.ensureRefreshedScope();
		const cwd = this.contextPort.getCwd();
		const scripts: { script: ToolkitScript; scriptHash: string; generation: number; verifiedAt: string }[] = [];
		for (const automation of this.state.automations) {
			if (automation.state !== "ready" || !automation.evidence) continue;
			if (automation.evidence.workspaceCwd && automation.evidence.workspaceCwd !== cwd) continue;
			if (automation.workspaceCwd && automation.workspaceCwd !== cwd) continue;
			const { scriptHash, verifiedAt } = automation.evidence;
			if (this.hashPort.computeFileHash(automation.path, cwd) === scriptHash) {
				scripts.push({
					script: taskAutomationToToolkitScript(automation),
					scriptHash,
					generation: automation.generation ?? 1,
					verifiedAt,
				});
			}
		}
		return scripts;
	}

	/**
	 * Execute an admitted script by name, routing execution strictly through `run()`.
	 * Propagates failure: non-zero exit and error details returned when contract fails.
	 */
	async executeAdmittedScript(name: string, args: readonly string[], signal?: AbortSignal): Promise<ScriptExecution> {
		const result = await this.run(name, args, signal);
		if (result.outcome === "succeeded" && result.execution) {
			return result.execution;
		}
		const fallbackStderr = result.error ?? `Task automation "${name}" failed contract validation or execution.`;
		return {
			exitCode: result.execution?.exitCode && result.execution.exitCode !== 0 ? result.execution.exitCode : 1,
			stdout: result.execution?.stdout ?? "",
			stderr: result.execution?.stderr ? `${result.execution.stderr}\n${fallbackStderr}` : fallbackStderr,
			durationMs: result.execution?.durationMs ?? 0,
			timedOut: result.execution?.timedOut ?? false,
		};
	}
}
