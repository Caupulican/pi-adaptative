/**
 * Pure Layer 0 contracts for live cowork review state, verdict events, settings, and managed window handles.
 * Zero imports from outer layers so every surface shares one minimal contract.
 */

import type { OrchestrationHome } from "./session/session-bundle-paths.ts";

export type CoworkVerdictKind = "accept" | "accept_all" | "block" | "comment" | "pause" | "resume";

export interface CoworkVerdictEvent {
	readonly verdict: CoworkVerdictKind;
	readonly repoRoot: string;
	readonly worktreePath?: string;
	readonly file?: string;
	readonly diffHash?: string;
	readonly reason?: string;
	readonly note?: string;
	readonly agentId?: string;
	readonly windowId?: string;
	readonly at: number;
}

export interface CoworkBlockRecord {
	readonly repoRoot: string;
	readonly worktreePath?: string;
	readonly file: string;
	readonly diffHash: string;
	readonly reason: string;
	readonly agentId?: string;
	readonly at: number;
}

export interface CoworkVerdictOutcome {
	readonly verdict: CoworkVerdictKind;
	readonly acceptedFiles: string[];
	readonly clearedBlocks: string[];
	readonly blockedFile?: string;
	readonly coworkHold: boolean;
	readonly holdReason?: string;
}

export interface CoworkReviewSnapshot {
	readonly acceptedCount: number;
	readonly acceptedHashes: Record<string, string>;
	readonly blockedFiles: CoworkBlockRecord[];
	readonly coworkHold: boolean;
	readonly holdReason?: string;
}

export interface CoworkReviewStatePort {
	applyVerdict(event: CoworkVerdictEvent): CoworkVerdictOutcome;
	isCompletionBlocked(
		repoRoot: string,
		getCurrentDiffHash: (repoRoot: string, file: string) => string | undefined,
	): CoworkBlockRecord[];
	isHeld(): boolean;
	getHoldReason(): string | undefined;
	clearAllBlocks(): number;
	snapshot(): CoworkReviewSnapshot;
}

export type CoworkAutoMode = "auto" | "manual" | "off";

export type CoworkWindowLayout = "split" | "tab";

export type ManagedWindowBackendKind = "herdr" | "tmux" | "browser" | "overlay";

export type ManagedWindowKind = "diff" | "preview";

export interface CoworkSettings {
	readonly autoMode: CoworkAutoMode;
	readonly preferredBackend?: ManagedWindowBackendKind;
	readonly layout?: CoworkWindowLayout;
	readonly splitRatio?: number;
	readonly refreshIntervalSeconds?: number;
	readonly keepOpenOnExit?: boolean;
}

export interface ManagedWindowSpec {
	readonly kind: ManagedWindowKind;
	readonly repoOrWorktreePath: string;
	readonly title?: string;
	readonly previewPath?: string;
	readonly layout?: CoworkWindowLayout;
	readonly splitRatio?: number;
	readonly preferredBackend?: ManagedWindowBackendKind;
	readonly agentId?: string;
}

export interface ManagedWindowHandle {
	readonly id: string;
	readonly kind: ManagedWindowKind;
	readonly backend: ManagedWindowBackendKind;
	readonly repoOrWorktreePath: string;
	readonly title: string;
	readonly paneId?: string;
	readonly terminalId?: string;
	readonly workspaceId?: string;
	readonly tabId?: string;
	readonly tmuxTarget?: string;
	readonly url?: string;
	readonly overlayPath?: string;
	/** A lazygit configuration was written, but no terminal was launched. */
	readonly configurationOnly?: true;
	readonly owned: boolean;
	readonly openedAt: number;
	readonly lastFocusedAt?: number;
}

/** The command and tool use the same lazy window owner, even before a bridge has started. */
export interface CoworkWindowManagerPort {
	open(spec: ManagedWindowSpec): Promise<ManagedWindowHandle>;
	focus(kind: ManagedWindowKind, repoOrWorktreePath: string): Promise<boolean>;
	close(windowId: string): Promise<boolean>;
	closeAll(): Promise<void>;
	status(): { windows: ManagedWindowHandle[]; activeCount: number };
}

export interface CoworkCommandPort {
	readonly windowManager: Pick<CoworkWindowManagerPort, "open" | "status" | "closeAll">;
	getSettings(): CoworkSettings | undefined;
	handleVerdict(event: CoworkVerdictEvent): CoworkVerdictOutcome;
}

/** Narrow root-session cowork port injected from Layer 6 so `AgentSession` (L4) never imports `core/cowork` (L5). */
export interface SessionCoworkPort {
	readonly reviewState: CoworkReviewStatePort;
	readonly commandPort?: CoworkCommandPort;
	ensureStarted(): Promise<void>;
	getWindowManager(): unknown;
	notifyCodeModified(repoPath?: string): void;
	activeBlocks(repoRoot?: string): readonly CoworkBlockRecord[];
	createToolDefinition(): unknown;
	dispose(): Promise<void>;
}

/** Callbacks `AgentSession` supplies when constructing the root session's cowork binding. */
export interface SessionCoworkFactoryHooks {
	readonly sessionId: string;
	readonly getSessionId?: () => string;
	readonly getReviewHome?: () => OrchestrationHome | undefined;
	readonly agentDir: string;
	readonly getCwd: () => string;
	readonly getSettings: () => CoworkSettings;
	readonly onOwnerSteer: (text: string, event: CoworkVerdictEvent) => void;
	readonly onOwnerFollowUp: (text: string, event: CoworkVerdictEvent) => void;
	readonly onWarning?: (message: string) => void;
}

export type SessionCoworkFactory = (hooks: SessionCoworkFactoryHooks) => SessionCoworkPort;
