/** Selects a readable HTML subtree after the streaming complexity guard has bounded DOM work. */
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
]);
const BOILERPLATE = new Set(["nav", "aside", "footer", "header"]);
const CONTENT_BLOCKS = new Set(["p", "pre", "table"]);
type Node = ReturnType<typeof parseDocument>["children"][number];

function withoutBoilerplate(children: Node[]): Node[] {
	return children.filter((node) => {
		if (node.type === ElementType.Script || node.type === ElementType.Style) return false;
		if (node.type !== ElementType.Tag) return true;
		return (
			!OMIT_WEB_ELEMENTS.has(node.name) &&
			!BOILERPLATE.has(node.name) &&
			!/^(navigation|banner|complementary|contentinfo)$/u.test(node.attribs.role ?? "")
		);
	});
}

export function readableWebHtml(source: string): string {
	const document = parseDocument(source);
	type Score = { text: number; value: number };
	document.children = withoutBoilerplate(document.children);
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
			node.children = withoutBoilerplate(node.children);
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
