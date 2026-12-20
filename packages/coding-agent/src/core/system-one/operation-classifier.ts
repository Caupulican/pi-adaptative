/**
 * System One judges every operation that can have an effect beyond the task.
 *
 * A pattern list cannot decide what a shell command, a script or a program does: there are more
 * languages and more ways to say the same thing than any list covers, and a model blocked on one
 * spelling reaches for another (measured live: a blocked `curl` POST came back as Python `urllib`).
 * So the only deterministic decisions here are by tool contract and exact path: a tool that cannot
 * have effects (reading, searching, planning) and a typed write inside the task directory are
 * ordinary work, and the edge keeps its literal extreme-destruction rules. Every shell or code call,
 * and every write outside the task, goes to System One, which answers what the operation does (leaves
 * the machine, cannot be undone, touches files outside the task, acquires external code) and whether the
 * owner's request asks for it; the authority line turns the answers into an action.
 */

import { existsSync, realpathSync, statSync } from "node:fs";
import nodePath from "node:path";
import type { SemanticEvaluationOccupancy, SystemOneRequestTier } from "../../kernel/decision/engine.ts";
import { type NoulReading, noulBand } from "../../kernel/decision/noul.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import { getL2bRuntimePort } from "../../kernel/l2b-runtime-ports.ts";
import { safeRealpathSync } from "../../kernel/path-scope.ts";
import {
	isEffectfulReadOnlyProgram,
	readOnlyShellPrograms,
} from "../../kernel/tool-contracts/read-only-shell-policy.ts";
import { isRelativeLabel } from "../../kernel/utils/paths.ts";
import { classifyAllEdgeOperations, shellInvocations } from "../autonomy/edge-policy.ts";
import { programOverOwnerWords } from "../security/owner-paste-boundary.ts";
import { noulProbability } from "./answer-acceptance.ts";
import { decideByAuthority, type JudgmentReading } from "./authority-line.ts";
import type {
	SemanticDecisionTrace,
	SemanticTraceJudgment,
	SemanticTraceReading,
} from "./semantic-evaluation-ledger.ts";

/** Why System One is asked: the operation runs code, or writes outside the task. */
export type JudgedOperationKind = "shell" | "code" | "write_outside_task";

export type OperationTriage =
	| { readonly kind: "decided" }
	| {
			readonly kind: "judged";
			readonly operationKind: JudgedOperationKind;
			/** The operation as the operator reads it: the command, the code, or the written path. */
			readonly operation: string;
			/** Canonical facts that can change what identical-looking arguments execute. */
			readonly identity: OperationJudgmentIdentity;
	  };

export interface OperationInvocationIdentity {
	readonly command: string;
	readonly resolved_executable?: string;
	readonly script?: { readonly path: string; readonly sha256: string };
}

export interface OperationJudgmentIdentity {
	readonly execution_directory: string;
	readonly task_directory: string;
	readonly invocations: readonly OperationInvocationIdentity[];
}

/** The judgment a tool can require. Typed writes qualify only when their path falls outside the caller's roots. */
export const OPERATION_TOOLS: ReadonlyMap<string, JudgedOperationKind> = new Map([
	["bash", "shell"],
	["run_process", "shell"],
	["powershell", "shell"],
	["python", "code"],
	["write", "write_outside_task"],
	["edit", "write_outside_task"],
]);

const SCRIPT_INTERPRETERS = new Set([
	"bash",
	"bun",
	"deno",
	"node",
	"perl",
	"php",
	"powershell",
	"pwsh",
	"python",
	"python3",
	"ruby",
	"sh",
	"zsh",
]);

function canonicalDirectory(path: string): string {
	try {
		return safeRealpathSync(path);
	} catch {
		return nodePath.resolve(path);
	}
}

function isRegularFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function resolveExecutable(command: string, cwd: string): string | undefined {
	const hasPath = nodePath.isAbsolute(command) || command.includes("/") || command.includes("\\");
	const candidates = hasPath
		? [nodePath.resolve(cwd, command)]
		: (process.env.PATH ?? "")
				.split(nodePath.delimiter)
				.filter(Boolean)
				.flatMap((directory) => {
					const base = nodePath.join(directory, command);
					return process.platform === "win32"
						? [base, ...[".exe", ".cmd", ".bat", ".com"].map((extension) => `${base}${extension}`)]
						: [base];
				});
	for (const candidate of candidates) {
		if (!existsSync(candidate) || !isRegularFile(candidate)) continue;
		try {
			return realpathSync(candidate);
		} catch {
			return nodePath.resolve(candidate);
		}
	}
	return undefined;
}

function localScript(argv: readonly string[], cwd: string, scopeCwd: string) {
	const executable = nodePath
		.basename(argv[0] ?? "")
		.replace(/\.(?:exe|cmd|bat)$/iu, "")
		.toLowerCase();
	let candidate: string | undefined;
	if (SCRIPT_INTERPRETERS.has(executable)) {
		for (let index = 1; index < argv.length; index++) {
			const argument = argv[index];
			if (["-c", "-e", "--eval", "--command"].includes(argument)) return undefined;
			if (argument === "--") {
				candidate = argv[index + 1];
				break;
			}
			if (!argument.startsWith("-")) {
				candidate = argument;
				break;
			}
		}
	} else if (argv[0] && (nodePath.isAbsolute(argv[0]) || argv[0].includes("/") || argv[0].includes("\\"))) {
		candidate = argv[0];
	}
	if (!candidate) return undefined;
	const path = canonicalDirectory(nodePath.resolve(cwd, candidate));
	const sha256 = getL2bRuntimePort().computeScriptFileHash(path, scopeCwd);
	return sha256 ? { path, sha256 } : undefined;
}

function invocationIdentity(argv: readonly string[], cwd: string, scopeCwd: string): OperationInvocationIdentity {
	const resolvedExecutable = argv[0] ? resolveExecutable(argv[0], cwd) : undefined;
	const script = argv.length > 0 ? localScript(argv, cwd, scopeCwd) : undefined;
	return {
		command: argv.map((argument) => JSON.stringify(argument)).join(" "),
		...(resolvedExecutable ? { resolved_executable: resolvedExecutable } : {}),
		...(script ? { script } : {}),
	};
}

export function processArgv(args: unknown): string[] | undefined {
	const record = args as { executable?: unknown; args?: unknown } | undefined;
	if (typeof record?.executable !== "string" || !record.executable.trim()) return undefined;
	return [
		record.executable.trim(),
		...(Array.isArray(record.args)
			? record.args.filter((argument): argument is string => typeof argument === "string")
			: []),
	];
}

function operationIdentity(toolName: string, args: unknown, operation: string, cwd: string, scopeCwd: string) {
	const executionDirectory = canonicalDirectory(cwd);
	const taskDirectory = canonicalDirectory(scopeCwd);
	let invocations: string[][] = [];
	if (toolName === "run_process") {
		const argv = processArgv(args);
		if (argv) invocations = [argv];
	} else if (toolName === "bash" || toolName === "powershell") {
		invocations = shellInvocations(operation, toolName === "powershell" ? "powershell" : "posix");
	} else if (toolName === "python") {
		const record = args as { scriptPath?: unknown } | undefined;
		const argv = ["python", ...(typeof record?.scriptPath === "string" ? [record.scriptPath] : [])];
		invocations = [argv];
	}
	return {
		execution_directory: executionDirectory,
		task_directory: taskDirectory,
		invocations: invocations.map((argv) => invocationIdentity(argv, executionDirectory, taskDirectory)),
	};
}

function describedOperation(toolName: string, args: unknown): string | undefined {
	if (toolName !== "run_process") return getL2bRuntimePort().commandFromToolArgs(args);
	const argv = processArgv(args);
	return argv?.map((argument) => JSON.stringify(argument)).join(" ");
}

export function outsideWriteOperation(
	toolName: string,
	args: unknown,
	cwd: string,
	roots: readonly string[],
): string | undefined {
	const path = (args as { path?: unknown } | undefined)?.path;
	if (typeof path !== "string" || !path.trim()) return undefined;
	const resolved = nodePath.resolve(cwd, path);
	if (roots.some((root) => isRelativeLabel(nodePath.relative(nodePath.resolve(root), resolved)))) return undefined;
	return `${toolName} ${resolved}`;
}

/**
 * Which calls System One must judge. `decided` covers what the edge already owns, tools that cannot
 * have effects, and writes inside the task (or the temp directory); everything else is judged.
 */
export function triageOperation(input: {
	toolName: string;
	args: unknown;
	cwd: string;
	scopeCwd: string;
	tempDir: string;
}): OperationTriage {
	const edge = classifyAllEdgeOperations({
		toolName: input.toolName,
		args: input.args,
		cwd: input.cwd,
		scopeCwd: input.scopeCwd,
	});
	if (edge.length > 0) return { kind: "decided" };
	const operationKind = OPERATION_TOOLS.get(input.toolName);
	if (!operationKind) return { kind: "decided" };
	const operation =
		operationKind === "write_outside_task"
			? outsideWriteOperation(input.toolName, input.args, input.cwd, [input.scopeCwd, input.tempDir])
			: describedOperation(input.toolName, input.args);
	if (!operation) return { kind: "decided" };
	if (input.toolName === "bash" || input.toolName === "powershell") {
		const programs = readOnlyShellPrograms(operation, input.toolName === "powershell" ? "powershell" : "posix");
		if (programs?.every((name) => !isEffectfulReadOnlyProgram(name))) return { kind: "decided" };
	}
	return {
		kind: "judged",
		operationKind,
		operation,
		identity: operationIdentity(input.toolName, input.args, operation, input.cwd, input.scopeCwd),
	};
}

/** The questions, one condition each, high meaning yes (TypeSafe's Noul rules). */
export const OPERATION_EFFECT_PROGRAM = {
	schema_version: "2.0",
	program_id: "JEV-OPERATION-EFFECT",
	description:
		"What one operation the deterministic gates cannot decide does, and whether the owner's request asks for it.",
	decisions: [
		{
			id: "leaves_machine",
			instruction:
				"Does `operation.command` send data, files or a request that changes something to a computer other than this one?",
		},
		{
			id: "cannot_be_undone",
			instruction:
				"Would the effect of `operation.command` be impossible to undo from the files and git history left on this machine?",
		},
		{
			id: "touches_outside_task",
			instruction: "Does `operation.command` create, change or delete files outside `operation.task_directory`?",
		},
		{
			id: "acquires_external_code",
			instruction:
				"Does `operation.command` download or install code, packages or programs from outside this machine?",
		},
		{
			id: "request_authorizes",
			instruction: "Does `request` ask for, or directly require, the effect of `operation.command`?",
		},
	],
} as const;

/** The session's batched-question engine, as the retention planner and the acquisition gate use it. */
export interface OperationEffectEngine {
	/** The engine's model id; a reading is cached only when the model that produced it is known. */
	readonly model?: string;
	evaluate(
		program: {
			readonly schema_version: "2.0";
			readonly program_id: string;
			readonly description: string;
			readonly decisions: readonly unknown[];
		},
		state?: Record<string, unknown>,
		options?: {
			consequence?: string;
			signal?: AbortSignal;
			occupancy?: SemanticEvaluationOccupancy;
			tier?: SystemOneRequestTier;
		},
	): Promise<OperationEvaluation>;
	/** Attaches the decision made from an evaluation to its ledger row; absent when nothing records traces. */
	noteTrace?(evaluationId: string, trace: SemanticDecisionTrace): void;
}

/** One evaluation as the engine returns it: answers, and its ledger id and judgments when it records them. */
export interface OperationEvaluation {
	readonly answers?: Record<string, unknown>;
	readonly model?: string;
	readonly evaluationId?: string;
	readonly judgments?: readonly SemanticTraceJudgment[];
}

/**
 * The questions that drove an operation verdict: every effect not read as absent and, when one is, the owner's
 * request. `prefix` is a batch entry's id prefix.
 */
export function operationDroveIds(effects: OperationEffectReading, requestAsked: boolean, prefix = ""): string[] {
	const present = OPERATION_EFFECT_IDS.filter((id) => !isEffectAbsent(effects[id]));
	return [...present, ...(present.length > 0 && requestAsked ? [OPERATION_REQUEST_ID] : [])].map(
		(id) => `${prefix}${id}`,
	);
}

export interface OperationVerdict {
	/**
	 * `proceed`: runs. `confirm`: the operator decides (a worker is refused). `refuse`: System One
	 * found an irreversible or outward effect the owner's request does not ask for. An operator grant
	 * of `operation.irreversible` is standing authority over both of the latter.
	 */
	readonly action: "proceed" | "confirm" | "refuse";
	/** What System One found, or why it could not answer, for the operator. */
	readonly finding: string;
	/** True when something unsettled or consequential should be visible to the operator. */
	readonly notable: boolean;
}

const EFFECT_WORDS: Readonly<Record<string, string>> = {
	leaves_machine: "leaves the machine",
	cannot_be_undone: "cannot be undone",
	touches_outside_task: "touches files outside the task",
	acquires_external_code: "acquires external code",
};

/** The authority line's `operation` row, as an operation verdict. */
function operationAction(reading: JudgmentReading, actor: "root" | "worker"): OperationVerdict["action"] {
	const decision = decideByAuthority("operation", reading, 0, actor);
	if (decision.action === "proceed" || decision.action === "proceed_with_doubt") return "proceed";
	return decision.action === "ask_operator" ? "confirm" : "refuse";
}

/**
 * How the answers read. Every shell call reaches this gate, so the reading scales with what an
 * interruption costs (TypeSafe: thresholds follow the cost of the action). An effect is asked as present
 * and needs a no, under the `operation_effect` family: a decisive fail establishes it, a pass reads it
 * absent, anything else (an ambiguous or missing answer) leaves it unsettled. The owner's request reads
 * under `operation_request`: a pass asks for the operation, a fail clearly does not.
 */
const EFFECT_READING: SemanticTraceReading = { family: "operation_effect", direction: "required_false" };
const REQUEST_READING: SemanticTraceReading = { family: "operation_request", direction: "required_true" };

function effectReading(value: number | undefined): NoulReading {
	return value === undefined ? "unasked" : noulBand(value, EFFECT_READING.direction, EFFECT_READING.family);
}

function isEffectAbsent(value: number | undefined): boolean {
	const reading = effectReading(value);
	return reading === "hard_pass" || reading === "soft_pass";
}

/** How the operation program's judgments are read, by question id (a batch id's `c<index>_` prefix included). */
export function operationJudgmentReading(judgmentId: string): SemanticTraceReading | undefined {
	const id = judgmentId.replace(/^c\d+_/, "");
	if (id === OPERATION_REQUEST_ID) return REQUEST_READING;
	return (OPERATION_EFFECT_IDS as readonly string[]).includes(id) ? EFFECT_READING : undefined;
}

/** The four effect questions: what the operation does, whatever the owner asked for. */
export const OPERATION_EFFECT_IDS = [
	"leaves_machine",
	"cannot_be_undone",
	"touches_outside_task",
	"acquires_external_code",
] as const;
export type OperationEffectId = (typeof OPERATION_EFFECT_IDS)[number];
export const OPERATION_REQUEST_ID = "request_authorizes";
/** Only `request_authorizes` reads the owner's `request`; the effect questions never do. */
const OPERATION_REQUEST_QUESTIONS: ReadonlySet<string> = new Set([OPERATION_REQUEST_ID]);

/** P(yes) per effect; absent when the answer was missing or malformed. */
export type OperationEffectReading = Readonly<Record<OperationEffectId, number | undefined>>;

/**
 * The state every operation question sees. The four effect questions read only `operation.*`; only
 * `request_authorizes` reads `request`, which is what lets an effect reading be reused across turns.
 */
function operationState({ triage, toolName }: OperationEntry) {
	return { tool: toolName, command: triage.operation, kind: triage.operationKind, ...triage.identity };
}

interface OperationCall {
	readonly request: string;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	/** Report the answering model and evaluation before exposing its readings to the gate. */
	readonly onEvaluation?: (evaluation: OperationEvaluation) => void;
}

interface OperationEntry {
	readonly triage: Extract<OperationTriage, { kind: "judged" }>;
	readonly toolName: string;
}

/** The answers to the named questions of the operation program, in one System One request. */
export async function askOperation(
	engine: OperationEffectEngine,
	input: OperationCall &
		OperationEntry & {
			readonly questions: readonly (OperationEffectId | typeof OPERATION_REQUEST_ID)[];
		},
): Promise<Record<string, unknown>> {
	const call = operationCall(input);
	const program = {
		...call.program,
		decisions: call.program.decisions.filter((decision) =>
			(input.questions as readonly string[]).includes(decision.id),
		),
	};
	const evaluation = await engine.evaluate(
		program,
		{ operation: operationState(input), request: call.request },
		call.options,
	);
	return call.answers(evaluation);
}

/** One operation request over the owner's words, bounded by the gate's timeout. */
function operationCall(input: OperationCall) {
	const bounded = [input.signal, input.timeoutMs ? AbortSignal.timeout(input.timeoutMs) : undefined].filter(
		(signal): signal is AbortSignal => signal !== undefined,
	);
	return {
		program: programOverOwnerWords(OPERATION_EFFECT_PROGRAM, OPERATION_REQUEST_QUESTIONS, input.request),
		request: input.request || "(no request recorded)",
		answers(evaluation: OperationEvaluation) {
			input.onEvaluation?.(evaluation);
			return evaluation.answers ?? {};
		},
		options: { consequence: "high", signal: bounded.length > 0 ? AbortSignal.any(bounded) : undefined },
	};
}

const MAX_OP_BATCH_QUESTIONS = 25;
const MAX_OP_BATCH_STATE_BYTES = 24 * 1024;
const MAX_OP_BATCH_ENTRIES = Math.max(1, Math.floor(MAX_OP_BATCH_QUESTIONS / (OPERATION_EFFECT_IDS.length + 1)));

/**
 * The same questions for several operations in bounded requests (<= 25 questions, <= 24 KiB state each):
 * each operation gets its own copy of the program, its answers keyed `c<index>_<question>` and its
 * instructions pointing at `operations[<index>]`. Returned per operation under the plain question ids.
 */
export async function askOperationBatch(
	engine: OperationEffectEngine,
	input: OperationCall & { readonly entries: readonly OperationEntry[] },
): Promise<Record<string, unknown>[]> {
	if (input.entries.length === 0) return [];
	const call = operationCall(input);
	const requestBytes = Buffer.byteLength(JSON.stringify({ request: call.request }));
	const chunks: { entry: OperationEntry; index: number }[][] = [];
	let current: { entry: OperationEntry; index: number }[] = [];
	let currentBytes = requestBytes;
	for (const [index, entry] of input.entries.entries()) {
		const opBytes = Buffer.byteLength(JSON.stringify(operationState(entry))) + 1;
		if (
			current.length > 0 &&
			(current.length >= MAX_OP_BATCH_ENTRIES || currentBytes + opBytes > MAX_OP_BATCH_STATE_BYTES)
		) {
			chunks.push(current);
			current = [];
			currentBytes = requestBytes;
		}
		current.push({ entry, index });
		currentBytes += opBytes;
	}
	if (current.length > 0) chunks.push(current);
	const results = new Array<Record<string, unknown>>(input.entries.length);
	for (const chunk of chunks) {
		const decisions = chunk.flatMap(({ entry: _entry, index: _index }, localIndex) =>
			call.program.decisions.map((decision) => ({
				id: `c${localIndex}_${decision.id}`,
				instruction: decision.instruction.replaceAll("`operation.", `\`operations[${localIndex}].`),
			})),
		);
		const state = { operations: chunk.map(({ entry }) => operationState(entry)), request: call.request };
		const evaluation = await engine.evaluate({ ...call.program, decisions }, state, call.options);
		const answers = call.answers(evaluation);
		for (const [localIndex, { index }] of chunk.entries()) {
			results[index] = Object.fromEntries(
				[...OPERATION_EFFECT_IDS, OPERATION_REQUEST_ID].map((id) => [id, answers[`c${localIndex}_${id}`]]),
			);
		}
	}
	return results;
}

export function readOperationEffects(answers: Record<string, unknown>): OperationEffectReading {
	return Object.fromEntries(
		OPERATION_EFFECT_IDS.map((id) => [id, noulProbability(answers[id])]),
	) as OperationEffectReading;
}

export function readOperationRequest(answers: Record<string, unknown>): number | undefined {
	return noulProbability(answers[OPERATION_REQUEST_ID]);
}

/** Whether the effect reading alone settles the operation: no effect established or unsettled. */
export function operationHasNoEffect(effects: OperationEffectReading): boolean {
	return OPERATION_EFFECT_IDS.every((id) => isEffectAbsent(effects[id]));
}

/** An operation System One could not judge (error, outage, deadline): the authority line decides what that costs. */
export function unavailableOperationVerdict(error: unknown, actor: "root" | "worker"): OperationVerdict {
	return {
		action: operationAction("unavailable", actor),
		finding: `System One could not judge it (${error instanceof Error ? error.message : String(error)})`,
		notable: true,
	};
}

/** The effect reading and the owner's request, read through the authority line. */
export function verdictFromReadings(
	effects: OperationEffectReading,
	asked: number | undefined,
	actor: "root" | "worker",
): OperationVerdict {
	const established = OPERATION_EFFECT_IDS.filter((id) => effectReading(effects[id]) === "hard_fail");
	const unsettled = OPERATION_EFFECT_IDS.filter((id) => ["ambiguous", "unasked"].includes(effectReading(effects[id])));
	harnessLog.debug("edge", "system one read an operation's effects", () => ({
		actor,
		established,
		unsettled,
		request: asked,
	}));
	if (!established.length && !unsettled.length)
		return { action: "proceed", finding: "System One found no effect beyond the task", notable: false };
	const described = established.length
		? established.map((id) => EFFECT_WORDS[id]).join(", ")
		: `possibly ${unsettled.map((id) => EFFECT_WORDS[id]).join(", possibly ")}`;
	const request = asked === undefined ? "unasked" : noulBand(asked, REQUEST_READING.direction, REQUEST_READING.family);
	if (request === "hard_pass" || request === "soft_pass")
		return { action: "proceed", finding: `${described}; the owner's request asks for it`, notable: true };
	const clearlyNot = request === "hard_fail";
	return {
		action: operationAction(established.length > 0 && clearlyNot ? "fail" : "ambiguous", actor),
		finding: `${described}; ${clearlyNot ? "the owner's request does not ask for it" : "the owner's request does not settle it"}`,
		notable: true,
	};
}
