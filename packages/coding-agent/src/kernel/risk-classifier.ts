/** Shared risk classifier module relocated into its owning architectural layer. */

import type { OperationRisk, RouteDecision } from "./autonomy-contracts.ts";

export type ModelRouterIntent = "research" | "modify";

const EXPLICIT_MODIFY_REQUEST_RE =
	/^(?:can you|could you|please|pls|go ahead and|let'?s|i need you to|we need to|you should)\s+.*\b(add|apply|build|change|commit|create|delete|edit|fix|generate|implement|install|modify|patch|remove|rename|replace|run|test|update|write|publish|release|push|deploy|tag|reset|clean|rewrite)\b/i;
const READ_ONLY_QUESTION_RE =
	/^(?:(?:can you|could you|please|pls|go ahead and|let'?s|i need you to|we need to|you should)\s+)?(?:how|what|why|when|where|which|who|explain|summarize|compare|describe|list|show|search|find|view|read|locate)\b/i;
const RELEASE_PUBLISH_RE = /\b(publish|release|push|deploy|tag)\b/i;
const SECURITY_AUTH_RE = /\b(auth|token|credential|credentials|secret|api[-_]key)\b/i;
const DESTRUCTIVE_RE = /\b(delete|reset|rm\s+-rf|clean)\b/i;
const SELF_MOD_MUTATE_RE =
	/\b(modify|change|write|update|edit|delete|add|remove|set)\s+.*\b(skills|prompts|settings|tools|behavior)\b|self[-_]modification/i;
const ARCHITECTURE_MUTATE_RE = /\b(rewrite|redesign|change|modify|rearchitect)\s+.*\b(architecture|architect)\b/i;
const PLANNING_CORE_RE = /\b(plan|planning|roadmap|strategy)\b/i;
const PLANNING_DESIGN_WORD_RE = /\b(design|architect\w*|structure|approach)\b/i;
const PLANNING_PROSPECTIVE_RE =
	/\b(how (?:should|would|do we|can we)|what(?:'s| is) the (?:best|cleanest|right)|propose|draft|come up with|figure out|decide (?:on|how))\b/i;
const REFACTOR_RE = /\b(refactor|refactoring)\b/i;
const TEST_VALIDATION_RE = /\b(test|testing|validation|lint|vitest|jest|run)\b/i;
const IMPLEMENT_RE = /\b(implement|fix|apply|change|update|create|write|generate|modify|edit|patch|add)\b/i;

interface RiskSignal {
	risk: OperationRisk;
	kind: "release" | "security" | "destructive" | "self-modification" | "architecture";
	reason: string;
}

function isPlanningPrompt(text: string): boolean {
	return PLANNING_CORE_RE.test(text) || (PLANNING_DESIGN_WORD_RE.test(text) && PLANNING_PROSPECTIVE_RE.test(text));
}

function highRiskSignal(text: string): RiskSignal | undefined {
	if (RELEASE_PUBLISH_RE.test(text)) {
		return {
			risk: "approval-required",
			kind: "release",
			reason: "Operation mentions releasing, publishing, or deploying",
		};
	}
	if (SECURITY_AUTH_RE.test(text)) {
		return {
			risk: "approval-required",
			kind: "security",
			reason: "Operation mentions authentication or credentials",
		};
	}
	if (DESTRUCTIVE_RE.test(text)) {
		return {
			risk: "approval-required",
			kind: "destructive",
			reason: "Operation involves deleting, resetting, or cleaning",
		};
	}
	if (SELF_MOD_MUTATE_RE.test(text)) {
		return {
			risk: "approval-required",
			kind: "self-modification",
			reason: "Operation modifies settings, tools, skills, or prompts",
		};
	}
	if (ARCHITECTURE_MUTATE_RE.test(text)) {
		return {
			risk: "high-impact",
			kind: "architecture",
			reason: "Operation mentions rewriting or rearchitecting core parts",
		};
	}
	return undefined;
}

export function classifyModelRouterRoute(prompt: string): RouteDecision {
	const text = prompt.trim();
	if (!text) {
		return {
			tier: "cheap",
			risk: "read-only",
			confidence: 0.1,
			reasonCode: "empty_prompt",
			reasons: ["Empty or whitespace prompt"],
		};
	}
	if (READ_ONLY_QUESTION_RE.test(text) && !EXPLICIT_MODIFY_REQUEST_RE.test(text)) {
		if (isPlanningPrompt(text)) {
			return {
				tier: "medium",
				risk: "read-only",
				confidence: 0.75,
				reasonCode: "planning_min_medium",
				reasons: ["Planning/design prompts never route cheap by default; a judge may deem them trivial"],
			};
		}
		return {
			tier: "cheap",
			risk: "read-only",
			confidence: 0.9,
			reasonCode: "read_only_question",
			reasons: ["Prompt asks a question or requests an explanation, search, or lookup"],
		};
	}
	const highRisk = highRiskSignal(text);
	if (highRisk) {
		const reasonCode: Record<RiskSignal["kind"], string> = {
			release: "release_or_publish",
			security: "security_or_auth",
			destructive: "destructive_or_git_history",
			"self-modification": "settings_or_self_modification",
			architecture: "architecture_or_ambiguous",
		};
		return {
			tier: "expensive",
			risk: highRisk.kind === "security" ? "high-impact" : highRisk.risk,
			confidence: highRisk.kind === "security" ? 0.95 : highRisk.kind === "destructive" ? 0.85 : 0.9,
			reasonCode: reasonCode[highRisk.kind],
			reasons: [highRisk.reason],
		};
	}
	if (isPlanningPrompt(text)) {
		return {
			tier: "medium",
			risk: "read-only",
			confidence: 0.75,
			reasonCode: "planning_min_medium",
			reasons: ["Planning/design prompts never route cheap by default; a judge may deem them trivial"],
		};
	}
	if (REFACTOR_RE.test(text)) {
		return {
			tier: "medium",
			risk: "scoped-write",
			confidence: 0.8,
			reasonCode: "mechanical_refactor",
			reasons: ["Prompt mentions refactoring code structure"],
		};
	}
	if (TEST_VALIDATION_RE.test(text)) {
		return {
			tier: "medium",
			risk: "scoped-write",
			confidence: 0.8,
			reasonCode: "test_or_validation",
			reasons: ["Prompt mentions testing, validation, or linting"],
		};
	}
	if (IMPLEMENT_RE.test(text)) {
		return {
			tier: "medium",
			risk: "scoped-write",
			confidence: 0.85,
			reasonCode: "normal_implementation",
			reasons: ["Prompt mentions implementing, updating, creating, or modifying code"],
		};
	}
	return {
		tier: "cheap",
		risk: "read-only",
		confidence: 0.5,
		reasonCode: "default_read_only",
		reasons: ["No explicit implementation, destructive, or release patterns detected"],
	};
}
