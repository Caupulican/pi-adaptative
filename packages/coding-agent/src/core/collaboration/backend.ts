/** Provider-neutral collaboration handles. The durable coordinator, not an adapter, owns turns. */
export type CollaborationAgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";

/** Native names can resolve to a pane. All later observations must retain both parts of its identity. */
export function samePaneOccupant(
	actual: Pick<CollaborationPane, "paneId" | "terminalId">,
	expected: { paneId?: string; terminalId?: string },
): boolean {
	return actual.paneId === expected.paneId && actual.terminalId === expected.terminalId;
}
export interface CollaborationPane {
	paneId: string;
	terminalId: string;
	workspaceId: string;
	tabId: string;
}

/** Navigation also requires the recorded tab and workspace. */
export function samePaneLocation(actual: CollaborationPane, expected: CollaborationPane): boolean {
	return (
		samePaneOccupant(actual, expected) &&
		actual.workspaceId === expected.workspaceId &&
		actual.tabId === expected.tabId
	);
}

export interface CollaborationAgent extends CollaborationPane {
	name?: string;
	kind?: string;
	status: CollaborationAgentStatus;
	interactiveReady: boolean;
	launchPending: boolean;
	stateChangeSequence: number;
	/** Native agent metadata revision; only comparable to observations of this same agent. */
	revision: number;
	/** Bounded native blocked-question label, available independently of pane rendering. */
	question?: string;
}

export interface CollaborationWorkspace {
	workspaceId: string;
	tabId: string;
	rootPane: CollaborationPane;
}

export interface CollaborationLocation {
	cwd: string;
	env?: Readonly<Record<string, string>>;
}

export interface CollaborationStart {
	name: string;
	kind: string;
	paneId: string;
	args?: readonly string[];
	timeoutMs?: number;
	/** Explicit host-trusted wrapper command; caller must probe that same executable/environment. */
	command?: string;
	/** Structured wrapper launch; quoting belongs to the backend's managed shell adapter. */
	executable?: string;
}

export interface CollaborationPrompt {
	target: string;
	text: string;
	timeoutMs: number;
	/** Reject stale handoffs before writing to a replacement pane occupant. */
	terminalId?: string;
}

export interface CollaborationRead {
	paneId: string;
	text: string;
	truncated: boolean;
	/** Backend snapshot metadata, possibly an unversioned placeholder; not an agent revision. */
	revision: number;
}

export interface CollaborationQuestionAnswer {
	target: string;
	terminalId: string;
	text?: string;
	keys?: readonly string[];
	timeoutMs: number;
}

export interface CollaborationEvent {
	type: "agent_status_changed" | "pane_exited" | "pane_closed" | "pane_agent_detected" | "connection_closed";
	paneId?: string;
	terminalId?: string;
	status?: CollaborationAgentStatus;
	raw?: unknown;
}

export interface CollaborationBackend {
	readonly id: string;
	readonly session: string;
	createWorkspace(input: CollaborationLocation & { label: string }): Promise<CollaborationWorkspace>;
	splitPane(
		input: CollaborationLocation & { paneId: string; direction?: "right" | "down" },
	): Promise<CollaborationPane>;
	getPane(paneId: string): Promise<CollaborationPane>;
	/** Whether the current host process still belongs to this exact return terminal. */
	verifyCallerPane?(expected: CollaborationPane, signal?: AbortSignal): Promise<boolean>;
	/** Owner navigation only. Revalidate the host binding immediately before changing focus. Sends no input. */
	focusPane?(expected: CollaborationPane, revalidate: () => void, signal?: AbortSignal): Promise<void>;
	startAgent(input: CollaborationStart): Promise<CollaborationAgent>;
	getAgent(target: string, signal?: AbortSignal): Promise<CollaborationAgent>;
	listAgents(): Promise<CollaborationAgent[]>;
	prompt(input: CollaborationPrompt, signal?: AbortSignal): Promise<CollaborationAgent>;
	answerQuestion(input: CollaborationQuestionAnswer, signal?: AbortSignal): Promise<CollaborationAgent>;
	readAgent(target: string, lines?: number): Promise<CollaborationRead>;
	closePane(paneId: string): Promise<void>;
	closeWorkspace(workspaceId: string): Promise<void>;
	stopSession(): Promise<void>;
	notify(title: string, body: string): Promise<void>;
	reportMetadata(
		workspaceId: string,
		tokens: Readonly<Record<string, string | null>>,
		sequence: number,
	): Promise<void>;
	subscribeEvents?(
		paneId: string,
		listener: (event: CollaborationEvent) => void,
		signal?: AbortSignal,
	): Promise<() => void>;
	sendKeys?(target: string, keys: readonly string[]): Promise<void>;
}

/**
 * `getPane` rejects with this code only when the reachable backend server answered that no pane has the
 * requested id: proof of absence. Connection, timeout, spawn and malformed-reply failures never carry it.
 */
export const COLLABORATION_PANE_NOT_FOUND = "pane_not_found";

export class CollaborationBackendError extends Error {
	readonly code: string;
	readonly delivery: "not-submitted" | "unknown";
	constructor(code: string, message: string, delivery: "not-submitted" | "unknown" = "unknown") {
		super(message);
		this.name = "CollaborationBackendError";
		this.code = code;
		this.delivery = delivery;
	}
}
