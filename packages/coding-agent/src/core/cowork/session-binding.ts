/**
 * Root-session binding for managed `lazygit` live cowork: starts `CoworkBridge`, owns
 * `CoworkReviewState` and `ManagedWindowManager`, auto-opens a diff window on the first
 * code modification in a repo when configured (`auto`), routes verdicts back into the
 * root session as owner-controlled steer/follow-up messages, and tears everything down
 * cleanly on session disposal.
 */

import { resolve } from "node:path";
import type {
	CoworkSettings,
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

export type SessionCoworkBindingDeps = SessionCoworkFactoryHooks;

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
			const msg = error instanceof Error ? error.message : String(error);
			this.deps.onWarning?.(`Live cowork bridge could not start: ${msg}`);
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
		if (this.disposed) {
			await bridge.close();
			return;
		}
		this.bridge = bridge;
		this.windowManager = new ManagedWindowManager({
			sessionId: this.deps.sessionId,
			agentDir: this.deps.agentDir,
			bridge,
			getSettings: this.deps.getSettings,
		});
	}

	getWindowManager(): ManagedWindowManager | undefined {
		return this.windowManager;
	}

	handleVerdict(event: CoworkVerdictEvent): CoworkVerdictOutcome {
		const outcome = this.reviewState.applyVerdict(event);
		const scope = event.file ? `${event.file} (${event.repoRoot})` : event.repoRoot;
		if (event.verdict === "block") {
			const detail = event.reason ? `: ${event.reason}` : "";
			this.deps.onOwnerSteer(
				`[cowork block] Owner blocked ${scope}${detail}. Do not commit or declare completion until revised or accepted.`,
				event,
			);
		} else if (event.verdict === "comment") {
			this.deps.onOwnerSteer(`[cowork comment] Owner on ${scope}: ${event.note ?? event.reason ?? ""}`, event);
		} else if (event.verdict === "accept" || event.verdict === "accept_all") {
			const note = event.note ? ` (${event.note})` : "";
			this.deps.onOwnerFollowUp(`[cowork accepted] Owner accepted ${scope}${note}.`, event);
		}
		return outcome;
	}

	/** Auto-spawns or reuses one managed lazygit pane on the first code modification in a repo. */
	notifyCodeModified(repoPath?: string): void {
		if (this.disposed) return;
		const settings: CoworkSettings = this.deps.getSettings();
		if (settings.autoMode !== "auto") return;
		const target = resolve(repoPath ?? this.deps.getCwd());
		if (this.openedAutoRepos.has(target)) return;
		this.openedAutoRepos.add(target);
		void this.ensureStarted()
			.then(() => this.windowManager?.open({ kind: "diff", repoOrWorktreePath: target }))
			.then((handle: ManagedWindowHandle | undefined) => {
				if (!handle) this.openedAutoRepos.delete(target);
			})
			.catch(() => {
				this.openedAutoRepos.delete(target);
			});
	}

	/** Deterministic check for completion/commit gates: active blocks whose diff hash is unchanged. */
	activeBlocks(repoRoot?: string) {
		const target = resolve(repoRoot ?? this.deps.getCwd());
		return this.reviewState.isCompletionBlocked(target, (root, file) => computeFileDiffHashSync(root, file));
	}

	createToolDefinition() {
		return createCoworkWindowToolDefinition({
			windowManager: {
				open: async (spec) => {
					await this.ensureStarted();
					if (!this.windowManager) throw new Error("Cowork window manager is unavailable.");
					return this.windowManager.open(spec);
				},
				focus: async (kind, repoOrWorktreePath) =>
					this.windowManager ? this.windowManager.focus(kind, repoOrWorktreePath) : false,
				close: async (windowId) => (this.windowManager ? this.windowManager.close(windowId) : false),
				closeAll: async () => {
					if (this.windowManager) await this.windowManager.closeAll();
				},
				status: () => this.windowManager?.status() ?? { windows: [], activeCount: 0 },
			},
			reviewState: this.reviewState,
			getCwd: this.deps.getCwd,
			getSettings: this.deps.getSettings,
			onReviewRequested: (info) => {
				const reason = info.reason ? ` (${info.reason})` : "";
				this.deps.onWarning?.(`Cowork review requested for ${info.path}${reason}.`);
			},
		});
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		if (!this.deps.getSettings().keepOpenOnExit) {
			await this.windowManager?.closeAll().catch(() => {});
		}
		await this.bridge?.close().catch(() => {});
		this.windowManager = undefined;
		this.bridge = undefined;
	}
}
