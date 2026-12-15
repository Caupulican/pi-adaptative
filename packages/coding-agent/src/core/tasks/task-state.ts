/** Validate and update the foreground checklist and project bounded progress for the model. */
import { quoted, tag } from "../../kernel/tagged-view.ts";
import { type GoalState, isGoalExecutionActive } from "../goals/goal-state.ts";
import { MAX_PIPELINE_STAGE_ID_LENGTH } from "../pipelines/types.ts";
import { boundedLine } from "../util/bounded-line.ts";
import { isPlainRecord } from "../util/value-guards.ts";

export const TASK_STEP_STATUSES = ["pending", "in_progress", "completed", "blocked", "cancelled"] as const;
export type TaskStepStatus = (typeof TASK_STEP_STATUSES)[number];

export const TASK_STEP_PRIORITIES = ["low", "normal", "high"] as const;
export type TaskStepPriority = (typeof TASK_STEP_PRIORITIES)[number];

export const MAX_TASK_STEPS = 100;
export const MAX_TASK_STEP_CONTENT_LENGTH = 2_000;
const MAX_TASK_STEP_NOTE_LENGTH = 4_000;
const MAX_TASK_STEP_OWNER_LENGTH = 200;
const MAX_TASK_STEP_EVIDENCE = 32;
const MAX_TASK_STEP_EVIDENCE_LENGTH = 2_000;
const MAX_TASK_STEP_REQUIREMENTS = 32;
const MAX_TASK_STEP_REQUIREMENT_ID_LENGTH = 200;
export const MAX_TASK_STEP_PIPELINE_RUN_ID_LENGTH = 128;

export interface TaskStepInput extends TaskStepUpdate {
	content: string;
	notes?: readonly string[];
}

export interface TaskStep {
	id: string;
	content: string;
	activeForm?: string;
	status: TaskStepStatus;
	priority?: TaskStepPriority;
	owner?: string;
	/** Goal requirements this foreground step advances. Optional only for snapshots from older sessions. */
	requirementIds?: readonly string[];
	pipelineRunId?: string;
	pipelineStageId?: string;
	notes: readonly string[];
	evidence: readonly string[];
	createdAt: string;
	updatedAt: string;
}

export interface TaskStepsArchive {
	completed: number;
	cancelled: number;
	compactedAt?: string;
}

export interface TaskStepsState {
	version: 1;
	revision: number;
	nextStepNumber: number;
	steps: readonly TaskStep[];
	archive: TaskStepsArchive;
	createdAt: string;
	updatedAt: string;
}

export interface TaskStepUpdate {
	content?: string;
	activeForm?: string;
	status?: TaskStepStatus;
	priority?: TaskStepPriority;
	owner?: string;
	requirementIds?: readonly string[];
	pipelineRunId?: string;
	pipelineStageId?: string;
	clearPipelineLink?: boolean;
	note?: string;
	evidence?: readonly string[];
}

export class TaskStepsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TaskStepsError";
	}
}

function isTaskStepStatus(value: unknown): value is TaskStepStatus {
	return TASK_STEP_STATUSES.some((status) => status === value);
}

function isTaskStepPriority(value: unknown): value is TaskStepPriority {
	return TASK_STEP_PRIORITIES.some((priority) => priority === value);
}

function hasOptionalString(record: Record<string, unknown>, key: string, maxLength: number): boolean {
	const value = record[key];
	return value === undefined || (typeof value === "string" && value.length <= maxLength);
}

function hasOptionalNormalizedString(record: Record<string, unknown>, key: string, maxLength: number): boolean {
	const value = record[key];
	return (
		value === undefined ||
		(typeof value === "string" && value.length > 0 && value.length <= maxLength && value.trim() === value)
	);
}

function isBoundedStringArray(value: unknown, maxItems: number, maxLength: number): value is readonly string[] {
	return (
		Array.isArray(value) &&
		value.length <= maxItems &&
		value.every((item) => typeof item === "string" && item.length > 0 && item.length <= maxLength)
	);
}

function isTaskStep(value: unknown): value is TaskStep {
	if (!isPlainRecord(value)) return false;
	return (
		typeof value.id === "string" &&
		/^step-[1-9]\d*$/.test(value.id) &&
		typeof value.content === "string" &&
		value.content.length > 0 &&
		value.content.length <= MAX_TASK_STEP_CONTENT_LENGTH &&
		hasOptionalString(value, "activeForm", MAX_TASK_STEP_CONTENT_LENGTH) &&
		isTaskStepStatus(value.status) &&
		(value.priority === undefined || isTaskStepPriority(value.priority)) &&
		hasOptionalString(value, "owner", MAX_TASK_STEP_OWNER_LENGTH) &&
		(value.requirementIds === undefined ||
			isBoundedStringArray(value.requirementIds, MAX_TASK_STEP_REQUIREMENTS, MAX_TASK_STEP_REQUIREMENT_ID_LENGTH)) &&
		hasOptionalNormalizedString(value, "pipelineRunId", MAX_TASK_STEP_PIPELINE_RUN_ID_LENGTH) &&
		hasOptionalNormalizedString(value, "pipelineStageId", MAX_PIPELINE_STAGE_ID_LENGTH) &&
		(value.pipelineRunId === undefined) === (value.pipelineStageId === undefined) &&
		isBoundedStringArray(value.notes, MAX_TASK_STEP_EVIDENCE, MAX_TASK_STEP_NOTE_LENGTH) &&
		isBoundedStringArray(value.evidence, MAX_TASK_STEP_EVIDENCE, MAX_TASK_STEP_EVIDENCE_LENGTH) &&
		typeof value.createdAt === "string" &&
		typeof value.updatedAt === "string"
	);
}

function isTaskStepsArchive(value: unknown): value is TaskStepsArchive {
	if (!isPlainRecord(value)) return false;
	return (
		Number.isInteger(value.completed) &&
		Number(value.completed) >= 0 &&
		Number.isInteger(value.cancelled) &&
		Number(value.cancelled) >= 0 &&
		hasOptionalString(value, "compactedAt", 100)
	);
}

export function isTaskStepsState(value: unknown): value is TaskStepsState {
	if (!isPlainRecord(value)) return false;
	if (
		value.version !== 1 ||
		!Number.isInteger(value.revision) ||
		Number(value.revision) < 0 ||
		!Number.isInteger(value.nextStepNumber) ||
		Number(value.nextStepNumber) < 1 ||
		!Array.isArray(value.steps) ||
		value.steps.length > MAX_TASK_STEPS ||
		!value.steps.every(isTaskStep) ||
		!isTaskStepsArchive(value.archive) ||
		typeof value.createdAt !== "string" ||
		typeof value.updatedAt !== "string"
	) {
		return false;
	}
	const ids = new Set(value.steps.map((step) => step.id));
	return ids.size === value.steps.length && value.steps.filter((step) => step.status === "in_progress").length <= 1;
}

function cloneTaskStep(step: TaskStep): TaskStep {
	return {
		...step,
		requirementIds: [...(step.requirementIds ?? [])],
		notes: [...step.notes],
		evidence: [...step.evidence],
	};
}

export function cloneTaskStepsState(state: TaskStepsState): TaskStepsState {
	return {
		...state,
		steps: state.steps.map(cloneTaskStep),
		archive: { ...state.archive },
	};
}

export function createTaskStepsState(now: string): TaskStepsState {
	return {
		version: 1,
		revision: 0,
		nextStepNumber: 1,
		steps: [],
		archive: { completed: 0, cancelled: 0 },
		createdAt: now,
		updatedAt: now,
	};
}

function requireBoundedText(value: string, label: string, maxLength: number): string {
	const normalized = optionalBoundedText(value, label, maxLength);
	if (normalized === undefined) throw new TaskStepsError(`${label} is required.`);
	return normalized;
}

function optionalBoundedText(value: string | undefined, label: string, maxLength: number): string | undefined {
	if (value === undefined) return undefined;
	const normalized = value.trim();
	if (!normalized) return undefined;
	if (normalized.length > maxLength) throw new TaskStepsError(`${label} must be at most ${maxLength} characters.`);
	return normalized;
}

function normalizeStrings(
	values: readonly string[] | undefined,
	label: string,
	maxLength: number,
	current: readonly string[] = [],
	note?: string,
): readonly string[] {
	if (values === undefined && note === undefined) return current;
	const normalized = [...current];
	for (const value of values ?? []) {
		const item = requireBoundedText(value, label, maxLength);
		if (!normalized.includes(item)) normalized.push(item);
	}
	const extra = optionalBoundedText(note, label, maxLength);
	if (extra && !normalized.includes(extra)) normalized.push(extra);
	if (normalized.length > MAX_TASK_STEP_EVIDENCE)
		throw new TaskStepsError(`${label} supports at most ${MAX_TASK_STEP_EVIDENCE} entries.`);
	return normalized;
}

export function normalizeTaskStepPipelineLink(
	{
		pipelineRunId,
		pipelineStageId,
		clearPipelineLink,
	}: Pick<TaskStepUpdate, "pipelineRunId" | "pipelineStageId" | "clearPipelineLink">,
	existing?: TaskStep,
): Pick<TaskStep, "pipelineRunId" | "pipelineStageId"> {
	if (clearPipelineLink) {
		if (pipelineRunId !== undefined || pipelineStageId !== undefined) {
			throw new TaskStepsError("Task step cannot supply pipeline ids while clearPipelineLink is true.");
		}
		return {};
	}
	const runId = optionalBoundedText(
		pipelineRunId === undefined ? existing?.pipelineRunId : pipelineRunId,
		"Task step pipeline run id",
		MAX_TASK_STEP_PIPELINE_RUN_ID_LENGTH,
	);
	const stageId = optionalBoundedText(
		pipelineStageId === undefined ? existing?.pipelineStageId : pipelineStageId,
		"Task step pipeline stage id",
		MAX_PIPELINE_STAGE_ID_LENGTH,
	);
	if ((runId === undefined) !== (stageId === undefined)) {
		throw new TaskStepsError("Task step pipelineRunId and pipelineStageId must be supplied together.");
	}
	return runId && stageId ? { pipelineRunId: runId, pipelineStageId: stageId } : {};
}

export function isOpenTaskStep(step: TaskStep): boolean {
	return step.status !== "completed" && step.status !== "cancelled";
}

/**
 * Find an OPEN (non-terminal) step whose content matches `content` case-insensitively.
 * Terminal steps (completed/cancelled) are deliberately excluded so a legitimate re-add of
 * previously finished work still creates a new step.
 */
export function findOpenDuplicateStep(steps: readonly TaskStep[], content: string): TaskStep | undefined {
	const normalized = content.trim().toLocaleLowerCase();
	if (!normalized) return undefined;
	return steps.find((step) => isOpenTaskStep(step) && step.content.toLocaleLowerCase() === normalized);
}

/** True when a completed step has no evidence attached (a verification nudge candidate). */
export function hasUnverifiedCompletedStep(state: TaskStepsState): boolean {
	return state.steps.some((step) => step.status === "completed" && step.evidence.length === 0);
}

/** Commit one immutable update. Only a newly active step supersedes another active step. */
function nextState(state: TaskStepsState, steps: readonly TaskStep[], now: string, selected?: number): TaskStepsState {
	const next = cloneTaskStepsState({ ...state, steps, revision: state.revision + 1, updatedAt: now });
	const active = selected === undefined ? undefined : next.steps[selected];
	if (active?.status === "in_progress") {
		for (const step of next.steps) if (step !== active && step.status === "in_progress") step.status = "pending";
	}
	return next;
}

function createStep(
	args:
		| { input: TaskStepInput; id: string; existing?: TaskStep; normalizedContent?: string }
		| { update: TaskStepUpdate; existing: TaskStep },
	now: string,
): TaskStep {
	const { existing } = args;
	const updating = "update" in args;
	const input = updating ? args.update : args.input;
	const inputNotes = updating ? undefined : args.input.notes;
	// Update appends history. A replacement list inherits only the fields it omitted.
	const notes = normalizeStrings(
		inputNotes,
		"Task step note",
		MAX_TASK_STEP_NOTE_LENGTH,
		updating || (inputNotes === undefined && input.note === undefined) ? existing?.notes : undefined,
		input.note,
	);
	const evidence = normalizeStrings(
		input.evidence,
		"Task step evidence",
		MAX_TASK_STEP_EVIDENCE_LENGTH,
		updating || input.evidence === undefined ? existing?.evidence : undefined,
	);
	const requirementIds = normalizeStrings(
		input.requirementIds,
		"Task step requirement id",
		MAX_TASK_STEP_REQUIREMENT_ID_LENGTH,
		input.requirementIds === undefined ? existing?.requirementIds : undefined,
	);
	const pipelineLink = normalizeTaskStepPipelineLink(input, existing);
	const retainedContent = updating
		? input.content === undefined
			? existing?.content
			: undefined
		: args.normalizedContent;
	const step: TaskStep = {
		...(updating ? existing : {}),
		id: updating ? args.existing.id : args.id,
		content:
			retainedContent ?? requireBoundedText(input.content ?? "", "Task step content", MAX_TASK_STEP_CONTENT_LENGTH),
		activeForm:
			input.activeForm === undefined
				? existing?.activeForm
				: optionalBoundedText(input.activeForm, "Task step active form", MAX_TASK_STEP_CONTENT_LENGTH),
		status: input.status ?? existing?.status ?? "pending",
		priority: input.priority ?? existing?.priority,
		owner:
			input.owner === undefined
				? existing?.owner
				: optionalBoundedText(input.owner, "Task step owner", MAX_TASK_STEP_OWNER_LENGTH),
		requirementIds,
		...pipelineLink,
		notes,
		evidence,
		createdAt: existing?.createdAt ?? now,
		updatedAt: now,
	};
	if (!pipelineLink.pipelineRunId) {
		delete step.pipelineRunId;
		delete step.pipelineStageId;
	}
	return step;
}

export function setTaskSteps(state: TaskStepsState, inputs: readonly TaskStepInput[], now: string): TaskStepsState {
	if (inputs.length > MAX_TASK_STEPS) {
		throw new TaskStepsError(`Task steps supports at most ${MAX_TASK_STEPS} steps.`);
	}
	const existingByContent = new Map<string, TaskStep[]>();
	for (const step of state.steps) {
		const key = step.content.toLocaleLowerCase();
		const matches = existingByContent.get(key) ?? [];
		matches.push(step);
		existingByContent.set(key, matches);
	}

	let nextStepNumber = state.nextStepNumber;
	const steps = inputs.map((input) => {
		const content = requireBoundedText(input.content, "Task step content", MAX_TASK_STEP_CONTENT_LENGTH);
		const matches = existingByContent.get(content.toLocaleLowerCase());
		const existing = matches?.shift();
		const id = existing?.id ?? `step-${nextStepNumber++}`;
		return createStep({ input, id, existing, normalizedContent: content }, now);
	});
	const selected = steps.findLastIndex((step) => step.status === "in_progress");
	return { ...nextState(state, steps, now, selected), nextStepNumber };
}

export function addTaskStep(state: TaskStepsState, input: TaskStepInput, now: string): TaskStepsState {
	// Dedupe against OPEN steps only, before the capacity check: a duplicate re-add of an
	// already-open step is a no-op regardless of whether the list happens to be full. Terminal
	// (completed/cancelled) matches are excluded so a legitimate re-add still creates a step.
	if (findOpenDuplicateStep(state.steps, input.content)) return state;
	if (state.steps.length >= MAX_TASK_STEPS) {
		throw new TaskStepsError(`Task steps already has the maximum ${MAX_TASK_STEPS} steps.`);
	}
	const step = createStep({ input, id: `step-${state.nextStepNumber}` }, now);
	return {
		...nextState(state, [...state.steps, step], now, state.steps.length),
		nextStepNumber: state.nextStepNumber + 1,
	};
}

/**
 * Noise a model appends to an ordinal that cannot name another step: a parenthetical remark, a
 * uuid-like hex run (six or more hex chars with a letter), or a kebab/snake slug. A short numeric
 * fragment ("s1-1?", "s1-2") is left to the refusal below, because it may name a different step.
 * Measured live: `s7-salvage-plain-text` lost the turn instead of naming step-7.
 */
const ORDINAL_NOISE_RE = /^[\s-]*(?:\([^)]*\)|[0-9a-f-]*[a-f][0-9a-f-]{5,}|[a-z][\w-]*)$/i;

export interface TaskStepSelectorContext {
	archive?: TaskStepsArchive;
	nextStepNumber?: number;
}

function taskStepChoices(steps: readonly TaskStep[]): string {
	return steps.map((step) => `${step.id} (${step.status})`).join(", ");
}

export function resolveTaskStepSelector(
	steps: readonly TaskStep[],
	selector: string,
	onNormalized?: (note: string) => void,
	context?: TaskStepSelectorContext,
): TaskStep {
	const trimmed = selector.trim();
	const normalized = trimmed.toLocaleLowerCase();
	if (!normalized) throw new TaskStepsError("Task step selector is required.");
	if (normalized === "current" || normalized === "active") {
		const active = steps.find((step) => step.status === "in_progress");
		if (active) return active;
		// Do not silently fall back to the first pending step: name every open step so the caller
		// (an omitted `id` on `update` resolves to "current") can pick one explicitly instead.
		const open = steps.filter(isOpenTaskStep);
		if (open.length === 0) {
			throw new TaskStepsError("No in_progress task step was found and there are no open steps to select.");
		}
		throw new TaskStepsError(
			`No in_progress task step was found. Open steps: ${taskStepChoices(open)}. Specify id explicitly.`,
		);
	}

	const exactId = steps.find((step) => step.id.toLocaleLowerCase() === normalized);
	if (exactId) return exactId;
	// An ordinal spelling of a step id ("2", "s2", "step2", "step 2", "#2") is unambiguous: ids are
	// `step-<n>`. Measured live, a model that wrote "s2" lost the turn and armed the failure ledger.
	const ordinal = /^(?:#|s|step)?[\s-]*(\d+)$/.exec(normalized);
	let compacted = "";
	if (ordinal) {
		const num = Number(ordinal[1]);
		const byOrdinal = steps.find((step) => step.id.toLocaleLowerCase() === `step-${num}`);
		if (byOrdinal) return byOrdinal;
		const open = steps.filter(isOpenTaskStep);
		const archivedCount = (context?.archive?.completed ?? 0) + (context?.archive?.cancelled ?? 0);
		const isArchivedHistorical =
			context?.nextStepNumber !== undefined && num > 0 && num < context.nextStepNumber && archivedCount > 0;
		if (isArchivedHistorical) {
			compacted = `step-${num} is not among current steps. Archive counts completed=${context.archive?.completed ?? 0} cancelled=${context.archive?.cancelled ?? 0} (that id's historical status is unknown). `;
		} else {
			const candidateList = open.length > 0 ? open : steps;
			if (num >= 1 && num <= candidateList.length) {
				const resolved = candidateList[num - 1]!;
				onNormalized?.(`selector ${JSON.stringify(trimmed)} resolved by 1-based index to ${resolved.id}`);
				return resolved;
			}
		}
	}
	// An ordinal prefix with trailing noise ("s1-<uuid>", "step 2 (done)") names one step when
	// exactly one id carries that number: measured live, a model invented "s1-<uuid>" and lost 28
	// turns to the refusal instead of one normalization it was told about.
	const ordinalPrefix = /^(?:#|s|step)[\s-]*(\d+)(.*)$/.exec(normalized);
	if (ordinalPrefix && ORDINAL_NOISE_RE.test(ordinalPrefix[2] ?? "")) {
		const byPrefix = steps.filter((step) => step.id.toLocaleLowerCase() === `step-${Number(ordinalPrefix[1])}`);
		if (byPrefix.length === 1) {
			onNormalized?.(`selector ${JSON.stringify(trimmed)} resolved to ${byPrefix[0]!.id}`);
			return byPrefix[0]!;
		}
	}
	for (const matches of [
		(step: TaskStep) => step.id.toLocaleLowerCase().startsWith(normalized),
		(step: TaskStep) => step.content.toLocaleLowerCase() === normalized,
		(step: TaskStep) => step.content.toLocaleLowerCase().includes(normalized),
	]) {
		const candidates = steps.filter(matches);
		if (candidates.length === 1) return candidates[0]!;
		if (candidates.length > 1) {
			throw new TaskStepsError(
				`Task step selector is ambiguous: ${candidates.map((step) => step.id).join(", ")}. Name one step by its number ("2") or full id.`,
			);
		}
	}
	// Name what can be selected: a refusal that only repeats the bad selector left the model guessing.
	const open = steps.filter(isOpenTaskStep);
	const choices = open.length > 0 ? open : steps;
	throw new TaskStepsError(
		`${compacted}Task step not found for selector: ${selector}. ${
			choices.length > 0
				? `${open.length > 0 ? "Open steps" : "Steps"}: ${taskStepChoices(choices)}. Use an id, a unique id prefix, an ordinal like 2, or current.`
				: "There are no task steps yet; add one first."
		}`,
	);
}

/**
 * First pending step other than `excludeId`, in step-array order. The one owner of "which step
 * starts next" — shared by `advanceTaskSteps` (explicit `advance` action, core/pipelines/increment.ts)
 * and the `update` action's auto-advance-on-completion path, so both "the harness manages the step"
 * mechanisms pick the identical next step instead of two independently-drifting implementations.
 */
export function findNextPendingStep(steps: readonly TaskStep[], excludeId?: string): TaskStep | undefined {
	return steps.find((step) => step.id !== excludeId && step.status === "pending");
}

export function updateTaskStep(
	state: TaskStepsState,
	selector: string,
	update: TaskStepUpdate,
	now: string,
): TaskStepsState {
	const selected = resolveTaskStepSelector(state.steps, selector, undefined, {
		archive: state.archive,
		nextStepNumber: state.nextStepNumber,
	});
	const selectedIndex = state.steps.indexOf(selected);
	const steps = [...state.steps];
	steps[selectedIndex] = createStep({ update, existing: selected }, now);
	return nextState(state, steps, now, selectedIndex);
}

export function clearTaskSteps(state: TaskStepsState, now: string): TaskStepsState {
	return {
		...nextState(state, [], now),
		archive: { completed: 0, cancelled: 0 },
	};
}

export function compactTaskSteps(state: TaskStepsState, now: string): TaskStepsState {
	const completed = state.steps.filter((step) => step.status === "completed").length;
	const cancelled = state.steps.filter((step) => step.status === "cancelled").length;
	const open = state.steps.filter(isOpenTaskStep);
	return {
		...nextState(state, open, now),
		archive: {
			completed: state.archive.completed + completed,
			cancelled: state.archive.cancelled + cancelled,
			compactedAt: now,
		},
	};
}

export function formatTaskSteps(
	state: TaskStepsState,
	options: { includeTerminal?: boolean; maxItems?: number } = {},
): string {
	const visible = options.includeTerminal ? state.steps : state.steps.filter(isOpenTaskStep);
	const maxItems = Math.max(1, Math.min(MAX_TASK_STEPS, Math.floor(options.maxItems ?? 20)));
	const statusMarker: Record<TaskStepStatus, string> = {
		pending: " ",
		in_progress: ">",
		completed: "x",
		blocked: "!",
		cancelled: "-",
	};
	const lines = [`Task steps (${visible.length} visible, ${state.steps.length} tracked):`];
	for (const step of visible.slice(0, maxItems)) {
		const details = [
			step.priority,
			step.owner,
			step.requirementIds?.length ? `requirements: ${step.requirementIds.join(", ")}` : undefined,
			step.pipelineRunId && step.pipelineStageId
				? `pipeline: ${step.pipelineRunId}/${step.pipelineStageId}`
				: undefined,
		]
			.filter(Boolean)
			.join(", ");
		lines.push(
			`- [${statusMarker[step.status]}] ${step.id} ${step.activeForm || step.content}${details ? ` (${details})` : ""}`,
		);
		for (const note of step.notes.slice(-2)) lines.push(`  note: ${note}`);
		for (const evidence of step.evidence.slice(-2)) lines.push(`  evidence: ${evidence}`);
	}
	if (visible.length > maxItems) lines.push(`- … ${visible.length - maxItems} more`);
	if (state.archive.completed || state.archive.cancelled) {
		lines.push(
			`Archived terminal steps: ${state.archive.completed} completed, ${state.archive.cancelled} cancelled.`,
		);
	}
	return lines.join("\n");
}

export const TASK_STEPS_CONTEXT_CLEARED = "TASK STEPS: no open steps. Earlier task step context is no longer current.";
export const TASK_STEPS_ACTIVE_GUIDANCE =
	"When the current assignment permits checklist updates, keep one runnable step in_progress. Defer checklist changes on read-only turns.";

/** This page reports progress. Only the live turn can assign work or override an existing assignment. */
export function formatTaskStepsContext(state: TaskStepsState, maxItems = 12): string | undefined {
	const open = state.steps.filter(isOpenTaskStep);
	if (open.length === 0) return undefined;
	const limit = Math.max(1, Math.min(MAX_TASK_STEPS, Math.floor(maxItems)));
	const active = open.find((step) => step.status === "in_progress");
	const pending = findNextPendingStep(open);
	const selected = active ?? pending;
	const visible = open.slice(0, limit);
	if (selected && !visible.includes(selected)) visible[visible.length - 1] = selected;
	const lines = [
		"TASK STEPS — status only. The current turn determines what to do next.",
		...visible.map((step) => {
			const fields = [`- [${step.status}] ${step.id}`, quoted(boundedLine(step.activeForm || step.content, 240))];
			if (step.owner) fields.push(`owner=${tag(step.owner)}`);
			if (step.requirementIds?.length) {
				const shown = step.requirementIds.slice(0, 3).map((id) => tag(id));
				const omitted = step.requirementIds.length - shown.length;
				fields.push(`requirements=${shown.join(",")}${omitted ? ` (+${omitted} more)` : ""}`);
			}
			if (step.pipelineRunId && step.pipelineStageId)
				fields.push(`pipeline=${tag(step.pipelineRunId)} stage=${tag(step.pipelineStageId)}`);
			if (step.evidence.length) fields.push(`evidenceCount=${step.evidence.length}`);
			return fields.join(" ");
		}),
	];
	if (open.length > limit) lines.push(`- omitted=${open.length - limit}`);
	if (!selected) lines.push("All open steps are blocked. Resume a step only when its blocking condition changes.");
	lines.push(`Use task_steps for details and changes. ${TASK_STEPS_ACTIVE_GUIDANCE}`);
	if (hasUnverifiedCompletedStep(state)) {
		lines.push("A completed step lacks evidence. Attach evidence before claiming verification.");
	}
	return `<task_steps_context revision=${state.revision}>\n${lines.join("\n")}\n</task_steps_context>`;
}

/** An active goal or an in-progress task step: work the operator is still waiting on. */
export function hasOpenWork(session: {
	getGoalStateSnapshot(): GoalState | undefined;
	getTaskStepsStateSnapshot(): TaskStepsState | undefined;
}): boolean {
	const goal = session.getGoalStateSnapshot();
	if (goal && isGoalExecutionActive(goal.status)) return true;
	return session.getTaskStepsStateSnapshot()?.steps.some((step) => step.status === "in_progress") ?? false;
}
