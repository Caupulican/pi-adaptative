import type { CapabilityEnvelope, GateOutcome } from "../../kernel/autonomy-contracts.ts";
import type { ExecutionPathAuthority } from "../../kernel/index.ts";
import {
	resolveToolCallCapabilities,
	resolveToolCallPathAccess,
	type ToolCallFacts,
	toolUsesPathScope,
} from "../../kernel/tool-contracts/tool-capability-policy.ts";
import { describeCapabilityRequirementForTool, hasCapabilityPolicyForTool } from "./approval-gate.ts";
import {
	assessPathWithinEnvelopeAsync,
	assessPathWithinEnvelopeSync,
	extractToolPathArguments,
	type PathEnvelopeAssessment,
} from "./envelope-enforcement.ts";

export function extractCandidatePaths(toolName: string, args: unknown): string[] {
	return toolUsesPathScope(toolName) ? extractToolPathArguments(toolName, args) : [];
}

export interface EvaluateToolGateInput {
	toolName: string;
	args?: unknown;
	/** What the tool's owner read about this call's target (`ToolCallFacts`), resolved from these args. */
	facts?: ToolCallFacts;
	cwd: string;
	/** Authority roots remain relative to their granting session, not the selected task. */
	scopeCwd?: string;
	envelope?: CapabilityEnvelope;
	pathAuthority?: ExecutionPathAuthority;
	signal?: AbortSignal;
}

function checkEnvelopeAndToolCapabilities(input: EvaluateToolGateInput): {
	earlyOutcome?: GateOutcome;
	paths: string[];
	pathAccess?: "read" | "write";
} {
	input.signal?.throwIfAborted();
	if (!input.envelope) {
		return {
			earlyOutcome: {
				outcome: "allow",
				gate: "tool_gate",
				reasonCode: "no_envelope",
				message: "No envelope active, preserving existing session behavior.",
			},
			paths: [],
		};
	}

	const envelope = input.envelope;
	if (envelope.deniedTools?.includes(input.toolName)) {
		return {
			earlyOutcome: {
				outcome: "block",
				gate: "tool_gate",
				reasonCode: "tool_denied",
				message: `Tool '${input.toolName}' is explicitly denied.`,
			},
			paths: [],
		};
	}

	if (envelope.allowedTools && !envelope.allowedTools.includes(input.toolName)) {
		return {
			earlyOutcome: {
				outcome: "block",
				gate: "tool_gate",
				reasonCode: "tool_not_allowed",
				message: `Tool '${input.toolName}' is not in the allowed tools list.`,
			},
			paths: [],
		};
	}

	if (!hasCapabilityPolicyForTool(input.toolName)) {
		return {
			earlyOutcome: {
				outcome: "block",
				gate: "tool_gate",
				reasonCode: "unknown_tool_capability",
				message: `Tool '${input.toolName}' has no capability policy in the active envelope.`,
			},
			paths: [],
		};
	}

	const callCapabilities = resolveToolCallCapabilities(envelope.capabilities, input.toolName, input.args, input.facts);
	if (!callCapabilities) {
		const requirement = describeCapabilityRequirementForTool(input.toolName, input.args, input.facts);
		return {
			earlyOutcome: {
				outcome: "block",
				gate: "tool_gate",
				reasonCode: "missing_capability",
				message: `Tool '${input.toolName}' requires ${requirement || "a classified capability"}, which is missing from the active envelope.`,
			},
			paths: [],
		};
	}

	const pathAccess = resolveToolCallPathAccess(envelope.capabilities, input.toolName, input.args, input.facts);
	const paths = pathAccess === "none" ? [] : extractCandidatePaths(input.toolName, input.args);
	return { paths, ...(pathAccess !== "none" ? { pathAccess } : {}) };
}

function pathBlockOutcome(targetPath: string, reasonCode: "path_denied" | "path_outside_allowed_roots"): GateOutcome {
	return {
		outcome: "block",
		gate: "path_scope",
		reasonCode,
		message:
			reasonCode === "path_denied"
				? `Path '${targetPath}' is explicitly denied.`
				: `Path '${targetPath}' is outside all allowed roots.`,
	};
}

function finalizeGateOutcome(): GateOutcome {
	return {
		outcome: "allow",
		gate: "tool_gate",
		reasonCode: "allowed_by_envelope",
		message: "Operation allowed by current capability envelope.",
	};
}

function checkPathAssessments(
	paths: readonly string[],
	assess: (path: string) => PathEnvelopeAssessment,
): GateOutcome | undefined {
	for (const path of paths) {
		const res = assess(path);
		if (!res.allowed) {
			return pathBlockOutcome(path, res.reasonCode ?? "path_outside_allowed_roots");
		}
	}
	return undefined;
}

export function evaluateToolGate(input: EvaluateToolGateInput): GateOutcome {
	const checked = checkEnvelopeAndToolCapabilities(input);
	if (checked.earlyOutcome) return checked.earlyOutcome;
	const envelope = input.envelope!;

	const blocked = checkPathAssessments(checked.paths, (targetPath) =>
		assessPathWithinEnvelopeSync(envelope, targetPath, {
			cwd: input.cwd,
			scopeCwd: input.scopeCwd,
			pathAuthority: input.pathAuthority,
			signal: input.signal,
			pathAccess: checked.pathAccess,
		}),
	);
	if (blocked) return blocked;

	return finalizeGateOutcome();
}

export async function evaluateToolGateAsync(input: EvaluateToolGateInput): Promise<GateOutcome> {
	const checked = checkEnvelopeAndToolCapabilities(input);
	if (checked.earlyOutcome) return checked.earlyOutcome;
	const envelope = input.envelope!;

	for (const targetPath of checked.paths) {
		const assessment = await assessPathWithinEnvelopeAsync(envelope, targetPath, {
			cwd: input.cwd,
			scopeCwd: input.scopeCwd,
			pathAuthority: input.pathAuthority,
			signal: input.signal,
			pathAccess: checked.pathAccess,
		});
		if (!assessment.allowed) {
			return pathBlockOutcome(targetPath, assessment.reasonCode ?? "path_outside_allowed_roots");
		}
	}

	return finalizeGateOutcome();
}
