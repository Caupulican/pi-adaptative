import type { Api, Model } from "@caupulican/pi-ai";
import { harnessLog } from "../../kernel/harness-log.ts";
import { LOOKUP_TOOL_NAME } from "../../kernel/tool-contracts/lookup-tool-name.ts";
import type { ModelTier } from "../autonomy/contracts.ts";
import type { ModelToolProbeVerdict } from "../models/adaptation-store.ts";
import { HF_TRANSFORMERS_PROVIDER } from "../models/local-registration.ts";
import { isLocalExecutionModel } from "../models/model-endpoint.ts";
import { isPiManagedPrismLlamaCppModel } from "../models/prism-llamacpp-lifecycle.ts";
import { isEffectfulReadOnlyProgram, readOnlyShellPrograms } from "./read-only-shell-policy.ts";

/** The capability gate includes the host-managed Transformers and Prism runtimes. */
export function isLocalOrManagedRouterModel(model: Model<Api>): boolean {
	return (
		isLocalExecutionModel(model) ||
		model.provider === HF_TRANSFORMERS_PROVIDER ||
		isPiManagedPrismLlamaCppModel(model)
	);
}

/** The local/managed tool-path gate is independent of opt-in fitness and never reads cloud probe verdicts. */
export function hasKnownNoToolPath(
	model: Model<Api>,
	verdict: (model: Model<Api>) => ModelToolProbeVerdict | undefined,
): boolean {
	return isLocalOrManagedRouterModel(model) && verdict(model) === "none";
}

const READ_ONLY_TOOL_NAMES = new Set([
	"read",
	LOOKUP_TOOL_NAME,
	"grep",
	"find",
	"ls",
	"list",
	"search",
	"glob",
	"view_file",
	"list_dir",
	"grep_search",
	"search_web",
	"read_url_content",
	"read_browser_page",
]);

const SHELL_TOOL_NAMES = new Set(["bash", "powershell", "exec", "execute", "run", "run_command", "shell"]);
const MUTATING_TOOL_NAME_RE =
	/(bash|powershell|exec|execute|run|shell|write|edit|patch|replace|delete|remove|move|rename|create|mkdir|touch|install|commit|push|publish|deploy|apply)/i;

function getShellCommand(args: unknown): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const record = args as Record<string, unknown>;
	const command = record.command ?? record.cmd ?? record.shellCommand;
	return typeof command === "string" ? command.trim() : undefined;
}

// The router admits some read-like tools whose effects verification still has to judge.
function toolEffect(
	toolName: string,
	args: unknown,
	declaredReadOnly: boolean | undefined,
): "observational" | "unproven" | "mutating" {
	if (declaredReadOnly === true) return "observational";
	const name = toolName.trim().toLowerCase();
	if (READ_ONLY_TOOL_NAMES.has(name)) return "observational";
	if (!SHELL_TOOL_NAMES.has(name))
		return MUTATING_TOOL_NAME_RE.test(name) || !name.startsWith("read_") ? "mutating" : "unproven";
	const command = getShellCommand(args);
	if (!command) return "mutating";
	const programs = readOnlyShellPrograms(command, name === "powershell" ? "powershell" : "posix");
	if (!programs) return "mutating";
	return programs.some(isEffectfulReadOnlyProgram) ? "unproven" : "observational";
}

export function isProvablyObservationalToolCall(toolName: string, args?: unknown, declaredReadOnly?: boolean): boolean {
	return toolEffect(toolName, args, declaredReadOnly) === "observational";
}

export function shouldEscalateModelRouterTool(options: {
	tier: ModelTier;
	toolName: string;
	args?: unknown;
	/** The tool's own `readOnly` declaration, when it made one. */
	readOnly?: boolean;
}): boolean {
	if (options.tier !== "cheap") return false;
	const escalate = isMutatingToolCall(options.toolName, options.args, options.readOnly);
	if (escalate) {
		harnessLog.debug("router", "a cheap-tier tool call escalates to a stronger model", () => ({
			tool: options.toolName,
		}));
	}
	return escalate;
}

/** Common escalation and work boundary. */
export function isMutatingToolCall(toolName: string, args?: unknown, declaredReadOnly?: boolean): boolean {
	return toolEffect(toolName, args, declaredReadOnly) === "mutating";
}
