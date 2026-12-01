/**
 * What a bot's session is built from (`BotSessionDefinition`).
 *
 * A bot of its own runs on its record (`ownBotSession`): its model and thinking, the read tools with the file and process
 * tools when it may write, the director tools it hands work to its workers with, `bot_mail` for the other bots, a worker's
 * private-path scope in the owner's project directory, and its soul.
 *
 * A bot made from a worker profile runs on the contract its profile compiled to (`profileBotSession`, from
 * `BotSessionCompilation`): the resolved model and thinking, the plan's tools a session holds plus the watch it arms for
 * its own waits, `bot_mail` and the director tools the profile names, the plan's working directory, its read roots (when the plan confines reads), write roots, private paths
 * and read-only grant as the session's private path scope, a capability ceiling of the plan's capabilities and cost bound
 * held by the session's tool gate, the soul a worker of it would carry and its resources as a system prompt. A profile
 * that needs what only a worker's run has, an independent verifier of each claim, a tool a session does not hold or a
 * limit only a worker's run counts (tokens, wall-clock time, attempts, tool calls), keeps the bot on the worker path.
 */

import type { Api, Model } from "@caupulican/pi-ai";
import { TOOL_SCHEMA_SEARCH_NAME } from "@caupulican/pi-ai";
import { checkSoulText } from "../agent-identity.ts";
import type { CapabilityEnvelope } from "../autonomy/contracts.ts";
import { laneCapabilityEnvelope } from "../autonomy/lane-envelope.ts";
import type { SessionPrivatePathScope } from "../autonomy/worker-session-private-scope.ts";
import { WORKER_TOOL_ADAPTER_NAMES } from "../autonomy/worker-tool-adapter-registry.ts";
import { CODEMODE_PROMPT_TOOL_NAMES } from "../codemode/receipt.ts";
import { SELF_COMPACT_TOOL_NAME } from "../compaction/self-compaction.ts";
import { mapToolNamesForPlatform, STABLE_SHELL_TOOL_NAME } from "../default-tool-surface.ts";
import type { BotSessionCompilation } from "../delegation/bot-session-compile.ts";
import { type PersistentBotRecord, RESERVED_BOT_CREATOR_IDS } from "../delegation/persistent-bot-team-store.ts";
import {
	type ContextFileReadScope,
	READ_TOOL_NAMES,
	REPO_READ_TOOL_NAME,
	WRITE_TOOL_NAMES,
} from "../delegation/worker-execution-policy.ts";
import { GOAL_LIFECYCLE_TOOL_NAMES, LEGACY_GOAL_TOOL_NAME } from "../goals/goal-tool-names.ts";
import type { ModelRegistry } from "../model-registry.ts";
import type { OrchestrationThinkingLevel, RiskBudget, WorkerRole } from "../orchestration/contracts.ts";
import { costCeilingUsd } from "../orchestration/risk-budget.ts";
import { isOrchestrationThinkingLevel } from "../orchestration/thinking-level-guard.ts";
import { workerPromptSoul } from "../orchestration/worker-execution-contract.ts";
import { TASK_WATCH_TOOL_NAME } from "../routines/routine-tool-names.ts";
import { SYSTEM_ONE_TOOL_NAME } from "../system-one/tool-names.ts";
import { requiredEnvelopeCapabilities, toolSurvivesReadOnly } from "../tool-capability-policy.ts";
import { BOT_MAIL_TOOL_NAME } from "../tools/bot-mail-tool-name.ts";
import { BOT_DIRECTOR_TOOL_NAMES } from "../tools/delegate-tool-name.ts";
import { LOOKUP_TOOL_NAME } from "../tools/lookup-tool-name.ts";
import { allToolNames } from "../tools/tool-definition-factory.ts";
import { botProfileOf } from "./bot-home.ts";
import { BotOwnerError } from "./bot-owner-error.ts";

export interface BotSessionDefinition {
	/** What defines the session: an idle session whose key changed is rebuilt. */
	readonly key: string;
	readonly model: Model<Api>;
	readonly thinkingLevel?: OrchestrationThinkingLevel;
	/** What its turns are for, as a worker's role says it; its tool loop is supervised for that role. */
	readonly role: WorkerRole;
	readonly cwd: string;
	readonly tools: readonly string[];
	readonly privatePathScope: SessionPrivatePathScope;
	readonly capabilityEnvelope?: CapabilityEnvelope;
	readonly soul?: string;
	/** A profile's resources, in the system prompt where a worker's role prompt carries them. */
	readonly resourceSystemPrompt?: string;
	/** A profile's named read scope: the project context files its prompt carries are those it reaches, as a worker's are. */
	readonly contextFileScope?: ContextFileReadScope;
	/**
	 * The bot's own dollar ceilings (a profile's budget; none for a bot of its own), beside the owner's worker bound and
	 * the main session's, over its metered spend per request (`bot-session-spend.ts`, `costCeilingUsd`).
	 */
	readonly spendBudget: Pick<RiskBudget, "maxCostUsd" | "maxMeteredCostUsd">;
}

/**
 * The goal tools a bot's session holds as a root does: its goal is a record of its own session (the transcript in its home),
 * so a read-only bot keeps them as it keeps `task_watch`; a requirement check is admitted as the session's own shell is
 * (`goals/session-requirement-check.ts`).
 */
const BOT_SESSION_GOAL_TOOL_NAMES: readonly string[] = [LEGACY_GOAL_TOOL_NAME, ...GOAL_LIFECYCLE_TOOL_NAMES];

/**
 * The tools of a bot of its own: the read tools, System One's tool (as a worker holds it; it is registered only while
 * System One is on), `task_watch` for its own waits, `self_compact` for its own context, `bot_mail` for the other bots,
 * the goal tools for its own goal and the director tools (`delegate`, `assign`, `plan`) for its own workers always, the
 * file and process tools only when the bot may write.
 */
export function botSessionToolNames(canWrite: boolean): string[] {
	const reads = [
		...CODEMODE_PROMPT_TOOL_NAMES,
		...READ_TOOL_NAMES,
		REPO_READ_TOOL_NAME,
		LOOKUP_TOOL_NAME,
		SYSTEM_ONE_TOOL_NAME,
	];
	// A read-only bot keeps what a read-only worker keeps: the shell is judged command by command (`privatePathScope.readOnlyShell`),
	// and so is a watched command, at arming and at every check (`WatchAdmission`), so `task_watch` widens nothing;
	// `self_compact` touches only the session's own context. A read-only bot's workers are read-only too: their parent
	// ceiling is the bot's own write reach (`worker-parent-ceiling.ts`), so directing them widens nothing, and its plans name no
	// files (`plan-write-facts.ts`, F11), so every step is planned as the read-only work its worker does.
	const own = [
		TOOL_SCHEMA_SEARCH_NAME,
		TASK_WATCH_TOOL_NAME,
		SELF_COMPACT_TOOL_NAME,
		BOT_MAIL_TOOL_NAME,
		...BOT_SESSION_GOAL_TOOL_NAMES,
		...BOT_DIRECTOR_TOOL_NAMES,
	];
	return canWrite
		? [...reads, ...own, ...WRITE_TOOL_NAMES, "python", STABLE_SHELL_TOOL_NAME]
		: [...[...reads, STABLE_SHELL_TOOL_NAME].filter(toolSurvivesReadOnly), ...own];
}

/**
 * Whether the record may answer in a session of its own at all: a leader and a bot a leader made (it works inside that
 * leader's tree and reaches its leader through `bot_message`, which a session lacks) run as workers until leaders fold
 * into ordinary bots (phase 4). A bot made from a profile also asks its profile (`profileBotSession`).
 */
export function botMayRunAsSession(record: Pick<PersistentBotRecord, "leader" | "createdBy">): boolean {
	return record.leader !== true && (record.createdBy === undefined || RESERVED_BOT_CREATOR_IDS.has(record.createdBy));
}

/**
 * What defines a bot of its own: the fields its session is built from and the facts that route it to one
 * (`botMayRunAsSession`). A rename or a new description leaves it as it is.
 */
export function ownBotSessionKey(record: PersistentBotRecord): string {
	const { provider, modelId, thinkingLevel, soul, canWrite } = botProfileOf(record);
	return JSON.stringify([
		provider,
		modelId,
		thinkingLevel,
		soul,
		canWrite,
		record.leader === true,
		record.createdBy ?? null,
	]);
}

/** A bot of its own, on its record and its model as the registry knows it now; throws the owner's words when it cannot run. */
export function ownBotSession(record: PersistentBotRecord, cwd: string, registry: ModelRegistry): BotSessionDefinition {
	const profile = botProfileOf(record);
	const model = registry.find(profile.provider, profile.modelId);
	if (!model || !registry.hasConfiguredAuth(model))
		throw new BotOwnerError((text) =>
			text.botTeam.botModelUnavailable(record.agentId, `${profile.provider}/${profile.modelId}`),
		);
	// The soul is judged again here: a stored record can have been edited by hand.
	const soul = profile.soul === undefined ? { ok: true as const, soul: undefined } : checkSoulText(profile.soul);
	if (!soul.ok) throw new BotOwnerError((text) => text.botTeam.botSoulRefused(record.agentId, soul.reason));
	return {
		key: ownBotSessionKey(record),
		model,
		...(isOrchestrationThinkingLevel(profile.thinkingLevel) ? { thinkingLevel: profile.thinkingLevel } : {}),
		role: profile.canWrite ? "implementer" : "explorer",
		cwd,
		tools: botSessionToolNames(profile.canWrite),
		// It writes as a worker writes (inside the project directory, never to a harness resource) and, as a worker, never
		// reaches an owner credential file: a call that would is refused before it runs.
		privatePathScope: { readOnlyShell: !profile.canWrite, confinedWrites: true, credentialExposure: "deny" },
		...(soul.soul !== undefined ? { soul: soul.soul } : {}),
		spendBudget: {},
	};
}

/** The tools a bot's session registers: the built-in tools and the ones the session hosts itself. */
const SESSION_HOSTED_TOOL_NAMES: ReadonlySet<string> = new Set([
	LOOKUP_TOOL_NAME,
	SYSTEM_ONE_TOOL_NAME,
	TASK_WATCH_TOOL_NAME,
	SELF_COMPACT_TOOL_NAME,
	BOT_MAIL_TOOL_NAME,
	...BOT_SESSION_GOAL_TOOL_NAMES,
	...BOT_DIRECTOR_TOOL_NAMES,
]);

function sessionHolds(toolName: string): boolean {
	return (allToolNames as ReadonlySet<string>).has(toolName) || SESSION_HOSTED_TOOL_NAMES.has(toolName);
}

/** The limits a worker's run counts and a session does not: tokens, wall-clock time, attempts and tool calls. */
const WORKER_COUNTED_LIMITS = ["maxTokens", "maxWallClockMs", "maxAttempts", "maxToolCalls"] as const;

export type ProfileBotSession =
	| { readonly route: "session"; readonly definition: BotSessionDefinition }
	/** Why only a worker's run can hold the bot, as a reason code. */
	| { readonly route: "worker"; readonly reason: string };

/** The session a bot made from a profile runs as, from the contract its profile compiled to (`bot-session-compile.ts`). */
export function profileBotSession(compiled: Extract<BotSessionCompilation, { ok: true }>): ProfileBotSession {
	const { profile, plan } = compiled;
	const { worker } = compiled.contract;
	if (profile.requireIndependentVerification === true)
		return { route: "worker", reason: "independent_verification_required" };
	const planned = worker.authority.toolNames;
	// A tool the profile names that a session does not hold needs a worker's run: a worker's brokered tool the plan granted,
	// and a worker tool adapter whether or not it is active now (an inactive one refuses the worker's start with its reason,
	// so the route never follows which adapters the main session runs). A tool the plan adds on its own (YOLO's surface) is
	// not the profile's to require.
	const unheld = [...new Set(mapToolNamesForPlatform(profile.toolNames))].filter(
		(name) => !sessionHolds(name) && (WORKER_TOOL_ADAPTER_NAMES.has(name) || planned.includes(name)),
	);
	if (unheld.length > 0) return { route: "worker", reason: `tools_need_worker:${unheld.join(",")}` };
	// A limit the profile sets that only a worker's run counts (its capability gateway and attempt tree) needs that run; a
	// session bounds its turns by cost alone.
	const workerLimits = WORKER_COUNTED_LIMITS.filter((field) => profile.budget[field] !== undefined);
	if (workerLimits.length > 0) return { route: "worker", reason: `limits_need_worker:${workerLimits.join(",")}` };
	// It arms its own waits as a worker's host does, compacts its own context, mails the other bots (`bot-mail.ts`: the
	// words reach them as no owner's) and owns its goal as a root does, outside the granted surface. The worker
	// ceiling the plan was compiled under forbids the director tools, so they come from the profile itself: a profile that
	// names any of them directs its own workers, held to its own ceiling. They are one unit (`assign` runs `delegate`, `plan`
	// runs its steps on workers through the same fleet, and the director role, the delegation gate and worker control key on
	// `delegate`), so naming one holds all three.
	const named = mapToolNamesForPlatform(profile.toolNames);
	const director = BOT_DIRECTOR_TOOL_NAMES.some((name) => named.includes(name)) ? BOT_DIRECTOR_TOOL_NAMES : [];
	const own = [
		TASK_WATCH_TOOL_NAME,
		SELF_COMPACT_TOOL_NAME,
		BOT_MAIL_TOOL_NAME,
		...BOT_SESSION_GOAL_TOOL_NAMES,
		...director,
	];
	const tools = [...new Set([...planned.filter(sessionHolds), ...own])];
	// The dollar ceilings hold the session as they hold a worker of the profile on the same model: its metered spend, never
	// a subscription's (`costCeilingUsd`). The profile's own ceilings are kept whole: each spend
	// is held to them on the model that spends it (a worker of the bot can run on another model than the bot's).
	const laneCeilingUsd = costCeilingUsd(worker.authority.budget, compiled.metered);
	const { maxCostUsd, maxMeteredCostUsd } = profile.budget;
	// The ceiling a worker lane of the profile runs under, built as the lane builds it. Its paths are the session's path
	// envelopes' (`privatePathScope`): denied paths with the session's own readable exemptions, writes in its write roots,
	// reads in its read roots.
	const capabilityEnvelope = laneCapabilityEnvelope({
		id: `bot-profile:${profile.profileId}`,
		profileId: profile.profileId,
		capabilities: [
			...new Set([...worker.authority.capabilities, ...own.flatMap((name) => requiredEnvelopeCapabilities(name))]),
		],
		allowedTools: tools,
		...(laneCeilingUsd !== undefined ? { maxUsd: laneCeilingUsd } : {}),
	});
	const privatePathScope: SessionPrivatePathScope = {
		readOnlyShell: plan.readOnly || plan.shellReadOnly,
		...(worker.authority.capabilities.includes("network.http") ? { network: true } : {}),
		confinedWrites: true,
		credentialExposure: "deny",
		...(worker.authority.writePaths.length > 0 ? { writeRoots: worker.authority.writePaths } : {}),
		...(plan.readConfined ? { readRoots: worker.authority.readPaths } : {}),
		...(worker.authority.deniedPaths.length > 0 ? { deniedPaths: worker.authority.deniedPaths } : {}),
	};
	const soul = workerPromptSoul(worker);
	const definition = {
		model: compiled.model,
		thinkingLevel: worker.modelBinding.thinkingLevel,
		role: worker.profile.role,
		cwd: plan.cwd,
		tools,
		privatePathScope,
		capabilityEnvelope,
		...(soul !== undefined ? { soul } : {}),
		...(compiled.resourceSystemPrompt ? { resourceSystemPrompt: compiled.resourceSystemPrompt } : {}),
		...(plan.readScopeNamed
			? {
					contextFileScope: {
						cwd: plan.cwd,
						readScopeNamed: true,
						readPaths: plan.readPaths,
						deniedPaths: plan.deniedPaths,
					},
				}
			: {}),
		spendBudget: {
			...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
			...(maxMeteredCostUsd !== undefined ? { maxMeteredCostUsd } : {}),
		},
	};
	const { model, ...defining } = definition;
	return {
		route: "session",
		definition: { ...definition, key: JSON.stringify([`${model.provider}/${model.id}`, defining]) },
	};
}
