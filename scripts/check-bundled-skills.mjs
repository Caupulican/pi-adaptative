#!/usr/bin/env node
/**
 * Check core and extension-provided skills shipped in the bundled resources tree.
 *
 *   1. The skill validator (skill-creator/scripts/validate-skill.mjs) passes for each skill directory.
 *      Every bundled skill declares triggers. Literal trigger phrases have one owner in the bundle.
 *   2. Every backticked tool name that a skill tells the agent to call (`call `x``, `invoke `x``, or
 *      `` `x` tool ``) outside fenced code blocks exists in the harness tool registry. The registry is
 *      read statically from the source: every exported *TOOL_NAME / *TOOL_NAMES constant, the default
 *      active tool list, and literal registrations of extension tools.
 *   3. Numeric claims that mirror a code constant match it. Today: the fan-out limits for `delegate`
 *      slices and race, read from core/delegation/worker-fanout-header.ts. A claim such as "slices 2-8"
 *      or "race up to 4" fails when the constant says otherwise.
 *
 *   node scripts/check-bundled-skills.mjs
 */
import { validateSkill } from "../packages/coding-agent/src/bundled-resources/skills/skill-creator/scripts/validate-skill.mjs";
import { parseSkillTriggers, triggerWords } from "../packages/coding-agent/src/core/context/skill-triggers.ts";
import { parseFrontmatter } from "../packages/coding-agent/src/utils/frontmatter.ts";
import { spawnSync } from "node:child_process";
import { existsSync, globSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { repoRoot as root } from "./lib/cli-flags.mjs";
import { readText, repoRelative, walkTypeScriptFiles } from "./lib/ratchet-files.mjs";

const sourceRoot = join(root, "packages/coding-agent/src");
const bundle = join(sourceRoot, "bundled-resources");
const promptsRoot = join(bundle, "prompts");
const fanoutHeader = join(sourceRoot, "core/delegation/worker-fanout-header.ts");
const literal = /"([a-z][a-z0-9_]*)"/g;

/** Tool names the harness registers, from the source's own name constants and lists. */
function toolRegistry() {
	const names = new Set();
	const declaration = /export const [A-Za-z0-9_]*(?:TOOL_NAME|TOOL_NAMES|ToolName|ToolNames)\b[^=]*=\s*([\s\S]*?)(?:;\n|\n\n)/g;
	for (const path of walkTypeScriptFiles(sourceRoot)) {
		const text = readText(path);
		for (const match of text.matchAll(/\.registerTool\(\s*\{\s*name:\s*"([a-z][a-z0-9_]*)"/g)) names.add(match[1]);
		for (const match of text.matchAll(declaration)) {
			for (const name of match[1].matchAll(literal)) names.add(name[1]);
		}
	}
	const defaults = readText(join(sourceRoot, "core/execution/default-tool-surface.ts")).match(/getDefaultActiveToolNames[\s\S]*?return \[([\s\S]*?)\];/);
	if (defaults) for (const name of defaults[1].matchAll(literal)) names.add(name[1]);
	return names;
}

/** An exported numeric constant, read from its declaration. */
function numericConstant(path, name) {
	const match = readText(path).match(new RegExp(`export const ${name}\\s*=\\s*(\\d[\\d_]*)\\s*;`));
	if (!match) throw new Error(`check-bundled-skills: ${name} is not declared in ${repoRelative(root, path)}`);
	return Number(match[1].replace(/_/g, ""));
}

const limits = {
	slices: numericConstant(fanoutHeader, "MAX_FANOUT_PARTITION_SLICES"),
	race: numericConstant(fanoutHeader, "MAX_FANOUT_RACE_CANDIDATES"),
};

/**
 * Claims that mirror a constant: each pattern captures the claimed upper bound in its last group. Action names must be
 * backticked (`\`slices\``, `\`race\``) or anchored to a `delegate` / `fan-out` clause so ordinary English prose ("2 to 4
 * slices", "up to 3 candidates") does not collide with the fan-out constant check.
 */
const claimPatterns = [
	{
		label: "slices",
		limit: limits.slices,
		patterns: [
			/`slices`\s*\(?\s*(\d+)\s*(?:to|-|–|through)\s*(\d+)/gi,
			/`slices`\s+(?:up to|max(?:imum)?(?: of)?)\s+(\d+)/gi,
			/\b(?:`delegate`|delegate|fan[- ]out)\b[^.\n]{0,120}?(?<!`)\bslices(?!`)\s*\(?\s*(\d+)\s*(?:to|-|–|through)\s*(\d+)/gi,
			/\b(?:`delegate`|delegate|fan[- ]out)\b[^.\n]{0,120}?(?<!`)\bslices(?!`)\s+(?:up to|max(?:imum)?(?: of)?)\s+(\d+)/gi,
			/\b(?:`delegate`|delegate|fan[- ]out)\b[^.\n]{0,120}?\bup to\s+(\d+)\s+`?slices`?(?:\b|`)/gi,
		],
	},
	{
		label: "race",
		limit: limits.race,
		patterns: [
			/`race`\s*\(?\s*(\d+)\s*(?:to|-|–|through)\s*(\d+)/gi,
			/`race`\s+(?:up to|max(?:imum)?(?: of)?)\s+(\d+)/gi,
			/\b(?:`delegate`|delegate|fan[- ]out)\b[^.\n]{0,120}?(?<!`)\brace(?!`)\s*\(?\s*(\d+)\s*(?:to|-|–|through)\s*(\d+)/gi,
			/\b(?:`delegate`|delegate|fan[- ]out)\b[^.\n]{0,120}?(?<!`)\brace(?!`)\s+(?:up to|max(?:imum)?(?: of)?)\s+(\d+)/gi,
			/\bup to\s+(\d+)\s+`?race`?\s+candidates\b/gi,
		],
	},
];

const registry = toolRegistry();
const failures = [];
let toolReferences = 0;
let numericClaims = 0;
let checkedScripts = 0;
let checkedPrompts = 0;
const seenNames = new Map();
const seenDescriptions = new Map();
const seenTriggers = new Map();

const skillDirectories = globSync(["skills/*/SKILL.md", "extensions/*/skills/*/SKILL.md"], { cwd: bundle })
	.map((path) => join(bundle, dirname(path)))
	.sort();

for (const directory of skillDirectories) {
	const relDir = repoRelative(root, directory);
	const identity = validateSkill(directory);
	for (const message of identity.errors) failures.push(relDir + ": fails the skill validator\n    Error: " + message);
	const { frontmatter } = parseFrontmatter(readText(join(directory, "SKILL.md")));
	const { triggers, error } = parseSkillTriggers(frontmatter.triggers);
	if (error) failures.push(`${relDir}: ${error}`);
	if (!triggers) failures.push(`${relDir}: declare triggers as a list, or [] to opt out of phrase matching`);
	for (const phrase of triggers ?? []) {
		const key = triggerWords(phrase).join(" ");
		const prior = seenTriggers.get(key);
		if (prior) failures.push(`${relDir}: trigger "${phrase}" is already owned by ${prior}`);
		else seenTriggers.set(key, relDir);
	}
	if (identity.name) {
		const prior = seenNames.get(identity.name);
		if (prior) failures.push(`${relDir}: duplicate frontmatter name \`${identity.name}\` already defined by ${prior}`);
		else seenNames.set(identity.name, relDir);
	}
	if (typeof identity.description === "string" && identity.description.length > 0) {
		const normalizedDesc = identity.description.trim().replace(/\s+/g, " ");
		const prior = seenDescriptions.get(normalizedDesc);
		if (prior) failures.push(`${relDir}: identical frontmatter description already used by ${prior}`);
		else seenDescriptions.set(normalizedDesc, relDir);
	}

	const scriptsDir = join(directory, "scripts");
	if (existsSync(scriptsDir) && statSync(scriptsDir).isDirectory()) {
		for (const name of readdirSync(scriptsDir).sort()) {
			if (!name.endsWith(".mjs")) continue;
			const scriptPath = join(scriptsDir, name);
			checkedScripts++;
			const syntax = spawnSync(process.execPath, ["--check", scriptPath], { encoding: "utf8" });
			if (syntax.status !== 0) {
				failures.push(`${repoRelative(root, scriptPath)}: fails \`node --check\`: ${(syntax.stderr ?? "").trim()}`);
			}
		}
	}

	const documents = [join(directory, "SKILL.md")];
	const references = join(directory, "references");
	if (existsSync(references)) {
		for (const name of readdirSync(references).sort()) if (name.endsWith(".md")) documents.push(join(references, name));
	}
	for (const document of documents) {
		const prose = readText(document).replace(/```[\s\S]*?```/g, "");
		const where = repoRelative(root, document);

		const toolCall = /\b(?:call|calls|called|calling|invoke|invokes|invoking)\s+(?:the\s+)?`([a-z][a-z0-9_]*)`|`([a-z][a-z0-9_]*)`\s+tool\b/g;
		for (const match of prose.matchAll(toolCall)) {
			const name = match[1] ?? match[2];
			toolReferences++;
			if (!registry.has(name)) failures.push(`${where}: tells the agent to call \`${name}\`, which is not a harness tool name`);
		}

		for (const claim of claimPatterns) {
			for (const pattern of claim.patterns) {
				for (const match of prose.matchAll(pattern)) {
					const claimed = Number(match[match.length - 1]);
					numericClaims++;
					if (claimed !== claim.limit) {
						failures.push(
							`${where}: states ${claim.label} up to ${claimed}; the code constant is ${claim.limit} (worker-fanout-header.ts). Correct the claim.`,
						);
					}
				}
			}
		}
	}
}

if (existsSync(promptsRoot) && statSync(promptsRoot).isDirectory()) {
	for (const name of readdirSync(promptsRoot).sort()) {
		if (!name.endsWith(".md")) continue;
		const promptPath = join(promptsRoot, name);
		const where = repoRelative(root, promptPath);
		checkedPrompts++;
		const normalized = readText(promptPath).replace(/\r\n/g, "\n");
		if (!normalized.startsWith("---\n")) {
			failures.push(`${where}: bundled prompt must start with YAML frontmatter`);
			continue;
		}
		const end = normalized.indexOf("\n---\n", 4);
		if (end < 0) {
			failures.push(`${where}: bundled prompt frontmatter is not closed`);
			continue;
		}
		const frontmatter = normalized.slice(4, end);
		const descMatch = frontmatter.match(/^description:\s*(.+)$/m);
		const rawDesc = descMatch ? descMatch[1].trim().replace(/^"(.*)"$/, "$1").trim() : "";
		if (!rawDesc) failures.push(`${where}: bundled prompt must declare a non-empty description`);
		const body = normalized.slice(end + 5).trim();
		if (!body) failures.push(`${where}: bundled prompt body cannot be empty`);
	}
}

if (failures.length > 0) {
	console.error("check-bundled-skills: the bundled skills failed:");
	for (const failure of failures) console.error(`  ${failure}`);
	process.exit(1);
}
console.log(
	`check-bundled-skills: ${skillDirectories.length} skill(s) pass the validator; ${seenTriggers.size} distinct trigger phrases; ${checkedScripts} script(s) pass syntax check; ${checkedPrompts} prompt(s) valid; ${toolReferences} tool-call reference(s) resolve to the registry; ${numericClaims} numeric claim(s) match the code.`,
);
