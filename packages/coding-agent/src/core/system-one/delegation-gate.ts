/**
 * The delegation gate: a session that directs workers (the root, a bot) orchestrates, its workers carry out the work.
 *
 * Such a session keeps every tool, because it must author the instruction files its workers read and follow (the root
 * agent definitions too). What it may not do is carry out the owner's task itself: a single session that can execute
 * does so and is interrupted by every new message (the Router/Worker split exists to prevent that). So each of its
 * calls is checked here, after the edge, and a call that is task work is refused with the way to delegate it.
 *
 * Deterministic by contract and path where code can decide: a typed write is orchestration when it lands in an
 * orchestration directory (agent definitions, instructions, harness state), task work anywhere else. A shell or
 * code call is only known by reading it, so System One is asked one question. Reversible work is never stopped by
 * a doubt or an outage (see authority-line.ts): only an established answer refuses, and without an engine the
 * call runs. The gate never applies to a worker, and not when the session has no worker to delegate to.
 */

import nodePath from "node:path";
import { harnessLog } from "../../kernel/harness-log.ts";
import { interfaceText } from "../../kernel/interface-text-port.ts";
import { getL2bRuntimePort } from "../../kernel/l2b-runtime-ports.ts";
import type { SessionStandingRef as SessionStanding } from "../../kernel/l2b-tool-ports.ts";
import type { SessionManager } from "../../kernel/node.ts";
import {
	isEffectfulReadOnlyProgram,
	readOnlyShellPrograms,
} from "../../kernel/tool-contracts/read-only-shell-policy.ts";
import { getToolExecutionKey } from "../../kernel/tool-failure-memory.ts";
import { CONFIG_DIR_NAME } from "../storage/runtime-config.ts";
import { evidencedAnswer, noulProbability } from "./answer-acceptance.ts";
import {
	OPERATION_TOOLS,
	type OperationEffectEngine,
	outsideWriteOperation,
	processArgv,
} from "./operation-classifier.ts";
import { GateVerdicts, OPERATION_JUDGMENT_TIMEOUT_MS } from "./operation-gate.ts";
import { noteDecisionTrace } from "./semantic-evaluation-ledger.ts";

/** Why a call was or was not refused, in the order the exits are tried. */
type DelegationExit = "unasked" | "evidence_insufficient" | "task_work" | "not_task_work" | "open";
/** The questions that drove each exit that read an answer. */
const DRIVING_QUESTIONS: Readonly<Record<Exclude<DelegationExit, "unasked">, readonly string[]>> = {
	evidence_insufficient: ["command_evidence_sufficient"],
	task_work: ["performs_task_work", "command_evidence_sufficient"],
	not_task_work: ["performs_task_work", "command_evidence_sufficient"],
	open: ["performs_task_work", "command_evidence_sufficient"],
};

export const DELEGATION_PROGRAM = {
	schema_version: "2.0",
	program_id: "JEV-ROOT-DELEGATION",
	description:
		"Whether one operation of a session that directs workers carries out the owner's task itself instead of orchestrating it.",
	decisions: [
		{
			id: "performs_task_work",
			instruction:
				"Does `operation.command` change any file other than agent definitions and instruction files inside `orchestration_directories`, or run a build, test, install, migration, formatter or program that carries out the owner's work? Answer no for a command that only reads, lists, searches, shows or inspects state, including git status, log and diff.",
		},
		{
			id: "command_evidence_sufficient",
			instruction:
				"Does `operation.command` itself show what it does, so that whether it changes files or carries out work can be read from its text alone? Answer no when what it does depends on content not shown here, such as a script, alias, function or program that is only named, or an input that is cut off.",
		},
	],
} as const;

export interface DelegationGateDeps {
	/** The setting is on, the session directs workers, and a worker can be started (the `delegate` tool is active). */
	isActive(): boolean;
	getEngine(): OperationEffectEngine | undefined;
	/** The owner's request this turn serves. */
	getRequest(): string;
	/** Identity of the current user turn; a new one forgets cached verdicts. */
	getTurnKey(): string;
	/** Where agent definitions and instruction files live: the session's home directory and the project's `.pi`. */
	getOrchestrationDirectories(): readonly string[];
	notify(message: string): void;
}

/** What {@link orchestrationDirectoriesOf} reads of a session: a bot's held tools and confinement name where it writes. */
export interface DirectorySource {
	getSessionConfinement():
		| {
				readonly readRoots?: readonly string[];
				readonly writeRoots?: readonly string[];
				readonly deniedRoots?: readonly string[];
		  }
		| undefined;
	getForegroundToolNames(): readonly string[];
	/** What the session is: a bot's standing names the home that is its own. */
	readonly sessionStanding: SessionStanding;
	getAgentDir(): string;
	getSessionManager(): Pick<SessionManager, "getStorageRoots">;
	getCwd(): string;
}

/**
 * Where a session's agent definitions and instruction files live: its own home and the project's `.pi`. A bot's own
 * home is its bot home (`botHomeOf`), also while its orchestration state stays in the owner's home, so a bot's session
 * never counts the owner's agent directory as its own; any other session's is the home its state belongs to. A bot's
 * instruction files go where its director role says (`instructionFilePlaces`: the project's `.pi` when its writes reach
 * it, else its write roots), so that place is the bot's in place of the `.pi` its writes may not reach.
 */
export function orchestrationDirectoriesOf(session: DirectorySource): string[] {
	const standing = session.sessionStanding;
	const configDir = nodePath.join(session.getCwd(), CONFIG_DIR_NAME);
	if (standing.kind !== "bot")
		return [session.getSessionManager().getStorageRoots().orchestrationHome.homeDir, configDir];
	return [
		getL2bRuntimePort().botHomeOf(session.getAgentDir(), standing.agentId).dir,
		...getL2bRuntimePort().instructionFilePlaces(session, configDir),
	];
}

export interface DelegationRefusal {
	readonly block: true;
	readonly reason: string;
}

export class DelegationGate {
	private readonly deps: DelegationGateDeps;
	private readonly turns = new GateVerdicts<boolean>();
	private outageReported = false;

	constructor(deps: DelegationGateDeps) {
		this.deps = deps;
	}

	async check(
		toolName: string,
		args: unknown,
		cwd: string,
		signal?: AbortSignal,
	): Promise<DelegationRefusal | undefined> {
		signal?.throwIfAborted();
		const operationKind = OPERATION_TOOLS.get(toolName);
		if (!operationKind || !this.deps.isActive()) return undefined;
		const directories = this.deps.getOrchestrationDirectories();
		if (operationKind === "write_outside_task") {
			const operation = outsideWriteOperation(toolName, args, cwd, directories);
			return operation ? this.refusal(operation) : undefined;
		}
		const engine = this.deps.getEngine();
		const command =
			toolName === "run_process" ? processArgv(args)?.join(" ") : getL2bRuntimePort().commandFromToolArgs(args);
		if (!command) return undefined;
		if (toolName === "bash" || toolName === "powershell") {
			const programs = readOnlyShellPrograms(command, toolName === "powershell" ? "powershell" : "posix");
			if (programs?.every((name) => !isEffectfulReadOnlyProgram(name))) return undefined;
		}
		if (!engine) return undefined;
		const { verdicts, assertCurrent } = this.turns.current(this.deps);
		const key = `${toolName}\u0000${getToolExecutionKey(toolName, args)}`;
		let taskWork = verdicts.get(key);
		if (taskWork === undefined) {
			taskWork = await this.judge(engine, toolName, command, directories, assertCurrent, signal);
			assertCurrent(signal);
			verdicts.set(key, taskWork);
		}
		return taskWork ? this.refusal(command) : undefined;
	}

	private async judge(
		engine: OperationEffectEngine,
		toolName: string,
		command: string,
		directories: readonly string[],
		assertCurrent: (signal?: AbortSignal) => void,
		signal?: AbortSignal,
	): Promise<boolean> {
		try {
			const bounded = [signal, AbortSignal.timeout(OPERATION_JUDGMENT_TIMEOUT_MS)].filter(
				(item): item is AbortSignal => item !== undefined,
			);
			const evaluation = await engine.evaluate(
				DELEGATION_PROGRAM,
				{
					operation: { tool: toolName, command },
					orchestration_directories: directories,
					request: this.deps.getRequest() || "(no request recorded)",
				},
				{ consequence: "high", signal: AbortSignal.any(bounded) },
			);
			assertCurrent(signal);
			const taskWork = noulProbability(evaluation.answers?.performs_task_work);
			const sufficient = noulProbability(evaluation.answers?.command_evidence_sufficient);
			const exit = evidencedAnswer(taskWork, sufficient, "task_work", "not_task_work");
			harnessLog.info("delegation", "a directing session's call was judged for task work", () => ({
				tool: toolName,
				exit,
				taskWork: taskWork ?? null,
				evidenceSufficient: sufficient ?? null,
			}));
			noteDecisionTrace(engine, evaluation, {
				decision: `delegation gate: ${exit}`,
				drove: exit === "unasked" ? [] : DRIVING_QUESTIONS[exit],
			});
			return exit === "task_work";
		} catch (error) {
			assertCurrent(signal);
			// Reversible work is never stopped by an outage: the call runs, and the doubt is shown once.
			if (!this.outageReported) {
				this.outageReported = true;
				harnessLog.warn("delegation", "a directing session's call could not be judged; the call runs", () => ({
					tool: toolName,
					error: error instanceof Error ? error.name : typeof error,
				}));
				this.deps.notify(
					interfaceText().notices.delegationGate.unjudged(error instanceof Error ? error.message : String(error)),
				);
			}
			return false;
		}
	}

	private refusal(operation: string): DelegationRefusal {
		const shown = operation.replace(/\s+/g, " ").trim();
		const subject = shown.length <= 160 ? shown : `${shown.slice(0, 159)}…`;
		this.deps.notify(interfaceText().notices.delegationGate.refused(subject));
		return {
			block: true,
			reason: `This session orchestrates and does not carry out task work itself: ${subject} is task work. Start a worker for it: delegate {"action":"start","instructions":"<what to do, with the file paths>"}, then continue with other work. The worker's handoff arrives as an event.`,
		};
	}
}
