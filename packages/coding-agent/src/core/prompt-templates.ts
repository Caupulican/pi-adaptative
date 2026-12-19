import { readFileSync, statSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { createSyntheticSourceInfo, type SourceInfo } from "../kernel/source-info.ts";
import { pathContains } from "../kernel/utils/paths.ts";
import { parseFrontmatter } from "../utils/frontmatter.ts";
import { resolvePath } from "../utils/paths.ts";
import { stripResourceProfileBlocks } from "./settings/resource-profile-blocks.ts";
import { CONFIG_DIR_NAME } from "./storage/runtime-config.ts";
import { readResourceDirectory } from "./util/resource-traversal.ts";

/**
 * Represents a prompt template loaded from a markdown file
 */
export interface PromptTemplate {
	name: string;
	description: string;
	argumentHint?: string;
	content: string;
	sourceInfo: SourceInfo;
	filePath: string; // Absolute path to the template file
}

/**
 * Parse command arguments respecting quoted strings (bash-style)
 * Returns array of arguments
 */
export function parseCommandArgs(argsString: string): string[] {
	const args: string[] = [];
	let current = "";
	let inQuote: string | null = null;

	for (let i = 0; i < argsString.length; i++) {
		const char = argsString[i];

		if (inQuote) {
			if (char === inQuote) {
				inQuote = null;
			} else {
				current += char;
			}
		} else if (char === '"' || char === "'") {
			inQuote = char;
		} else if (/\s/.test(char)) {
			if (current) {
				args.push(current);
				current = "";
			}
		} else {
			current += char;
		}
	}

	if (current) {
		args.push(current);
	}

	return args;
}

/**
 * Substitute argument placeholders in template content
 * Supports:
 * - $1, $2, ... for positional args
 * - $@ and $ARGUMENTS for all parsed args joined with spaces
 * - $ARGUMENTS_RAW and $RAW_ARGUMENTS for the raw tail after the template name
 * - ${N:-default}, ${@:-default}, and ${ARGUMENTS:-default} for fallback values
 * - ${@:N} for args from Nth onwards (bash-style slicing)
 * - ${@:N:L} for L args starting from Nth
 *
 * Note: Replacement happens on the template string only. Argument values
 * containing patterns like $1, $@, or $ARGUMENTS are NOT recursively substituted.
 */
export function substituteArgs(content: string, args: string[], rawArgs?: string): string {
	const allArgs = args.join(" ");
	const rawArgumentText = rawArgs ?? allArgs;

	return content.replace(
		/\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS_RAW|RAW_ARGUMENTS|ARGUMENTS|@|\d+)/g,
		(_match, defaultTarget, defaultValue, sliceStart, sliceLength, simple) => {
			if (defaultTarget) {
				const value =
					defaultTarget === "@" || defaultTarget === "ARGUMENTS" ? allArgs : args[parseInt(defaultTarget, 10) - 1];
				return value || defaultValue;
			}

			if (sliceStart) {
				const start = Math.max(0, parseInt(sliceStart, 10) - 1);
				return sliceLength
					? args.slice(start, start + parseInt(sliceLength, 10)).join(" ")
					: args.slice(start).join(" ");
			}

			if (simple === "ARGUMENTS_RAW" || simple === "RAW_ARGUMENTS") return rawArgumentText;
			if (simple === "ARGUMENTS" || simple === "@") return allArgs;
			return args[parseInt(simple, 10) - 1] ?? "";
		},
	);
}

function loadTemplateFromFile(filePath: string, sourceInfo: SourceInfo): PromptTemplate | null {
	try {
		const rawContent = readFileSync(filePath, "utf-8");
		const { frontmatter, body: rawBody } = parseFrontmatter<Record<string, string>>(rawContent);
		const body = stripResourceProfileBlocks(rawBody);

		const name = basename(filePath).replace(/\.md$/, "");

		// Get description from frontmatter or first non-empty line
		let description = frontmatter.description || "";
		if (!description) {
			const firstLine = body.split("\n").find((line) => line.trim());
			if (firstLine) {
				// Truncate if too long
				description = firstLine.slice(0, 60);
				if (firstLine.length > 60) description += "...";
			}
		}

		return {
			name,
			description,
			...(frontmatter["argument-hint"] && { argumentHint: frontmatter["argument-hint"] }),
			content: body,
			sourceInfo,
			filePath,
		};
	} catch {
		return null;
	}
}

export interface LoadPromptTemplatesOptions {
	/** Working directory for project-local templates. */
	cwd: string;
	/** Agent config directory for global templates. */
	agentDir: string;
	/** Explicit prompt template paths (files or directories). */
	promptPaths: string[];
	/** Include default prompt directories. */
	includeDefaults: boolean;
	/** Profile UAC gate: when provided, files it denies are never read from disk. */
	isPathAllowed?: (path: string) => boolean;
}

/**
 * Load all prompt templates from:
 * 1. Global: agentDir/prompts/
 * 2. Project: cwd/{CONFIG_DIR_NAME}/prompts/
 * 3. Explicit prompt paths
 */
export function loadPromptTemplates(options: LoadPromptTemplatesOptions): PromptTemplate[] {
	const resolvedCwd = resolvePath(options.cwd);
	const resolvedAgentDir = resolvePath(options.agentDir);
	const promptPaths = options.promptPaths;
	const includeDefaults = options.includeDefaults;

	const templates: PromptTemplate[] = [];

	const globalPromptsDir = join(resolvedAgentDir, "prompts");
	const projectPromptsDir = resolve(resolvedCwd, CONFIG_DIR_NAME, "prompts");

	const getSourceInfo = (resolvedPath: string): SourceInfo => {
		if (pathContains(globalPromptsDir, resolvedPath)) {
			return createSyntheticSourceInfo(resolvedPath, {
				source: "local",
				scope: "user",
				baseDir: globalPromptsDir,
			});
		}
		if (pathContains(projectPromptsDir, resolvedPath)) {
			return createSyntheticSourceInfo(resolvedPath, {
				source: "local",
				scope: "project",
				baseDir: projectPromptsDir,
			});
		}
		return createSyntheticSourceInfo(resolvedPath, {
			source: "local",
			baseDir: dirname(resolvedPath),
		});
	};

	const addFile = (path: string) => {
		if (!path.endsWith(".md") || (options.isPathAllowed && !options.isPathAllowed(path))) return;
		const template = loadTemplateFromFile(path, getSourceInfo(path));
		if (template) templates.push(template);
	};
	const addDirectory = (dir: string) => {
		for (const entry of readResourceDirectory(dir, { followSymbolicLinks: true })) {
			if (entry.isFile) addFile(entry.path);
		}
	};
	if (includeDefaults) {
		addDirectory(globalPromptsDir);
		addDirectory(projectPromptsDir);
	}
	for (const rawPath of promptPaths) {
		const path = resolvePath(rawPath, resolvedCwd, { trim: true });
		try {
			const stats = statSync(path);
			if (stats.isDirectory()) addDirectory(path);
			else if (stats.isFile()) addFile(path);
		} catch {
			// Explicit paths can disappear during discovery.
		}
	}

	return templates;
}

/**
 * Expand a prompt template if it matches a template name.
 * Returns the expanded content or the original text if not a template.
 */
export function expandPromptTemplate(text: string, templates: readonly PromptTemplate[]): string {
	if (!text.startsWith("/")) return text;

	const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
	if (!match) return text;

	const templateName = match[1];
	const argsString = match[2] ?? "";

	const template = templates.find((t) => t.name === templateName);
	if (template) {
		const args = parseCommandArgs(argsString);
		return substituteArgs(template.content, args, argsString);
	}

	return text;
}
