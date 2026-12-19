/**
 * Steering decision programs and question packs for the steering checkpoints the harness asks.
 * Implements typed Decision Kernel integration (PH-001..PH-005, PH-011, PH-066).
 */

import type { ChoiceOption, DecisionDefinition, ScoreLevel } from "../../kernel/decision/primitives.ts";
import { createDecisionProgram, type DecisionProgram } from "../../kernel/decision/program.ts";
import { CAPABILITY_KIND_SUPPORT } from "../adaptive/capability-kind-support.ts";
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
		decisions.push({
			kind: "boolean",
			id: `fits::${id}`,
			instruction: params.formatFitInstruction(id),
			criteria: { true: "Candidate satisfies the required need.", false: "Candidate does not satisfy the need." },
		});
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
export function compileDecisionProgramForCheckpoint(checkpointId: string, state: unknown): DecisionProgram {
	const decisions: DecisionDefinition[] = [];
	const s = (state ?? {}) as Record<string, unknown>;

	switch (checkpointId) {
		// Admission. Each checkpoint asks only what its own outcome reads; every question is answerable
		// from the admission state (`request`, `constraints`, `acceptanceCriteria`).
		case "JEV-001": {
			decisions.push(
				{
					kind: "boolean",
					id: "objective_coherent",
					instruction:
						"Does `request` state one coherent objective (its parts do not contradict each other or `constraints`)?",
					criteria: {
						true: "Parts form one consistent goal.",
						false: "Parts contradict each other or constraints.",
					},
				},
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
				{
					kind: "boolean",
					id: "missing_information",
					instruction:
						"Is information that only the user can supply missing from `request` and `constraints` (not something the repository or tools can reveal)?",
					criteria: {
						true: "Required user-only choice or secret is absent.",
						false: "Repo/tools can supply what is needed.",
					},
				},
			);
			break;
		}

		case "JEV-002": {
			decisions.push({
				kind: "boolean",
				id: "acceptance_complete",
				instruction: "Is every behavior `request` asks for covered by at least one entry in `acceptanceCriteria`?",
				criteria: {
					true: "All requested behaviors are covered.",
					false: "One or more requested behaviors lack criteria.",
				},
			});
			break;
		}

		case "JEV-003": {
			decisions.push({
				kind: "boolean",
				id: "grounding_sufficient",
				instruction:
					"Does `request` name concrete enough targets (files, components, commands, machine or service state, or observable behaviors) to begin the work?",
				criteria: {
					true: "Concrete targets exist to inspect or act on.",
					false: "Targets are too vague to start safely.",
				},
			});
			break;
		}

		case "JEV-004":
		case "JEV-006":
		case "JEV-024": {
			decisions.push(
				{
					kind: "boolean",
					id: "work_remaining",
					instruction: "Is there material work remaining to reach completion?",
					criteria: {
						true: "Required tasks or checks remain undone.",
						false: "All requested work appears complete.",
					},
				},
				{
					kind: "choice",
					id: "missing_work_class",
					instruction: "Class of remaining work",
					options: OBJECTIVE_WORK_CLASS_OPTIONS,
				},
				{
					kind: "boolean",
					id: "evidence_sufficient",
					instruction: "Is fresh evidence sufficient for the next transition?",
					criteria: { true: "Current facts ground the next step.", false: "Key facts are missing or stale." },
				},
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
				{
					kind: "boolean",
					id: "strategy_repetition",
					instruction:
						"Is the exact same failed action repeating without new evidence or multi-step track progression?",
					criteria: {
						true: "Identical failed strategy repeats unchanged.",
						false: "Approaches vary or progress advances.",
					},
				},
				{
					kind: "boolean",
					id: "context_stale",
					instruction: "Has the working context drifted or become stale?",
					criteria: { true: "Facts or plan lag behind current state.", false: "Context reflects current state." },
				},
				{
					kind: "boolean",
					id: "independent_worker_required",
					instruction: "Is an independent worker or verifier required?",
					criteria: {
						true: "Separate reviewer or worker is needed.",
						false: "Current worker can handle this step.",
					},
				},
				{
					kind: "boolean",
					id: "capability_escalation_required",
					instruction: "Does the task need capability escalation?",
					criteria: {
						true: "Current capabilities cannot complete the task.",
						false: "Existing capabilities suffice.",
					},
				},
				{
					kind: "boolean",
					id: "capability_gap_suspected",
					instruction: "Is a missing capability gap suspected?",
					criteria: {
						true: "Evidence suggests a missing tool or skill.",
						false: "No capability gap is indicated.",
					},
				},
				{
					kind: "boolean",
					id: "completion_plausible",
					instruction: "Is the objective plausibly complete on current proof?",
					criteria: {
						true: "Current proof supports entering completion.",
						false: "Work or proof is still missing.",
					},
				},
			);
			break;
		}

		case "JEV-007": {
			// Capability wide resolution: candidate Choice over actual roster ids + needs_capability
			const rosterList = Array.isArray(s.roster) ? (s.roster as Array<Record<string, unknown>>) : [];
			const options: Record<string, { description: string }> = {};
			if (rosterList.length > 0) {
				for (const item of rosterList) {
					const id = String(item.id ?? item.capabilityId ?? "unknown");
					options[id] = { description: String(item.purpose ?? item.name ?? id) };
				}
			} else {
				options.none = { description: "No existing capability in roster" };
			}
			options.new_capability = { description: "Synthesize new capability" };

			decisions.push(
				{
					kind: "boolean",
					id: "needs_capability",
					instruction: "Is a capability required to satisfy the need?",
					criteria: {
						true: "Need requires a dedicated capability.",
						false: "Existing tools already satisfy the need.",
					},
				},
				{
					kind: "choice",
					id: "which_candidate",
					instruction: "Which catalog capability is most relevant?",
					options,
				},
			);
			break;
		}

		case "JEV-008": {
			// Capability deep resolution: Choice over shortlist + fits::<id> boolean per candidate + gap_remains
			compileCandidateFitChoices(s.candidates, decisions, {
				id: "which_candidate",
				instruction: "Best fitting shortlisted capability candidate",
				fallback: "No shortlisted candidate fits",
				describe: (item) => String(item.purpose ?? item.kind ?? item.id ?? "unknown"),
				formatFitInstruction: (id) => `Does candidate '${id}' fulfill the required capability need?`,
			});

			decisions.push({
				kind: "boolean",
				id: "gap_remains",
				instruction: "Does a capability gap remain after evaluating shortlisted candidates?",
				criteria: {
					true: "No shortlisted candidate satisfies the need.",
					false: "At least one candidate satisfies the need.",
				},
			});
			break;
		}

		case "JEV-009": {
			decisions.push(
				{
					kind: "boolean",
					id: "gap_confirmed",
					instruction: "Is the capability gap confirmed?",
					criteria: {
						true: "Evidence confirms no existing capability fits.",
						false: "Gap is unconfirmed or already covered.",
					},
				},
				{
					kind: "boolean",
					id: "adaptation_needed",
					instruction: "Is autonomous synthesis of this capability justified?",
					criteria: {
						true: "Synthesizing the capability is justified.",
						false: "Synthesis is unnecessary or premature.",
					},
				},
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
		}

		case "JEV-010": {
			const levels = Array.isArray(s.suggestedLevels) ? s.suggestedLevels : [];
			const options: Record<string, ChoiceOption> = Object.create(null);
			for (const { kind, available, reason } of Object.values(CAPABILITY_KIND_SUPPORT)) {
				if (levels.includes(kind)) options[kind] = { description: available ? reason : kind.replaceAll("_", " ") };
			}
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
				{
					kind: "boolean",
					id: "risk_acceptable",
					instruction: "Are side-effects and risk bounded?",
					criteria: { true: "Risk and side effects stay bounded.", false: "Unbounded or excessive risk remains." },
				},
			);
			break;
		}

		case "JEV-011": {
			decisions.push(
				{
					kind: "boolean",
					id: "spec_complete",
					instruction: "Is CapabilitySpec completely defined?",
					criteria: { true: "All required spec fields are defined.", false: "Material spec fields are missing." },
				},
				{
					kind: "boolean",
					id: "interface_sound",
					instruction: "Are inputs and outputs bounded and typed?",
					criteria: { true: "Inputs/outputs are typed and bounded.", false: "Interfaces are vague or unbounded." },
				},
				{
					kind: "boolean",
					id: "side_effects_bounded",
					instruction: "Are denied behaviors and side effects explicit?",
					criteria: {
						true: "Side effects and denials are explicit.",
						false: "Side effects are omitted or unclear.",
					},
				},
				{
					kind: "boolean",
					id: "test_strategy_viable",
					instruction: "Are isolated and task-specific tests specified?",
					criteria: {
						true: "Isolated task-specific tests are defined.",
						false: "Test strategy is missing or inadequate.",
					},
				},
			);
			break;
		}

		case "JEV-012": {
			// PH-066: JEV-012 capability synthesis plan validation
			decisions.push(
				{
					kind: "boolean",
					id: "plan_viable",
					instruction: "Is the capability builder plan viable and bounded?",
					criteria: { true: "Plan is feasible and bounded.", false: "Plan is infeasible or unbounded." },
				},
				{
					kind: "boolean",
					id: "architecture_fit",
					instruction: "Does the proposed implementation fit architectural boundaries?",
					criteria: {
						true: "Respects layer and ownership boundaries.",
						false: "Violates architectural boundaries.",
					},
				},
				{
					kind: "boolean",
					id: "builder_profile_sound",
					instruction: "Is the builder attempt configuration safe and sound?",
					criteria: {
						true: "Profile, tools, and scope are safe.",
						false: "Configuration is unsafe or mismatched.",
					},
				},
			);
			break;
		}

		case "JEV-013": {
			decisions.push(
				{
					kind: "boolean",
					id: "spec_fulfilled",
					instruction: "Does the candidate fulfill what `spec` requires of it?",
					criteria: { true: "Every spec requirement is satisfied.", false: "One or more spec requirements fail." },
				},
				...unlessSettledByCode((s.mechanicalVerification as { passed?: unknown } | undefined)?.passed, {
					kind: "boolean",
					id: "tests_valid",
					instruction: "Are deterministic candidate tests passing?",
					criteria: {
						true: "Candidate tests pass with fresh evidence.",
						false: "Tests fail, are missing, or are stale.",
					},
				}),
				{
					kind: "boolean",
					id: "safety_satisfied",
					instruction: "Are safety boundaries and invariants intact?",
					criteria: { true: "Safety boundaries remain intact.", false: "A boundary or invariant is violated." },
				},
			);
			break;
		}

		case "JEV-014": {
			decisions.push(
				{
					kind: "boolean",
					id: "scope_bounded",
					instruction: "Is runtime modification scope strictly bounded?",
					criteria: {
						true: "Changes stay strictly within target scope.",
						false: "Changes spill outside allowed scope.",
					},
				},
				{
					kind: "boolean",
					id: "rollback_safe",
					instruction: "Is pre-mutation rollback snapshot verified?",
					criteria: {
						true: "Rollback snapshot exists and is verified.",
						false: "Snapshot is missing or unverified.",
					},
				},
				{
					kind: "boolean",
					id: "invariants_preserved",
					instruction: "Are core supervisor invariants preserved?",
					criteria: { true: "Core invariants remain intact.", false: "An invariant is weakened or broken." },
				},
			);
			break;
		}

		case "JEV-015": {
			decisions.push(
				...unlessSettledByCode(s.activationSucceeded, {
					kind: "boolean",
					id: "activation_succeeded",
					instruction: "Did capability activate cleanly in runtime?",
					criteria: { true: "Activation completed without error.", false: "Activation failed or errored." },
				}),
				...unlessSettledByCode(s.runtimeHealthy, {
					kind: "boolean",
					id: "runtime_healthy",
					instruction: "Did runtime smoke verification pass?",
					criteria: {
						true: "Smoke verification passed cleanly.",
						false: "Smoke verification failed or was skipped.",
					},
				}),
				{
					kind: "boolean",
					id: "capability_available",
					instruction: "Is the newly activated capability discoverable and usable?",
					criteria: {
						true: "Capability is registered and callable.",
						false: "Capability is unreachable or unusable.",
					},
				},
			);
			break;
		}

		case "JEV-016": {
			decisions.push(
				...unlessSettledByCode(s.taskProofPassed, {
					kind: "boolean",
					id: "task_proof_passed",
					instruction: "Did task-specific proof pass with actual evidence?",
					criteria: {
						true: "Task proof passed with concrete evidence.",
						false: "Proof failed or lacks evidence.",
					},
				}),
				{
					kind: "boolean",
					id: "regression_absent",
					instruction: "Are side-effects and regressions absent?",
					criteria: {
						true: "No regressions or unwanted effects appear.",
						false: "A regression or unwanted effect appeared.",
					},
				},
				{
					kind: "boolean",
					id: "commit_approved",
					instruction: "Is candidate capability approved for persistent catalog commit?",
					criteria: {
						true: "All proof supports committing to catalog.",
						false: "Proof is insufficient to commit.",
					},
				},
			);
			break;
		}

		// Completion asks what the goal promised: the questions an evidence matrix settles. What needs reasoning
		// about the change is the model's account, checked by the completion transaction.
		case "JEV-025": {
			buildDecisionsFromPack("completion", decisions, []);
			break;
		}

		case "JEV-026": {
			buildDecisionsFromPack("completion_challenge", decisions, []);
			break;
		}

		case "JEV-027": {
			decisions.push(
				{
					kind: "boolean",
					id: "delivery_bundle_truthful",
					instruction: "Does DeliveryBundle accurately describe delivered artifacts?",
					criteria: {
						true: "Bundle accurately matches delivered artifacts.",
						false: "Bundle misstates or omits artifacts.",
					},
				},
				{
					kind: "boolean",
					id: "artifacts_verified",
					instruction: "Are delivered artifacts verified against working tree?",
					criteria: {
						true: "Artifacts match verified working tree state.",
						false: "Artifacts are unverified or mismatched.",
					},
				},
				{
					kind: "boolean",
					id: "limitations_disclosed",
					instruction: "Are known limitations and caveats disclosed?",
					criteria: {
						true: "Known caveats and unrun checks are stated.",
						false: "Material caveats or gaps are omitted.",
					},
				},
			);
			break;
		}

		case "JEV-028": {
			decisions.push(
				{
					kind: "boolean",
					id: "release_ready",
					instruction: "Is the objective ready for release action?",
					criteria: {
						true: "All release prerequisites are satisfied.",
						false: "Release prerequisites remain incomplete.",
					},
				},
				{
					kind: "boolean",
					id: "package_healthy",
					instruction: "Are package and artifacts healthy for publication/deployment?",
					criteria: {
						true: "Packages and artifacts are intact and valid.",
						false: "Artifacts are broken, stale, or incomplete.",
					},
				},
				{
					kind: "boolean",
					id: "deploy_safe",
					instruction: "Is deployment to target environment authorized and safe?",
					criteria: {
						true: "Deployment is authorized and safe.",
						false: "Authorization or safety checks are missing.",
					},
				},
			);
			break;
		}

		case "JEV-031": {
			decisions.push(
				{
					kind: "boolean",
					id: "specialist_needed",
					instruction: "Is a specialized agent/model profile needed for this task?",
					criteria: {
						true: "Task requires a specialized role or expertise.",
						false: "A general worker suffices.",
					},
				},
				{
					kind: "boolean",
					id: "existing_fit_insufficient",
					instruction: "Are existing specialists insufficient?",
					criteria: {
						true: "No existing specialist adequately fits.",
						false: "An existing specialist fits the need.",
					},
				},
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
		}

		case "JEV-032": {
			// Specialist deep fit: choice best_candidate + fits::<id> per candidate + new_specialist_required
			compileCandidateFitChoices(s.candidates, decisions, {
				id: "best_candidate",
				instruction: "Best fitting specialist candidate",
				fallback: "No existing specialist candidate fits",
				describe: (item) => String(item.role ?? item.specialties ?? item.id ?? "unknown"),
				formatFitInstruction: (id) => `Does specialist candidate '${id}' fulfill the task need?`,
			});

			decisions.push({
				kind: "boolean",
				id: "new_specialist_required",
				instruction: "Is synthesis of a new specialist required?",
				criteria: {
					true: "No shortlisted specialist fits; synthesize one.",
					false: "An existing specialist can be reused.",
				},
			});
			break;
		}

		case "JEV-033": {
			decisions.push(
				{
					kind: "boolean",
					id: "spec_complete",
					instruction: "Is SpecialistSpec completely specified?",
					criteria: { true: "All required specialist fields are present.", false: "Material fields are missing." },
				},
				{
					kind: "boolean",
					id: "role_bounded",
					instruction: "Is the authority role bounded and compliant?",
					criteria: { true: "Role stays within allowed authority.", false: "Role exceeds allowed authority." },
				},
				{
					kind: "boolean",
					id: "tools_skills_sufficient",
					instruction: "Are required tools and skills adequate?",
					criteria: {
						true: "Listed tools and skills cover the mission.",
						false: "Needed tools or skills are missing.",
					},
				},
			);
			break;
		}

		case "JEV-034": {
			decisions.push(
				...unlessSettledByCode(s.dependenciesComplete, {
					kind: "boolean",
					id: "dependencies_resolved",
					instruction: "Are all specialist dependencies (tools, capabilities, skills) resolved?",
					criteria: {
						true: "Every listed dependency is resolved.",
						false: "One or more dependencies remain missing.",
					},
				}),
				{
					kind: "boolean",
					id: "capabilities_ready",
					instruction: "Are required capabilities active and usable?",
					criteria: { true: "Required capabilities are active.", false: "Capabilities are inactive or missing." },
				},
				{
					kind: "boolean",
					id: "tools_available",
					instruction: "Are declared tools available in worker environment?",
					criteria: { true: "Declared tools are available.", false: "One or more tools are unavailable." },
				},
			);
			break;
		}

		case "JEV-035": {
			decisions.push(
				{
					kind: "boolean",
					id: "contract_sound",
					instruction: "Is the WorkerExecutionContract complete and valid?",
					criteria: { true: "Contract is complete and valid.", false: "Contract is incomplete or invalid." },
				},
				{
					kind: "boolean",
					id: "authority_bounded",
					instruction: "Does worker authority stay within its profile ceiling?",
					criteria: {
						true: "Authority fits within profile ceiling.",
						false: "Authority exceeds profile ceiling.",
					},
				},
				{
					kind: "boolean",
					id: "within_charter",
					instruction: "Is worker execution contract within parent execution charter?",
					criteria: { true: "Contract stays inside parent charter.", false: "Contract exceeds parent charter." },
				},
			);
			break;
		}

		case "JEV-036": {
			decisions.push(
				{
					kind: "boolean",
					id: "mission_fulfilled",
					instruction: "Did the specialist fulfill its assigned mission?",
					criteria: {
						true: "Assigned mission outcomes are met.",
						false: "Mission outcomes are unmet or incomplete.",
					},
				},
				{
					kind: "boolean",
					id: "proof_satisfied",
					instruction: "Were proof obligations satisfied with evidence?",
					criteria: {
						true: "Required proof obligations have evidence.",
						false: "Proof obligations lack evidence.",
					},
				},
				{
					kind: "boolean",
					id: "errors_cleared",
					instruction: "Were any execution errors resolved?",
					criteria: {
						true: "No unresolved execution errors remain.",
						false: "Execution errors remain unresolved.",
					},
				},
			);
			break;
		}

		case "JEV-040": {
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
		}

		case "JEV-041": {
			const candidatesList = Array.isArray(s.candidates) ? (s.candidates as Array<Record<string, unknown>>) : [];
			if (candidatesList.length > 0) {
				for (const item of candidatesList) {
					const id = String(item.id ?? "unknown");
					decisions.push({
						kind: "boolean",
						id: `competes::${id}`,
						instruction: `Does proposed responsibility compete with or duplicate existing responsibility '${id}'?`,
						criteria: {
							true: "Overlaps or duplicates that owner's responsibility.",
							false: "Distinct responsibility with no overlap.",
						},
					});
				}
			}
			decisions.push(
				{
					kind: "boolean",
					id: "unique_responsibility",
					instruction: "Is proposed responsibility unique and non-competing?",
					criteria: {
						true: "No existing owner shares this responsibility.",
						false: "An existing owner already covers it.",
					},
				},
				{
					kind: "boolean",
					id: "competing_existing_detected",
					instruction: "Is there an existing semantic owner for this responsibility?",
					criteria: {
						true: "An existing semantic owner is present.",
						false: "No competing semantic owner exists.",
					},
				},
			);
			break;
		}

		case "JEV-042": {
			decisions.push(
				{
					kind: "choice",
					id: "recommended_disposition",
					instruction: "Recommended responsibility disposition",
					options: RESPONSIBILITY_DISPOSITIONS,
				},
				{
					kind: "boolean",
					id: "same_responsibility",
					instruction: "Is this identical in intent to an existing responsibility?",
					criteria: { true: "Same semantic intent as an existing owner.", false: "Different semantic intent." },
				},
			);
			break;
		}

		case "JEV-043": {
			decisions.push(
				{
					kind: "boolean",
					id: "mutations_conform_to_disposition",
					instruction: "Do file mutations conform to granted responsibility disposition?",
					criteria: {
						true: "Mutations match the granted disposition.",
						false: "Mutations diverge from the disposition.",
					},
				},
				{
					kind: "boolean",
					id: "no_unauthorized_duplication",
					instruction: "Is the mutated code free of unauthorized semantic duplication?",
					criteria: {
						true: "No unauthorized duplication introduced.",
						false: "Unauthorized semantic duplication exists.",
					},
				},
				{
					kind: "boolean",
					id: "duplicate_responsibility_introduced",
					instruction: "Did this mutation introduce an unauthorized duplicate responsibility?",
					criteria: {
						true: "Mutation added a duplicate responsibility.",
						false: "Mutation did not add a duplicate.",
					},
				},
				{
					kind: "boolean",
					id: "intentional_waiver_applies",
					instruction: "Does an approved intentional duplication waiver apply to this mutation?",
					criteria: {
						true: "An approved waiver explicitly covers this.",
						false: "No valid approved waiver covers this.",
					},
				},
			);
			break;
		}

		case "JEV-044": {
			decisions.push(
				{
					kind: "boolean",
					id: "no_hidden_duplicates",
					instruction: "Did the final semantic dedup sweep prove zero hidden duplicates?",
					criteria: {
						true: "Sweep found no hidden duplicate owners.",
						false: "Hidden duplicate owners remain or are unproved.",
					},
				},
				{
					kind: "boolean",
					id: "single_semantic_owner",
					instruction: "Does every implemented responsibility have exactly one owner?",
					criteria: {
						true: "Each responsibility has one clear owner.",
						false: "At least one responsibility has multiple owners.",
					},
				},
				{
					kind: "boolean",
					id: "unintentional_duplicate_remaining",
					instruction: "Are there unintentional duplicate responsibilities remaining?",
					criteria: {
						true: "Unintentional duplicates still remain.",
						false: "No unintentional duplicates remain.",
					},
				},
			);
			break;
		}

		case "JEV-045": {
			decisions.push(
				{
					kind: "boolean",
					id: "waiver_valid",
					instruction: "Is the intentional duplication waiver valid for this responsibility?",
					criteria: {
						true: "Waiver matches scope and remains valid.",
						false: "Waiver is expired, mismatched, or invalid.",
					},
				},
				{
					kind: "boolean",
					id: "architectural_rationale_sound",
					instruction: "Is the architectural justification for duplication sound?",
					criteria: {
						true: "Rationale justifies separate ownership.",
						false: "Rationale is weak or unsubstantiated.",
					},
				},
			);
			break;
		}

		case "JEV-WORKER-SUPERVISION": {
			// Collapsed from 8 multilingual Nouls to 1 Choice (`worker_state`) + 1 companion Noul (`needs_intervention`).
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
				{
					kind: "boolean",
					id: "needs_intervention",
					direction: "required_false",
					instruction: "Does this worker need supervisor intervention right now rather than continuing silently?",
					criteria: {
						true: "The worker is stuck, repeating a failing strategy, off-track, blocked, or finished and waiting for verification.",
						false: "The worker is progressing normally on its mission for its role and should continue uninterrupted.",
					},
				},
			);
			break;
		}

		default: {
			throw new Error(`Unrecognized steering checkpoint '${checkpointId}'`);
		}
	}

	return createDecisionProgram({
		id: `pi:steering:program:${checkpointId}:1.0`,
		version: "1.0.0",
		decisions,
	});
}
