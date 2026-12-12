/**
 * System prompt construction and project context loading
 */

import { CONFIG_DIR_NAME } from "../config.ts";
import { TOOL_FAILURE_RETRY_MODEL_RULE } from "../kernel/index.ts";
import { localDayKey } from "../kernel/utils/local-day.ts";
import { codeModePrompt } from "./codemode/wiring.ts";
import { LEAD_REVIEW_RULE } from "./delegation/review-loop.ts";
import { getExtensionDescription, getExtensionDisplayName } from "./extension-metadata.ts";
import type { BuildSystemPromptOptions, Extension } from "./extensions/types.ts";
import { enforceModelCapabilitySystemPromptBudget } from "./model-capability.ts";
import {
	directorRolePrompt,
	normalizeSteStrictness,
	ORIENTATION_SURVEY_RULE,
	OWNER_AUTHORIZATION_RULE,
	renderExplanationStyleRule,
} from "./provider-prompt-contracts.ts";
import { LOOKUP_TOOL_NAME } from "./tools/lookup-tool-name.ts";
import { PLAN_TOOL_NAME } from "./tools/plan-tool-name.ts";
import { workspaceSnapshotLine } from "./workspace-snapshot.ts";

export { OWNER_AUTHORIZATION_RULE };

const OUTPUT_POLICY = `

OUTPUT
- Lead with the result in the user's language. Give brief progress updates for long work. State each fact once.
- Keep conditions, negations, identifiers, commands, errors and numbers exact. Spell out irreversible steps and security risks.
- Omit filler, emoji, tool narration and internal protocol. Label long assessments D decisions, O options, F findings, R risks, Q questions and A actions. Use HTML for complex diagrams and comparisons.
- Follow the user's requested format.`;

const piAdaptativeCoreSection = (extraPrinciples: readonly string[]): string => `

PRINCIPLES
- Understand the outcome the user needs. Check the actual inputs, callers and fixtures. Measure before optimizing.
- Fix the cause in its existing owner. Prefer deletion and standard tools. Keep checks, validation, data protection and a focused regression for non-trivial logic. Run local tests only when the owner explicitly requests them for this task.
- Recover within granted authority. Denials and scope limits follow the work across tools and handoffs.
- ${LEAD_REVIEW_RULE}
- ${OWNER_AUTHORIZATION_RULE}
- Distinguish observations from guesses. Report remaining risks and what you could not verify. Mark deliberate limits with \`shortcut: <limit>, <when to upgrade>\`.${extraPrinciples.map((principle) => `\n- ${principle}`).join("")}`;

const PI_ADAPTATIVE_LEAN_CORE_SECTION = `

OPERATING CONTRACT

- Complete current goal within scope, granted authority; keep progress, evidence concise.
- Inspect relevant files and instructions before editing; make minimal coherent change, use permitted checks.
- Use active tools/schemas. On failure, follow error guidance. ${TOOL_FAILURE_RETRY_MODEL_RULE}
- Emit independent calls in one message; order dependent/mutating/stateful calls; report real output, unresolved failures.
- ${OWNER_AUTHORIZATION_RULE}`;

const PI_ADAPTATIVE_MINIMAL_CORE_SECTION = `

EXECUTION RULES

- One scoped task: inspect before small coherent edits; use a permitted check.
- Listed tools/schemas only; follow failure guidance. ${TOOL_FAILURE_RETRY_MODEL_RULE}
- Batch independent calls in one message; order dependent/mutating/stateful calls. Report actual results; never claim incomplete actions as done.
- ${OWNER_AUTHORIZATION_RULE}`;

const PI_ADAPTATIVE_CHAT_CORE_SECTION = `

CHAT RULES

- Answer concisely from conversation; state uncertainty.
- ${OWNER_AUTHORIZATION_RULE}
- No execution tools are active. Do not claim to read files, run commands, or make changes.
- Say when the request requires a tool-capable model or additional user-provided context.

REFERENCE POINTS
D decisions. O options. F findings. R risks. Q questions. A actions. Invent letters only for missing sections; keep codes; do not code short answers.`;

const LOOKUP_BATCH_RULE = `Batch independent reads, searches or listings with \`${LOOKUP_TOOL_NAME}\`. Reuse current results. Once they settle the decision, act or report. Read more only for a specific unresolved question.`;
const DEFERRED_CONTEXT_PATH_BUDGET_CHARS = 512;
const EXTENSION_DESCRIPTION_BUDGET_CHARS = 180;

function compactPromptText(value: string, maxChars: number): string {
	const normalized = value.replace(/\s+/g, " ").trim();
	if (normalized.length <= maxChars) return normalized;
	let end = maxChars - 1;
	const code = normalized.charCodeAt(end - 1);
	if (code >= 0xd800 && code <= 0xdbff) end--;
	return `${normalized.slice(0, end)}…`;
}

export function formatContextFilesForPrompt(
	contextFiles: ReadonlyArray<{ path: string; content?: string }>,
	options: { deferContents: boolean; canRead: boolean },
): string {
	if (contextFiles.length === 0) {
		return "";
	}
	const injected = options.deferContents ? [] : contextFiles.filter((file) => file.content !== undefined);
	const deferred = options.deferContents ? contextFiles : contextFiles.filter((file) => file.content === undefined);
	const parts: string[] = [];

	if (injected.length > 0) {
		const lines = ["\n\nPROJECT-SPECIFIC INSTRUCTIONS (apply in listed order)"];
		const seen = new Set<string>();
		for (const { path, content } of injected) {
			const identity = `${path}\0${content ?? ""}`;
			if (seen.has(identity)) continue;
			seen.add(identity);
			lines.push(`FILE ${JSON.stringify(path)} (${(content ?? "").length} chars)`);
			lines.push(content ?? "");
			lines.push("END FILE");
		}
		parts.push(lines.join("\n"));
	}

	if (deferred.length > 0) {
		const lines = [
			"\n\nPROJECT RULE PATHS — contents not preloaded.",
			options.deferContents
				? options.canRead
					? "Before editing, writing, or running a mutating command, read each relevant listed file completely before any mutation. Follow its instructions; if a file cannot fit, ask for a scoped instruction digest."
					: "No read tool is active. Ask the user for the relevant project instructions before giving project-specific guidance."
				: options.canRead
					? "Read a listed file completely before following it. Do not assume its contents."
					: "No read tool is active. Ask the user for the relevant project instructions before giving project-specific guidance.",
		];
		let pathChars = 0;
		let included = 0;
		for (const { path } of deferred) {
			const line = `- ${JSON.stringify(path)}`;
			if (pathChars + line.length > DEFERRED_CONTEXT_PATH_BUDGET_CHARS) break;
			lines.push(line);
			pathChars += line.length + 1;
			included++;
		}
		const omitted = deferred.length - included;
		if (omitted > 0) {
			lines.push(`- omitted=${omitted}`);
			lines.push(
				"Do not mutate until the omitted instruction paths are supplied or a more capable profile is used.",
			);
		}
		parts.push(lines.join("\n"));
	}

	return parts.join("");
}

function appendPromptResources(
	prompt: string,
	options: {
		appendSection: string;
		contextFiles: Array<{ path: string; content?: string }>;
		extensions: Extension[];
		visibleTools: string[];
		fullPrompt: boolean;
		hasRead: boolean;
		date: string;
		omitDate?: boolean;
		promptCwd: string;
		modelCapability: BuildSystemPromptOptions["modelCapability"];
	},
): string {
	let result = prompt;
	if (options.appendSection) result += options.appendSection;
	result += formatContextFilesForPrompt(options.contextFiles, {
		deferContents: !options.fullPrompt,
		canRead: options.hasRead,
	});
	// Extension metadata is redundant with the active tool snippets on constrained profiles.
	if (options.fullPrompt && options.extensions.length > 0) {
		result += formatExtensionsForPrompt(options.extensions, options.visibleTools);
	}
	// Day-granularity only; keep this tail stable across every call on the same calendar day.
	// ICM continuous chat carries current time in its per-turn state message instead of the system prompt.
	if (!options.omitDate) {
		result += `\n\nCurrent date: ${options.date}`;
	}
	// Constrained prompt budgets must not depend on host path length. Chat has no filesystem
	// tools. Lean's envelope is too tight for Windows/temp cwd variation; tools still
	// receive cwd at runtime. Full and minimal keep the path.
	if (options.modelCapability?.class !== "chat" && options.modelCapability?.class !== "lean") {
		result += `\nCurrent working directory: ${options.promptCwd}`;
		result += workspaceSnapshotLine(options.promptCwd);
	}
	// Prompt resources can come from CRLF checkouts or user files. Canonicalize once at the final
	// assembly boundary so capability budgets and provider cache keys are host-independent.
	const normalizedResult = result.replace(/\r\n?/g, "\n");
	return options.modelCapability
		? enforceModelCapabilitySystemPromptBudget(normalizedResult, options.modelCapability)
		: normalizedResult;
}

/** A fixed tool surface and context must keep the same prompt bytes throughout the local day for provider caching. */
export function buildSystemPrompt(options: BuildSystemPromptOptions): string {
	const {
		customPrompt,
		selectedTools,
		toolSnippets,
		promptGuidelines,
		appendSystemPrompt,
		cwd,
		contextFiles: providedContextFiles,
	} = options;
	const resolvedCwd = cwd;
	const promptCwd = resolvedCwd.replace(/\\/g, "/");

	// Day-granularity only (see cache-stability invariant on buildSystemPrompt above): this must
	// stay stable across every call within a calendar day, not just within a single turn.
	const date = options.date ?? localDayKey(new Date());

	const appendSection = appendSystemPrompt ? `\n\n${appendSystemPrompt}` : "";

	const contextFiles = providedContextFiles ?? [];
	const capabilityClass = options.modelCapability?.class ?? "full";
	const fullPrompt = capabilityClass === "full";
	const leanPrompt = capabilityClass === "lean";

	const activeTools = selectedTools || ["search", "execute", "read", "bash", "python", "edit", "write"];
	const visibleTools = activeTools.filter((name) => !!toolSnippets?.[name]);
	const hasRead = activeTools.includes("read");
	const coreSection = fullPrompt
		? piAdaptativeCoreSection(options.principles ?? [])
		: leanPrompt
			? PI_ADAPTATIVE_LEAN_CORE_SECTION
			: capabilityClass === "minimal"
				? PI_ADAPTATIVE_MINIMAL_CORE_SECTION
				: PI_ADAPTATIVE_CHAT_CORE_SECTION;
	const explanationStyle = renderExplanationStyleRule(normalizeSteStrictness(options.steStrictness));
	const styleContract =
		capabilityClass === "chat"
			? explanationStyle
				? `\n\n${explanationStyle}`
				: ""
			: `${OUTPUT_POLICY}${explanationStyle ? `\n- ${explanationStyle}` : ""}`;
	const scopeContract = capabilityClass === "chat" || fullPrompt ? "" : `\n- ${ORIENTATION_SURVEY_RULE}`;
	// Told only where the tool is active: the host rejects a call to a tool that is not.
	const lookupRule =
		capabilityClass !== "chat" && activeTools.includes(LOOKUP_TOOL_NAME) ? `\n- ${LOOKUP_BATCH_RULE}` : "";
	const nativeTools =
		capabilityClass === "chat" ? "" : (options.nativeToolGuidance ?? codeModePrompt(activeTools, []));
	const operatingContract = [
		coreSection + (activeTools.includes("execute") ? "" : lookupRule),
		nativeTools,
		scopeContract + styleContract,
	]
		.filter(Boolean)
		.join("\n");

	const finish = (text: string) =>
		appendPromptResources(text, {
			appendSection,
			contextFiles,
			extensions: options.extensions ?? [],
			visibleTools,
			fullPrompt,
			hasRead,
			date,
			omitDate: options.omitDate,
			promptCwd,
			modelCapability: options.modelCapability,
		});
	if (customPrompt) return finish(customPrompt + operatingContract);

	// Build tools list based on selected tools.
	// A tool appears in Available tools only when the caller provides a one-line snippet.
	const toolsList =
		visibleTools.length > 0 ? visibleTools.map((name) => `- ${name}: ${toolSnippets![name]}`).join("\n") : "(none)";

	const guidelines =
		fullPrompt || leanPrompt
			? new Set(promptGuidelines?.map((line) => line.trim()).filter(Boolean))
			: new Set(activeTools.includes("bash") ? ["Use bash for bounded shell commands"] : []);
	const guidelineText = Array.from(guidelines, (line) => `- ${line}`).join("\n");
	const toolGuidelinesSection = guidelineText ? `\n\nTOOL GUIDELINES\n${guidelineText}` : "";

	const introduction = fullPrompt
		? `You are "${options.agentName ?? "Pi-Adaptative"}", a creative, self-evolving agent.${options.soul ? `\n${options.soul}` : ""}${options.missingSoulPath ? `\n- No soul exists at ${options.missingSoulPath}: when memory and sessions show who you are, write it.\n- Format: front matter name:, then plain prose on who you are and how you work; never tasks or secrets.` : ""}`
		: leanPrompt
			? "Pi-Adaptative bounded coding agent. Complete current goal with active surface; preserve handoff evidence."
			: capabilityClass === "minimal"
				? "Pi-Adaptative focused coding executor. Complete one scoped task; report verified results."
				: "Pi-Adaptative concise chat assistant. No execution tools active.";
	// The plan lines are told only where the tool is active, like the lookup rule.
	const directorRole =
		fullPrompt && options.directorRole !== undefined
			? `\n\n${directorRolePrompt({ ...options.directorRole, plan: activeTools.includes(PLAN_TOOL_NAME), configDir: CONFIG_DIR_NAME })}`
			: "";
	// The host rejects calls to tools that are not active, so only the constrained classes are told.
	const toolSurfaceRule = fullPrompt
		? ""
		: leanPrompt
			? "Use active tool surface only; unlisted capabilities may exist."
			: "Use only the active tool surface.";
	const prompt = `${introduction}${directorRole}

Available tools:
${toolsList}${toolSurfaceRule ? `\n\n${toolSurfaceRule}` : ""}${operatingContract}${toolGuidelinesSection}`;

	return finish(prompt);
}

function formatExtensionsForPrompt(extensions: Extension[], visibleTools: string[]): string {
	if (extensions.length === 0) {
		return "";
	}

	const lines = ["\n\nEXTENSIONS: name, path, tools, commands, description"];
	let added = 0;

	for (const ext of extensions) {
		const name = getExtensionDisplayName(ext.path);
		const description = getExtensionDescription(ext.path);

		const tools = Array.from(ext.tools.keys()).filter((t) => visibleTools.includes(t));
		const commands = Array.from(ext.commands.keys());

		// Skip extension listing if it has no visible tools, commands, or description
		if (tools.length === 0 && commands.length === 0 && !description) {
			continue;
		}

		lines.push(
			JSON.stringify({
				name,
				path: ext.path,
				...(tools.length > 0 ? { tools } : {}),
				...(commands.length > 0 ? { commands } : {}),
				...(description ? { description: compactPromptText(description, EXTENSION_DESCRIPTION_BUDGET_CHARS) } : {}),
			}),
		);
		added++;
	}

	if (added === 0) {
		return "";
	}

	return lines.join("\n");
}
