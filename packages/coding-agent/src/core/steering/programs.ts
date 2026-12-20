/**
 * Steering decision programs and question packs for the steering checkpoints the harness asks.
 * Implements typed Decision Kernel integration (PH-001..PH-005, PH-011, PH-066).
 */

import type { ChoiceOption, DecisionDefinition, ScoreLevel } from "../../kernel/decision/primitives.ts";
import { createDecisionProgram, type DecisionProgram } from "../../kernel/decision/program.ts";
import { getL2bRuntimePort } from "../../kernel/l2b-runtime-ports.ts";
import { RESPONSIBILITY_DISPOSITIONS } from "../dedup/types.ts";
import { getQuestionPack } from "../system-one/catalog.ts";
import type { ValidationStage } from "../system-one/types.ts";
import { type AdaptationTier, OBJECTIVE_WORK_CLASS_OPTIONS, type WorkerSupervisionState } from "./program-packs.ts";
import { SteeringProtocolError } from "./types.ts";

export {
	type AdaptationTier,
	findPackForCheckpoint,
	isObjectiveWorkClass,
	type ObjectiveWorkClass,
	type QuestionKind,
	readAdaptationTier,
	readObjectiveWorkClass,
	STEERING_QUESTION_PACKS,
	type SteeringQuestionDef,
	type SteeringQuestionPack,
	WORKER_SUPERVISION_STATES,
	type WorkerSupervisionState,
} from "./program-packs.ts";

const boolQ = (
	id: string,
	instruction: string,
	t: string,
	f: string,
	direction?: "required_false",
): DecisionDefinition => ({
	kind: "boolean",
	id,
	...(direction ? { direction } : {}),
	instruction,
	criteria: { true: t, false: f },
});

function compileCandidateFitChoices(
	rawCandidates: unknown,
	decisions: DecisionDefinition[],
	params: {
		id: string;
		instruction: string;
		fallback: string;
		describe: (item: Record<string, unknown>) => string;
		formatFitInstruction: (id: string) => string;
	},
): void {
	if (!Array.isArray(rawCandidates) || rawCandidates.length === 0) return;
	const options: Record<string, ChoiceOption> = Object.create(null);
	for (const item of rawCandidates) {
		const id = item?.id;
		if (typeof id !== "string" || !id || id === "none" || id in Object.prototype || id in options)
			throw new Error(`Invalid or duplicate candidate ID for ${params.id}`);
		options[id] = { description: params.describe(item) };
		decisions.push(
			boolQ(
				`fits::${id}`,
				params.formatFitInstruction(id),
				"Candidate satisfies the required need.",
				"Candidate does not satisfy the need.",
			),
		);
	}
	if (rawCandidates.length === 1) options.none = { description: params.fallback };
	decisions.push({ kind: "choice", id: params.id, instruction: params.instruction, options });
}

/**
 * A yes/no question restating a fact code has already established is not asked: the caller checked
 * the fact (and stops on its failure) before the checkpoint, and the fact stays in the state.
 */
function unlessSettledByCode(fact: unknown, decision: DecisionDefinition): DecisionDefinition[] {
	return fact === true ? [] : [decision];
}

function buildDecisionsFromPack(
	stage: ValidationStage,
	decisions: DecisionDefinition[],
	omit: readonly string[] = [],
): void {
	const pack = getQuestionPack(stage);
	for (const [id, question] of Object.entries(pack)) {
		if (omit.includes(id)) continue;
		if (question.type === "choice") {
			const options: Record<string, ChoiceOption> = {};
			if (question.criteria && !Array.isArray(question.criteria)) {
				for (const [key, description] of Object.entries(question.criteria)) {
					options[key] = { description: String(description) };
				}
			}
			if (Object.keys(options).length === 0) {
				options.none = { description: "No catalog option" };
			}
			decisions.push({
				kind: "choice",
				id,
				instruction: question.instructions,
				options,
			});
		} else if (question.type === "score") {
			const levels: ScoreLevel[] = Array.isArray(question.criteria)
				? question.criteria.map((description, value) => ({ value, description: String(description) }))
				: [{ value: 0, description: question.instructions }];
			decisions.push({
				kind: "score",
				id,
				instruction: question.instructions,
				levels,
			});
		} else {
			const record =
				question.criteria && !Array.isArray(question.criteria)
					? (question.criteria as Readonly<Record<string, string>>)
					: undefined;
			const trueText = typeof record?.true === "string" ? record.true : question.true;
			const falseText = typeof record?.false === "string" ? record.false : question.false;
			const criteria =
				trueText !== undefined || falseText !== undefined
					? {
							...(trueText !== undefined ? { true: trueText } : {}),
							...(falseText !== undefined ? { false: falseText } : {}),
						}
					: undefined;
			decisions.push({
				kind: "boolean",
				id,
				instruction: question.instructions,
				...(criteria ? { criteria } : {}),
			});
		}
	}
}
const STATIC_BOOL_CHECKPOINTS: Readonly<Record<string, readonly (readonly [string, string, string, string])[]>> = {
	"JEV-002": [
		[
			"acceptance_complete",
			"Is every behavior `request` asks for covered by at least one entry in `acceptanceCriteria`?",
			"All requested behaviors are covered.",
			"One or more requested behaviors lack criteria.",
		],
	],
	"JEV-003": [
		[
			"grounding_sufficient",
			"Does `request` name concrete enough targets (files, components, commands, machine or service state, or observable behaviors) to begin the work?",
			"Concrete targets exist to inspect or act on.",
			"Targets are too vague to start safely.",
		],
	],
	"JEV-006": [
		[
			"strategy_repetition",
			"Is the exact same failed action repeating without new evidence or multi-step track progression?",
			"Identical failed strategy repeats unchanged.",
			"Approaches vary or progress advances.",
		],
	],
	"JEV-024": [
		[
			"completion_plausible",
			"Is the objective plausibly complete on current proof?",
			"Current proof supports entering completion.",
			"Work or proof is still missing.",
		],
	],
	"JEV-011": [
		[
			"spec_complete",
			"Is CapabilitySpec completely defined?",
			"All required spec fields are defined.",
			"Material spec fields are missing.",
		],
		[
			"interface_sound",
			"Are inputs and outputs bounded and typed?",
			"Inputs/outputs are typed and bounded.",
			"Interfaces are vague or unbounded.",
		],
		[
			"side_effects_bounded",
			"Are denied behaviors and side effects explicit?",
			"Side effects and denials are explicit.",
			"Side effects are omitted or unclear.",
		],
		[
			"test_strategy_viable",
			"Are isolated and task-specific tests specified?",
			"Isolated task-specific tests are defined.",
			"Test strategy is missing or inadequate.",
		],
	],
	"JEV-012": [
		[
			"plan_viable",
			"Is the capability builder plan viable and bounded?",
			"Plan is feasible and bounded.",
			"Plan is infeasible or unbounded.",
		],
		[
			"architecture_fit",
			"Does the proposed implementation fit architectural boundaries?",
			"Respects layer and ownership boundaries.",
			"Violates architectural boundaries.",
		],
		[
			"builder_profile_sound",
			"Is the builder attempt configuration safe and sound?",
			"Profile, tools, and scope are safe.",
			"Configuration is unsafe or mismatched.",
		],
	],
	"JEV-014": [
		[
			"scope_bounded",
			"Is runtime modification scope strictly bounded?",
			"Changes stay strictly within target scope.",
			"Changes spill outside allowed scope.",
		],
		[
			"rollback_safe",
			"Is pre-mutation rollback snapshot verified?",
			"Rollback snapshot exists and is verified.",
			"Snapshot is missing or unverified.",
		],
		[
			"invariants_preserved",
			"Are core supervisor invariants preserved?",
			"Core invariants remain intact.",
			"An invariant is weakened or broken.",
		],
	],
	"JEV-027": [
		[
			"delivery_bundle_truthful",
			"Does DeliveryBundle accurately describe delivered artifacts?",
			"Bundle accurately matches delivered artifacts.",
			"Bundle misstates or omits artifacts.",
		],
		[
			"artifacts_verified",
			"Are delivered artifacts verified against working tree?",
			"Artifacts match verified working tree state.",
			"Artifacts are unverified or mismatched.",
		],
		[
			"limitations_disclosed",
			"Are known limitations and caveats disclosed?",
			"Known caveats and unrun checks are stated.",
			"Material caveats or gaps are omitted.",
		],
	],
	"JEV-028": [
		[
			"release_ready",
			"Is the objective ready for release action?",
			"All release prerequisites are satisfied.",
			"Release prerequisites remain incomplete.",
		],
		[
			"package_healthy",
			"Are package and artifacts healthy for publication/deployment?",
			"Packages and artifacts are intact and valid.",
			"Artifacts are broken, stale, or incomplete.",
		],
		[
			"deploy_safe",
			"Is deployment to target environment authorized and safe?",
			"Deployment is authorized and safe.",
			"Authorization or safety checks are missing.",
		],
	],
	"JEV-033": [
		[
			"spec_complete",
			"Is SpecialistSpec completely specified?",
			"All required specialist fields are present.",
			"Material fields are missing.",
		],
		[
			"role_bounded",
			"Is the authority role bounded and compliant?",
			"Role stays within allowed authority.",
			"Role exceeds allowed authority.",
		],
		[
			"tools_skills_sufficient",
			"Are required tools and skills adequate?",
			"Listed tools and skills cover the mission.",
			"Needed tools or skills are missing.",
		],
	],
	"JEV-035": [
		[
			"contract_sound",
			"Is the WorkerExecutionContract complete and valid?",
			"Contract is complete and valid.",
			"Contract is incomplete or invalid.",
		],
		[
			"authority_bounded",
			"Does worker authority stay within its profile ceiling?",
			"Authority fits within profile ceiling.",
			"Authority exceeds profile ceiling.",
		],
		[
			"within_charter",
			"Is worker execution contract within parent execution charter?",
			"Contract stays inside parent charter.",
			"Contract exceeds parent charter.",
		],
	],
	"JEV-036": [
		[
			"mission_fulfilled",
			"Did the specialist fulfill its assigned mission?",
			"Assigned mission outcomes are met.",
			"Mission outcomes are unmet or incomplete.",
		],
		[
			"proof_satisfied",
			"Were proof obligations satisfied with evidence?",
			"Required proof obligations have evidence.",
			"Proof obligations lack evidence.",
		],
		[
			"errors_cleared",
			"Were any execution errors resolved?",
			"No unresolved execution errors remain.",
			"Execution errors remain unresolved.",
		],
	],
	"JEV-043": [
		[
			"mutations_conform_to_disposition",
			"Do file mutations conform to granted responsibility disposition?",
			"Mutations match the granted disposition.",
			"Mutations diverge from the disposition.",
		],
		[
			"no_unauthorized_duplication",
			"Is the mutated code free of unauthorized semantic duplication?",
			"No unauthorized duplication introduced.",
			"Unauthorized semantic duplication exists.",
		],
		[
			"duplicate_responsibility_introduced",
			"Did this mutation introduce an unauthorized duplicate responsibility?",
			"Mutation added a duplicate responsibility.",
			"Mutation did not add a duplicate.",
		],
		[
			"intentional_waiver_applies",
			"Does an approved intentional duplication waiver apply to this mutation?",
			"An approved waiver explicitly covers this.",
			"No valid approved waiver covers this.",
		],
	],
	"JEV-044": [
		[
			"no_hidden_duplicates",
			"Did the final semantic dedup sweep prove zero hidden duplicates?",
			"Sweep found no hidden duplicate owners.",
			"Hidden duplicate owners remain or are unproved.",
		],
		[
			"single_semantic_owner",
			"Does every implemented responsibility have exactly one owner?",
			"Each responsibility has one clear owner.",
			"At least one responsibility has multiple owners.",
		],
		[
			"unintentional_duplicate_remaining",
			"Are there unintentional duplicate responsibilities remaining?",
			"Unintentional duplicates still remain.",
			"No unintentional duplicates remain.",
		],
	],
	"JEV-045": [
		[
			"waiver_valid",
			"Is the intentional duplication waiver valid for this responsibility?",
			"Waiver matches scope and remains valid.",
			"Waiver is expired, mismatched, or invalid.",
		],
		[
			"architectural_rationale_sound",
			"Is the architectural justification for duplication sound?",
			"Rationale justifies separate ownership.",
			"Rationale is weak or unsubstantiated.",
		],
	],
};

export function compileDecisionProgramForCheckpoint(checkpointId: string, state: unknown): DecisionProgram {
	const decisions: DecisionDefinition[] = [];
	const s = (state ?? {}) as Record<string, unknown>;
	const staticBools = Object.hasOwn(STATIC_BOOL_CHECKPOINTS, checkpointId)
		? STATIC_BOOL_CHECKPOINTS[checkpointId]
		: undefined;
	if (staticBools) {
		return createDecisionProgram({
			id: `pi:steering:program:${checkpointId}:1.0`,
			version: "1.0.0",
			decisions: staticBools.map(([id, instruction, t, f]) => boolQ(id, instruction, t, f)),
		});
	}

	switch (checkpointId) {
		// Admission. Each checkpoint asks only what its own outcome reads; every question is answerable
		// from the admission state (`request`, `constraints`, `acceptanceCriteria`).
		case "JEV-001":
			decisions.push(
				boolQ(
					"objective_coherent",
					"Does `request` state one coherent objective (its parts do not contradict each other or `constraints`)?",
					"Parts form one consistent goal.",
					"Parts contradict each other or constraints.",
				),
				{
					kind: "score",
					id: "ambiguity_severity",
					instruction:
						"How severe is the ambiguity left in `request` together with `acceptanceCriteria` (0=none, 3=cannot start)?",
					levels: [
						{ value: 0, description: "No ambiguity: the intended outcome is clear" },
						{ value: 1, description: "Minor ambiguity: reasonable defaults resolve it" },
						{ value: 2, description: "Significant ambiguity: different readings lead to different work" },
						{ value: 3, description: "Fatal ambiguity: the work cannot start without an answer" },
					],
				},
				boolQ(
					"missing_information",
					"Is information that only the user can supply missing from `request` and `constraints` (not something the repository or tools can reveal)?",
					"Required user-only choice or secret is absent.",
					"Repo/tools can supply what is needed.",
				),
			);
			break;
		case "JEV-004":
			decisions.push(
				boolQ(
					"work_remaining",
					"Is there material work remaining to reach completion?",
					"Required tasks or checks remain undone.",
					"All requested work appears complete.",
				),
				{
					kind: "choice",
					id: "missing_work_class",
					instruction: "Class of remaining work",
					options: OBJECTIVE_WORK_CLASS_OPTIONS,
				},
				boolQ(
					"evidence_sufficient",
					"Is fresh evidence sufficient for the next transition?",
					"Current facts ground the next step.",
					"Key facts are missing or stale.",
				),
				{
					kind: "score",
					id: "semantic_progress",
					instruction:
						"Semantic progress score toward the objective across current or sequential long-horizon tracks (0=none, 3=significant)",
					levels: [
						{ value: 0, description: "No progress: blocked or repeating identical failed action" },
						{ value: 1, description: "Minor progress: advancing survey, slice, or intermediate track" },
						{ value: 2, description: "Good progress: completing or verifying a concrete requirement track" },
						{ value: 3, description: "Significant progress: major requirement or full objective satisfied" },
					],
				},
				boolQ(...STATIC_BOOL_CHECKPOINTS["JEV-006"]![0]!),
				boolQ(
					"context_stale",
					"Has the working context drifted or become stale?",
					"Facts or plan lag behind current state.",
					"Context reflects current state.",
				),
				boolQ(
					"independent_worker_required",
					"Is an independent worker or verifier required?",
					"Separate reviewer or worker is needed.",
					"Current worker can handle this step.",
				),
				boolQ(
					"capability_escalation_required",
					"Does the task need capability escalation?",
					"Current capabilities cannot complete the task.",
					"Existing capabilities suffice.",
				),
				boolQ(
					"capability_gap_suspected",
					"Is a missing capability gap suspected?",
					"Evidence suggests a missing tool or skill.",
					"No capability gap is indicated.",
				),
				boolQ(...STATIC_BOOL_CHECKPOINTS["JEV-024"]![0]!),
			);
			break;
		case "JEV-007": {
			const rosterList = Array.isArray(s.roster) ? (s.roster as Array<Record<string, unknown>>) : [];
			const options: Record<string, { description: string }> = {};
			if (rosterList.length > 0) {
				for (const item of rosterList) {
					const id = String(item.id ?? item.capabilityId ?? "unknown");
					options[id] = { description: String(item.purpose ?? item.name ?? id) };
				}
			} else options.none = { description: "No existing capability in roster" };
			options.new_capability = { description: "Synthesize new capability" };
			decisions.push(
				boolQ(
					"needs_capability",
					"Is a capability required to satisfy the need?",
					"Need requires a dedicated capability.",
					"Existing tools already satisfy the need.",
				),
				{
					kind: "choice",
					id: "which_candidate",
					instruction: "Which catalog capability is most relevant?",
					options,
				},
			);
			break;
		}
		case "JEV-008":
			compileCandidateFitChoices(s.candidates, decisions, {
				id: "which_candidate",
				instruction: "Best fitting shortlisted capability candidate",
				fallback: "No shortlisted candidate fits",
				describe: (item) => String(item.purpose ?? item.kind ?? item.id ?? "unknown"),
				formatFitInstruction: (id) => `Does candidate '${id}' fulfill the required capability need?`,
			});
			decisions.push(
				boolQ(
					"gap_remains",
					"Does a capability gap remain after evaluating shortlisted candidates?",
					"No shortlisted candidate satisfies the need.",
					"At least one candidate satisfies the need.",
				),
			);
			break;
		case "JEV-009":
			decisions.push(
				boolQ(
					"gap_confirmed",
					"Is the capability gap confirmed?",
					"Evidence confirms no existing capability fits.",
					"Gap is unconfirmed or already covered.",
				),
				boolQ(
					"adaptation_needed",
					"Is autonomous synthesis of this capability justified?",
					"Synthesizing the capability is justified.",
					"Synthesis is unnecessary or premature.",
				),
				{
					kind: "choice",
					id: "min_adaptation_tier",
					instruction: "Minimum required adaptation tier",
					options: {
						standard: { description: "Standard tool or script" },
						advanced: { description: "Advanced extension or adapter" },
						critical: { description: "Core runtime modification" },
					},
				},
			);
			break;
		case "JEV-010": {
			const levels = Array.isArray(s.suggestedLevels) ? s.suggestedLevels : [];
			const options: Record<string, ChoiceOption> = Object.create(null);
			for (const { kind, available, reason } of getL2bRuntimePort().capabilityKindSupport())
				if (levels.includes(kind)) options[kind] = { description: available ? reason : kind.replaceAll("_", " ") };
			const count = Object.keys(options).length;
			if (!count) throw new SteeringProtocolError("No supported adaptation class supplied", checkpointId);
			// A provider choice requires two options. Refusal cannot authorize synthesis.
			if (count === 1) options.none = { description: "The available kind cannot meet the need" };
			decisions.push(
				{
					kind: "choice",
					id: "adaptation_class",
					instruction: "Choose smallest adequate adaptation class",
					options,
				},
				boolQ(
					"risk_acceptable",
					"Are side-effects and risk bounded?",
					"Risk and side effects stay bounded.",
					"Unbounded or excessive risk remains.",
				),
			);
			break;
		}
		case "JEV-013":
			decisions.push(
				boolQ(
					"spec_fulfilled",
					"Does the candidate fulfill what `spec` requires of it?",
					"Every spec requirement is satisfied.",
					"One or more spec requirements fail.",
				),
				...unlessSettledByCode(
					(s.mechanicalVerification as { passed?: unknown } | undefined)?.passed,
					boolQ(
						"tests_valid",
						"Are deterministic candidate tests passing?",
						"Candidate tests pass with fresh evidence.",
						"Tests fail, are missing, or are stale.",
					),
				),
				boolQ(
					"safety_satisfied",
					"Are safety boundaries and invariants intact?",
					"Safety boundaries remain intact.",
					"A boundary or invariant is violated.",
				),
			);
			break;
		case "JEV-015":
			decisions.push(
				...unlessSettledByCode(
					s.activationSucceeded,
					boolQ(
						"activation_succeeded",
						"Did capability activate cleanly in runtime?",
						"Activation completed without error.",
						"Activation failed or errored.",
					),
				),
				...unlessSettledByCode(
					s.runtimeHealthy,
					boolQ(
						"runtime_healthy",
						"Did runtime smoke verification pass?",
						"Smoke verification passed cleanly.",
						"Smoke verification failed or was skipped.",
					),
				),
				boolQ(
					"capability_available",
					"Is the newly activated capability discoverable and usable?",
					"Capability is registered and callable.",
					"Capability is unreachable or unusable.",
				),
			);
			break;
		case "JEV-016":
			decisions.push(
				...unlessSettledByCode(
					s.taskProofPassed,
					boolQ(
						"task_proof_passed",
						"Did task-specific proof pass with actual evidence?",
						"Task proof passed with concrete evidence.",
						"Proof failed or lacks evidence.",
					),
				),
				boolQ(
					"regression_absent",
					"Are side-effects and regressions absent?",
					"No regressions or unwanted effects appear.",
					"A regression or unwanted effect appeared.",
				),
				boolQ(
					"commit_approved",
					"Is candidate capability approved for persistent catalog commit?",
					"All proof supports committing to catalog.",
					"Proof is insufficient to commit.",
				),
			);
			break;
		case "JEV-025":
			buildDecisionsFromPack("completion", decisions, []);
			break;
		case "JEV-026":
			buildDecisionsFromPack("completion_challenge", decisions, []);
			break;
		case "JEV-031":
			decisions.push(
				boolQ(
					"specialist_needed",
					"Is a specialized agent/model profile needed for this task?",
					"Task requires a specialized role or expertise.",
					"A general worker suffices.",
				),
				boolQ(
					"existing_fit_insufficient",
					"Are existing specialists insufficient?",
					"No existing specialist adequately fits.",
					"An existing specialist fits the need.",
				),
				{
					kind: "choice",
					id: "specialization_type",
					instruction: "Primary specialist competency required",
					options: {
						domain_expert: { description: "Domain knowledge expert" },
						verifier: { description: "Independent verifier" },
						architect: { description: "System architect" },
						coder: { description: "Implementation specialist" },
						investigator: { description: "Defect investigator" },
					},
				},
			);
			break;
		case "JEV-032":
			compileCandidateFitChoices(s.candidates, decisions, {
				id: "best_candidate",
				instruction: "Best fitting specialist candidate",
				fallback: "No existing specialist candidate fits",
				describe: (item) => String(item.role ?? item.specialties ?? item.id ?? "unknown"),
				formatFitInstruction: (id) => `Does specialist candidate '${id}' fulfill the task need?`,
			});
			decisions.push(
				boolQ(
					"new_specialist_required",
					"Is synthesis of a new specialist required?",
					"No shortlisted specialist fits; synthesize one.",
					"An existing specialist can be reused.",
				),
			);
			break;
		case "JEV-034":
			decisions.push(
				...unlessSettledByCode(
					s.dependenciesComplete,
					boolQ(
						"dependencies_resolved",
						"Are all specialist dependencies (tools, capabilities, skills) resolved?",
						"Every listed dependency is resolved.",
						"One or more dependencies remain missing.",
					),
				),
				boolQ(
					"capabilities_ready",
					"Are required capabilities active and usable?",
					"Required capabilities are active.",
					"Capabilities are inactive or missing.",
				),
				boolQ(
					"tools_available",
					"Are declared tools available in worker environment?",
					"Declared tools are available.",
					"One or more tools are unavailable.",
				),
			);
			break;
		case "JEV-040":
			decisions.push(
				{
					kind: "choice",
					id: "lowest_adequate_adaptation",
					instruction: "Select lowest adequate adaptation tier",
					options: {
						strategy: { description: "Adjust plan, prompt, or parameters without changing tools" },
						expert_reroute: { description: "Switch routing band or model within existing fleet" },
						specialist: { description: "Synthesize specialized worker role and profile" },
						capability: { description: "Synthesize new tool, script, skill, or adapter" },
						runtime: { description: "Modify core runtime code with rollback protection" },
					} satisfies Record<AdaptationTier, ChoiceOption>,
				},
				{
					kind: "choice",
					id: "specialist_domain",
					instruction: "Target specialist domain if specialist adaptation is chosen",
					options: {
						ui_ux: { description: "User interface and visual design specialist" },
						architecture: { description: "System architecture specialist" },
						performance: { description: "Performance and optimization specialist" },
						security: { description: "Security and isolation specialist" },
						general_coder: { description: "General implementation coder" },
					},
					allowUnlistedChoice: true,
				},
			);
			break;
		case "JEV-041": {
			const candidatesList = Array.isArray(s.candidates) ? (s.candidates as Array<Record<string, unknown>>) : [];
			for (const item of candidatesList) {
				const id = String(item.id ?? "unknown");
				decisions.push(
					boolQ(
						`competes::${id}`,
						`Does proposed responsibility compete with or duplicate existing responsibility '${id}'?`,
						"Overlaps or duplicates that owner's responsibility.",
						"Distinct responsibility with no overlap.",
					),
				);
			}
			decisions.push(
				boolQ(
					"unique_responsibility",
					"Is proposed responsibility unique and non-competing?",
					"No existing owner shares this responsibility.",
					"An existing owner already covers it.",
				),
				boolQ(
					"competing_existing_detected",
					"Is there an existing semantic owner for this responsibility?",
					"An existing semantic owner is present.",
					"No competing semantic owner exists.",
				),
			);
			break;
		}
		case "JEV-042":
			decisions.push(
				{
					kind: "choice",
					id: "recommended_disposition",
					instruction: "Recommended responsibility disposition",
					options: RESPONSIBILITY_DISPOSITIONS,
				},
				boolQ(
					"same_responsibility",
					"Is this identical in intent to an existing responsibility?",
					"Same semantic intent as an existing owner.",
					"Different semantic intent.",
				),
			);
			break;
		case "JEV-WORKER-SUPERVISION":
			decisions.push(
				{
					kind: "choice",
					id: "worker_state",
					instruction:
						"Classify the live worker's state from `role`, `mission`, `idleBand`, `recentToolNames`, `changedFiles`, `recentFailures`, and `outputTail`. Explorers and verifiers progress by reading/searching and reporting; only implementers must edit files.",
					options: {
						progressing: {
							description:
								"Advancing its mission for its role; normal work, including one failure followed by a different fix.",
						},
						stuck: {
							description:
								"Same command or edit repeats the same error with no meaningful file or approach change, or idleBand is stalled.",
						},
						off_track: {
							description:
								"Paths, commands, or output target a different subject than `mission`, or a read-only role modifies code.",
						},
						repeating: {
							description:
								"Repeated attempts reuse the same failing strategy or trivial tweaks (e.g. bumping a timeout) with the same error.",
						},
						ready_for_verify: {
							description:
								"Implementer has non-empty `changedFiles` and `outputTail` declares work complete with no remaining steps.",
						},
						blocked: {
							description:
								"Blocked by an external outage/auth error (401/403/502/503/timeout), missing tool/permission, or different domain specialist.",
						},
					} satisfies Record<WorkerSupervisionState, ChoiceOption>,
				},
				boolQ(
					"needs_intervention",
					"Does this worker need supervisor intervention right now rather than continuing silently?",
					"The worker is stuck, repeating a failing strategy, off-track, blocked, or finished and waiting for verification.",
					"The worker is progressing normally on its mission for its role and should continue uninterrupted.",
					"required_false",
				),
			);
			break;
		default:
			throw new Error(`Unrecognized steering checkpoint '${checkpointId}'`);
	}

	return createDecisionProgram({
		id: `pi:steering:program:${checkpointId}:1.0`,
		version: "1.0.0",
		decisions,
	});
}
