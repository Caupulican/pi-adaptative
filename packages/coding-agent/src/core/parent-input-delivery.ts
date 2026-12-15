/** Accepts durable parent inputs and runs their selected batch under one foreground submission. */
import type { Agent, AgentMessage, CustomMessage } from "../kernel/index.ts";
import { ROUTINE_SESSION_PROMPT_TYPE } from "../kernel/session/parent-input-custom-types.ts";
import {
	type ParentInputAppendReceipt,
	type ParentInputMode,
	type PersistedParentInput,
	parentInputMessage,
} from "../kernel/session/parent-input-ledger.ts";
import { expectedSessionAppendDurability } from "../kernel/session/session-append-receipt.ts";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import type { ForegroundRecoveryController, ForegroundSubmissionLease } from "./foreground-recovery-controller.ts";
import type { GoalSessionController } from "./goals/goal-session-controller.ts";
import { type WorkerReceiptOrigin, workerReceiptOriginFromValue } from "./orchestration/worker-receipt-origin.ts";
import { ParentInputSteerController, type ParentInputSteerDeps } from "./parent-input-steer.ts";
import { batchCarriesProactiveAngle } from "./proactivity/active-work-proactivity.ts";
import { DeliveryRetry } from "./retry-backoff.ts";
import type { RuntimeWorkLease } from "./runtime-generation-admission.ts";
import { boundedRedactedDiagnosticText } from "./security/secret-text.ts";
import { isSessionAppendAnchorCurrent, persistedSessionFile } from "./session-snapshot.ts";
import { isFileLockContentionError } from "./util/atomic-file.ts";
import type { TimerPort } from "./util/timer-port.ts";

/**
 * How an input reaches the session. `turn` starts a turn of its own and `next-owner-turn` rides with the owner's next turn
 * (both durable ledger inputs). `steer` is read by a running turn at its next model step, and starts a turn like `turn` when
 * none is running.
 */
export type ParentInputDeliveryMode = ParentInputMode | "steer";

export interface ParentInputDelivery {
	readonly deliveryId: string;
	readonly payloadDigest: string;
	readonly message: Pick<CustomMessage<unknown>, "customType" | "content" | "display" | "details">;
	readonly origin: WorkerReceiptOrigin;
	readonly goalId?: string;
	readonly mode?: ParentInputDeliveryMode;
}

/** An input as the durable ledger holds it: one of its own modes. */
type LedgerParentInput = Omit<ParentInputDelivery, "mode"> & { readonly mode?: ParentInputMode };

/** Throws unless `origin` is the manager's own session and an anchor of its current durable branch. */
function assertOriginCurrent(manager: SessionManager, origin: WorkerReceiptOrigin): void {
	if (
		origin.sessionId !== manager.getSessionId() ||
		origin.sessionFile !== persistedSessionFile(manager) ||
		!manager.isEntryOnDurableBranch(origin.leafId)
	)
		throw new Error("Parent input session or branch changed before acceptance.");
}

/** Live acceptance authority is never serialized with the durable input. */
export interface ParentInputDeliveryOptions {
	readonly runtimeLease?: RuntimeWorkLease;
	readonly beforeOwnership?: () => void;
	/** Called under the canonical transcript lock for a new append, after replay lookup. */
	readonly withAppend?: (append: () => ParentInputAppendReceipt) => ParentInputAppendReceipt;
	readonly signal?: AbortSignal;
}

export interface ParentInputReceipt {
	readonly entryId: string;
	readonly sessionId: string;
}

export interface ParentInputDeliveryDeps {
	getSessionManager(): SessionManager;
	getAgent(): Pick<Agent, "state" | "resetSanitizerPrefixHorizon"> & Partial<Pick<Agent, "appendMessage">>;
	/** Existing lifecycle repair resolves interrupted provider/tool outcomes before continuation. */
	prepareHistory(lease: ForegroundSubmissionLease): void | Promise<void>;
	warn(message: string): void;
	onAccepted?(message: CustomMessage<unknown>, receipt: ParentInputReceipt): void;
	holdLateWork(work: Promise<void>): void;
	/** Queues a message for the running turn's next model step; absent, a steered input starts a turn like `turn`. */
	steer?: ParentInputSteerDeps["steer"];
	commitRoutedMessages?(): void;
	shouldSkipPendingTurnInput?(input: PersistedParentInput): boolean;
	withScheduledPromptBinding?(action: () => void): void;
	scheduledPromptTimers?(): TimerPort;
	withWakeExecutionPolicy?<T>(inputs: readonly PersistedParentInput[], run: () => Promise<T>): Promise<T>;
	hasActiveSelfCompaction?(): boolean;
}

/**
 * Refresh `agent.state.messages` from `manager.buildSessionContext().messages` without resetting
 * sanitizer/cache prefix state when every existing prefix entry keeps the same durable entry ID.
 */
export function syncSessionMessagesPreservingPrefix(
	agent: {
		state: { messages: AgentMessage[] };
		resetSanitizerPrefixHorizon(): void;
		appendMessage?(message: AgentMessage): void;
	},
	manager: Pick<SessionManager, "buildSessionContext" | "getMessageEntryId">,
): void {
	const previous = agent.state.messages;
	const next = manager.buildSessionContext().messages;
	let isStrictAppend = previous.length <= next.length;
	if (isStrictAppend) {
		for (let i = 0; i < previous.length; i += 1) {
			const prevId = manager.getMessageEntryId(previous[i]!);
			const nextId = manager.getMessageEntryId(next[i]!);
			if (!prevId || prevId !== nextId) {
				isStrictAppend = false;
				break;
			}
		}
	}
	if (isStrictAppend) {
		if (previous.length === next.length) return;
		if (typeof agent.appendMessage === "function") {
			for (let i = previous.length; i < next.length; i += 1) {
				agent.appendMessage(next[i]!);
			}
			return;
		}
		agent.state.messages = [...previous, ...next.slice(previous.length)];
		return;
	}
	agent.state.messages = next;
	agent.resetSanitizerPrefixHorizon();
}

/** One canonical input, followed by a recoverable wake; never a second append to retry inference. */
export class ParentInputDeliveryController {
	private readonly deps: ParentInputDeliveryDeps;
	private readonly foreground: ForegroundRecoveryController;
	private readonly goals: Pick<GoalSessionController, "beginExecution">;
	private readonly afterTurn:
		| ((message: CustomMessage<unknown>, lease: ForegroundSubmissionLease) => Promise<void>)
		| undefined;
	private readonly unsubscribe: () => void;
	private readonly steers: ParentInputSteerController | undefined;
	private readonly abort = new AbortController();
	private readonly bindingRetry: DeliveryRetry;
	private active = false;
	private readonly deliveries = new Set<Promise<ParentInputReceipt>>();
	private closed = false;
	private blocked = false;
	private blockedEpoch: number | undefined;
	private wake: Promise<void> | undefined;
	private readonly deferredDisplays = new Map<
		string,
		{ message: CustomMessage<unknown>; receipt: ParentInputReceipt; assertCurrent: () => void }
	>();

	constructor(
		deps: ParentInputDeliveryDeps,
		foreground: ForegroundRecoveryController,
		goals: Pick<GoalSessionController, "beginExecution">,
		afterTurn?: (message: CustomMessage<unknown>, lease: ForegroundSubmissionLease) => Promise<void>,
	) {
		this.deps = deps;
		this.foreground = foreground;
		this.goals = goals;
		this.afterTurn = afterTurn;
		this.bindingRetry = new DeliveryRetry({
			timers: deps.scheduledPromptTimers,
			wake: () => this.schedule(),
			onError: (error) => this.fail(error),
		});
		const steer = deps.steer?.bind(deps);
		this.steers = steer
			? new ParentInputSteerController({
					foreground,
					getSessionManager: () => deps.getSessionManager(),
					steer,
					commitRoutedMessages: () => deps.commitRoutedMessages?.(),
					deliverDurable: (input, options) => this.deliverLedger({ ...input, mode: "turn" }, options),
					assertAcceptable: (manager, input) =>
						assertOriginCurrent(manager, workerReceiptOriginFromValue(input.origin)),
				})
			: undefined;
		this.unsubscribe = foreground.subscribeActivity(() => {
			this.steers?.rerouteIdle();
			const epoch = foreground.getCurrentSubmissionEpoch();
			if (this.blocked && epoch !== undefined && epoch !== this.blockedEpoch) this.blocked = false;
			this.schedule();
		});
	}

	deliver(input: ParentInputDelivery, options?: ParentInputDeliveryOptions): Promise<ParentInputReceipt> {
		if (input.mode !== "steer") return this.deliverLedger({ ...input, mode: input.mode }, options);
		return this.track(
			this.steers ? this.steers.deliver(input, options) : this.accept({ ...input, mode: "turn" }, options),
		);
	}

	/** Called immediately before the running turn polls its steering queue. */
	flushSteers(): void {
		this.steers?.flush();
	}

	private deliverLedger(input: LedgerParentInput, options?: ParentInputDeliveryOptions): Promise<ParentInputReceipt> {
		return this.track(this.accept(input, options));
	}

	private track(delivery: Promise<ParentInputReceipt>): Promise<ParentInputReceipt> {
		this.deliveries.add(delivery);
		void delivery.then(
			() => this.deliveries.delete(delivery),
			() => this.deliveries.delete(delivery),
		);
		return delivery;
	}

	private async accept(
		input: LedgerParentInput,
		options: ParentInputDeliveryOptions = {},
	): Promise<ParentInputReceipt> {
		if (this.closed) throw new Error("Parent input delivery is closed.");
		const mode = input.mode ?? "turn";
		const { runtimeLease, beforeOwnership } = options;
		const signal = options.signal ? AbortSignal.any([this.abort.signal, options.signal]) : this.abort.signal;
		signal.throwIfAborted();
		const origin = workerReceiptOriginFromValue(input.origin);
		const message = parentInputMessage(
			{
				deliveryId: input.deliveryId,
				payloadDigest: input.payloadDigest,
				origin,
				mode,
				...(input.goalId ? { goalId: input.goalId } : {}),
			},
			input.message,
		);
		const manager = this.deps.getSessionManager();
		const assertBranch = manager.captureBranchContext();
		const assertAcceptance = (): void => {
			signal.throwIfAborted();
			assertBranch();
			if (this.closed || this.deps.getSessionManager() !== manager)
				throw new Error("Parent input session or branch changed before acceptance.");
			assertOriginCurrent(manager, origin);
		};
		const lease = await this.foreground.acquireSubmission(signal, {
			runtimeLease,
			beforeOwnership: () => {
				assertAcceptance();
				beforeOwnership?.();
				assertAcceptance();
			},
		});
		let receipt: ParentInputReceipt | undefined;
		let failure: unknown;
		try {
			assertAcceptance();
			this.foreground.assertSubmissionCurrent(lease);
			const appended = manager.appendParentInput(message, options.withAppend);
			const entry = appended.entries[0];
			if (
				appended.durability !== expectedSessionAppendDurability(manager.isPersisted()) ||
				appended.entries.length !== 1 ||
				!entry
			)
				throw new Error("Parent input has no physical canonical receipt.");
			receipt = { entryId: entry.id, sessionId: appended.sessionId };
			if (mode === "next-owner-turn" && appended.created) {
				for (const [id, display] of this.deferredDisplays) {
					try {
						display.assertCurrent();
					} catch {
						this.deferredDisplays.delete(id);
					}
				}
				this.deferredDisplays.set(input.deliveryId, {
					message,
					receipt,
					assertCurrent: () => {
						assertBranch();
						if (this.deps.getSessionManager() !== manager)
							throw new Error("Parent note display session changed.");
					},
				});
			}
			// Receipt truth is established before any fallible projection or display effect.
			// Pending note exposure is governed by the request projection; keep canonical
			// history complete so a consumed note remains available to later turns.
			try {
				syncSessionMessagesPreservingPrefix(this.deps.getAgent(), manager);
			} catch (error) {
				this.reportAcceptedFailure("context projection", error);
			}
			if (mode === "turn" && appended.created) {
				try {
					this.deps.onAccepted?.(message, receipt);
				} catch (error) {
					this.reportAcceptedFailure("display notification", error);
				}
			}
		} catch (error) {
			failure = error;
		} finally {
			try {
				this.foreground.releaseSubmission(lease);
			} catch (error) {
				if (receipt) this.reportAcceptedFailure("foreground release", error);
				else
					failure =
						failure === undefined
							? error
							: new AggregateError([failure, error], "Parent input acceptance and release failed.");
			}
		}
		if (!receipt) throw failure ?? new Error("Parent input was not accepted.");
		if (failure !== undefined) this.reportAcceptedFailure("post-acceptance processing", failure);
		if (mode === "turn") {
			this.blocked = false;
			try {
				this.schedule();
			} catch (error) {
				this.reportAcceptedFailure("wake scheduling", error);
			}
		}
		return receipt;
	}

	/** Only notes created in this runtime need an event; restored history renders older notes. */
	displayAcceptedNotes(deliveryIds: readonly string[]): void {
		if (this.closed) return;
		for (const id of deliveryIds) {
			const display = this.deferredDisplays.get(id);
			if (!display) continue;
			this.deferredDisplays.delete(id);
			try {
				display.assertCurrent();
			} catch {
				continue;
			}
			try {
				this.deps.onAccepted?.(display.message, display.receipt);
			} catch (error) {
				this.reportAcceptedFailure("deferred note display", error);
			}
		}
	}

	private reportAcceptedFailure(effect: string, error: unknown): void {
		try {
			const diagnostic = boundedRedactedDiagnosticText(error instanceof Error ? error.message : String(error));
			this.deps.warn(
				`Parent input was saved, but ${effect} failed: ${diagnostic ?? "unavailable"}. It remains recoverable.`,
			);
		} catch {
			/* Diagnostics cannot reject a physical acceptance receipt. */
		}
	}

	start(): void {
		this.active = true;
		this.recover();
	}

	async settled(): Promise<void> {
		while (this.wake || this.deliveries.size)
			await Promise.allSettled([...this.deliveries, ...(this.wake ? [this.wake] : [])]);
	}

	/** Explicit recovery only; a failed wake does not retry itself in a tight loop. */
	recover(): void {
		this.blocked = false;
		this.schedule();
	}

	shutdown(): void {
		this.closed = true;
		this.bindingRetry.reset();
		this.deferredDisplays.clear();
		this.steers?.shutdown();
		this.abort.abort(new Error("Parent input delivery closed."));
		this.unsubscribe();
	}

	private schedule(): void {
		if (
			!this.active ||
			this.closed ||
			this.blocked ||
			this.wake ||
			this.bindingRetry.pending ||
			this.deps.hasActiveSelfCompaction?.()
		)
			return;
		try {
			if (this.deps.getSessionManager().getPendingParentInputs("turn").length === 0) return;
		} catch (error) {
			this.fail(error);
			return;
		}
		this.wake = Promise.resolve()
			.then(() => this.drain())
			.catch((error: unknown) => this.fail(error))
			.finally(() => {
				this.wake = undefined;
				if (!this.blocked) this.schedule();
			});
	}

	/** Throws, naming which one ended, unless the wake still holds its delivery, its foreground turn, its session and its branch. */
	private assertCurrent(manager: SessionManager, input: PersistedParentInput, lease: ForegroundSubmissionLease): void {
		const origin = workerReceiptOriginFromValue(input.metadata.origin);
		if (this.closed) throw new Error("Parent input wake was stopped: its delivery closed with the session.");
		if (lease.signal.aborted || !this.foreground.ownsSubmission(lease))
			throw new Error("Parent input wake lost its foreground turn: it was aborted or replaced.");
		if (
			this.deps.getSessionManager() !== manager ||
			(origin.sessionFile !== undefined && origin.sessionFile !== persistedSessionFile(manager))
		)
			throw new Error("Parent input wake lost its original session: the session or its file changed.");
		if (!isSessionAppendAnchorCurrent(manager, origin))
			throw new Error("Parent input wake lost its original session branch.");
		if (!manager.isEntryDurableForSession(input.entryId))
			throw new Error("Parent input wake's input is not durable in this session.");
	}

	/**
	 * A wake is cut, not failed, when the session closed, an abort cancelled the foreground turn it holds, or another
	 * submission holds the foreground. Its input stays durable and pending: the drain after the next submission, or the
	 * reopened session's recovery, delivers it again.
	 */
	private wakeCut(lease?: ForegroundSubmissionLease): boolean {
		return this.closed || (lease !== undefined && (lease.signal.aborted || !this.foreground.ownsSubmission(lease)));
	}

	/** Only an unbound scheduled singleton can be retired after its wake manifest has opened. */
	private skipObsolete(manager: SessionManager, input: PersistedParentInput, opened: boolean): boolean {
		const entry = manager.getEntry(input.entryId);
		const scheduled = entry?.type === "custom_message" && entry.customType === ROUTINE_SESSION_PROMPT_TYPE;
		if ((opened && !scheduled) || !this.deps.shouldSkipPendingTurnInput?.(input)) return false;
		return manager.skipPendingParentInput(
			input.metadata.deliveryId,
			scheduled ? "obsolete_session_prompt" : "obsolete_angle",
			{ allowUnopenedTurn: true },
		);
	}

	private async drain(): Promise<void> {
		const manager = this.deps.getSessionManager();
		let contention: unknown;
		let lease: ForegroundSubmissionLease;
		try {
			lease = await this.foreground.acquireSubmission(this.abort.signal);
		} catch (error) {
			if (this.wakeCut()) return;
			throw error;
		}
		try {
			if (this.deps.hasActiveSelfCompaction?.()) return;
			let skippedAny = false;
			if (!manager.getParentInputWake() && this.deps.shouldSkipPendingTurnInput) {
				for (const pendingTurn of manager.getPendingParentInputs("turn")) {
					if (this.skipObsolete(manager, pendingTurn, false)) skippedAny = true;
				}
			}
			if (skippedAny) {
				syncSessionMessagesPreservingPrefix(this.deps.getAgent(), manager);
			}
			const wake = manager.beginParentInputWake();
			if (!wake) return;
			const pending = new Map(manager.getPendingParentInputs("turn").map((input) => [input.entryId, input]));
			const inputs = wake.inputs.map((item) => {
				const input = pending.get(item.entryId);
				if (
					!input ||
					input.metadata.deliveryId !== item.deliveryId ||
					input.metadata.payloadDigest !== item.payloadDigest
				)
					throw new Error("Parent wake no longer matches its exact accepted inputs.");
				this.assertCurrent(manager, input, lease);
				return input;
			});
			// This is an orchestration batch, never one input's goal applied to another input.
			this.goals.beginExecution(undefined);
			await this.deps.prepareHistory(lease);
			for (const input of inputs) this.assertCurrent(manager, input, lease);
			const agent = this.deps.getAgent();
			syncSessionMessagesPreservingPrefix(agent, manager);
			const selected = new Set(inputs.map((input) => input.entryId));
			const openings = agent.state.messages.filter((message) =>
				selected.has(manager.getMessageEntryId(message) ?? ""),
			);
			const opening = openings[0];
			if (openings.length !== inputs.length || opening?.role !== "custom")
				throw new Error("A parent input is missing from canonical history.");
			let retired = false;
			const runBatch = async (): Promise<void> => {
				if (!manager.getParentInputWake()?.completed) {
					// Preparing history or waiting on policy can cross a window boundary or an owner edit.
					if (inputs.length === 1 && this.skipObsolete(manager, inputs[0]!, true)) {
						retired = true;
						syncSessionMessagesPreservingPrefix(agent, manager);
						return;
					}
					// Only the run answering this batch binds its provider requests to the wake.
					// Post-turn corrections hold the submission but answer a new prompt of their own.
					const scheduled = inputs.length === 1 && opening.customType === ROUTINE_SESSION_PROMPT_TYPE;
					const stale = new Error("Scheduled session prompt became obsolete before its first request binding.");
					let refused = false;
					const deactivate = manager.activateParentInputWake(
						wake.wakeId,
						scheduled
							? () => {
									if (this.deps.shouldSkipPendingTurnInput?.(inputs[0]!)) {
										refused = true;
										throw stale;
									}
								}
							: undefined,
						scheduled
							? (bind) => {
									if (!this.deps.withScheduledPromptBinding)
										throw new Error("Scheduled prompt binding guard is unavailable.");
									// Only contention acquiring this lock is safe to retry. A write error inside
									// the callback can mean an uncertain commit, even if it has the same errno.
									let entered = false;
									try {
										this.deps.withScheduledPromptBinding(() => {
											entered = true;
											contention = undefined;
											bind();
										});
									} catch (error) {
										if (!entered && isFileLockContentionError(error)) contention = error;
										throw error;
									}
								}
							: undefined,
					);
					try {
						await this.foreground.runCommittedHistory(openings, lease, this.abort.signal);
					} catch (error) {
						if (error !== stale) throw error;
					} finally {
						deactivate();
					}
					if (contention && !refused) throw contention;
					if (refused) {
						this.assertCurrent(manager, inputs[0]!, lease);
						if (
							!manager.skipPendingParentInput(inputs[0]!.metadata.deliveryId, "obsolete_session_prompt", {
								allowUnopenedTurn: true,
							})
						)
							throw stale;
						retired = true;
						syncSessionMessagesPreservingPrefix(agent, manager);
						return;
					}
				}
				for (const input of inputs) this.assertCurrent(manager, input, lease);
				if (!manager.getParentInputWake()?.completed)
					throw new Error("Parent wake has no matching terminal provider answer.");
				if (
					!batchCarriesProactiveAngle(openings.map((message) => (message.role === "custom" ? message : undefined)))
				) {
					await this.afterTurn?.(opening, lease);
				}
			};
			await (this.deps.withWakeExecutionPolicy ? this.deps.withWakeExecutionPolicy(inputs, runBatch) : runBatch());
			if (retired) return;
			for (const input of inputs) this.assertCurrent(manager, input, lease);
			manager.settleParentInputWake(wake.wakeId);
		} catch (error) {
			if (contention && error === contention && !this.wakeCut(lease)) {
				this.bindingRetry.schedule();
				if (this.bindingRetry.pending) return;
			}
			// Blocked until another submission's epoch either way: a cut wake waits for it rather than undoing the owner's abort.
			this.blockedEpoch = lease.epoch;
			this.blocked = true;
			if (!this.wakeCut(lease)) throw error;
		} finally {
			if (!this.bindingRetry.pending) this.bindingRetry.reset();
			if (this.foreground.ownsSubmission(lease)) this.foreground.releaseSubmission(lease);
		}
	}

	private fail(error: unknown): void {
		this.blocked = true;
		const diagnostic = boundedRedactedDiagnosticText(error instanceof Error ? error.message : String(error));
		try {
			this.deps.warn(`Parent input remains pending: ${diagnostic ?? "wake unavailable"}`);
		} catch {
			/* A warning cannot erase durable pending work. */
		}
	}
}
