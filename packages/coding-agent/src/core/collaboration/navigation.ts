/** Owner navigation from managed worker identities to their verified native terminals. */
import { sha256Json } from "../../kernel/utils/sha256.ts";
import { CollaborationBackendError, type CollaborationPane, samePaneLocation } from "./backend.ts";
import { type CollaborationAgent, type CollaborationJob, collaborationLaneId } from "./job-record.ts";
import { type CollaborationJobStore, collaborationController } from "./job-store.ts";
import { assertCollaborationNativeIdentity, type CollaborationBackendFactory } from "./session-recovery.ts";

export interface CollaborationNavigationTarget {
	readonly bindingId: string;
	readonly laneId: string;
	readonly jobId: string;
	readonly agentId: string;
	readonly label: string;
}

interface NavigationBinding extends CollaborationNavigationTarget {
	readonly createdAt: number;
	readonly generation: number;
	readonly paneId: string;
	readonly terminalId: string;
	readonly backendName: string;
	readonly provider: string;
	readonly sessionName: string;
	readonly socketPath?: string;
	readonly binPath?: string;
	readonly caller: CollaborationPane;
}

function callerPane(job: CollaborationJob): CollaborationPane | undefined {
	return job.placement === "current-pane" &&
		job.callerPaneId &&
		job.callerTerminalId &&
		job.callerWorkspaceId &&
		job.callerTabId
		? {
				paneId: job.callerPaneId,
				terminalId: job.callerTerminalId,
				workspaceId: job.callerWorkspaceId,
				tabId: job.callerTabId,
			}
		: undefined;
}

function navigable(job: CollaborationJob, agent: CollaborationAgent): boolean {
	return (
		!job.dismissed &&
		!agent.closed &&
		!agent.stopping &&
		!agent.acquiring &&
		!!agent.paneId &&
		!!agent.terminalId &&
		!!agent.backendName
	);
}

/** Existing collaboration refresh populates the snapshot. Rendering performs no disk or backend reads. */
export class CollaborationNavigation {
	private readonly store: Pick<CollaborationJobStore, "load">;
	private readonly backend: CollaborationBackendFactory;
	private bindings = new Map<string, NavigationBinding>();
	private returning?: NavigationBinding;
	private disposed = false;
	private navigating = false;
	constructor(store: Pick<CollaborationJobStore, "load">, backend: CollaborationBackendFactory) {
		this.store = store;
		this.backend = backend;
	}
	get targets(): readonly CollaborationNavigationTarget[] {
		return [...this.bindings.values()].map(({ bindingId, laneId, jobId, agentId, label }) => ({
			bindingId,
			laneId,
			jobId,
			agentId,
			label,
		}));
	}
	get canReturn(): boolean {
		return !this.disposed && this.returning !== undefined;
	}
	refresh(jobs: readonly CollaborationJob[]): void {
		if (this.disposed) return;
		const bindings = new Map<string, NavigationBinding>();
		for (const job of jobs) {
			const caller = callerPane(job);
			if (!caller) continue;
			for (const agent of job.agents) {
				if (!navigable(job, agent)) continue;
				const laneId = collaborationLaneId(job.id, agent.id);
				bindings.set(laneId, {
					bindingId: sha256Json([
						job.id,
						job.createdAt,
						collaborationController(job).generation,
						job.sessionName,
						job.socketPath,
						job.binPath,
						agent.id,
						agent.provider,
						agent.backendName,
						agent.paneId,
						agent.terminalId,
						caller,
					]),
					laneId,
					jobId: job.id,
					agentId: agent.id,
					label: agent.name,
					createdAt: job.createdAt,
					generation: collaborationController(job).generation,
					paneId: agent.paneId!,
					terminalId: agent.terminalId!,
					backendName: agent.backendName!,
					provider: agent.provider,
					sessionName: job.sessionName,
					socketPath: job.socketPath,
					binPath: job.binPath,
					caller,
				});
			}
		}
		this.bindings = bindings;
	}
	private current(
		binding: NavigationBinding,
		returning = false,
	): { job: CollaborationJob; agent: CollaborationAgent } {
		if (this.disposed) throw new Error("Collaboration navigation is no longer active.");
		const job = this.store.load(binding.jobId);
		const agent = job.agents.find((member) => member.id === binding.agentId);
		const caller = callerPane(job);
		if (
			job.createdAt !== binding.createdAt ||
			collaborationController(job).generation !== binding.generation ||
			job.sessionName !== binding.sessionName ||
			job.socketPath !== binding.socketPath ||
			job.binPath !== binding.binPath ||
			!caller ||
			!samePaneLocation(caller, binding.caller) ||
			!agent ||
			(!returning &&
				(!navigable(job, agent) ||
					agent.paneId !== binding.paneId ||
					agent.terminalId !== binding.terminalId ||
					agent.backendName !== binding.backendName ||
					agent.provider !== binding.provider))
		)
			throw new CollaborationBackendError(
				"navigation_changed",
				"The selected collaboration binding changed.",
				"not-submitted",
			);
		return { job, agent };
	}
	async focusLane(laneId: string, signal?: AbortSignal, expectedBindingId?: string): Promise<void> {
		if (this.navigating) throw new Error("Collaboration navigation is already in progress.");
		signal?.throwIfAborted();
		this.navigating = true;
		try {
			await this.focus(laneId, signal, expectedBindingId);
		} finally {
			this.navigating = false;
		}
	}
	private async focus(laneId: string, signal?: AbortSignal, expectedBindingId?: string): Promise<void> {
		const binding = this.bindings.get(laneId);
		if (!binding) throw new Error("This worker has no navigable native terminal.");
		if (expectedBindingId !== undefined && binding.bindingId !== expectedBindingId)
			throw new CollaborationBackendError(
				"navigation_changed",
				"The selected terminal changed since it was displayed.",
				"not-submitted",
			);
		const { job, agent } = this.current(binding);
		const backend = await this.backend(job, false);
		if (!backend.focusPane) throw new Error("This collaboration backend cannot navigate terminals.");
		const actual = await backend.getAgent(binding.backendName, signal);
		assertCollaborationNativeIdentity(agent, actual);
		this.current(binding);
		if (!(await backend.verifyCallerPane?.(binding.caller, signal)))
			throw new Error("The return terminal is no longer verified as this session's pane.");
		signal?.throwIfAborted();
		const previous = this.returning;
		this.returning = binding;
		let focused = false;
		try {
			await backend.focusPane(actual, () => this.current(binding), signal);
			focused = true;
			assertCollaborationNativeIdentity(agent, await backend.getAgent(binding.backendName, signal));
			this.current(binding);
		} catch (error) {
			if (!focused && error instanceof CollaborationBackendError && error.delivery === "not-submitted")
				this.returning = previous;
			if (focused)
				throw new CollaborationBackendError(
					error instanceof CollaborationBackendError ? error.code : "navigation_failed",
					error instanceof Error ? error.message : "The selected terminal could not be verified after navigation.",
					"unknown",
				);
			throw error;
		}
	}
	async returnToCaller(signal?: AbortSignal): Promise<void> {
		if (this.navigating) throw new Error("Collaboration navigation is already in progress.");
		signal?.throwIfAborted();
		this.navigating = true;
		try {
			await this.returnToOrigin(signal);
		} finally {
			this.navigating = false;
		}
	}
	private async returnToOrigin(signal?: AbortSignal): Promise<void> {
		const binding = this.returning;
		if (!binding) throw new Error("No collaboration return terminal is recorded.");
		const { job } = this.current(binding, true);
		const backend = await this.backend(job, false);
		if (!backend.focusPane) throw new Error("This collaboration backend cannot navigate terminals.");
		if (!(await backend.verifyCallerPane?.(binding.caller, signal)))
			throw new Error("The return terminal is no longer verified as this session's pane.");
		await backend.focusPane(binding.caller, () => this.current(binding, true), signal);
		this.returning = undefined;
	}
	dispose(): void {
		this.disposed = true;
		this.bindings.clear();
		this.returning = undefined;
	}
}

const navigationBySession = new Map<string, CollaborationNavigation>();

export function collaborationNavigationForSession(sessionId: string): CollaborationNavigation | undefined {
	return navigationBySession.get(sessionId);
}

/** A stale extension disposal cannot remove the replacement session binding. */
export function registerCollaborationNavigation(sessionId: string, navigation: CollaborationNavigation): () => void {
	const previous = navigationBySession.get(sessionId);
	previous?.dispose();
	navigationBySession.set(sessionId, navigation);
	return () => {
		navigation.dispose();
		if (navigationBySession.get(sessionId) === navigation) navigationBySession.delete(sessionId);
	};
}
