/**
 * Root-session binding for managed `lazygit` live cowork: starts `CoworkBridge`, owns
 * `CoworkReviewState` and `ManagedWindowManager`, auto-opens on first edit when `autoMode === "auto"`,
 * routes verdicts as steer/follow-up messages, and cleans up on session disposal.
 */

import { resolve } from "node:path";
import type {
	CoworkVerdictEvent,
	CoworkVerdictOutcome,
	ManagedWindowHandle,
	SessionCoworkFactoryHooks,
	SessionCoworkPort,
} from "../../kernel/cowork-contracts.ts";
import { createCoworkWindowToolDefinition } from "../tools/cowork-window.ts";
import { CoworkBridge } from "./bridge.ts";
import { computeFileDiffHashSync } from "./lazygit-overlay.ts";
import { ManagedWindowManager } from "./managed-window-manager.ts";
import { CoworkReviewState } from "./review-state.ts";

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

export class SessionCoworkBinding implements SessionCoworkPort {
	readonly reviewState = new CoworkReviewState();
	private readonly deps: SessionCoworkBindingDeps;
	private bridge: CoworkBridge | undefined;
	private windowManager: ManagedWindowManager | undefined;
	private readonly openedAutoRepos = new Set<string>();
	private startPromise: Promise<void> | undefined;
	private disposed = false;

	constructor(deps: SessionCoworkBindingDeps) {
		this.deps = deps;
	}

	ensureStarted(): Promise<void> {
		if (this.disposed) return Promise.resolve();
		this.startPromise ??= this._start().catch((error: unknown) => {
			this.startPromise = undefined;
			this.deps.onWarning?.(
				`Live cowork bridge could not start: ${error instanceof Error ? error.message : String(error)}`,
			);
		});
		return this.startPromise;
	}

	private async _start(): Promise<void> {
		const bridge = await CoworkBridge.start({
			agentDir: this.deps.agentDir,
			sessionId: this.deps.sessionId,
			isHeld: () => this.reviewState.snapshot().coworkHold,
			onVerdict: (event) => this.handleVerdict(event),
		});
		if (this.disposed) return void (await bridge.close());
		this.bridge = bridge;
		this.windowManager = new ManagedWindowManager({
			sessionId: this.deps.sessionId,
			agentDir: this.deps.agentDir,
			bridge,
			getSettings: this.deps.getSettings,
			...resolveCurrentPiInvocation(),
			onWarning: this.deps.onWarning,
		});
	}

	getWindowManager(): ManagedWindowManager | undefined {
		return this.windowManager;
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
		if (this.openedAutoRepos.has(target)) return;
		this.openedAutoRepos.add(target);
		void this.ensureStarted()
			.then(() => this.windowManager?.open({ kind: "diff", repoOrWorktreePath: target }))
			.then((handle: ManagedWindowHandle | undefined) => {
				if (!handle) this.openedAutoRepos.delete(target);
			})
			.catch(() => this.openedAutoRepos.delete(target));
	}

	/** Deterministic check for completion/commit gates: active blocks whose diff hash is unchanged. */
	activeBlocks(repoRoot?: string) {
		return this.reviewState.isCompletionBlocked(repoRoot ? resolve(repoRoot) : "", (root, file) =>
			computeFileDiffHashSync(root, file),
		);
	}

	createToolDefinition() {
		return createCoworkWindowToolDefinition({
			windowManager: {
				open: async (spec) => {
					await this.ensureStarted();
					if (!this.windowManager) throw new Error("Cowork window manager is unavailable.");
					return this.windowManager.open(spec);
				},
				focus: async (kind, path) => (this.windowManager ? this.windowManager.focus(kind, path) : false),
				close: async (windowId) => (this.windowManager ? this.windowManager.close(windowId) : false),
				closeAll: async () => {
					await this.windowManager?.closeAll();
				},
				status: () => this.windowManager?.status() ?? { windows: [], activeCount: 0 },
			},
			reviewState: this.reviewState,
			getCwd: this.deps.getCwd,
			getSettings: this.deps.getSettings,
			onReviewRequested: (info) =>
				this.deps.onWarning?.(`Cowork review requested for ${info.path}${info.reason ? ` (${info.reason})` : ""}.`),
		});
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		if (!this.deps.getSettings().keepOpenOnExit) await this.windowManager?.closeAll().catch(() => {});
		await this.bridge?.close().catch(() => {});
		this.windowManager = undefined;
		this.bridge = undefined;
	}
}
