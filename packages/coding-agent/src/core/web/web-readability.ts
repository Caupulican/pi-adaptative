/** Selects a readable HTML subtree or prunes hidden/active DOM noise before conversion. */
import { DomUtils, ElementType, parseDocument } from "htmlparser2";

export const OMIT_WEB_ELEMENTS = new Set([
	"script",
	"style",
	"noscript",
	"iframe",
	"object",
	"embed",
	"template",
	"head",
	"svg",
	"canvas",
	"meta",
	"link",
]);
const BOILERPLATE = new Set([
	"nav",
	"aside",
	"footer",
	"header",
	"form",
	"button",
	"input",
	"select",
	"textarea",
	"dialog",
	"menu",
]);
const CHROME_CONTAINERS = new Set(["div", "section", "ul", "ol", "span", "p"]);
const CHROME_CLASS_RE =
	/\b(?:cookie-?(?:banner|consent|notice|popup|modal|bar)|consent-?(?:banner|modal|popup|bar)|gdpr-?(?:banner|notice|consent|modal)|(?:newsletter|subscribe)-(?:banner|box|form|modal|popup|widget|signup)|breadcrumbs?(?:-nav)?|share-buttons|social-share|ad-slot|advert(?:isement|ing)?-?(?:banner|slot|box)|sponsor-banner|skip-link|promo-banner|paywall-overlay)\b/iu;
const CONTENT_CLASS_RE = /\b(?:article|content|main|post|prose|markdown|doc-body)\b/iu;
const SUBSTANTIVE_TAGS = new Set(["article", "main", "pre", "code", "table", "h1", "h2", "h3", "h4", "h5", "h6"]);
const CONTENT_BLOCKS = new Set(["p", "pre", "table"]);
const VISIBLE_DISPLAY_VALUES = new Set([
	"block",
	"inline",
	"inline-block",
	"flex",
	"inline-flex",
	"grid",
	"inline-grid",
	"table",
	"table-row",
	"table-cell",
	"table-caption",
	"table-column",
	"table-column-group",
	"table-header-group",
	"table-footer-group",
	"table-row-group",
	"inline-table",
	"list-item",
	"contents",
	"flow-root",
	"run-in",
	"ruby",
	"ruby-base",
	"ruby-text",
	"initial",
	"inherit",
	"unset",
	"revert",
]);
const VISIBLE_VISIBILITY_VALUES = new Set(["visible", "initial", "inherit", "unset", "revert"]);
type Node = ReturnType<typeof parseDocument>["children"][number];
type ElementNode = Extract<Node, { name: string; attribs: Record<string, string>; children: Node[] }>;

/**
 * Linear inline CSS declaration parser tracking comments (with token separation),
 * quoted strings, parentheses/braces/brackets, `!important` priority, and ignoring
 * unknown/unsupported values instead of discarding prior hides.
 */
export function hasHiddenStyleDeclaration(style: string): boolean {
	if (!style) return false;
	let declaration = "";
	let quote: string | undefined;
	let inComment = false;
	let parenDepth = 0;
	let braceDepth = 0;
	let bracketDepth = 0;
	const state: {
		display?: { hidden: boolean; important: boolean };
		visibility?: { hidden: boolean; important: boolean };
	} = {};

	const applyDeclaration = (raw: string) => {
		const colon = raw.indexOf(":");
		if (colon <= 0) return;
		const prop = raw.slice(0, colon).trim().toLowerCase();
		if (prop !== "display" && prop !== "visibility") return;
		let value = raw
			.slice(colon + 1)
			.trim()
			.toLowerCase();
		let important = false;
		const bang = value.lastIndexOf("!");
		if (bang >= 0 && value.slice(bang + 1).trim() === "important") {
			important = true;
			value = value.slice(0, bang).trim();
		}
		let hidden: boolean | undefined;
		if (prop === "display") {
			if (value === "none") hidden = true;
			else if (VISIBLE_DISPLAY_VALUES.has(value)) hidden = false;
		} else {
			if (value === "hidden" || value === "collapse") hidden = true;
			else if (VISIBLE_VISIBILITY_VALUES.has(value)) hidden = false;
		}
		if (hidden === undefined) return;
		const prev = state[prop];
		if (prev?.important && !important) return;
		state[prop] = { hidden, important };
	};

	for (let i = 0; i < style.length; i++) {
		const ch = style[i]!;
		const next = style[i + 1];
		if (inComment) {
			if (ch === "*" && next === "/") {
				inComment = false;
				if (declaration && !declaration.endsWith(" ")) declaration += " ";
				i++;
			}
			continue;
		}
		if (quote) {
			declaration += ch;
			if (ch === "\\" && next !== undefined) {
				declaration += next;
				i++;
			} else if (ch === quote) {
				quote = undefined;
			}
			continue;
		}
		if (ch === "/" && next === "*") {
			inComment = true;
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			declaration += ch;
			continue;
		}
		if (ch === "(") parenDepth++;
		else if (ch === ")" && parenDepth > 0) parenDepth--;
		else if (ch === "{") braceDepth++;
		else if (ch === "}" && braceDepth > 0) braceDepth--;
		else if (ch === "[") bracketDepth++;
		else if (ch === "]" && bracketDepth > 0) bracketDepth--;
		if (ch === ";" && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
			applyDeclaration(declaration);
			declaration = "";
			continue;
		}
		declaration += ch;
	}
	applyDeclaration(declaration);
	return state.display?.hidden === true || state.visibility?.hidden === true;
}

export function isHiddenWebElement(attributes: Record<string, string>): boolean {
	return (
		Object.hasOwn(attributes, "hidden") ||
		attributes["aria-hidden"] === "true" ||
		hasHiddenStyleDeclaration(attributes.style ?? "")
	);
}

function hasSubstantiveSubtree(root: ElementNode): boolean {
	const stack: Node[] = [...root.children];
	let visited = 0;
	while (stack.length) {
		if (++visited >= 1024) return true;
		const node = stack.pop()!;
		if (node.type !== ElementType.Tag) continue;
		if (SUBSTANTIVE_TAGS.has(node.name)) return true;
		for (const child of node.children) stack.push(child);
	}
	return false;
}

function isChromeContainer(node: ElementNode): boolean {
	const { name, attribs } = node;
	if (!CHROME_CONTAINERS.has(name) || attribs.role === "main") return false;
	const tokens = `${attribs.id ?? ""} ${attribs.class ?? ""}`;
	if (!tokens.trim() || !CHROME_CLASS_RE.test(tokens) || CONTENT_CLASS_RE.test(tokens)) return false;
	return !hasSubstantiveSubtree(node);
}

function filterDomChildren(children: Node[], stripBoilerplate: boolean): Node[] {
	return children.filter((node) => {
		if (node.type === ElementType.Script || node.type === ElementType.Style) return false;
		if (node.type !== ElementType.Tag) return true;
		if (OMIT_WEB_ELEMENTS.has(node.name) || isHiddenWebElement(node.attribs)) return false;
		if (!stripBoilerplate) return true;
		return (
			!BOILERPLATE.has(node.name) &&
			!/^(navigation|banner|complementary|contentinfo)$/u.test(node.attribs.role ?? "") &&
			!isChromeContainer(node)
		);
	});
}

/** Remove omitted elements and hidden subtrees at every DOM depth before rendering Markdown. */
export function pruneHiddenWebHtml(source: string): string {
	const document = parseDocument(source);
	document.children = filterDomChildren(document.children, false);
	const pending: Node[] = [...document.children];
	while (pending.length) {
		const node = pending.pop()!;
		if (node.type !== ElementType.Tag) continue;
		node.children = filterDomChildren(node.children, false);
		for (const child of node.children) pending.push(child);
	}
	return DomUtils.getInnerHTML(document);
}

export function readableWebHtml(source: string): string {
	const document = parseDocument(source);
	type Score = { text: number; value: number };
	document.children = filterDomChildren(document.children, true);
	const pending: { node: Node; exit?: true }[] = document.children.map((node) => ({ node }));
	const scores = new WeakMap<Node, Score>();
	let candidate: { node: Node; score: number } | undefined;
	while (pending.length) {
		const { node, exit } = pending.pop()!;
		if (node.type === ElementType.Text) {
			scores.set(node, { text: node.data.trim().length, value: 0 });
			continue;
		}
		if (node.type !== ElementType.Tag) continue;
		if (!exit) {
			pending.push({ node, exit: true });
			node.children = filterDomChildren(node.children, true);
			for (const child of node.children) pending.push({ node: child });
			continue;
		}
		const score: Score = { text: 0, value: 0 };
		for (const child of node.children) {
			const childScore = scores.get(child);
			if (!childScore) continue;
			score.text += childScore.text;
			score.value += childScore.value;
		}
		if (CONTENT_BLOCKS.has(node.name)) score.value += score.text;
		if (node.name === "a") score.value -= score.text;
		scores.set(node, score);
		if (score.text < 120 || !["main", "article", "section", "div"].includes(node.name)) continue;
		const semantic = node.name === "main" || node.name === "article" || node.attribs.role === "main";
		if (!semantic && score.value < 120) continue;
		const density = Math.min(1, Math.max(0, score.value / score.text));
		const rank = (semantic ? 100 : 0) + density * 10 + Math.log1p(score.text);
		// A strict comparison keeps the inner container on an equal score.
		if (!candidate || rank > candidate.score) candidate = { node, score: rank };
	}
	return candidate ? DomUtils.getOuterHTML(candidate.node) : DomUtils.getInnerHTML(document);
}
