/**
 * Root-session binding for managed `lazygit` live cowork: starts `CoworkBridge`, owns
 * `CoworkReviewState` and `ManagedWindowManager`, auto-opens on first edit when `autoMode === "auto"`,
 * routes verdicts as steer/follow-up messages, and cleans up on session disposal.
 */

import { resolve } from "node:path";
import type {
	CoworkCommandPort,
	CoworkVerdictEvent,
	CoworkVerdictOutcome,
	CoworkWindowManagerPort,
	SessionCoworkFactoryHooks,
	SessionCoworkPort,
} from "../../kernel/cowork-contracts.ts";
import { createCoworkWindowToolDefinition } from "../tools/cowork-window.ts";
import { CoworkBridge } from "./bridge.ts";
import { computeFileDiffHashSync } from "./lazygit-overlay.ts";
import { ManagedWindowManager } from "./managed-window-manager.ts";
import { CoworkReviewState } from "./review-state.ts";
import { sessionReviewStore } from "./review-store.ts";

export type SessionCoworkBindingDeps = SessionCoworkFactoryHooks & {
	readonly interactiveTty?: boolean;
};

function resolveCurrentPiInvocation(): { piExecutable: string; piArgsPrefix: string[] } {
	const entry = process.argv[1];
	const isStandaloneBun =
		typeof (process.versions as { bun?: string }).bun === "string" &&
		Boolean(entry?.startsWith("/$bunfs/") || entry?.startsWith("B:/~BUN/"));
	return isStandaloneBun || !entry
		? { piExecutable: process.execPath, piArgsPrefix: [] }
		: { piExecutable: process.execPath, piArgsPrefix: [resolve(entry)] };
}

interface CoworkSession {
	readonly id: string;
	readonly root: string | undefined;
	readonly review: CoworkReviewState;
	readonly autoRepos: Set<string>;
	starting?: Promise<void>;
	bridge?: CoworkBridge;
	manager?: ManagedWindowManager;
}

export class SessionCoworkBinding implements SessionCoworkPort {
	private readonly deps: SessionCoworkBindingDeps;
	private current?: CoworkSession;
	private retired = Promise.resolve();
	private disposed = false;

	constructor(deps: SessionCoworkBindingDeps) {
		this.deps = deps;
	}

	private session(): CoworkSession {
		if (this.disposed) throw new Error("Cowork session is disposed.");
		const id = this.deps.getSessionId?.() ?? this.deps.sessionId;
		const home = this.deps.getReviewHome?.();
		if (this.current?.id === id && this.current.root === home?.root) return this.current;
		this.retire();
		this.current = {
			id,
			root: home?.root,
			review: new CoworkReviewState(home ? sessionReviewStore(home, id) : undefined, computeFileDiffHashSync),
			autoRepos: new Set(),
		};
		return this.current;
	}

	get reviewState(): CoworkReviewState {
		return this.session().review;
	}

	ensureStarted(): Promise<void> {
		if (this.disposed) return Promise.resolve();
		const session = this.session();
		session.starting ??= this.start(session).catch((error: unknown) => {
			session.starting = undefined;
			this.deps.onWarning?.(
				`Live cowork bridge could not start: ${error instanceof Error ? error.message : String(error)}`,
			);
		});
		return session.starting;
	}

	private async start(session: CoworkSession): Promise<void> {
		await this.retired;
		if (this.current !== session) return;
		const bridge = await CoworkBridge.start({
			agentDir: this.deps.agentDir,
			sessionId: session.id,
			isHeld: () => session.review.isHeld(),
			onVerdict: (event) => {
				if (this.session() !== session) throw new Error("The cowork session has changed.");
				return this.handleVerdict(event);
			},
		});
		if (this.current !== session) return bridge.close();
		session.bridge = bridge;
		session.manager = new ManagedWindowManager({
			sessionId: session.id,
			agentDir: this.deps.agentDir,
			bridge,
			getSettings: this.deps.getSettings,
			...resolveCurrentPiInvocation(),
			onWarning: this.deps.onWarning,
		});
	}

	getWindowManager(): ManagedWindowManager | undefined {
		return this.disposed ? undefined : this.session().manager;
	}

	handleVerdict(event: CoworkVerdictEvent): CoworkVerdictOutcome {
		const outcome = this.reviewState.applyVerdict(event);
		const scope = event.file ? `${event.file} (${event.repoRoot})` : event.repoRoot;
		const text = event.note?.trim() || event.reason?.trim();
		const steer = (msg: string) => this.deps.onOwnerSteer(msg, event);
		const followUp = (msg: string) => this.deps.onOwnerFollowUp(msg, event);
		if (event.verdict === "block") {
			steer(
				`[cowork block] Owner blocked ${scope}${event.reason ? `: ${event.reason}` : ""}. Do not commit or declare completion until revised or accepted.`,
			);
		} else if (event.verdict === "comment") {
			steer(`[cowork comment] Owner on ${scope}: ${event.note ?? event.reason ?? ""}`);
		} else if (event.verdict === "accept" || event.verdict === "accept_all") {
			followUp(`[cowork accepted] Owner accepted ${scope}${event.note ? ` (${event.note})` : ""}.`);
		} else if (event.verdict === "pause") {
			steer(
				`[cowork pause] ${event.reason?.trim() || event.note?.trim() || "Paused from cowork review"}. Hold work and do not continue mutating or completing until resumed.`,
			);
		} else if (event.verdict === "resume") {
			followUp(`[cowork resume] Owner resumed cowork review${text ? `: ${text}` : ""}. Continue open work.`);
		}
		return outcome;
	}

	/** Auto-spawns or reuses one managed lazygit pane on the first code modification in a repo. */
	notifyCodeModified(repoPath?: string): void {
		if (this.disposed || this.deps.getSettings().autoMode !== "auto") return;
		if (!(this.deps.interactiveTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY))) return;
		const target = resolve(repoPath ?? this.deps.getCwd());
		const session = this.session();
		if (session.autoRepos.has(target)) return;
		session.autoRepos.add(target);
		void this.windowManager.open({ kind: "diff", repoOrWorktreePath: target }).catch((error: unknown) => {
			if (!session.manager) session.autoRepos.delete(target);
			else if (this.current === session) this.deps.onWarning?.(`Cowork auto-open failed: ${String(error)}`);
		});
	}

	/** Deterministic check for completion/commit gates: active blocks whose diff hash is unchanged. */
	activeBlocks(repoRoot?: string) {
		return this.reviewState.isCompletionBlocked(repoRoot ?? "", computeFileDiffHashSync);
	}

	private readonly windowManager: CoworkWindowManagerPort = {
		open: async (spec) => {
			const session = this.session();
			await this.ensureStarted();
			if (this.session() !== session || !session.manager) throw new Error("Cowork window manager is unavailable.");
			const handle = await session.manager.open(spec);
			if (this.session() !== session) throw new Error("The cowork session has changed.");
			return handle;
		},
		focus: async (kind, path) => this.getWindowManager()?.focus(kind, path) ?? false,
		close: async (windowId) => this.getWindowManager()?.close(windowId) ?? false,
		closeAll: async () => {
			const session = this.session();
			await session.starting;
			if (this.current === session) await session.manager?.closeAll();
		},
		status: () => this.getWindowManager()?.status() ?? { windows: [], activeCount: 0 },
	};

	readonly commandPort: CoworkCommandPort = {
		windowManager: this.windowManager,
		getSettings: () => this.deps.getSettings(),
		handleVerdict: (event) => this.handleVerdict(event),
	};

	createToolDefinition() {
		const binding = this;
		return createCoworkWindowToolDefinition({
			windowManager: this.windowManager,
			get reviewState() {
				return binding.reviewState;
			},
			getCwd: this.deps.getCwd,
			getSettings: this.deps.getSettings,
			onReviewRequested: (info) =>
				this.deps.onWarning?.(`Cowork review requested for ${info.path}${info.reason ? ` (${info.reason})` : ""}.`),
		});
	}

	private retire(): void {
		const session = this.current;
		if (!session) return;
		this.current = undefined;
		// Keep the endpoint claimed until cleanup can no longer touch a successor's overlays.
		const close = async () => {
			try {
				await session.manager?.dispose();
			} finally {
				await session.bridge?.close();
			}
		};
		this.retired = Promise.allSettled([this.retired, session.starting, close()]).then((outcomes) => {
			for (const outcome of outcomes) {
				if (outcome.status === "rejected")
					this.deps.onWarning?.(`Cowork cleanup failed: ${String(outcome.reason)}`);
			}
		});
	}

	dispose(): Promise<void> {
		this.disposed = true;
		this.retire();
		return this.retired;
	}
}
