import { copyFileSync, existsSync, constants as fsConstants, mkdirSync, unlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { defineMachine } from "../kernel/machine-spec.ts";
import { SessionManager } from "../kernel/session/session-manager.ts";
import { writeTerminalWarnings } from "../kernel/terminal-warnings.ts";
import { resolvePath } from "../utils/paths.ts";
import type { AgentSession } from "./agent-session.ts";
import type { AgentSessionRuntimeDiagnostic, AgentSessionServices } from "./agent-session-services.ts";
import { recordHeldBotStopsAtQuit } from "./bots/bot-session-registry.ts";
import { pathNotice } from "./cost/path-notice.ts";
import {
	type DiscardDisposition,
	disposeDiscardedSessionUsage,
	finishDiscardedSessionUsage,
	releaseDiscardedSessionUsage,
	routeDiscardedSessionUsage,
} from "./cost/semantic-usage-delivery.ts";
import { type CreatedSession, copyBaselineOf, countUniquePaidRows } from "./created-session.ts";
import type {
	ExtensionRunner,
	ReplacedSessionContext,
	SessionShutdownEvent,
	SessionStartEvent,
} from "./extensions/index.ts";
import { getWithSessionExtensionPath } from "./extensions/runner.ts";
import { recoverGoalUsage } from "./goals/session-goal-state.ts";
import { interfaceText } from "./language/interface-text.ts";
import { type OwnerTextRange, ownerPasteRestorer } from "./learning/owner-evidence-ledger.ts";
import {
	newSessionStorageRoots,
	retryOnSessionHomeChange,
	sessionStorageRootsOfFile,
} from "./orchestration/orchestration-homes.ts";
import { SessionBundleLeaseReleaseError, withSessionBundleLeases } from "./orchestration/session-bundle-lifecycle.ts";
import {
	refuseHostedSessionFile,
	SessionReplacementCallbackError,
	SessionReplacementRuntimeError,
} from "./orchestration/session-switch-failures.ts";
import { assertSessionCwdExists } from "./session-cwd.ts";
import { sessionLeaseTarget } from "./session-open-lease.ts";
import type { CreateAgentSessionResultPort as CreateAgentSessionResult } from "./session-runtime-ports.ts";
import {
	createRuntimeShutdownProgress,
	type RuntimeShutdownProgress,
	shutdownSessionRuntime,
	waitForProcessRuntimeShutdown,
} from "./session-shutdown.ts";

/** Result returned by runtime creation. The caller gets the created session, its cwd-bound services, and all diagnostics collected during setup. */
export interface CreateAgentSessionRuntimeResult extends CreateAgentSessionResult {
	services: AgentSessionServices;
	diagnostics: AgentSessionRuntimeDiagnostic[];
}
/** Prepared resources have no session recovery effects until the previous session has retired. */
export interface PreparedAgentSessionRuntime {
	activate(sessionManager: SessionManager, signal?: AbortSignal): Promise<CreateAgentSessionRuntimeResult>;
	dispose(): void | Promise<void>;
}

export type SessionRetirementPhase = "admission" | "shutdown";
type PrepareSessionRetirement = (phase: SessionRetirementPhase) => void;
type RuntimeLifecycle =
	| { phase: "open" | "recovery_failed" | "close_failed" | "closed" }
	| { phase: "closing"; done: Promise<void> };
interface AgentSessionRuntimeState extends Omit<CreateAgentSessionRuntimeResult, "extensionsResult"> {
	readonly shutdown: RuntimeShutdownProgress<AgentSessionRuntimeResource>;
}
/** Keep the live runner accessor, never the initial extension load result. */
function activeState(
	result: CreateAgentSessionRuntimeResult,
	stoppedResources?: Set<AgentSessionRuntimeResource>,
): AgentSessionRuntimeState {
	const { session, sessionManager, getExtensionRunner, services, diagnostics, modelFallbackMessage } = result;
	return {
		session,
		sessionManager,
		getExtensionRunner,
		services,
		diagnostics,
		modelFallbackMessage,
		// Rollback may reinstall a retired snapshot. Quit must retry only the unfinished steps.
		shutdown: createRuntimeShutdownProgress(stoppedResources),
	};
}
/** What a session resource may read about the active session; the runtime that built the session supplies it. */
export interface ActiveSessionContext {
	readonly sessionManager: SessionManager;
	readonly services: AgentSessionServices;
	/** Live: a reload replaces the session's runner, so read this per use. */
	readonly extensionRunner: ExtensionRunner;
}
/** Session-owned background runtime that must not survive a session replacement. */
export interface AgentSessionRuntimeResource {
	start(session: AgentSession, active: ActiveSessionContext): Promise<void>;
	stop(): Promise<void> | void;
}
/** A session together with the live accessor for its extension runner, as shutdown needs both. */
type RuntimeShutdownTarget = Pick<AgentSessionRuntimeState, "session" | "getExtensionRunner">;
/** Internal activation hooks used by the interactive session-resume flow. */
export interface AgentSessionSwitchOptions {
	cwdOverride?: string;
	/** Runs against the installed replacement after host rebind and before supervisors restart. */
	beforeSessionResourcesStart?: (session: AgentSession) => Promise<void> | void;
	withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
}

export {
	type CopyBaseline,
	type CreatedSession,
	countUniquePaidRows,
	DEFAULT_DISCARD_SCAN_LIMITS,
	type DiscardScanLimits,
} from "./created-session.ts";

/** A discard in progress: routed before the candidate is shut down, decided once it is shut down. */
interface PendingDiscard {
	readonly sessionManager: SessionManager;
	readonly created: CreatedSession | undefined;
}
/** A runtime factory that failed after it created the session: the session is handed back, so the runtime disposes it in full (its extensions, shell and usage owner) instead of leaking it. `cause` is the failure itself. */
export class CreatedSessionFailure extends Error {
	readonly session: AgentSession;
	readonly sessionManager: SessionManager;
	constructor(session: AgentSession, sessionManager: SessionManager, cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "CreatedSessionFailure";
		this.session = session;
		this.sessionManager = sessionManager;
	}
}
/** One owner for preparation, activation transfer and cleanup of resources the session never took. */
export function prepareAgentSessionRuntime(options: PreparedAgentSessionRuntime): PreparedAgentSessionRuntime {
	let activation: Promise<CreateAgentSessionRuntimeResult> | undefined;
	let disposal: Promise<void> | undefined;
	return {
		activate(sessionManager, signal) {
			if (disposal || activation)
				return Promise.reject(new Error("Prepared session runtime activation is unavailable."));
			activation = Promise.resolve().then(() => {
				signal?.throwIfAborted();
				return options.activate(sessionManager, signal);
			});
			return activation;
		},
		dispose() {
			if (disposal) return disposal;
			// Publish the join before any external cleanup callback can re-enter this owner.
			disposal = Promise.resolve().then(async () => {
				if (activation) {
					try {
						await activation;
						return;
					} catch (error) {
						// A handed-back session owns its resources even though activation rejected.
						if (error instanceof CreatedSessionFailure) return;
					}
				}
				await options.dispose();
			});
			return disposal;
		},
	};
}
/** Disposes a session a failed startup handed back. No runtime exists to take its warnings, so they join the error the caller shows; a failed disposal is reported with the cause rather than replacing it. */
async function disposeAbandonedSession(failure: CreatedSessionFailure): Promise<unknown> {
	const handoff: string[] = [];
	routeDiscardedSessionUsage(failure.sessionManager, (message) => handoff.push(message));
	let disposeError: unknown;
	try {
		await failure.session.disposeAndWait({ drainClosingWarnings: false });
	} catch (error: unknown) {
		disposeError = error;
	}
	// Taken after the disposal, which is what raises the session's own late warnings; the owner's handoff follows its disposal.
	handoff.push(...failure.session.takeUndeliveredWarnings());
	disposeDiscardedSessionUsage(failure.sessionManager);
	finishDiscardedSessionUsage(failure.sessionManager, "none");
	releaseDiscardedSessionUsage(failure.sessionManager);
	// The disclosures travel with both outcomes: beside the cause, and beside the cause and the disposal failure.
	const disclosures = handoff.join(" ");
	if (disposeError !== undefined) {
		return new AggregateError(
			[failure.cause, disposeError],
			`Session creation failed, and the created session could not be disposed.${disclosures.length > 0 ? ` ${disclosures}` : ""}`,
		);
	}
	if (handoff.length === 0) return failure.cause;
	const cause = failure.cause instanceof Error ? failure.cause.message : String(failure.cause);
	return new Error(`${cause} ${disclosures}`, { cause: failure.cause });
}
/** The failure a runtime factory raised, without the session it handed back. */
function unwrapCreation(error: unknown): unknown {
	return error instanceof CreatedSessionFailure ? error.cause : error;
}
interface SessionReplacementOptions {
	reason: "new" | "fork" | "resume";
	beforeSessionResourcesStart?: AgentSessionSwitchOptions["beforeSessionResourcesStart"];
	withSession?: AgentSessionSwitchOptions["withSession"];
	createdSession?: CreatedSession;
	setup?: (sessionManager: SessionManager) => Promise<void>;
}
interface NewSessionOptions {
	parentSession?: string;
	setup?: SessionReplacementOptions["setup"];
	withSession?: AgentSessionSwitchOptions["withSession"];
}
/** Prepares resources for a target cwd without constructing a session. The factory closes over process-global fixed inputs, recreates cwd-bound services for the effective cwd, and returns deferred activation. Activation resolves history-sensitive options and creates the AgentSession using its supplied manager, after the preceding session has retired. */
export type CreateAgentSessionRuntimeFactory = (options: {
	cwd: string;
	agentDir: string;
	sessionManager: SessionManager;
	sessionStartEvent?: SessionStartEvent;
}) => Promise<PreparedAgentSessionRuntime>;
/** Thrown when /import references a JSONL file path that does not exist. */
export class SessionImportFileNotFoundError extends Error {
	readonly filePath: string;
	constructor(filePath: string) {
		super(`File not found: ${filePath}`);
		this.name = "SessionImportFileNotFoundError";
		this.filePath = filePath;
	}
}
/** Cleanup can report errors even when a fully rebound session owns the runtime again. */
type RestoreOutcome =
	| { phase: "restored"; error?: AggregateError }
	| { phase: "recovery_failed"; error: unknown; undeliveredWarnings: readonly string[] };
type ReplacementState =
	| { phase: "preparing" }
	| { phase: "setup" | "acquiring" | "retiring" | "restoring" | "activating"; runtime: PreparedAgentSessionRuntime }
	| {
			phase: "rebinding" | "starting" | "committed";
			runtime: PreparedAgentSessionRuntime;
			result: CreateAgentSessionRuntimeResult;
	  }
	| { phase: "rolling_back"; failedAt: "teardown" | "activation"; cause: unknown }
	| { phase: "restored" | "recovery_failed"; failure: SessionReplacementRuntimeError };
type ReplacementPhase = ReplacementState["phase"];
const REPLACEMENT_TRANSITIONS = {
	preparing: { prepare: "setup" },
	setup: { acquire: "acquiring" },
	acquiring: { retire: "retiring" },
	retiring: { activate: "activating", rollback: "rolling_back" },
	restoring: { activate: "activating" },
	activating: { rebind: "rebinding", rollback: "rolling_back" },
	rebinding: { start: "starting", rollback: "rolling_back" },
	starting: { commit: "committed", rollback: "rolling_back" },
	committed: {},
	rolling_back: { restored: "restored", recovery_failed: "recovery_failed" },
	restored: {},
	recovery_failed: {},
} as const satisfies Record<ReplacementPhase, Partial<Record<string, ReplacementPhase>>>;
type ReplacementEvent = {
	[P in ReplacementPhase]: keyof (typeof REPLACEMENT_TRANSITIONS)[P];
}[ReplacementPhase];
export const SESSION_REPLACEMENT_MACHINE = defineMachine<ReplacementPhase, ReplacementEvent>({
	name: "session-replacement",
	states: Object.keys(REPLACEMENT_TRANSITIONS) as ReplacementPhase[],
	initial: "preparing",
	transitions: REPLACEMENT_TRANSITIONS,
});
/** One attempt under the runtime's admission lock. A restore already owns the original bundle leases. */
class SessionReplacement {
	readonly sessionManager: SessionManager;
	private state: ReplacementState;
	constructor(sessionManager: SessionManager, restore?: PreparedAgentSessionRuntime) {
		this.sessionManager = sessionManager;
		this.state = restore ? { phase: "restoring", runtime: restore } : { phase: "preparing" };
	}
	get current(): Readonly<ReplacementState> {
		return this.state;
	}
	private require<P extends ReplacementPhase>(ev: ReplacementEvent, msg: string, cause?: { cause?: unknown }) {
		if (!SESSION_REPLACEMENT_MACHINE.next(this.state.phase, ev)) throw new Error(msg, cause);
		return this.state as {
			[K in P]: ReplacementState extends infer S
				? S extends { phase: infer Q }
					? K extends Q
						? S
						: never
					: never
				: never;
		}[P];
	}
	prepared(runtime: PreparedAgentSessionRuntime): void {
		this.require<"preparing">("prepare", "Replacement is already prepared.");
		this.state = { phase: "setup", runtime };
	}
	acquire(): void {
		this.state = { ...this.require<"setup">("acquire", "Replacement setup is incomplete."), phase: "acquiring" };
	}
	retire(): void {
		const prev = this.require<"acquiring">("retire", "Replacement does not own its leases.");
		this.state = { ...prev, phase: "retiring" };
	}
	activate(): PreparedAgentSessionRuntime {
		const prev = this.require<"retiring" | "restoring">("activate", "Replacement cannot activate before retirement.");
		this.state = { phase: "activating", runtime: prev.runtime };
		return prev.runtime;
	}
	rebind(result: CreateAgentSessionRuntimeResult): void {
		// Take ownership before checking cancellation, even if the host will never install this result.
		const prev = this.require<"activating">("rebind", "Replacement is not activating.");
		this.state = { ...prev, phase: "rebinding", result };
	}
	startResources(): void {
		this.state = { ...this.require<"rebinding">("start", "Replacement has not rebound."), phase: "starting" };
	}
	commit(signal: AbortSignal): void {
		const prev = this.require<"starting">("commit", "Replacement resources have not started.");
		signal.throwIfAborted();
		this.state = { ...prev, phase: "committed" };
	}
	beginRollback(cause: unknown) {
		const failed = this.require<"retiring" | "activating" | "rebinding" | "starting">(
			"rollback",
			"Replacement is outside the rollback boundary.",
			{ cause },
		);
		this.state = { phase: "rolling_back", failedAt: failed.phase === "retiring" ? "teardown" : "activation", cause };
		return {
			sessionManager: this.sessionManager,
			runtime: failed.runtime,
			result: "result" in failed ? failed.result : undefined,
			handedSession:
				failed.phase === "activating" && cause instanceof CreatedSessionFailure ? cause.session : undefined,
		};
	}
	finishRollback(recovery: RestoreOutcome): SessionReplacementRuntimeError {
		const prev = this.require<"rolling_back">(recovery.phase, "Replacement is not rolling back.");
		const failure = new SessionReplacementRuntimeError(
			prev.failedAt,
			prev.cause,
			recovery.phase === "restored",
			recovery.error,
			recovery.phase === "recovery_failed" ? recovery.undeliveredWarnings : undefined,
		);
		this.state = { phase: recovery.phase, failure };
		return failure;
	}
}
/** What a fork did, and the user message text it puts back in the editor for a fork before that message. */
export interface ForkResult {
	cancelled: boolean;
	selectedText?: string;
	/** Ranges of `selectedText` the owner pasted, restored from the message's owner evidence (`ownerPasteRestorer`). */
	pasted?: readonly OwnerTextRange[];
}
function extractUserMessageText(content: string | Array<{ type: string; text?: string }>): string {
	if (typeof content === "string") {
		return content;
	}
	return content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("");
}
/** Owns the current AgentSession plus its cwd-bound services. Session replacement methods prepare resources before retiring the current session, then construct its successor. Preparation failure leaves the working session active. */
export class AgentSessionRuntime implements ActiveSessionContext {
	private rebindSession?: (session: AgentSession) => Promise<void>;
	private beforeSessionInvalidate?: () => void;
	private prepareSessionRetirement?: PrepareSessionRetirement;
	private active: AgentSessionRuntimeState;
	private readonly createRuntime: CreateAgentSessionRuntimeFactory;
	/** Receives the warnings of a session that ended on quit: no live session is left to show them. */
	private readonly terminalWarnings: (warnings: readonly string[]) => void;
	/** Warnings of discarded sessions, delivered on the live session once one exists. */
	private readonly discardedWarnings: string[] = [];
	/** Discarded candidates whose own held warnings are taken once they are shut down. */
	private readonly discardedSessions: AgentSession[] = [];
	/** Discarded candidates whose owners still route warnings here, until the final take. */
	private readonly discardedManagers: SessionManager[] = [];
	private _replacementInFlight: Promise<unknown> | undefined;
	private lifecycle: RuntimeLifecycle = { phase: "open" };
	private readonly replacementActivation = new AbortController();
	private readonly sessionResources: AgentSessionRuntimeResource[] = [];
	constructor(
		initial: CreateAgentSessionRuntimeResult,
		createRuntime: CreateAgentSessionRuntimeFactory,
		terminalWarnings: (warnings: readonly string[]) => void,
	) {
		this.active = activeState(initial);
		this.createRuntime = createRuntime;
		this.terminalWarnings = terminalWarnings;
	}
	get services(): AgentSessionServices {
		return this.active.services;
	}
	get session(): AgentSession {
		return this.active.session;
	}
	/** The current session's manager; replaced together with the session. */
	get sessionManager(): SessionManager {
		return this.active.sessionManager;
	}
	/** The current session's extension runner; a reload swaps it, so read it per use. */
	get extensionRunner(): ExtensionRunner {
		return this.active.getExtensionRunner();
	}
	get cwd(): string {
		return this.active.services.cwd;
	}
	get diagnostics(): readonly AgentSessionRuntimeDiagnostic[] {
		return this.active.diagnostics;
	}
	get modelFallbackMessage(): string | undefined {
		return this.active.modelFallbackMessage;
	}
	/** True from replacement admission until rebind and replacement callbacks have settled. */
	get isReplacing(): boolean {
		return this._replacementInFlight !== undefined;
	}
	setRebindSession(rebindSession?: (session: AgentSession) => Promise<void>): void {
		this.rebindSession = rebindSession;
	}
	/** Set a synchronous callback that runs after `session_shutdown` handlers finish but before the current session is invalidated. This is for host-owned UI teardown that must not yield to the event loop, such as detaching extension-provided TUI components before the old extension context becomes stale. Input preservation also runs under the replacement leases, while a failed transfer can still veto retirement. */
	setBeforeSessionInvalidate(
		beforeSessionInvalidate?: () => void,
		prepareSessionRetirement?: PrepareSessionRetirement,
	): void {
		this.beforeSessionInvalidate = beforeSessionInvalidate;
		this.prepareSessionRetirement = prepareSessionRetirement;
	}
	/** Register a resource whose lifecycle follows the active session (supervisors, watchers). */
	registerSessionResource(resource: AgentSessionRuntimeResource): void {
		if (this.sessionResources.includes(resource)) return;
		this.sessionResources.push(resource);
	}
	private async emitBeforeSwitch(
		reason: "new" | "resume",
		targetSessionFile?: string,
	): Promise<{ cancelled: boolean }> {
		const runner = this.extensionRunner;
		if (!runner.hasHandlers("session_before_switch")) {
			return { cancelled: false };
		}
		const result = await runner.emit({
			type: "session_before_switch",
			reason,
			targetSessionFile,
		});
		return { cancelled: result?.cancel === true };
	}
	private async emitBeforeFork(
		entryId: string,
		options: { position: "before" | "at" },
	): Promise<{ cancelled: boolean }> {
		const runner = this.extensionRunner;
		if (!runner.hasHandlers("session_before_fork")) {
			return { cancelled: false };
		}
		const result = await runner.emit({
			type: "session_before_fork",
			entryId,
			...options,
		});
		return { cancelled: result?.cancel === true };
	}
	private async teardownCurrent(reason: SessionShutdownEvent["reason"], targetSessionFile?: string): Promise<void> {
		const errors = await this.shutdownRuntime(this.active, reason, targetSessionFile);
		// Replacements pass warnings to their successor. On quit only the terminal sink remains.
		const quitting = reason === "quit";
		const stops = quitting ? recordHeldBotStopsAtQuit(this.services.agentDir) : [];
		this.discardedWarnings.push(...this.session.takeUndeliveredWarnings(), ...stops);
		if (quitting) this.terminalWarnings(this.takeDiscardedWarnings());
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1)
			throw new AggregateError(
				errors,
				quitting ? "Session runtime disposal failed." : "Session runtime teardown failed.",
			);
	}
	private discardPrepared(session: AgentSession): Promise<void> {
		return session.disposeAndWait({ drainClosingWarnings: false });
	}
	/** Removes the created session file of a rejected replacement, best effort. Only the file goes: its usage-journal sidecar holds paid usage with no canonical row, so it stays as unmatched recovery evidence, and its owner's handoff names it. */
	private removeCreatedSessionFile(sessionFile: string | undefined): void {
		if (!sessionFile || sessionFile === this.session.sessionFile) return;
		try {
			unlinkSync(sessionFile);
		} catch {
			// Best-effort rollback of an artifact created solely for the rejected replacement.
		}
	}
	/** Routes a discarded candidate's warnings to the surviving session: its owner's handoff once its file is decided, and the warnings its own lifecycle holds (raised before this route, or during its shutdown) when they are taken. */
	private beginDiscard(candidate: {
		session?: AgentSession;
		sessionManager: SessionManager;
		created?: CreatedSession;
	}): PendingDiscard {
		if (candidate.session) this.discardedSessions.push(candidate.session);
		this.discardedManagers.push(candidate.sessionManager);
		routeDiscardedSessionUsage(candidate.sessionManager, (message) => this.discardedWarnings.push(message));
		return { sessionManager: candidate.sessionManager, created: candidate.created };
	}
	/** Decides a discard's file once the candidate is shut down, so the rows its final pass persisted count as kept. The file goes only when it is readable and holds no paid row appended after its copy; otherwise it stays, with a notice naming why. The owner's handoff is produced with the same disposition. */
	private finishDiscard(discard: PendingDiscard): void {
		const { created, sessionManager } = discard;
		disposeDiscardedSessionUsage(sessionManager);
		if (created === undefined) {
			finishDiscardedSessionUsage(sessionManager, "none");
			return;
		}
		const path = sessionManager.getSessionFile();
		const counted = countUniquePaidRows(created);
		const disposition: DiscardDisposition = "unknown" in counted || counted.rows > 0 ? "kept" : "removed";
		finishDiscardedSessionUsage(sessionManager, disposition);
		if (disposition === "removed") this.removeCreatedSessionFile(path);
		else if (path !== undefined) {
			this.discardedWarnings.push(
				"unknown" in counted
					? pathNotice(
							"Usage handoff: the paid usage rows of ",
							path,
							` could not be counted (${counted.unknown}), so this rejected replacement's session file is kept as recovery evidence.`,
						)
					: pathNotice(
							`Usage handoff: ${counted.rows} paid usage row(s) are present in `,
							path,
							", a session file of a rejected replacement kept as recovery evidence; rows copied from a source session may also be recorded there.",
						),
			);
		}
	}
	/** Delivers the routed warnings on the live session: called only once a live session exists to receive them. */
	private flushDiscardedWarnings(): void {
		for (const message of this.takeDiscardedWarnings()) this.session.emitHostWarning(message);
	}
	/** Every routed warning, in the order it was raised or taken; a session's held warnings are taken once. */
	private takeDiscardedWarnings(): string[] {
		for (const session of this.discardedSessions.splice(0)) {
			this.discardedWarnings.push(...session.takeUndeliveredWarnings());
		}
		// The final take ends the route: a late warning of a discarded owner is held by that owner, not shown at a later flush.
		for (const manager of this.discardedManagers.splice(0)) releaseDiscardedSessionUsage(manager);
		return this.discardedWarnings.splice(0);
	}
	/** Discards a candidate that never became active. Its owner is routed to the live session first; a session a failed factory handed back is then disposed in full (through the path discardPrepared uses); last, its file is decided: removed, or kept when it holds paid rows appended after its copy. If the disposal itself fails, both failures are reported. */
	private async discardCreatedSession(
		sessionManager: SessionManager,
		created: CreatedSession | undefined,
		error: unknown,
		prepared?: PreparedAgentSessionRuntime,
	): Promise<void> {
		const session = error instanceof CreatedSessionFailure ? error.session : undefined;
		const discard = this.beginDiscard({ session, sessionManager, created });
		let disposalError: unknown;
		if (session) {
			try {
				await this.discardPrepared(session);
			} catch (failure: unknown) {
				disposalError = failure;
			}
		}
		if (prepared) {
			try {
				await prepared.dispose();
			} catch (failure: unknown) {
				disposalError =
					disposalError === undefined
						? failure
						: new AggregateError([disposalError, failure], "Prepared runtime cleanup failed.");
			}
		}
		this.finishDiscard(discard);
		this.flushDiscardedWarnings();
		if (disposalError !== undefined) {
			throw new AggregateError(
				[unwrapCreation(error), disposalError],
				"Session creation failed, and the created session could not be disposed.",
			);
		}
	}
	/** Preparation and optional setup run before acquiring leases or retiring the active session. */
	private async replaceSession(sessionManager: SessionManager, options: SessionReplacementOptions): Promise<void> {
		const replacement = new SessionReplacement(sessionManager);
		try {
			this.assertReplacementOpen();
			const runtime = await this.createRuntime({
				cwd: sessionManager.getCwd(),
				agentDir: this.services.agentDir,
				sessionManager,
				sessionStartEvent: {
					type: "session_start",
					reason: options.reason,
					previousSessionFile: this.session.sessionFile,
				},
			});
			replacement.prepared(runtime);
			this.assertReplacementOpen();
			if (options.setup) await options.setup(sessionManager);
			const previous = { ...this.active, diagnostics: [...this.active.diagnostics] };
			replacement.acquire();
			this.assertReplacementOpen();
			const targetSessionFile = sessionManager.getSessionFile();
			// Only the session being opened is refused while a channel or bot host holds it, and releases a cleanup of it.
			const held = [previous.sessionManager, sessionManager].flatMap((manager) => {
				const target = sessionLeaseTarget(manager);
				return target ? [{ ...target, opening: manager === sessionManager }] : [];
			});
			return await withSessionBundleLeases(held, async () => {
				this.assertReplacementOpen();
				this.prepareSessionRetirement?.("admission");
				this.assertReplacementOpen();
				replacement.retire();
				try {
					await this.teardownCurrent(options.reason, targetSessionFile);
					await this.activateReplacement(replacement, previous.sessionManager, options);
				} catch (error: unknown) {
					const failed = replacement.beginRollback(error);
					const restore = await this.restorePreviousAfterRuntimeFailure(previous, failed, options);
					throw replacement.finishRollback(restore);
				}
				try {
					this.flushDiscardedWarnings();
					if (!this.replacementActivation.signal.aborted && options.withSession) {
						await options.withSession(
							this.session.createReplacedSessionContext(getWithSessionExtensionPath(options.withSession)),
						);
					}
				} catch (callbackError) {
					throw new SessionReplacementCallbackError(callbackError);
				}
			});
		} catch (error) {
			const state = replacement.current;
			if (state.phase === "preparing" || state.phase === "setup" || state.phase === "acquiring") {
				const prepared = state.phase === "preparing" ? undefined : state.runtime;
				const { signal } = this.replacementActivation;
				const admission = state.phase === "acquiring" || (signal.aborted && signal.reason === error);
				let failure = error;
				try {
					await this.discardCreatedSession(sessionManager, options.createdSession, error, prepared);
				} catch (cleanupError) {
					if (!admission) throw cleanupError;
					failure = new AggregateError(
						[error, cleanupError],
						"Preparing the new session failed, and cleaning up after it failed too.",
					);
				}
				if (admission) throw new SessionReplacementRuntimeError("admission", failure, true);
				throw prepared ? error : unwrapCreation(error);
			}
			if (state.phase === "committed" && error instanceof SessionBundleLeaseReleaseError)
				throw new SessionReplacementCallbackError(error, "releasing the session's in-use claim");
			if (
				(state.phase === "restored" || state.phase === "recovery_failed") &&
				error instanceof SessionBundleLeaseReleaseError
			) {
				throw new SessionReplacementRuntimeError(
					state.failure.phase,
					error,
					state.failure.recovered,
					state.failure.recoveryError,
					state.failure.undeliveredWarnings,
				);
			}
			throw error;
		}
	}
	private assertReplacementOpen(): void {
		this.replacementActivation.signal.throwIfAborted();
	}
	private async activateReplacement(
		replacement: SessionReplacement,
		retired: SessionManager,
		options?: SessionReplacementOptions,
	): Promise<void> {
		const runtime = replacement.activate();
		const { sessionManager } = replacement;
		this.assertReplacementOpen();
		// In either direction the retired owner may have committed after the incoming view was loaded.
		const file = sessionManager.getSessionFile();
		if (file && file === retired.getSessionFile() && existsSync(file)) sessionManager.setSessionFile(file);
		// Reconcile the retired owner's journal before the new session reads its budgets, even for a completed goal.
		recoverGoalUsage(retired, sessionManager);
		const result = await runtime.activate(sessionManager, this.replacementActivation.signal);
		replacement.rebind(result);
		this.assertReplacementOpen();
		// The same resource objects survive a rollback. Their current stop status must survive it too.
		const { stoppedResources } = this.active.shutdown;
		this.active = activeState(result, stoppedResources);
		this.assertReplacementOpen();
		if (this.rebindSession) await this.rebindSession(this.session);
		this.assertReplacementOpen();
		await options?.beforeSessionResourcesStart?.(this.session);
		replacement.startResources();
		for (const resource of this.sessionResources) {
			this.assertReplacementOpen();
			stoppedResources.delete(resource); // A rejected start can already own a partial installation.
			await resource.start(this.session, this);
		}
		replacement.commit(this.replacementActivation.signal);
	}
	private async restorePreviousAfterRuntimeFailure(
		previous: AgentSessionRuntimeState,
		failed: ReturnType<SessionReplacement["beginRollback"]>,
		options: SessionReplacementOptions,
	): Promise<RestoreOutcome> {
		// The candidate's owner handoff is produced when shutdown disposes it: it is routed before that, and delivered once the
		// restored session is live (the previous session was disposed at the commit boundary).
		const discard = this.beginDiscard({
			session: failed.result?.session ?? failed.handedSession,
			sessionManager: failed.sessionManager,
			created: options.createdSession,
		});
		const cleanupErrors: unknown[] = [];
		const finishDiscard = (pending: PendingDiscard) => {
			try {
				this.finishDiscard(pending);
			} catch (error) {
				cleanupErrors.push(error);
			}
		};
		if (failed.result) {
			cleanupErrors.push(
				...(await this.shutdownRuntime(failed.result, options.reason, previous.session.sessionFile)),
			);
		} else if (failed.handedSession) {
			try {
				await this.discardPrepared(failed.handedSession);
			} catch (error) {
				cleanupErrors.push(error);
			}
		}
		try {
			await failed.runtime.dispose();
		} catch (error) {
			cleanupErrors.push(error);
		}
		// The old AgentSession was disposed at the commit boundary, but its SessionManager remains the
		// durable reconstruction source. Restore the old snapshot temporarily so rollback-only artifact
		// cleanup cannot mistake the failed candidate for the active session.
		this.active = previous;
		finishDiscard(discard);
		let restoration: SessionReplacement | undefined;
		try {
			this.assertReplacementOpen();
			const runtime = await this.createRuntime({
				cwd: previous.services.cwd,
				agentDir: previous.services.agentDir,
				sessionManager: previous.sessionManager,
				sessionStartEvent: {
					type: "session_start",
					reason: "resume",
					previousSessionFile: failed.sessionManager.getSessionFile(),
				},
			});
			restoration = new SessionReplacement(previous.sessionManager, runtime);
			await this.activateReplacement(restoration, failed.sessionManager);
		} catch (recoveryError: unknown) {
			const state = restoration?.current;
			const restored = state && "result" in state ? state.result : undefined;
			if (restored) {
				// The restored session shuts down with the rollback: its held warnings and owner handoff are collected like a discard's.
				const restoredDiscard = this.beginDiscard({
					session: restored.session,
					sessionManager: restored.sessionManager,
				});
				cleanupErrors.push(
					...(await this.shutdownRuntime(restored, "resume", failed.sessionManager.getSessionFile())),
				);
				finishDiscard(restoredDiscard);
			} else if (recoveryError instanceof CreatedSessionFailure) {
				// The restore factory created the session before it failed: that session is handed back, so it is disposed here.
				const handedBack = this.beginDiscard({
					session: recoveryError.session,
					sessionManager: recoveryError.sessionManager,
				});
				try {
					await this.discardPrepared(recoveryError.session);
				} catch (disposeError: unknown) {
					cleanupErrors.push(disposeError);
				}
				finishDiscard(handedBack);
			}
			if (state && "runtime" in state) {
				try {
					await state.runtime.dispose();
				} catch (error) {
					cleanupErrors.push(error);
				}
			}
			this.active = previous;
			// The snapshot supports final cleanup only. A concurrent quit already owns admission.
			if (this.lifecycle.phase === "open") this.lifecycle = { phase: "recovery_failed" };
			// No restored session survives this failure: the routed warnings travel with the error the host renders.
			return {
				phase: "recovery_failed",
				error:
					cleanupErrors.length > 0
						? new AggregateError(
								[...cleanupErrors, unwrapCreation(recoveryError)],
								"Session rollback and cleanup failed.",
							)
						: unwrapCreation(recoveryError),
				undeliveredWarnings: this.takeDiscardedWarnings(),
			};
		}
		// A warning sink can fail after the restored runtime has committed.
		try {
			this.flushDiscardedWarnings();
		} catch (error) {
			cleanupErrors.push(error);
		}
		if (!cleanupErrors.length) return { phase: "restored" };
		return {
			phase: "restored",
			error: new AggregateError(
				cleanupErrors,
				"The previous session was restored, but failed replacement cleanup was incomplete.",
			),
		};
	}
	/** Quit has no admission step. Also collect any input returned during an asynchronous teardown. */
	private invalidateHost(): void {
		try {
			this.prepareSessionRetirement?.("shutdown");
		} finally {
			this.beforeSessionInvalidate?.();
		}
	}
	private shutdownRuntime(
		target: RuntimeShutdownTarget,
		reason: SessionShutdownEvent["reason"],
		targetSessionFile: string | undefined,
	): Promise<unknown[]> {
		// A factory can finish after cancellation. Its session never owned host resources.
		const installed = this.session === target.session;
		return shutdownSessionRuntime(target, reason, targetSessionFile, {
			resources: installed ? this.sessionResources : [],
			invalidateHost: installed ? () => this.invalidateHost() : undefined,
			progress: installed ? this.active.shutdown : undefined,
		});
	}
	private runSessionReplacement<T>(operation: () => Promise<T>): Promise<T> {
		if (this.lifecycle.phase === "recovery_failed")
			return Promise.reject(new Error(interfaceText().sessions.replacement.restartRequired));
		if (this.lifecycle.phase !== "open") {
			return Promise.reject(new Error("The session runtime has already been disposed."));
		}
		if (this._replacementInFlight) {
			return Promise.reject(new Error("A session replacement is already in progress."));
		}
		const replacement = Promise.resolve().then(operation);
		this._replacementInFlight = replacement;
		return replacement.finally(() => {
			if (this._replacementInFlight === replacement) this._replacementInFlight = undefined;
		});
	}
	async switchSession(sessionPath: string, options?: AgentSessionSwitchOptions): Promise<{ cancelled: boolean }> {
		return this.runSessionReplacement(() => this.switchSessionUnserialized(sessionPath, options));
	}
	private async switchSessionUnserialized(
		sessionPath: string,
		options?: AgentSessionSwitchOptions,
	): Promise<{ cancelled: boolean }> {
		const roots = sessionStorageRootsOfFile(this.services.agentDir, sessionPath);
		refuseHostedSessionFile(roots, sessionPath);
		const beforeResult = await this.emitBeforeSwitch("resume", sessionPath);
		if (beforeResult.cancelled) {
			return beforeResult;
		}
		const sessionManager = SessionManager.open(sessionPath, roots, undefined, options?.cwdOverride);
		assertSessionCwdExists(sessionManager, this.cwd);
		await retryOnSessionHomeChange(sessionManager, (manager) =>
			this.replaceSession(manager, {
				reason: "resume",
				beforeSessionResourcesStart: options?.beforeSessionResourcesStart,
				withSession: options?.withSession,
			}),
		);
		return { cancelled: false };
	}
	/** New sessions and forks inherit persistence. Only a nonempty persisted fork reads a source file. */
	private createChildSession(parentSession?: string, leafId?: string | null): CreatedSession {
		const current = this.sessionManager;
		const persisted = current.isPersisted();
		const sessionDir = current.getSessionDir();
		const roots = current.getStorageRoots();
		const childRoots = persisted ? newSessionStorageRoots(roots, sessionDir) : roots;
		if (!leafId) {
			const sessionManager = persisted
				? SessionManager.create(this.cwd, childRoots, sessionDir, parentSession ? { parentSession } : undefined)
				: SessionManager.inMemory(childRoots, this.cwd);
			if (!persisted && parentSession) sessionManager.newSession({ parentSession });
			return { sessionManager, copyBaseline: undefined };
		}
		let source = current;
		if (persisted) {
			if (!parentSession || !existsSync(parentSession)) {
				throw new Error(
					"This session has not been saved yet. Wait for the first assistant response before cloning or forking it.",
				);
			}
			source = SessionManager.open(parentSession, roots, sessionDir);
		}
		const sessionManager = source.createBranchedSessionManager(leafId, childRoots);
		const file = sessionManager.getSessionFile();
		if (persisted && !file) throw new Error("Failed to create forked session");
		return { sessionManager, copyBaseline: copyBaselineOf(file) };
	}
	async newSession(options?: NewSessionOptions): Promise<{ cancelled: boolean }> {
		return this.runSessionReplacement(async () => {
			const before = await this.emitBeforeSwitch("new");
			if (before.cancelled) return before;
			const createdSession = this.createChildSession(options?.parentSession);
			await this.replaceSession(createdSession.sessionManager, {
				reason: "new",
				createdSession,
				setup: options?.setup,
				withSession: options?.withSession,
			});
			return { cancelled: false };
		});
	}
	async fork(
		entryId: string,
		options?: { position?: "before" | "at"; withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	): Promise<ForkResult> {
		return this.runSessionReplacement(() => this.forkUnserialized(entryId, options));
	}
	private async forkUnserialized(
		entryId: string,
		options?: { position?: "before" | "at"; withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	): Promise<ForkResult> {
		const position = options?.position ?? "before";
		const beforeResult = await this.emitBeforeFork(entryId, { position });
		if (beforeResult.cancelled) {
			return { cancelled: true };
		}
		let targetLeafId: string | null;
		let selected: Pick<ForkResult, "selectedText" | "pasted"> = {};
		const selectedEntry = this.sessionManager.getEntry(entryId);
		if (!selectedEntry) {
			throw new Error("Invalid entry ID for forking");
		}
		if (position === "at") {
			targetLeafId = selectedEntry.id;
		} else {
			if (selectedEntry.type !== "message" || selectedEntry.message.role !== "user") {
				throw new Error("Invalid entry ID for forking");
			}
			targetLeafId = selectedEntry.parentId;
			const selectedText = extractUserMessageText(selectedEntry.message.content);
			// Read from this session's entries, before the fork replaces it: the message's owner evidence is not copied.
			const pasted = ownerPasteRestorer(this.sessionManager.getEntries())(entryId, selectedText);
			selected = { selectedText, ...(pasted ? { pasted } : {}) };
		}
		const parent = this.session.sessionFile;
		if (this.sessionManager.isPersisted() && !parent) throw new Error("Persisted session is missing a session file");
		const createdSession = this.createChildSession(parent, targetLeafId);
		await this.replaceSession(createdSession.sessionManager, {
			reason: "fork",
			createdSession,
			withSession: options?.withSession,
		});
		return { cancelled: false, ...selected };
	}
	/**
	 * Import a session JSONL file and switch runtime state to the imported session.
	 *
	 * @returns `{ cancelled: true }` when cancelled by `session_before_switch`, otherwise `{ cancelled: false }`.
	 * @throws {SessionImportFileNotFoundError} When the input path does not exist.
	 * @throws {MissingSessionCwdError} When the imported session cwd cannot be resolved and no override is provided.
	 */
	async importFromJsonl(inputPath: string, cwdOverride?: string): Promise<{ cancelled: boolean }> {
		return this.runSessionReplacement(() => this.importFromJsonlUnserialized(inputPath, cwdOverride));
	}
	private async importFromJsonlUnserialized(inputPath: string, cwdOverride?: string): Promise<{ cancelled: boolean }> {
		const resolvedPath = resolvePath(inputPath);
		if (!existsSync(resolvedPath)) {
			throw new SessionImportFileNotFoundError(resolvedPath);
		}
		const roots = this.sessionManager.getStorageRoots();
		refuseHostedSessionFile(roots, resolvedPath);
		const sessionDir = this.sessionManager.getSessionDir();
		const destinationPath = join(sessionDir, basename(resolvedPath));
		const beforeResult = await this.emitBeforeSwitch("resume", destinationPath);
		if (beforeResult.cancelled) {
			return beforeResult;
		}
		let copied = false;
		if (resolve(destinationPath) !== resolvedPath) {
			if (!existsSync(sessionDir)) mkdirSync(sessionDir, { recursive: true });
			copyFileSync(resolvedPath, destinationPath, fsConstants.COPYFILE_EXCL);
			copied = true;
		}
		let sessionManager: SessionManager;
		try {
			const copyRoots = sessionStorageRootsOfFile(this.services.agentDir, destinationPath);
			sessionManager = SessionManager.open(destinationPath, copyRoots, sessionDir, cwdOverride);
			assertSessionCwdExists(sessionManager, this.cwd);
		} catch (error) {
			if (copied) this.removeCreatedSessionFile(destinationPath);
			throw error;
		}
		// Taken once open has settled the copy (a migrating open rewrites the file), so every copied row lies before it.
		await this.replaceSession(sessionManager, {
			reason: "resume",
			createdSession: copied ? { sessionManager, copyBaseline: copyBaselineOf(destinationPath) } : undefined,
		});
		return { cancelled: false };
	}
	/** The process may stop waiting after closing admission; the runtime still owns physical cleanup. */
	dispose(options?: { remainingMs: number }): Promise<void> {
		const done = this.disposeRuntime();
		if (!options) return done;
		return waitForProcessRuntimeShutdown(done, options.remainingMs, () => this.active.session.dispose());
	}
	private disposeRuntime(): Promise<void> {
		if (this.lifecycle.phase === "closing") return this.lifecycle.done;
		if (this.lifecycle.phase === "closed") return Promise.resolve();
		const replacement = this._replacementInFlight;
		// Close admission before an abort listener or teardown hook can request another replacement.
		const done = Promise.resolve().then(async () => {
			if (replacement) {
				try {
					await replacement;
				} catch {
					// Replacement already reports its own error; dispose whichever runtime it left active.
				}
			}
			try {
				await this.teardownCurrent("quit");
				this.lifecycle = { phase: "closed" };
			} catch (error) {
				this.lifecycle = { phase: "close_failed" };
				throw error;
			}
		});
		this.lifecycle = { phase: "closing", done };
		// A deadline bounds the wait. Every close must stop unfinished activation before it can commit.
		if (replacement) this.replacementActivation.abort(new Error("Process shutdown interrupted session replacement"));
		return done;
	}
}
/** Create the initial runtime from a runtime factory and initial session target. The same factory is stored on the returned AgentSessionRuntime and reused for later /new, /resume, /fork, and import flows. */
export async function createAgentSessionRuntime(
	createRuntime: CreateAgentSessionRuntimeFactory,
	options: {
		cwd: string;
		agentDir: string;
		sessionManager: SessionManager;
		sessionStartEvent?: SessionStartEvent;
		/** Shows the warnings of a session that ended on quit. Defaults to stderr (see writeTerminalWarnings). */
		onTerminalWarnings?: (warnings: readonly string[]) => void;
	},
): Promise<AgentSessionRuntime> {
	assertSessionCwdExists(options.sessionManager, options.cwd);
	let result: CreateAgentSessionRuntimeResult;
	let prepared: PreparedAgentSessionRuntime | undefined;
	try {
		prepared = await createRuntime(options);
		result = await prepared.activate(options.sessionManager);
	} catch (error: unknown) {
		const failure = error instanceof CreatedSessionFailure ? await disposeAbandonedSession(error) : error;
		try {
			await prepared?.dispose();
		} catch (cleanupError) {
			throw new AggregateError([failure, cleanupError], "Session creation and prepared resource cleanup failed.");
		}
		throw failure;
	}
	return new AgentSessionRuntime(result, createRuntime, options.onTerminalWarnings ?? writeTerminalWarnings);
}
