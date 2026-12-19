/**
 * Pure Unicode box-drawing renderer for common Mermaid diagram subsets in terminals.
 * Supports flowchart/graph, sequenceDiagram, and stateDiagram; returns undefined on unsupported input.
 */

import { truncateToWidth, visibleWidth } from "./utils.ts";

interface FlowNode {
	id: string;
	label: string;
	shape: "box" | "diamond" | "round";
}
interface FlowEdge {
	from: string;
	to: string;
	label: string;
}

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

const cleanLabel = (raw: string): string =>
	raw
		.replace(/^["'`]|["'`]$/g, "")
		.replace(/<br\s*\/?>/gi, " ")
		.replace(/\\n/g, " ")
		.replace(/\s+/g, " ")
		.trim();
const fitText = (text: string, maxLen: number): string =>
	maxLen <= 0 ? "" : visibleWidth(text) <= maxLen ? text : truncateToWidth(text, maxLen, "…");

function boxLines(label: string, maxBoxWidth: number, shape: FlowNode["shape"] = "box"): string[] {
	const text = fitText(label, Math.max(1, maxBoxWidth - 4));
	const bar = "─".repeat(visibleWidth(text) + 2);
	if (shape === "round") return [`╭${bar}╮`, `│ ${text} │`, `╰${bar}╯`];
	if (shape === "diamond") return [`┌${bar}┐`, `‹ ${text} ›`, `└${bar}┘`];
	return [`┌${bar}┐`, `│ ${text} │`, `└${bar}┘`];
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
		const end = after.indexOf(close, open.length);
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
	const out = new Set<string>(),
		inc = new Set<string>();
	for (const edge of edges) {
		if (out.has(edge.from) || inc.has(edge.to) || edge.from === edge.to) return false;
		out.add(edge.from);
		inc.add(edge.to);
	}
	return true;
}

function renderHorizontalChain(nodes: Map<string, FlowNode>, edges: FlowEdge[], maxWidth: number): string | undefined {
	const incoming = new Set(edges.map((e) => e.to));
	const start = [...nodes.keys()].find((id) => !incoming.has(id));
	if (!start) return undefined;
	const nextByFrom = new Map(edges.map((e) => [e.from, e]));
	const boxes: string[][] = [];
	const arrows: string[] = [];
	for (let cur: string | undefined = start; cur; ) {
		const node = nodes.get(cur)!;
		boxes.push(boxLines(node.label, Math.max(10, Math.floor(maxWidth / Math.max(1, nodes.size)) - 4), node.shape));
		const edge = nextByFrom.get(cur);
		if (!edge) break;
		arrows.push(edge.label ? `─ ${fitText(edge.label, 12)} ─►` : "──►");
		cur = edge.to;
	}
	const total = boxes.reduce(
		(acc, b, i) => acc + visibleWidth(b[0]!) + (i < arrows.length ? visibleWidth(arrows[i]!) : 0),
		0,
	);
	if (total > maxWidth) return undefined;
	return [0, 1, 2]
		.map((row) =>
			boxes
				.map(
					(b, i) =>
						b[row]! + (i < arrows.length ? (row === 1 ? arrows[i]! : " ".repeat(visibleWidth(arrows[i]!))) : ""),
				)
				.join(""),
		)
		.join("\n");
}

function renderVerticalFlow(nodes: Map<string, FlowNode>, edges: FlowEdge[], maxWidth: number): string {
	const out: string[] = [];
	const boxMax = Math.max(12, Math.min(maxWidth, 64));
	if (edges.length === 0) return [...nodes.values()].flatMap((n) => boxLines(n.label, boxMax, n.shape)).join("\n");
	const rendered = new Set<string>();
	for (let i = 0; i < edges.length; i++) {
		const edge = edges[i]!;
		const fromNode = nodes.get(edge.from) ?? { id: edge.from, label: edge.from, shape: "box" as const };
		const toNode = nodes.get(edge.to) ?? { id: edge.to, label: edge.to, shape: "box" as const };
		if (i === 0 || !rendered.has(edge.from)) {
			out.push(...boxLines(fromNode.label, boxMax, fromNode.shape));
			rendered.add(edge.from);
			const pad = " ".repeat(Math.max(1, Math.floor(visibleWidth(out[out.length - 1]!) / 2)));
			out.push(edge.label ? `${pad}│ ${fitText(edge.label, Math.max(4, maxWidth - pad.length - 2))}` : `${pad}│`);
			out.push(`${pad}▼`, ...boxLines(toNode.label, boxMax, toNode.shape));
		} else {
			out.push(
				fitText(`  ${fromNode.label} ${edge.label ? `── ${edge.label} ──►` : "──►"} ${toNode.label}`, maxWidth),
			);
		}
		rendered.add(edge.to);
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
	const reverse = dir === "RL" || dir === "BT";
	const ordered = reverse ? [...edges].reverse().map((e) => ({ from: e.to, to: e.from, label: e.label })) : edges;
	if ((dir === "LR" || dir === "RL") && ordered.length > 0 && isSimpleChain(ordered, nodes.size)) {
		const row = renderHorizontalChain(nodes, ordered, maxWidth);
		if (row) return row;
	}
	return renderVerticalFlow(nodes, ordered, maxWidth);
}

function parseSequence(lines: string[], maxWidth: number): string | undefined {
	const participants: Array<{ id: string; label: string }> = [];
	const byId = new Map<string, string>();
	const ensure = (id: string, label?: string) => {
		const clean = label ? cleanLabel(label) : (byId.get(id) ?? cleanLabel(id));
		if (!byId.has(id)) participants.push({ id, label: clean });
		else if (label) participants.find((p) => p.id === id)!.label = clean;
		byId.set(id, clean);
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
	if (participants.length === 0 || messages.length === 0) return undefined;
	const colWidth = Math.max(8, Math.min(Math.floor((maxWidth - 4) / participants.length), 20));
	const totalCols = participants.length * colWidth;
	if (totalCols > maxWidth || participants.length > 6) {
		return messages
			.map((m) => fitText(`${byId.get(m.from)} ${m.dashed ? "╌╌►" : "──►"} ${byId.get(m.to)}: ${m.label}`, maxWidth))
			.join("\n");
	}
	const centers = participants.map((_, i) => i * colWidth + Math.floor(colWidth / 2));
	const makeRail = () => {
		const buf = new Array<string>(totalCols).fill(" ");
		for (const c of centers) buf[c] = "│";
		return buf;
	};
	const header = participants.map((p) => {
		const t = fitText(p.label, colWidth - 2);
		const gap = Math.max(0, colWidth - visibleWidth(t));
		return " ".repeat(Math.floor(gap / 2)) + t + " ".repeat(gap - Math.floor(gap / 2));
	});
	const out = [header.join(""), makeRail().join("")];
	for (const m of messages) {
		const fi = participants.findIndex((p) => p.id === m.from);
		const ti = participants.findIndex((p) => p.id === m.to);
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
				for (let pad = 1; pad < w; pad++) lbl[col + pad] = "";
				col += w;
			}
			out.push(lbl.join(""));
		}
		const lineBuf = makeRail();
		const fill = m.dashed ? "╌" : "─";
		for (let x = left + 1; x < right; x++) lineBuf[x] = fill;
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
	if (transitions.length === 0) return undefined;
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
	const width = Math.max(20, Math.floor(maxWidth));
	const lines = source
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => line.trim());
	const firstIndex = lines.findIndex((line) => line.length > 0 && !line.startsWith("%%"));
	if (firstIndex < 0) return undefined;
	const header = lines[firstIndex]!;
	const body = lines.slice(firstIndex + 1);
	const flowHeader = /^(?:flowchart|graph)(?:\s+(TD|TB|BT|LR|RL))?\b/i.exec(header);
	if (flowHeader) return parseFlowchart(body, flowHeader[1] ?? "TD", width);
	if (/^sequenceDiagram\b/i.test(header)) return parseSequence(body, width);
	if (/^stateDiagram(?:-v2)?\b/i.test(header)) return parseStateDiagram(body, width);
	return undefined;
}
