/**
 * Pure Unicode box-drawing renderer for common Mermaid diagram subsets in terminals.
 * Supports flowchart/graph, sequenceDiagram, and stateDiagram; returns undefined on unsupported input.
 */

import { truncateToWidth, visibleWidth } from "./utils.ts";

type FlowNode = { id: string; label: string; shape: "box" | "diamond" | "round" };
type FlowEdge = { from: string; to: string; label: string };
const NODE_SHAPES: ReadonlyArray<[string, string, FlowNode["shape"]]> = [
	["([", "])", "round"],
	["[[", "]]", "box"],
	["[(", ")]", "round"],
	["((", "))", "round"],
	["{{", "}}", "diamond"],
	["[", "]", "box"],
	["(", ")", "round"],
	["{", "}", "diamond"],
	[">", "]", "box"],
];
const ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*/;
const EDGE_RE =
	/^\s*(?:(?:--|==|-\.)\s*([^-=.|>][^|>]*?)\s*(?:-->|==>|\.->|---|===|-\.-)|(?:-{2,}>|={2,}>|-\.+->|-{3,}|={3,}|-\.+-|--[ox]|<-{2,}>)(?:\|([^|]*)\|)?)/;
const SKIP_RE =
	/^(?:subgraph|end|classDef|class|style|linkStyle|click|direction|note|loop|alt|else|opt|par|rect|activate|deactivate|autonumber)\b/i;

const cleanLabel = (raw: string) =>
	raw
		.replace(/^["'`]|["'`]$/g, "")
		.replace(/<br\s*\/?>|\\n/gi, " ")
		.replace(/\s+/g, " ")
		.trim();
const fitText = (text: string, maxLen: number): string =>
	maxLen <= 0 ? "" : visibleWidth(text) <= maxLen ? text : truncateToWidth(text, maxLen, "…");
const isQuote = (ch: string) => ch === '"' || ch === "'" || ch === "`";

function skipQuoted(s: string, start: number): number {
	const q = s[start]!;
	for (let i = start + 1; i < s.length; i++) {
		if (s[i] === "\\" && i + 1 < s.length) i++;
		else if (s[i] === q) return i;
	}
	return s.length;
}

function boxLines(label: string, maxBoxWidth: number, shape: FlowNode["shape"] = "box"): string[] {
	if (maxBoxWidth <= 4) return [fitText(label, Math.max(1, maxBoxWidth))];
	const text = fitText(label, Math.max(1, maxBoxWidth - 4));
	const bar = "─".repeat(visibleWidth(text) + 2);
	if (shape === "round") return [`╭${bar}╮`, `│ ${text} │`, `╰${bar}╯`];
	return shape === "diamond" ? [`┌${bar}┐`, `‹ ${text} ›`, `└${bar}┘`] : [`┌${bar}┐`, `│ ${text} │`, `└${bar}┘`];
}

function findMatchingClose(after: string, open: string, close: string): number {
	for (let i = open.length; i < after.length; i++) {
		if (isQuote(after[i]!)) i = skipQuoted(after, i);
		else if (after.startsWith(close, i)) return i;
	}
	return -1;
}

function splitStatements(lines: readonly string[]): string[] {
	const out: string[] = [];
	for (const line of lines) {
		if (!line || line.startsWith("%%")) continue;
		let start = 0;
		const flush = (end: number) => {
			const part = line.slice(start, end).trim();
			if (part) out.push(part);
		};
		for (let i = 0; i < line.length; i++) {
			const ch = line[i]!;
			if (isQuote(ch)) i = skipQuoted(line, i);
			else if (ch === "%" && line[i + 1] === "%") {
				flush(i);
				start = line.length;
				break;
			} else if (ch === ";") {
				flush(i);
				start = i + 1;
			}
		}
		if (start < line.length) flush(line.length);
	}
	return out;
}

function readNode(rest: string, nodes: Map<string, FlowNode>): { id: string; rest: string } | undefined {
	const trimmed = rest.trimStart();
	const id = ID_RE.exec(trimmed)?.[0];
	if (!id) return undefined;
	let after = trimmed.slice(id.length);
	let label: string | undefined;
	let shape: FlowNode["shape"] | undefined;
	for (const [open, close, kind] of NODE_SHAPES) {
		if (!after.startsWith(open)) continue;
		const end = findMatchingClose(after, open, close);
		if (end < 0) continue;
		label = cleanLabel(after.slice(open.length, end));
		shape = kind;
		after = after.slice(end + close.length);
		break;
	}
	const existing = nodes.get(id);
	if (!existing) nodes.set(id, { id, label: label || id, shape: shape ?? "box" });
	else Object.assign(existing, { ...(label ? { label } : {}), ...(shape ? { shape } : {}) });
	return { id, rest: after.replace(/^:::[A-Za-z0-9_-]+/, "") };
}

function isSimpleChain(edges: FlowEdge[], nodeCount: number): boolean {
	if (edges.length !== nodeCount - 1) return false;
	const out = new Set<string>();
	const inc = new Set<string>();
	for (const e of edges) {
		if (out.has(e.from) || inc.has(e.to) || e.from === e.to) return false;
		out.add(e.from);
		inc.add(e.to);
	}
	return true;
}

function renderHorizontalChain(nodes: Map<string, FlowNode>, edges: FlowEdge[], maxWidth: number): string | undefined {
	const incoming = new Set(edges.map((e) => e.to));
	let cur = [...nodes.keys()].find((id) => !incoming.has(id));
	if (!cur) return undefined;
	const nextByFrom = new Map(edges.map((e) => [e.from, e]));
	const boxes: string[][] = [];
	const arrows: string[] = [];
	const cellMax = Math.max(10, Math.floor(maxWidth / Math.max(1, nodes.size)) - 4);
	while (cur) {
		const node = nodes.get(cur)!;
		boxes.push(boxLines(node.label, cellMax, node.shape));
		const edge = nextByFrom.get(cur);
		if (!edge) break;
		arrows.push(edge.label ? `─ ${fitText(edge.label, 12)} ─►` : "──►");
		cur = edge.to;
	}
	if (
		boxes.reduce((acc, b, i) => acc + visibleWidth(b[0]!) + (arrows[i] ? visibleWidth(arrows[i]!) : 0), 0) > maxWidth
	)
		return undefined;
	return [0, 1, 2]
		.map((r) =>
			boxes
				.map((b, i) => b[r]! + (arrows[i] ? (r === 1 ? arrows[i]! : " ".repeat(visibleWidth(arrows[i]!))) : ""))
				.join(""),
		)
		.join("\n");
}

function renderVerticalFlow(nodes: Map<string, FlowNode>, edges: FlowEdge[], maxWidth: number): string {
	const boxMax = Math.max(5, Math.min(maxWidth, 64));
	if (edges.length === 0) return [...nodes.values()].flatMap((n) => boxLines(n.label, boxMax, n.shape)).join("\n");
	const out: string[] = [];
	const rendered = new Set<string>();
	let lastTo: string | undefined;
	let lastWidth = 0;
	const pushBox = (node: FlowNode) => {
		const lines = boxLines(node.label, boxMax, node.shape);
		out.push(...lines);
		lastWidth = visibleWidth(lines[lines.length - 1] ?? "");
		rendered.add(node.id);
	};
	for (let i = 0; i < edges.length; i++) {
		const edge = edges[i]!;
		const fromNode = nodes.get(edge.from) ?? { id: edge.from, label: edge.from, shape: "box" as const };
		const toNode = nodes.get(edge.to) ?? { id: edge.to, label: edge.to, shape: "box" as const };
		const padAt = (reserve: number) =>
			" ".repeat(Math.min(Math.max(0, Math.floor(lastWidth / 2)), Math.max(0, maxWidth - reserve)));
		if (i === 0 || !rendered.has(edge.from)) pushBox(fromNode);
		else if (edge.from !== lastTo) out.push(fitText(`${padAt(2)}│ from ${fromNode.label}`, maxWidth));
		const pad = padAt(1);
		out.push(fitText(edge.label ? `${pad}│ ${edge.label}` : `${pad}│`, maxWidth), fitText(`${pad}▼`, maxWidth));
		pushBox(toNode);
		lastTo = edge.to;
	}
	return out.join("\n");
}

function parseFlowchart(lines: string[], headerDir: string, maxWidth: number): string | undefined {
	const nodes = new Map<string, FlowNode>();
	const edges: FlowEdge[] = [];
	for (const line of lines) {
		if (!line || line.startsWith("%%") || SKIP_RE.test(line)) continue;
		let cur = readNode(line, nodes);
		while (cur?.rest.trim()) {
			const edgeMatch = EDGE_RE.exec(cur.rest);
			if (!edgeMatch) break;
			const next = readNode(cur.rest.slice(edgeMatch[0].length), nodes);
			if (!next) break;
			edges.push({ from: cur.id, to: next.id, label: cleanLabel(edgeMatch[1] ?? edgeMatch[2] ?? "") });
			cur = next;
		}
	}
	if (nodes.size === 0) return undefined;
	const dir = headerDir.toUpperCase();
	if ((dir === "LR" || dir === "RL") && edges.length > 0 && isSimpleChain(edges, nodes.size)) {
		const row = renderHorizontalChain(nodes, edges, maxWidth);
		if (row) return row;
	}
	return renderVerticalFlow(nodes, edges, maxWidth);
}

function parseSequence(lines: string[], maxWidth: number): string | undefined {
	const byId = new Map<string, string>();
	const ensure = (id: string, label?: string) => {
		if (label) byId.set(id, cleanLabel(label));
		else if (!byId.has(id)) byId.set(id, cleanLabel(id));
	};
	const messages: Array<{ from: string; to: string; label: string; dashed: boolean }> = [];
	for (const line of lines) {
		if (!line || line.startsWith("%%") || SKIP_RE.test(line)) continue;
		const decl = /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i.exec(line);
		if (decl) {
			ensure(decl[1]!, decl[2]);
			continue;
		}
		const msg = /^([A-Za-z0-9_.-]+)\s*(-->>|->>|-->|->|--x|-x)\+?-?\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
		if (msg) {
			ensure(msg[1]!);
			ensure(msg[3]!);
			messages.push({
				from: msg[1]!,
				to: msg[3]!,
				label: cleanLabel(msg[4] ?? ""),
				dashed: msg[2]!.startsWith("--"),
			});
		}
	}
	const ids = [...byId.keys()];
	if (!ids.length || !messages.length) return undefined;
	const colWidth = Math.max(8, Math.min(Math.floor((maxWidth - 4) / ids.length), 20));
	const totalCols = ids.length * colWidth;
	if (totalCols > maxWidth || ids.length > 6) {
		return messages
			.map((m) => fitText(`${byId.get(m.from)} ${m.dashed ? "╌╌►" : "──►"} ${byId.get(m.to)}: ${m.label}`, maxWidth))
			.join("\n");
	}
	const centers = ids.map((_, i) => i * colWidth + Math.floor(colWidth / 2));
	const makeRail = () => {
		const buf = new Array<string>(totalCols).fill(" ");
		for (const c of centers) buf[c] = "│";
		return buf;
	};
	const header = ids.map((id) => {
		const t = fitText(byId.get(id)!, colWidth - 2);
		const gap = Math.max(0, colWidth - visibleWidth(t));
		return " ".repeat(Math.floor(gap / 2)) + t + " ".repeat(gap - Math.floor(gap / 2));
	});
	const out = [header.join(""), makeRail().join("")];
	for (const m of messages) {
		const fi = ids.indexOf(m.from);
		const ti = ids.indexOf(m.to);
		if (fi === ti) {
			out.push(fitText(`${" ".repeat(centers[fi]!)}↻ ${m.label}`, maxWidth));
			continue;
		}
		const [left, right] = fi < ti ? [centers[fi]!, centers[ti]!] : [centers[ti]!, centers[fi]!];
		if (m.label) {
			const lbl = makeRail();
			let col = left + 1;
			for (const ch of fitText(m.label, Math.max(1, right - left - 1))) {
				const w = Math.max(1, visibleWidth(ch));
				if (col + w >= totalCols) break;
				lbl[col] = ch;
				lbl.fill("", col + 1, col + w);
				col += w;
			}
			out.push(lbl.join(""));
		}
		const lineBuf = makeRail();
		for (let x = left + 1; x < right; x++) lineBuf[x] = m.dashed ? "╌" : "─";
		lineBuf[centers[ti]!] = fi < ti ? "►" : "◄";
		out.push(lineBuf.join(""));
	}
	return out.join("\n");
}

function parseStateDiagram(lines: string[], maxWidth: number): string | undefined {
	const labels = new Map<string, string>([["[*]", "●"]]);
	const transitions: FlowEdge[] = [];
	for (const line of lines) {
		if (!line || line.startsWith("%%") || /^(?:state\s+[^{]+\{|}|note\b|direction\b)/i.test(line)) continue;
		const alias = /^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$/i.exec(line);
		if (alias) {
			labels.set(alias[2]!, cleanLabel(alias[1]!));
			continue;
		}
		const tr = /^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.*))?$/.exec(line);
		if (tr) transitions.push({ from: tr[1]!, to: tr[2]!, label: cleanLabel(tr[3] ?? "") });
	}
	if (!transitions.length) return undefined;
	const nodes = new Map<string, FlowNode>();
	for (const { from, to } of transitions) {
		for (const id of [from, to])
			if (!nodes.has(id)) nodes.set(id, { id, label: labels.get(id) ?? id, shape: id === "[*]" ? "round" : "box" });
	}
	return renderVerticalFlow(nodes, transitions, maxWidth);
}

/**
 * Renders a Mermaid diagram source to Unicode box-drawing lines sized to `maxWidth`.
 * Returns `undefined` when the diagram type is unsupported or cannot be parsed cleanly.
 */
export function renderMermaidBox(source: string, maxWidth = 80): string | undefined {
	const width = Math.max(1, Math.floor(maxWidth));
	const lines = source
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((l) => l.trim());
	const firstIndex = lines.findIndex((l) => l.length > 0 && !l.startsWith("%%"));
	if (firstIndex < 0) return undefined;
	const firstParts = splitStatements([lines[firstIndex]!]);
	const header = firstParts[0] ?? lines[firstIndex]!;
	const restRaw = [...firstParts.slice(1), ...lines.slice(firstIndex + 1)];
	const flowHeader = /^(?:flowchart|graph)(?:\s+(TD|TB|BT|LR|RL))?\b/i.exec(header);
	if (flowHeader) return parseFlowchart(splitStatements(restRaw), flowHeader[1] ?? "TD", width);
	if (/^sequenceDiagram\b/i.test(header)) return parseSequence(lines.slice(firstIndex + 1), width);
	if (/^stateDiagram(?:-v2)?\b/i.test(header)) return parseStateDiagram(splitStatements(restRaw), width);
	return undefined;
}
