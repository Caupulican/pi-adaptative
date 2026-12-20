/**
 * System prompt construction and project context loading
 */

import { TOOL_FAILURE_RETRY_MODEL_RULE } from "../kernel/index.ts";
import {
	directorRolePrompt,
	FOLLOW_THROUGH_RULE,
	LOCAL_TEST_RULE,
	normalizeSteStrictness,
	OWNER_AUTHORIZATION_RULE,
	renderExplanationStyleRule,
	TASK_OWNERSHIP_RULE,
} from "../kernel/provider-prompt-contracts.ts";
import { LOOKUP_TOOL_NAME } from "../kernel/tool-contracts/lookup-tool-name.ts";
import { PLAN_TOOL_NAME } from "../kernel/tool-contracts/plan-tool-name.ts";
import { localDayKey } from "../kernel/utils/local-day.ts";
import { codeModePrompt } from "./codemode/wiring.ts";
import { LEAD_REVIEW_RULE } from "./delegation/review-loop.ts";
import { getExtensionDescription, getExtensionDisplayName } from "./extension-metadata.ts";
import type { BuildSystemPromptOptions, Extension } from "./extensions/types.ts";
import {
	enforceModelCapabilitySystemPromptBudget,
	MODEL_CAPABILITY_CHAT_ALLOWED_TOOLS,
} from "./models/model-capability.ts";
import { CONFIG_DIR_NAME } from "./storage/runtime-config.ts";
import { workspaceSnapshotLine } from "./workspace-snapshot.ts";

export { OWNER_AUTHORIZATION_RULE };

const LONG_ANSWER_LABELS =
	"For long assessments label D decisions, O options, F findings, R risks, Q questions and A actions.";

const OUTPUT_POLICY = `

OUTPUT
- Lead with the result in the user's language and format. Give brief progress updates on long tasks. State each fact once, without filler, emoji, tool narration or internal protocol.
- Preserve conditions, negations, identifiers, commands, errors and numbers. Explain irreversible steps and security risks. Name material assumptions, blockers and unverified work.
- ${LONG_ANSWER_LABELS} Use HTML for complex diagrams and comparisons.`;

function visualCoworkSection(activeTools: readonly string[]): string {
	const hasVisualize = activeTools.includes("visualize");
	const hasCowork = activeTools.includes("cowork_window");
	if (!hasVisualize && !hasCowork) return "";
	const lines = [
		...(hasVisualize
			? [
					"- Proactively call `visualize` for flows, architectures, state machines, benchmarks, and comparisons (TUI charts, Mermaid/SVG diagrams, flow films, or offline interactive HTML).",
				]
			: []),
		...(hasCowork
			? [
					"- Use `cowork_window` for managed `lazygit` live code-modification review and honor owner `accept`, `block`, and `comment` verdicts.",
				]
			: []),
	];
	return `\n\nVISUAL & LIVE COWORK\n${lines.join("\n")}`;
}

function operatingRules(full: boolean, extraPrinciples: readonly string[]): string {
	const rules = [
		TASK_OWNERSHIP_RULE,
		OWNER_AUTHORIZATION_RULE,
		"Apply corrections as you go. Answer status questions and resume open work unless the user pauses, stops or replaces it. Follow jobs you start through their results.",
		FOLLOW_THROUGH_RULE,
		LOCAL_TEST_RULE,
		...(full
			? [
					"Check inputs, callers and fixtures. Measure before optimizing. Fix the cause in its owner. Prefer deletion and standard tools. Preserve validation, data protection and a focused regression for non-trivial logic.",
					"Scope and denials follow work across tools and handoffs. If blocked, say what you tried and exactly what would unblock you.",
					LEAD_REVIEW_RULE,
					"Separate evidence from guesses. Mark deliberate limits with `shortcut: <limit>, <when to upgrade>`.",
				]
			: [
					"Inspect before editing. Skip unsolicited audits and teams. Batch independent calls and order dependent or mutating calls.",
					TOOL_FAILURE_RETRY_MODEL_RULE,
				]),
		...extraPrinciples,
	];
	return `\n\nWORK\n- ${rules.join("\n- ")}`;
}

const CHAT_RULES = `

CHAT RULES
- ${OWNER_AUTHORIZATION_RULE}
- Answer from the conversation and state uncertainty. No execution tools are active. Never claim actions. Identify any missing context or tools needed for the request.
- ${LONG_ANSWER_LABELS} Keep codes consistent.`;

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

	const activeTools =
		capabilityClass === "chat"
			? (selectedTools ?? []).filter((name) => MODEL_CAPABILITY_CHAT_ALLOWED_TOOLS.includes(name))
			: (selectedTools ?? ["search", "execute", "read", "bash", "python", "edit", "write"]);
	const visibleTools = activeTools.filter((name) => !!toolSnippets?.[name]);
	const hasRead = activeTools.includes("read");
	const canAct = activeTools.some((name) => !MODEL_CAPABILITY_CHAT_ALLOWED_TOOLS.includes(name));
	const coreSection = canAct ? operatingRules(fullPrompt, options.principles ?? []) : CHAT_RULES;
	// Custom instructions replace the introduction, but the active role still determines who may act.
	const directorRole =
		fullPrompt && activeTools.includes("delegate") && options.directorRole
			? `\n\n${directorRolePrompt({ ...options.directorRole, plan: activeTools.includes(PLAN_TOOL_NAME), configDir: CONFIG_DIR_NAME })}`
			: "";
	const explanationStyle = renderExplanationStyleRule(normalizeSteStrictness(options.steStrictness));
	const styleContract = canAct ? OUTPUT_POLICY + (fullPrompt ? visualCoworkSection(activeTools) : "") : "";
	// Told only where the tool is active: the host rejects a call to a tool that is not.
	const lookupRule =
		activeTools.includes(LOOKUP_TOOL_NAME) && !activeTools.includes("execute") ? `\n- ${LOOKUP_BATCH_RULE}` : "";
	const nativeTools = canAct ? (options.nativeToolGuidance ?? codeModePrompt(activeTools, [])) : "";
	const operatingContract = [
		coreSection + lookupRule + directorRole,
		nativeTools,
		styleContract + (explanationStyle ? `\n- ${explanationStyle}` : ""),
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
		: canAct
			? "Pi-Adaptative coding agent. Use only active tools."
			: "Pi-Adaptative chat assistant.";
	const prompt = `${introduction}${operatingContract}

Available tools:
${toolsList}${toolGuidelinesSection}`;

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
