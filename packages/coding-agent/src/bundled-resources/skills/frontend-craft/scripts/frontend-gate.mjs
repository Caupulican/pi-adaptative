#!/usr/bin/env node
/**
 * Zero-dependency static HTML/CSS craft gate and 3-variant comparison generator.
 */

import {
	closeSync,
	existsSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";

const VALID_TYPES = new Set(["landing", "app", "report"]);
const MAX_INPUT_FILE_BYTES = 2 * 1024 * 1024;
const LAYOUT_PROPS_RE = /\b(width|height|top|left|right|bottom|margin(?:-(?:top|right|bottom|left))?|padding(?:-(?:top|right|bottom|left))?)\b/i;

function canonicalPathSafe(targetPath) {
	const resolved = resolve(targetPath);
	try {
		return realpathSync(resolved);
	} catch {
		const parent = dirname(resolved);
		if (parent === resolved) return resolved;
		return join(canonicalPathSafe(parent), basename(resolved));
	}
}

function readRegularFileBounded(filePath, label, maxBytes = MAX_INPUT_FILE_BYTES) {
	const resolved = resolve(filePath);
	let preStat;
	try {
		preStat = statSync(resolved);
	} catch {
		throw new Error(`${label} does not exist: ${resolved}`);
	}
	if (!preStat.isFile()) {
		throw new Error(`${label} must be a regular file: ${resolved}`);
	}
	if (preStat.size > maxBytes) {
		throw new Error(`${label} exceeds ${maxBytes}-byte limit: ${resolved}`);
	}

	const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
	const fd = openSync(resolved, flags);
	try {
		const fdStat = fstatSync(fd);
		if (!fdStat.isFile()) {
			throw new Error(`${label} must be a regular file: ${resolved}`);
		}
		if (fdStat.size > maxBytes) {
			throw new Error(`${label} exceeds ${maxBytes}-byte limit: ${resolved}`);
		}
		const chunks = [];
		const chunkSize = 64 * 1024;
		let totalRead = 0;
		while (true) {
			const remaining = maxBytes + 1 - totalRead;
			const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
			const bytesRead = readSync(fd, buf, 0, buf.length, null);
			if (bytesRead <= 0) break;
			totalRead += bytesRead;
			if (totalRead > maxBytes) {
				throw new Error(`${label} exceeds ${maxBytes}-byte limit: ${resolved}`);
			}
			chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
		}
		const content = Buffer.concat(chunks, totalRead).toString("utf8");
		return { resolved, canonical: canonicalPathSafe(resolved), content };
	} finally {
		closeSync(fd);
	}
}

function writeFileAtomic(targetPath, content) {
	const resolved = resolve(targetPath);
	if (existsSync(resolved)) {
		const lst = lstatSync(resolved);
		if (lst.isDirectory() || (!lst.isFile() && !lst.isSymbolicLink())) {
			throw new Error(`Refusing to overwrite non-regular output target: ${resolved}`);
		}
		if (lst.isSymbolicLink() && !statSync(resolved).isFile()) {
			throw new Error(`Refusing to overwrite non-regular symlink target: ${resolved}`);
		}
	}
	mkdirSync(dirname(resolved), { recursive: true });
	const uniqueTmp = join(dirname(resolved), `.${basename(resolved)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	try {
		const fd = openSync(uniqueTmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o644);
		try {
			writeFileSync(fd, content, "utf8");
		} finally {
			closeSync(fd);
		}
		renameSync(uniqueTmp, resolved);
	} finally {
		if (existsSync(uniqueTmp)) unlinkSync(uniqueTmp);
	}
}

function printUsage() {
	console.log(`Usage:
  node frontend-gate.mjs <file.html> [--type landing|app|report] [--audit] [--design DESIGN.md] [--json]
  node frontend-gate.mjs --compare <a.html> <b.html> <c.html> --out <compare.html> [--type landing|app|report] [--design DESIGN.md] [--json]`);
}

function escapeHtml(value) {
	return String(value)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function requireOptionValue(argv, index, flag) {
	const value = argv[index + 1];
	if (!value || value.startsWith("-")) {
		throw new Error(`${flag} requires a value.`);
	}
	return value;
}

function parseCli(argv) {
	if (argv.includes("--help") || argv.includes("-h") || argv.length === 0) {
		return { help: true };
	}

	let mode = "single";
	let type = "app";
	let audit = false;
	let json = false;
	let designPath;
	let outPath;
	const positionals = [];

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--compare") {
			mode = "compare";
		} else if (arg === "--audit") {
			audit = true;
		} else if (arg === "--json") {
			json = true;
		} else if (arg === "--type") {
			type = requireOptionValue(argv, i++, "--type");
		} else if (arg === "--design") {
			designPath = requireOptionValue(argv, i++, "--design");
		} else if (arg === "--out") {
			outPath = requireOptionValue(argv, i++, "--out");
		} else if (arg?.startsWith("-")) {
			throw new Error(`Unknown option: ${arg}`);
		} else if (arg) {
			positionals.push(arg);
		}
	}

	if (!VALID_TYPES.has(type)) {
		throw new Error(`Invalid --type "${type}". Expected landing, app, or report.`);
	}

	if (mode === "compare") {
		if (positionals.length !== 3 || !outPath) {
			throw new Error("--compare requires 3 HTML files and --out <compare.html>");
		}
		return { help: false, mode, files: positionals, outPath, type, audit, designPath, json };
	}

	if (positionals.length !== 1) {
		throw new Error("Expected exactly one HTML file path.");
	}
	return { help: false, mode, file: positionals[0], type, audit, designPath, json };
}

function parseDesignRules(designPath) {
	const rules = {
		bans: [],
		banTexts: [],
		verbs: [],
		freqs: [],
		ignores: new Set(),
		canonicalPath: undefined,
	};
	if (!designPath) return rules;
	const { canonical, content } = readRegularFileBounded(designPath, "Design file");
	rules.canonicalPath = canonical;

	const lines = content.split(/\r?\n/);
	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;

		if (line.startsWith("ban:")) {
			const pattern = line.slice(4).trim();
			if (pattern) rules.bans.push(pattern);
		} else if (line.startsWith("ban-text:")) {
			const phrase = line.slice(9).trim();
			if (phrase) rules.banTexts.push(phrase);
		} else if (line.startsWith("verb:")) {
			const spec = line.slice(5).trim();
			const [canonicalPart, forbiddenPart] = spec.split("!=");
			const canonical = canonicalPart?.trim();
			const forbidden = (forbiddenPart ?? "")
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
			if (canonical && forbidden.length > 0) {
				rules.verbs.push({ canonical, forbidden });
			}
		} else if (line.startsWith("freq:")) {
			const match = /^freq:\s*(.+?)\s*<=\s*(\d+)\s*$/i.exec(line);
			if (match) {
				rules.freqs.push({ token: match[1].trim(), max: Number(match[2]) });
			}
		} else if (line.startsWith("ignore:")) {
			for (const code of line.slice(7).split(",")) {
				const trimmed = code.trim().toUpperCase();
				if (trimmed) rules.ignores.add(trimmed);
			}
		}
	}
	return rules;
}

function stripHtmlComments(html) {
	return html.replace(/<!--[\s\S]*?-->/g, "");
}

function stripCssComments(css) {
	return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractCssSources(html, htmlFilePath) {
	const chunks = [];
	const baseDir = dirname(resolve(htmlFilePath));

	for (const match of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
		chunks.push({ source: "inline <style>", css: match[1] ?? "" });
	}

	for (const match of html.matchAll(/<link\b([^>]+)>/gi)) {
		const attrs = match[1] ?? "";
		if (!/\brel\s*=\s*["']?stylesheet\b/i.test(attrs)) continue;
		const hrefMatch = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(attrs);
		const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "";
		if (!rawHref || /^(?:https?:|data:|\/\/)/i.test(rawHref)) continue;
		const cleanRel = rawHref.split(/[?#]/)[0];
		if (!cleanRel || extname(cleanRel).toLowerCase() !== ".css") continue;
		const cssPath = join(baseDir, cleanRel);
		if (existsSync(cssPath)) {
			const loaded = readRegularFileBounded(cssPath, "Stylesheet");
			chunks.push({ source: cleanRel, canonical: loaded.canonical, css: loaded.content });
		}
	}
	return chunks;
}

function visibleTextFromHtml(html) {
	return stripHtmlComments(html)
		.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
		.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/gi, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function extractBlocksWithMatchingBraces(css) {
	const blocks = [];
	let i = 0;
	while (i < css.length) {
		const open = css.indexOf("{", i);
		if (open === -1) break;
		const header = css.slice(i, open).trim();
		let depth = 1;
		let j = open + 1;
		while (j < css.length && depth > 0) {
			if (css[j] === "{") depth++;
			else if (css[j] === "}") depth--;
			j++;
		}
		blocks.push({ header, body: css.slice(open + 1, Math.max(open + 1, j - 1)) });
		i = j;
	}
	return blocks;
}

function parseAttributes(rawAttrs) {
	const attrs = new Map();
	for (const match of rawAttrs.matchAll(/([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
		const key = match[1].toLowerCase();
		const value = match[2] ?? match[3] ?? match[4] ?? "";
		attrs.set(key, value);
	}
	return attrs;
}

function collectWrappingLabelChecks(html) {
	const wrappedRanges = [];
	for (const match of html.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/gi)) {
		const start = match.index ?? 0;
		wrappedRanges.push([start, start + match[0].length]);
	}
	const labelForIds = new Set();
	for (const match of html.matchAll(/<label\b([^>]*)>/gi)) {
		const attrs = parseAttributes(match[1] ?? "");
		const target = attrs.get("for");
		if (target) labelForIds.add(target);
	}
	return { wrappedRanges, labelForIds };
}

function isInsideRanges(pos, ranges) {
	for (const [start, end] of ranges) {
		if (pos >= start && pos <= end) return true;
	}
	return false;
}

function stripTokenDefinitionsForColorCheck(css) {
	const blocks = extractBlocksWithMatchingBraces(css);
	const nonTokenBodies = [];
	for (const block of blocks) {
		if (/^@media\b[^{]*prefers-color-scheme/i.test(block.header)) continue;
		if (/^(?::root|:host)\b/i.test(block.header)) {
			// Ignore CSS variable definitions inside :root/:host, check non-variable declarations.
			const cleaned = block.body.replace(/--[\w-]+\s*:[^;]+;?/g, "");
			nonTokenBodies.push(`${block.header} { ${cleaned} }`);
		} else if (/^@/.test(block.header)) {
			nonTokenBodies.push(stripTokenDefinitionsForColorCheck(block.body));
		} else {
			const cleaned = block.body.replace(/--[\w-]+\s*:[^;]+;?/g, "");
			nonTokenBodies.push(`${block.header} { ${cleaned} }`);
		}
	}
	return nonTokenBodies.join("\n");
}

function evaluateHtml(filePath, options) {
	const { resolved: resolvedFile, canonical: canonicalHtml, content: rawHtml } = readRegularFileBounded(filePath, "HTML file");
	const html = stripHtmlComments(rawHtml);
	const cssChunks = extractCssSources(html, resolvedFile);
	const combinedCss = stripCssComments(cssChunks.map((c) => c.css).join("\n"));
	const findings = [];

	const add = (id, sev, detail, context = "") => {
		if (options.designRules.ignores.has(id)) return;
		findings.push({ id, sev, detail, context });
	};

	// R00: Theme custom property tokens required unless auditing legacy markup.
	if (!options.audit) {
		const rootMatches = [...combinedCss.matchAll(/(?:^|[}\s]):root\s*\{([^}]*)\}/gi)];
		const rootVars = new Set();
		for (const match of rootMatches) {
			for (const prop of (match[1] ?? "").matchAll(/(--[a-z0-9-]+)\s*:/gi)) {
				rootVars.add(prop[1].toLowerCase());
			}
		}
		if (rootMatches.length === 0 || !rootVars.has("--bg") || rootVars.size < 3) {
			add("R00", "error", "Missing :root theme custom properties (require --bg and semantic tokens).", ":root");
		}
	}

	// R01: Viewport, title, and raw color leaks outside token blocks.
	if (!/<meta\b[^>]*\bname\s*=\s*["']?viewport\b/i.test(html)) {
		add("R01", "error", "Missing responsive <meta name=\"viewport\"> tag.", "<head>");
	}
	if (!/<title\b[^>]*>[^<]+<\/title>/i.test(html)) {
		add("R01", "error", "Missing non-empty <title> element.", "<head>");
	}
	const nonTokenCss = stripTokenDefinitionsForColorCheck(combinedCss);
	for (const match of nonTokenCss.matchAll(/(?:#[0-9a-fA-F]{3,8}\b|rgba?\([^)]+\)|hsla?\([^)]+\))/g)) {
		add("R01", "warning", `Hardcoded color "${match[0]}" outside :root tokens; use var(--token).`, match[0]);
	}

	// M01-M04: Motion discipline.
	const hasMotion = /@keyframes\b|\b(?:transition|animation)\s*:/i.test(combinedCss);
	if (hasMotion && !/@media\s*\([^)]*prefers-reduced-motion\s*:\s*reduce\b/i.test(combinedCss)) {
		add(
			"M01",
			"error",
			"Motion rules present without @media (prefers-reduced-motion: reduce) fallback.",
			"@media (prefers-reduced-motion: reduce)",
		);
	}

	for (const match of combinedCss.matchAll(/\btransition(?:-property)?\s*:\s*([^;}{]+);?/gi)) {
		const val = match[1].trim();
		if (/^\s*all\b|,\s*all\b/i.test(val)) {
			add("M02", "error", 'Disallowed "transition: all"; transition explicit compositor properties.', match[0].trim());
		} else if (LAYOUT_PROPS_RE.test(val)) {
			add("M02", "warning", `Layout-thrashing transition property in "${val}".`, match[0].trim());
		}
	}

	const cssBlocks = extractBlocksWithMatchingBraces(combinedCss);
	for (const block of cssBlocks) {
		if (/^@keyframes\b/i.test(block.header)) {
			if (/\bscale(?:3d)?\(\s*0(?:\s*,|\s*\))/i.test(block.body)) {
				add("M03", "error", `Entry animation in ${block.header} scales from 0; start from >= 0.95.`, block.header);
			}
			for (const propMatch of block.body.matchAll(/\b([a-z-]+)\s*:/gi)) {
				if (LAYOUT_PROPS_RE.test(propMatch[1])) {
					add(
						"M02",
						"warning",
						`Layout-thrashing property "${propMatch[1]}" animated inside ${block.header}.`,
						block.header,
					);
				}
			}
		} else if (/:(?:hover|active|focus)\b/i.test(block.header)) {
			if (/\banimation(?:-name)?\s*:/i.test(block.body)) {
				add("M04", "error", `Non-interruptible @keyframes animation attached to ${block.header}.`, block.header);
			}
			for (const tr of block.body.matchAll(/\btransition(?:-duration)?\s*:[^;]*?\b(\d+(?:\.\d+)?)\s*(ms|s)\b/gi)) {
				const ms = tr[2].toLowerCase() === "s" ? Number(tr[1]) * 1000 : Number(tr[1]);
				if (ms > 200) {
					add("M02", "warning", `Hover transition duration ${tr[1]}${tr[2]} exceeds 200ms limit.`, block.header);
				}
			}
		}
	}

	// C01: Controls, labels, and heading order.
	const interactiveLabels = [];
	for (const match of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)) {
		const attrs = parseAttributes(match[1] ?? "");
		const text = (match[2] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
		const label = text || attrs.get("aria-label") || attrs.get("title") || "";
		if (!label && !attrs.has("aria-labelledby")) {
			add("C01", "error", "<button> has no visible text, aria-label, aria-labelledby, or title.", match[0].slice(0, 80));
		} else if (label) {
			interactiveLabels.push(label);
		}
	}
	for (const match of html.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) {
		const label = (match[1] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
		if (label) interactiveLabels.push(label);
	}

	const { wrappedRanges, labelForIds } = collectWrappingLabelChecks(html);
	for (const match of html.matchAll(/<(input|select|textarea)\b([^>]*)>/gi)) {
		const tag = match[1].toLowerCase();
		const attrs = parseAttributes(match[2] ?? "");
		const inputType = (attrs.get("type") ?? "").toLowerCase();
		if (tag === "input" && ["hidden", "submit", "button", "reset", "image"].includes(inputType)) {
			continue;
		}
		const id = attrs.get("id");
		const hasLabel =
			Boolean(attrs.get("aria-label")?.trim()) ||
			Boolean(attrs.get("aria-labelledby")?.trim()) ||
			(id ? labelForIds.has(id) : false) ||
			isInsideRanges(match.index ?? 0, wrappedRanges);
		if (!hasLabel) {
			const hint = attrs.has("placeholder") ? " (placeholder alone is not an accessible label)" : "";
			add("C01", "error", `Unlabelled <${tag}> control${hint}.`, match[0].slice(0, 80));
		}
	}

	let prevHeading = 0;
	for (const match of html.matchAll(/<h([1-6])\b[^>]*>/gi)) {
		const level = Number(match[1]);
		if (prevHeading > 0 && level > prevHeading + 1) {
			add("C01", "warning", `Heading level skipped from <h${prevHeading}> to <h${level}>.`, match[0]);
		}
		prevHeading = level;
	}

	// C02: Placeholder copy and app view states.
	const visibleText = visibleTextFromHtml(html);
	for (const bannedPattern of [/\blorem ipsum\b/i, /\bTBD\b/, /\bcoming soon\b/i, /\bplaceholder text\b/i]) {
		const hit = bannedPattern.exec(visibleText);
		if (hit) {
			add("C02", "error", `Placeholder copy "${hit[0]}" left in rendered page.`, hit[0]);
		}
	}
	if (options.type === "app" && !options.audit) {
		if (!/\bdata-state\b/i.test(html)) {
			add("C02", "warning", 'App archetype omits explicit "[data-state]" view-state declarations.', "data-state");
		}
	}

	// D01-D04: DESIGN.md memory enforcement.
	const combinedAll = `${html}\n${combinedCss}`;
	const combinedAllLower = combinedAll.toLowerCase();
	const visibleLower = visibleText.toLowerCase();

	for (const pattern of options.designRules.bans) {
		if (combinedAllLower.includes(pattern.toLowerCase())) {
			add("D01", "error", `Matches DESIGN.md ban rule: "${pattern}".`, pattern);
		}
	}
	for (const phrase of options.designRules.banTexts) {
		if (visibleLower.includes(phrase.toLowerCase())) {
			add("D02", "error", `Visible copy matches DESIGN.md ban-text: "${phrase}".`, phrase);
		}
	}
	for (const verbRule of options.designRules.verbs) {
		for (const bad of verbRule.forbidden) {
			const badRe = new RegExp(`\\b${bad.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
			const badHit = interactiveLabels.find((label) => badRe.test(label));
			if (badHit) {
				add(
					"D03",
					"error",
					`Control "${badHit}" uses banned verb "${bad}" instead of canonical "${verbRule.canonical}".`,
					bad,
				);
			}
		}
	}
	for (const freqRule of options.designRules.freqs) {
		const escaped = freqRule.token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const count = [...combinedAll.matchAll(new RegExp(escaped, "gi"))].length;
		if (count > freqRule.max) {
			add(
				"D04",
				"error",
				`Token "${freqRule.token}" appeared ${count} time(s), exceeding freq cap <= ${freqRule.max}.`,
				freqRule.token,
			);
		}
	}

	const errors = findings.filter((f) => f.sev === "error").length;
	const warnings = findings.filter((f) => f.sev === "warning").length;
	const inputPaths = [canonicalHtml, ...cssChunks.map((c) => c.canonical).filter(Boolean)];
	return {
		ok: errors === 0,
		file: resolvedFile,
		inputPaths,
		type: options.type,
		summary: { errors, warnings },
		findings,
		inlinedHtml: inlineLocalCssForPreview(html, cssChunks),
	};
}

function inlineLocalCssForPreview(html, cssChunks) {
	const localCss = cssChunks
		.filter((c) => c.source !== "inline <style>")
		.map((c) => c.css)
		.join("\n");
	if (!localCss) return html;
	const styleTag = `<style>\n${localCss}\n</style>`;
	return /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${styleTag}\n</head>`) : `${styleTag}\n${html}`;
}

function buildCompareDocument(results, type) {
	const cards = results
		.map((res, idx) => {
			const name = res.file.split(/[/\\]/).pop() ?? `Variant ${idx + 1}`;
			const badgeClass = res.ok ? "badge-ok" : "badge-err";
			const badgeText = res.ok
				? `PASS (${res.summary.warnings} warn)`
				: `FAIL (${res.summary.errors} err, ${res.summary.warnings} warn)`;
			const findingsItems =
				res.findings.length === 0
					? "<li>No findings.</li>"
					: res.findings
							.map(
								(f) =>
									`<li><strong>${escapeHtml(f.id)}</strong> [${escapeHtml(f.sev)}]: ${escapeHtml(f.detail)}</li>`,
							)
							.join("");
			return `<section class="variant">
	<header class="variant-head">
		<div>
			<h2>${escapeHtml(name)}</h2>
			<p class="path">${escapeHtml(res.file)}</p>
		</div>
		<span class="badge ${badgeClass}">${escapeHtml(badgeText)}</span>
	</header>
	<div class="frames">
		<div class="frame-box">
			<div class="frame-label">Desktop 1440×900</div>
			<div class="frame-viewport desktop">
				<iframe sandbox srcdoc="${escapeHtml(res.inlinedHtml)}" title="${escapeHtml(name)} desktop"></iframe>
			</div>
		</div>
		<div class="frame-box">
			<div class="frame-label">Mobile 390×844</div>
			<div class="frame-viewport mobile">
				<iframe sandbox srcdoc="${escapeHtml(res.inlinedHtml)}" title="${escapeHtml(name)} mobile"></iframe>
			</div>
		</div>
	</div>
	<details>
		<summary>Gate findings (${res.findings.length})</summary>
		<ul>${findingsItems}</ul>
	</details>
</section>`;
		})
		.join("\n");

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Frontend Craft Comparison (${escapeHtml(type)})</title>
<style>
:root {
	--bg: #f4f6f8;
	--surface: #ffffff;
	--text: #111827;
	--muted: #526072;
	--border: #d1d9e2;
	--ok: #157f4b;
	--err: #c62828;
}
@media (prefers-color-scheme: dark) {
	:root {
		--bg: #0f1318;
		--surface: #161b22;
		--text: #e6edf3;
		--muted: #93a1b3;
		--border: #2c3543;
		--ok: #46c07d;
		--err: #f07178;
	}
}
* { box-sizing: border-box; }
body { margin: 0; padding: 1.5rem; background: var(--bg); color: var(--text); font-family: system-ui, sans-serif; }
h1 { margin: 0 0 1rem; font-size: 1.25rem; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 1rem; }
.variant { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 1rem; display: flex; flex-direction: column; gap: 0.75rem; }
.variant-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 0.5rem; }
.variant-head h2 { margin: 0; font-size: 1rem; }
.path { margin: 0.2rem 0 0; font-size: 0.75rem; color: var(--muted); word-break: break-all; }
.badge { font-size: 0.75rem; font-weight: 600; padding: 0.2rem 0.5rem; border-radius: 999px; border: 1px solid currentColor; white-space: nowrap; }
.badge-ok { color: var(--ok); }
.badge-err { color: var(--err); }
.frames { display: flex; flex-direction: column; gap: 0.75rem; }
.frame-label { font-size: 0.75rem; color: var(--muted); margin-bottom: 0.25rem; }
.frame-viewport { border: 1px solid var(--border); border-radius: 6px; overflow: hidden; background: var(--surface); }
.frame-viewport.desktop { height: 270px; }
.frame-viewport.desktop iframe { width: 1440px; height: 900px; transform: scale(0.3); transform-origin: top left; border: 0; }
.frame-viewport.mobile { width: 234px; height: 320px; }
.frame-viewport.mobile iframe { width: 390px; height: 844px; transform: scale(0.6); transform-origin: top left; border: 0; }
details summary { cursor: pointer; font-size: 0.85rem; font-weight: 500; }
details ul { margin: 0.5rem 0 0; padding-left: 1.1rem; font-size: 0.8rem; color: var(--muted); }
</style>
</head>
<body>
<h1>3-Variant Comparison (${escapeHtml(type)})</h1>
<div class="grid">
${cards}
</div>
</body>
</html>`;
}

function main() {
	let parsed;
	try {
		parsed = parseCli(process.argv.slice(2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		printUsage();
		process.exitCode = 1;
		return;
	}

	if (parsed.help) {
		printUsage();
		return;
	}

	let designRules;
	try {
		designRules = parseDesignRules(parsed.designPath);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
		return;
	}

	if (parsed.mode === "compare") {
		let results;
		const resolvedOut = resolve(parsed.outPath);
		const canonicalOut = canonicalPathSafe(parsed.outPath);
		const forbiddenOutputs = new Set(designRules.canonicalPath ? [designRules.canonicalPath] : []);
		try {
			results = parsed.files.map((file) => {
				const res = evaluateHtml(file, { ...parsed, designRules });
				for (const inputPath of res.inputPaths) forbiddenOutputs.add(inputPath);
				return res;
			});
			if (forbiddenOutputs.has(canonicalOut)) {
				throw new Error(`--out path must not overwrite an input HTML, stylesheet, or design file: ${resolvedOut}`);
			}
			writeFileAtomic(resolvedOut, buildCompareDocument(results, parsed.type));
		} catch (error) {
			console.error(error instanceof Error ? error.message : String(error));
			process.exitCode = 1;
			return;
		}
		const publicResults = results.map(({ inlinedHtml: _ignored, inputPaths: _paths, ...rest }) => rest);
		if (parsed.json) {
			console.log(JSON.stringify({ ok: publicResults.every((r) => r.ok), out: resolvedOut, results: publicResults }, null, 2));
		} else {
			console.log(`Wrote comparison sheet: ${resolvedOut}`);
			for (const r of publicResults) {
				console.log(`- ${r.file}: ${r.ok ? "PASS" : "FAIL"} (${r.summary.errors} errors, ${r.summary.warnings} warnings)`);
			}
		}
		return;
	}

	let result;
	try {
		result = evaluateHtml(parsed.file, { ...parsed, designRules });
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
		return;
	}

	const { inlinedHtml: _ignored, inputPaths: _paths, ...output } = result;
	if (parsed.json) {
		console.log(JSON.stringify(output, null, 2));
	} else {
		const status = output.ok ? "PASS" : "FAIL";
		console.log(`${status}: ${output.file} (${output.summary.errors} errors, ${output.summary.warnings} warnings)`);
		for (const f of output.findings) {
			console.log(`  [${f.sev.toUpperCase()}] ${f.id}: ${f.detail}`);
		}
	}
	process.exitCode = output.ok ? 0 : 1;
}

main();
