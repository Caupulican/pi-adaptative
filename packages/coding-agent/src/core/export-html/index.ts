import { existsSync, readFileSync, writeFileSync } from "fs";
import { basename, join } from "path";
import type { AgentState } from "../../kernel/index.ts";
import type { SessionEntry, SessionManager } from "../../kernel/node.ts";
import { getResolvedThemeColors, getThemeExportColors } from "../../kernel/presentation-contracts.ts";
import { normalizePath, resolvePath } from "../../utils/paths.ts";
import { getContextStoreDir } from "../context/context-store-retention.ts";
import { expandMessageForDisplay } from "../context/path-alias-display.ts";
import { loadPathAliasTableReadOnly } from "../context/path-alias-session.ts";
import { emptyPathAliasTable, expandText, type PathAliasTable } from "../context/path-alias-table.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { openSession } from "../orchestration/session-manager-factory.ts";
import { APP_NAME, getAgentDir, getExportTemplateDir } from "../storage/runtime-config.ts";

/**
 * Interface for rendering custom tools to HTML.
 * Used by agent-session to pre-render extension tool output.
 */
export interface ToolHtmlRenderer {
	/** Render a tool call to HTML. Returns undefined if tool has no custom renderer. */
	renderCall(toolCallId: string, toolName: string, args: unknown): string | undefined;
	/** Render a tool result to HTML. Returns collapsed/expanded or undefined if tool has no custom renderer. */
	renderResult(
		toolCallId: string,
		toolName: string,
		result: Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
		details: unknown,
		isError: boolean,
	): { collapsed?: string; expanded?: string } | undefined;
}

/** Pre-rendered HTML for a custom tool call and result */
interface RenderedToolHtml {
	callHtml?: string;
	resultHtmlCollapsed?: string;
	resultHtmlExpanded?: string;
}

export interface ExportOptions {
	outputPath?: string;
	themeName?: string;
	/** Custom tool renderers run only when exporting a live session. */
	toolRenderer?: ToolHtmlRenderer;
	/**
	 * Agent dir the session's path-alias store lives under. Defaults to the global `getAgentDir()`,
	 * which is wrong for a session constructed with a custom `AgentSessionConfig.agentDir`
	 * (`agent-session.ts`'s `config.agentDir ?? getAgentDir()`) — that session's alias database
	 * lives under ITS agent dir, not the process-global one, so the caller that knows the real
	 * value (`SessionAnalytics`, via `exportToHtml`) must pass it through here.
	 */
	agentDir?: string;
}

/** Parse a color string to RGB values. Supports hex (#RRGGBB) and rgb(r,g,b) formats. */
function parseColor(color: string): { r: number; g: number; b: number } | undefined {
	const hexMatch = color.match(/^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/);
	if (hexMatch) {
		return {
			r: Number.parseInt(hexMatch[1], 16),
			g: Number.parseInt(hexMatch[2], 16),
			b: Number.parseInt(hexMatch[3], 16),
		};
	}
	const rgbMatch = color.match(/^rgb\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/);
	if (rgbMatch) {
		return {
			r: Number.parseInt(rgbMatch[1], 10),
			g: Number.parseInt(rgbMatch[2], 10),
			b: Number.parseInt(rgbMatch[3], 10),
		};
	}
	return undefined;
}

/** Calculate relative luminance of a color (0-1, higher = lighter). */
function getLuminance(r: number, g: number, b: number): number {
	const toLinear = (c: number) => {
		const s = c / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** Adjust color brightness. Factor > 1 lightens, < 1 darkens. */
function adjustBrightness(color: string, factor: number): string {
	const parsed = parseColor(color);
	if (!parsed) return color;
	const adjust = (c: number) => Math.min(255, Math.max(0, Math.round(c * factor)));
	return `rgb(${adjust(parsed.r)}, ${adjust(parsed.g)}, ${adjust(parsed.b)})`;
}

/** Derive export background colors from a base color (e.g., userMessageBg). */
function deriveExportColors(baseColor: string): { pageBg: string; cardBg: string; infoBg: string } {
	const parsed = parseColor(baseColor);
	if (!parsed) {
		return {
			pageBg: "rgb(24, 24, 30)",
			cardBg: "rgb(30, 30, 36)",
			infoBg: "rgb(60, 55, 40)",
		};
	}

	const luminance = getLuminance(parsed.r, parsed.g, parsed.b);
	const isLight = luminance > 0.5;

	if (isLight) {
		return {
			pageBg: adjustBrightness(baseColor, 0.96),
			cardBg: baseColor,
			infoBg: `rgb(${Math.min(255, parsed.r + 10)}, ${Math.min(255, parsed.g + 5)}, ${Math.max(0, parsed.b - 20)})`,
		};
	}
	return {
		pageBg: adjustBrightness(baseColor, 0.7),
		cardBg: adjustBrightness(baseColor, 0.85),
		infoBg: `rgb(${Math.min(255, parsed.r + 20)}, ${Math.min(255, parsed.g + 15)}, ${parsed.b})`,
	};
}

function renderThemeCss(template: string, themeName?: string): string {
	const colors = getResolvedThemeColors(themeName);
	const themeExport = getThemeExportColors(themeName);
	const derived = deriveExportColors(colors.userMessageBg || "#343541");
	const pageBg = themeExport.pageBg ?? derived.pageBg;
	const cardBg = themeExport.cardBg ?? derived.cardBg;
	const infoBg = themeExport.infoBg ?? derived.infoBg;
	const lines = Object.entries(colors).map(([key, value]) => `--${key}: ${value};`);
	lines.push(`--exportPageBg: ${pageBg};`, `--exportCardBg: ${cardBg};`, `--exportInfoBg: ${infoBg};`);

	return template
		.replace("{{THEME_VARS}}", () => lines.join("\n      "))
		.replace("{{BODY_BG}}", () => pageBg)
		.replace("{{CONTAINER_BG}}", () => cardBg)
		.replace("{{INFO_BG}}", () => infoBg);
}

interface SessionData {
	header: ReturnType<SessionManager["getHeader"]>;
	entries: ReturnType<SessionManager["getEntries"]>;
	leafId: string | null;
	systemPrompt?: string;
	tools?: Array<Pick<ToolDefinition, "name" | "description" | "parameters">>;
	/** Pre-rendered HTML for custom tool calls/results, keyed by tool call ID */
	renderedTools?: Record<string, RenderedToolHtml>;
}

/**
 * Core HTML generation logic shared by both export functions.
 */
function generateHtml(sessionData: SessionData, themeName?: string): string {
	const templateDir = getExportTemplateDir();
	const template = readFileSync(join(templateDir, "template.html"), "utf-8");
	const templateCss = readFileSync(join(templateDir, "template.css"), "utf-8");
	const templateJs = readFileSync(join(templateDir, "template.js"), "utf-8");
	const sessionTreeFoundationsJs = readFileSync(join(templateDir, "session-tree-foundations.mjs"), "utf-8");
	const skillBlockJs = readFileSync(join(templateDir, "..", "skill-block.mjs"), "utf-8");
	const markedJs = readFileSync(join(templateDir, "vendor", "marked.min.js"), "utf-8");
	const hljsJs = readFileSync(join(templateDir, "vendor", "highlight.min.js"), "utf-8");

	const css = renderThemeCss(templateCss, themeName);
	const sessionDataBase64 = Buffer.from(JSON.stringify(sessionData)).toString("base64");

	return template
		.replace("{{CSS}}", () => css)
		.replace("{{SKILL_BLOCK_JS}}", () => skillBlockJs)
		.replace("{{SESSION_TREE_FOUNDATIONS_JS}}", () => sessionTreeFoundationsJs)
		.replace("{{JS}}", () => templateJs)
		.replace("{{SESSION_DATA}}", () => sessionDataBase64)
		.replace("{{MARKED_JS}}", () => markedJs)
		.replace("{{HIGHLIGHT_JS}}", () => hljsJs);
}

/** Tools rendered directly by the HTML template (not pre-rendered via TUI→ANSI→HTML pipeline) */
const TEMPLATE_RENDERED_TOOLS = new Set(["bash", "read", "write", "edit", "ls"]);

/**
 * Load the path-alias table for the session behind `sm`, read-only. Never calls `sync()` (which
 * mints new alias rows and would write to a session that export does not own) and never imports
 * from `modes/interactive/`. A missing database — an old or foreign session that predates the
 * alias table, or one from a build with aliasing disabled — degrades to unexpanded output rather
 * than failing the export; any other error (corrupt file, unreadable schema) propagates.
 */
function loadExportPathAliasTable(sm: SessionManager, agentDir: string): PathAliasTable {
	const cwd = sm.getCwd();
	const databasePath = join(getContextStoreDir(agentDir, "index", sm.getSessionId()), "runtime.sqlite");
	const table = loadPathAliasTableReadOnly(cwd, databasePath);
	if (table) return table;
	process.stderr.write(`Saved path names were unavailable for session ${sm.getSessionId()}; showing raw paths.\n`);
	return emptyPathAliasTable(cwd);
}

/**
 * Map session entries through the display boundary before any HTML rendering touches them, so the
 * template only ever sees real paths. `type: "message"` entries wrap an `AgentMessage` and go
 * through the same `expandMessageForDisplay` boundary as every other human-facing surface;
 * `compaction`/`branch_summary` entries carry their own free-text `summary` outside any message
 * (the template renders both directly — `template.js`'s `.compaction`/`.branch_summary` cases) and
 * are expanded the same way tool output text is. Other entry kinds carry no model-authored prose.
 */
function expandEntriesForExport(entries: SessionEntry[], table: PathAliasTable): SessionEntry[] {
	if (table.entries.length === 0) return entries;
	return entries.map((entry) => {
		if (entry.type === "message") {
			const message = expandMessageForDisplay(table, entry.message);
			return message === entry.message ? entry : { ...entry, message };
		}
		if (entry.type === "compaction" || entry.type === "branch_summary") {
			const summary = expandText(table, entry.summary);
			return summary === entry.summary ? entry : { ...entry, summary };
		}
		return entry;
	});
}

/**
 * Pre-render custom tools to HTML using their TUI renderers.
 */
function preRenderCustomTools(
	entries: SessionEntry[],
	toolRenderer: ToolHtmlRenderer,
): Record<string, RenderedToolHtml> | undefined {
	const renderedTools: Record<string, RenderedToolHtml> = {};

	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const msg = entry.message;

		// Find tool calls in assistant messages
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block.type === "toolCall" && !TEMPLATE_RENDERED_TOOLS.has(block.name)) {
					const callHtml = toolRenderer.renderCall(block.id, block.name, block.arguments);
					if (callHtml) {
						renderedTools[block.id] = { callHtml };
					}
				}
			}
		}

		// Find tool results
		if (msg.role === "toolResult" && msg.toolCallId) {
			const toolName = msg.toolName || "";
			// Only render if we have a pre-rendered call OR it's not template-rendered
			const existing = renderedTools[msg.toolCallId];
			if (existing || !TEMPLATE_RENDERED_TOOLS.has(toolName)) {
				const rendered = toolRenderer.renderResult(
					msg.toolCallId,
					toolName,
					msg.content,
					msg.details,
					msg.isError || false,
				);
				if (rendered) {
					renderedTools[msg.toolCallId] = {
						...existing,
						resultHtmlCollapsed: rendered.collapsed,
						resultHtmlExpanded: rendered.expanded,
					};
				}
			}
		}
	}

	return Object.keys(renderedTools).length ? renderedTools : undefined;
}

function writeSessionHtml(
	sm: SessionManager,
	sessionFile: string,
	options?: ExportOptions | string,
	state?: AgentState,
): string {
	const opts: ExportOptions = typeof options === "string" ? { outputPath: options } : (options ?? {});
	const entries = expandEntriesForExport(
		sm.getEntries(),
		loadExportPathAliasTable(sm, opts.agentDir ?? getAgentDir()),
	);
	const renderedTools = opts.toolRenderer && preRenderCustomTools(entries, opts.toolRenderer);
	const html = generateHtml(
		{
			header: sm.getHeader(),
			entries,
			leafId: sm.getLeafId(),
			systemPrompt: state?.systemPrompt,
			tools: state?.tools?.map(({ name, description, parameters }) => ({ name, description, parameters })),
			renderedTools,
		},
		opts.themeName,
	);
	const outputPath =
		(opts.outputPath && normalizePath(opts.outputPath)) ||
		`${APP_NAME}-session-${basename(sessionFile, ".jsonl")}.html`;
	writeFileSync(outputPath, html, "utf8");
	return outputPath;
}

/** Export the live session, including any extension tool renderers. */
export async function exportSessionToHtml(
	sm: SessionManager,
	state?: AgentState,
	options?: ExportOptions | string,
): Promise<string> {
	const sessionFile = sm.getSessionFile();
	if (!sessionFile) throw new Error("Cannot export in-memory session to HTML");
	if (!existsSync(sessionFile)) throw new Error("Nothing to export yet - start a conversation first");
	return writeSessionHtml(sm, sessionFile, options, state);
}

/** Standalone export reads only the saved session, without live state or extension renderers. */
export async function exportFromFile(inputPath: string, options?: ExportOptions | string): Promise<string> {
	const file = resolvePath(inputPath);
	if (!existsSync(file)) throw new Error(`File not found: ${file}`);
	const sm = openSession(file);
	if (typeof options === "string" || !options) return writeSessionHtml(sm, file, options);
	const { outputPath, themeName, agentDir } = options;
	return writeSessionHtml(sm, file, { outputPath, themeName, agentDir });
}
