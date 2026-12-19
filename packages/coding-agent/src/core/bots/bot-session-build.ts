/**
 * Builds a loaded bot's own `AgentSession` from its definition: a resource loader that gives it the project context files
 * its read scope reaches and a profile's resources (none of the owner's system prompt files, extensions, skills, prompt
 * templates or themes), System One as the main session runs it (read at each use), and the options a bot's own session
 * takes: its pinned model, its standing, its identity, its tools (`bot_mail` among them, which its host builds), its
 * private-path scope and its capability ceiling. What
 * only its host decides (each run's admission, where its notices go, its workers' run bound) comes in as the host's own.
 */

import type { Api, Model, Usage } from "@caupulican/pi-ai";
import type { OwnerNoticeLine } from "../../kernel/harness-notice-contracts.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import type { SessionNativeActivityPort, SessionSelfCompactionHandoffPort } from "../../kernel/session-contracts.ts";
import type { SessionWorkerState } from "../../kernel/session-work-state.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import type {
	OwnerChannelControl,
	OwnerChannelDelivery,
	OwnerChannelOrigin,
	OwnerChannelStop,
} from "../channels/owner-channel-types.ts";
import type { MeteredUsageShare, SharesPastEntry } from "../cost/session-usage.ts";
import type { ParentExecutionPolicy } from "../delegation/parent-execution-context.ts";
import { contextFilesWithinReadScope } from "../delegation/worker-execution-policy.ts";
import type { FleetStop, WorkerStopOutcome } from "../delegation/worker-fleet-stop.ts";
import { createAgentSessionViaPort, createDefaultResourceLoaderViaPort } from "../execution/runtime-ports.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import type { MachineReader } from "../fleet/capacity/machine-room.ts";
import type { PersistedGoalStateHost } from "../goals/goal-lifecycle.ts";
import type { ModelRegistry } from "../models/model-registry.ts";
import type { DecisionLedgerStore } from "../operator-projection/decision-ledger-store.ts";
import type { SessionOperatorProjection } from "../operator-projection/session-operator-projection.ts";
import type {
	AgentSessionEventListener,
	OrdinaryWorkAbortIntent,
	PromptOptions,
} from "../orchestration/session-contracts.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime-state.ts";
import type { SettingsManager } from "../settings/settings-manager.ts";
import type { SystemOneSteeringPlane } from "../steering/system-one-steering-plane.ts";
import type { SystemOneHostSource } from "../system-one/session-source.ts";
import { namedAgentIdentity } from "../util/agent-identity.ts";
import type { TimerSource } from "../util/timer-port.ts";
import type { BotSessionDefinition } from "./bot-session-profile.ts";
import type { StopWatchLedger } from "./bot-stop.ts";

/** Structural slice of `AgentSession` used by a bot's host, avoiding L3 -> L4 `agent-session.ts` imports. */
export type BotAgentSessionPort = PersistedGoalStateHost & {
	readonly sessionId: string;
	readonly model: Model<Api> | undefined;
	readonly modelRegistry: ModelRegistry;
	readonly messages: readonly AgentMessage[];
	readonly isStreaming: boolean;
	readonly isPreparingSubmission: boolean;
	readonly deliverablePendingMessageCount: number;
	readonly systemOneEnabled: boolean;
	readonly steeringPlane: SystemOneSteeringPlane | undefined;
	readonly operatorProjection: Pick<SessionOperatorProjection, "eventBridge">;
	readonly selfCompactionHandoff: SessionSelfCompactionHandoffPort;
	readonly nativeActivity: SessionNativeActivityPort & {
		readonly foreground: SessionNativeActivityPort["foreground"] & {
			readonly turnOrigin: { opening(): readonly AgentMessage[] };
		};
	};
	readonly ownerChannel: OwnerChannelDelivery & {
		abortTask(refs: ReadonlySet<string>, stop: OwnerChannelStop): boolean;
		deliverTask(text: string, words: string, origin: OwnerChannelOrigin, live: () => boolean): Promise<boolean>;
		control(): OwnerChannelControl;
	};
	readonly backgroundLanes: {
		getTaskRuntimeSnapshot(): TaskRuntimeProjection | undefined;
		drainQueuedWorkerDelegations(): void;
		ownWatches(): StopWatchLedger & { subscribe(listener: () => void): () => void };
		listWorkerAgents(): readonly { readonly activity: string }[];
		cancelOwnFleet(stop: FleetStop): WorkerStopOutcome;
	};
	getDecisionLedger(): DecisionLedgerStore | undefined;
	getRecordedCompactionUsd(): number;
	getSessionWorkState(): SessionWorkerState;
	getDurableCumulativeUsage(
		metered?: { readonly share: MeteredUsageShare; readonly afterEntryId: string | undefined },
		recordedBy?: number,
	): {
		readonly usage: Usage;
		readonly settled: boolean;
		readonly history?: "pending" | "unavailable";
		readonly past?: SharesPastEntry;
		readonly recordedBy?: Usage;
	};
	subscribe(listener: AgentSessionEventListener): () => void;
	prompt(text: string, options?: PromptOptions): Promise<void>;
	sendCustomMessage(
		message: { customType: string; content: string; display: boolean },
		options: { triggerTurn: true } | { deliverAs: "steer" },
	): Promise<unknown>;
	abort(reason: string, options?: { ordinaryWork?: OrdinaryWorkAbortIntent }): Promise<void>;
	waitForForegroundIdle(): Promise<void>;
	disposeAndWait(): Promise<void>;
	startBackgroundInputs(): void;
	restoreGoalRuntimeAfterResume(): unknown;
	resumeSelfCompaction(): unknown;
	queueMutation<T>(fn: () => T): Promise<T>;
};

/** Host options passed into a bot's session without importing L4 `agent-session-contracts.ts`. */
export interface BotSessionHostOptions {
	readonly admitRun: () => void;
	readonly ownerNoticeLine: OwnerNoticeLine;
	readonly onClosingWarnings: (warnings: readonly string[]) => void;
	readonly workerRunCostBound: NonNullable<ParentExecutionPolicy["runCostBound"]>;
	readonly workerRunModelHold: NonNullable<ParentExecutionPolicy["runModelHold"]>;
	readonly watchCommandBase?: () => NodeJS.ProcessEnv;
	machineFacts?: MachineReader;
}

/** What a bot's own session is built from. */
export interface BotAgentSessionInput {
	readonly agentId: string;
	readonly agentDir: string;
	readonly definition: BotSessionDefinition;
	/** The name its identity carries (its profile's display name). */
	readonly displayName: string;
	/** Its memory block (its blackboard), as the store composes it for a session. */
	readonly memoryBlock: string;
	/** The tools its host builds for it: `bot_mail`, whose sends the host names it the sender of. */
	readonly customTools: readonly ToolDefinition[];
	readonly sessionManager: SessionManager;
	/** Its own settings manager over the main session's settings storage. */
	readonly settingsManager: SettingsManager;
	readonly registry: ModelRegistry;
	/** The main session's System One as it is now. */
	systemOne(): SystemOneHostSource;
	readonly timers: TimerSource;
	/**
	 * What its host decides: each run's admission, its notices, its closing warnings, its workers' run bound and the models
	 * their runs are held off and, in the bot daemon, the environment its watched commands start from.
	 */
	readonly host: BotSessionHostOptions;
}

/** Builds the bot's own session (see the module comment). */
export async function createBotAgentSession(input: BotAgentSessionInput): Promise<BotAgentSessionPort> {
	const { agentId, agentDir, definition, settingsManager, registry } = input;
	const { cwd } = definition;
	// System One as the main session runs it now, read at each use: on or off, provider, transport.
	const systemOneHost: SystemOneHostSource = {
		get enabled() {
			return input.systemOne().enabled;
		},
		get provider() {
			return input.systemOne().provider;
		},
		get fetch() {
			return input.systemOne().fetch;
		},
		get retrySleep() {
			return input.systemOne().retrySleep;
		},
	};
	const resourceLoader = createDefaultResourceLoaderViaPort({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		installMissingPackages: false,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		// The prompt a worker of the bot carries: the project context files its read scope reaches, a profile's resources
		// before them, and none of the owner's own system prompt files (SYSTEM.md, APPEND_SYSTEM.md).
		agentsFilesOverride: (base) => ({
			agentsFiles: definition.contextFileScope
				? contextFilesWithinReadScope(base.agentsFiles, definition.contextFileScope)
				: base.agentsFiles,
		}),
		systemPromptOverride: () => undefined,
		appendSystemPromptOverride: () => (definition.resourceSystemPrompt ? [definition.resourceSystemPrompt] : []),
	});
	await resourceLoader.reload();
	const { session } = await createAgentSessionViaPort<Record<string, unknown>, { session: BotAgentSessionPort }>({
		cwd,
		agentDir,
		pinnedModel: true,
		authStorage: registry.authStorage,
		modelRegistry: registry,
		settingsManager,
		resourceLoader,
		sessionManager: input.sessionManager,
		// The bot's host runs its session alone: an owner's open of it is refused while the host holds it.
		bundleLeaseRole: "bot-host",
		backgroundInputStartup: "host",
		model: definition.model,
		...(definition.thinkingLevel ? { thinkingLevel: definition.thinkingLevel } : {}),
		// A bot's own session: it runs the watches it arms and takes their wakes as parent inputs (idle starts a turn,
		// running steers).
		standing: { kind: "bot", agentId },
		...input.host,
		// System One as the main session runs it; its evidence goes to the session's bundle in the bot's home.
		systemOneHost,
		// Its own name, soul and memory block (its blackboard, which the store appends to after each turn) replace the main
		// agent's in the prompt, as a worker-path start opens on the same block.
		agentIdentity: namedAgentIdentity(input.displayName, definition.soul, agentId, input.memoryBlock),
		tools: [...definition.tools],
		customTools: [...input.customTools],
		privatePathScope: definition.privatePathScope,
		...(definition.capabilityEnvelope ? { capabilityEnvelope: definition.capabilityEnvelope } : {}),
		timers: input.timers,
	});
	return session;
}
