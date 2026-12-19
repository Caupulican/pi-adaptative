import { TOOL_SCHEMA_SEARCH_NAME } from "@caupulican/pi-ai";
import { BOT_DIRECTOR_TOOL_NAMES } from "../../kernel/tool-contracts/delegate-tool-name.ts";
import { LOOKUP_TOOL_NAME } from "../../kernel/tool-contracts/lookup-tool-name.ts";
import {
	getToolCapabilityPolicy,
	resolveProfileToolCapabilities,
} from "../../kernel/tool-contracts/tool-capability-policy.ts";
import { CODEMODE_PROMPT_TOOL_NAMES } from "../codemode/receipt.ts";
import { BOT_MESSAGE_TOOL_NAME } from "../delegation/bot-message-contract.ts";
import { mapToolNamesForPlatform } from "../execution/default-tool-surface.ts";
import { WORKER_MEMORY_BROKER_TOOL_NAMES } from "../memory/worker-memory-tools.ts";
import { SYSTEM_ONE_TOOL_NAME } from "../system-one/tool-names.ts";
import type { OrchestrationProfile, ToolCapabilityManifest } from "./contracts.ts";

export const CLASSIFIED_LANE_TOOL_NAMES = [
	BOT_MESSAGE_TOOL_NAME,
	"read",
	...CODEMODE_PROMPT_TOOL_NAMES,
	TOOL_SCHEMA_SEARCH_NAME,
	"grep",
	"find",
	"ls",
	"repo_read",
	"webfetch",
	"web_search",
	LOOKUP_TOOL_NAME,
	"write",
	"edit",
	...WORKER_MEMORY_BROKER_TOOL_NAMES,
	"python",
	"run_process",
	"bash",
	"artifact_retrieve",
	"run_toolkit_script",
	"skill",
	"skill_audit",
	SYSTEM_ONE_TOOL_NAME,
] as const;
/**
 * The tools a profile may name. The director tools (`delegate`, `assign`, `plan`) are held only by a session whose standing
 * directs workers (a bot made from the profile); a worker of the profile never holds them: its grant drops every tool that
 * needs `workflow.delegate` (`worker-authority-resolver.ts`) and the worker floor forbids them (`WORKER_FORBIDDEN_TOOLS`).
 */
export const ORCHESTRATION_PROFILE_TOOL_NAMES = [
	...CLASSIFIED_LANE_TOOL_NAMES,
	...BOT_DIRECTOR_TOOL_NAMES,
	"task_directory",
] as const;

/** The tools a worker's start may name: a profile's, less the ones that start workers. */
export const WORKER_ORCHESTRATION_TOOL_NAMES: readonly string[] = ORCHESTRATION_PROFILE_TOOL_NAMES.filter(
	(name) => !BOT_DIRECTOR_TOOL_NAMES.includes(name),
);

/**
 * Manifest-only lane catalogue. It contains no tool factories, so policy compilation can omit
 * denied tools before their executable implementations are constructed.
 */
export function buildLaneToolManifests(
	profile: OrchestrationProfile,
	enabledToolNames: readonly string[],
): ToolCapabilityManifest[] {
	const enabled = new Set(enabledToolNames);
	const manifests: ToolCapabilityManifest[] = [];

	for (const toolName of new Set(mapToolNamesForPlatform(profile.toolNames))) {
		if (!enabled.has(toolName)) continue;
		const policy = getToolCapabilityPolicy(toolName);
		const capabilities = resolveProfileToolCapabilities(profile, toolName);
		if (!capabilities || !policy) continue;
		manifests.push({
			toolName,
			moduleSpecifier: `../tools/${toolName === "web_search" ? "web-search" : toolName}.ts`,
			capabilities,
			roles: [profile.role],
			enforcements: policy.enforcements,
		});
	}
	return manifests;
}
