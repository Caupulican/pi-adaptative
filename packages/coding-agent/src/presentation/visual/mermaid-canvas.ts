/**
 * Terminal and SVG renderers for Mermaid diagrams and declarative layered architecture graphs.
 * Reuses renderMermaidBox from @caupulican/pi-tui and escapes all untrusted text in SVG output.
 */

import { renderMermaidBox } from "@caupulican/pi-tui";

export interface DiagramNode {
	readonly id: string;
	readonly label: string;
	readonly layer?: string;
	readonly shape?: "box" | "round" | "diamond";
	readonly status?: "live" | "next" | "later" | "warn";
}

export interface DiagramEdge {
	readonly from: string;
	readonly to: string;
	readonly label?: string;
	readonly dashed?: boolean;
}

export interface DiagramLayer {
	readonly id: string;
	readonly title: string;
}

export interface DiagramGraphSpec {
	readonly title?: string;
	readonly direction?: "TD" | "LR";
	readonly layers?: readonly DiagramLayer[];
	readonly nodes: readonly DiagramNode[];
	readonly edges: readonly DiagramEdge[];
}

const SVG_ESCAPES: Readonly<Record<string, string>> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;",
};

/** Escapes untrusted text before placing it inside SVG elements or attributes. */
export function escapeSvgText(value: string): string {
	return String(value).replace(/[&<>"']/g, (ch) => SVG_ESCAPES[ch]!);
}

function safeMermaidId(raw: string, fallbackIndex: number): string {
	const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_");
	return cleaned.length > 0 ? cleaned : `n${fallbackIndex}`;
}

function safeMermaidLabel(raw: string): string {
	return (
		raw
			.replace(/["[\](){}|<>]/g, " ")
			.replace(/\s+/g, " ")
			.trim() || "node"
	);
}

/** Converts a declarative node/edge/layer graph specification into Mermaid flowchart syntax. */
export function diagramGraphToMermaid(spec: DiagramGraphSpec): string {
	const dir = spec.direction === "LR" ? "LR" : "TD";
	const lines = [`flowchart ${dir}`];
	const idMap = new Map<string, string>();
	spec.nodes.forEach((node, index) => {
		idMap.set(node.id, safeMermaidId(node.id, index));
	});
	const formatNode = (node: DiagramNode) => {
		const id = idMap.get(node.id)!;
		const label = safeMermaidLabel(node.label);
		if (node.shape === "round") return `${id}(["${label}"])`;
		if (node.shape === "diamond") return `${id}{"${label}"}`;
		return `${id}["${label}"]`;
	};
	if (spec.layers && spec.layers.length > 0) {
		const placed = new Set<string>();
		for (const layer of spec.layers) {
			const members = spec.nodes.filter((n) => n.layer === layer.id);
			if (members.length === 0) continue;
			lines.push(`  subgraph ${safeMermaidId(layer.id, 0)}["${safeMermaidLabel(layer.title)}"]`);
			for (const member of members) {
				lines.push(`    ${formatNode(member)}`);
				placed.add(member.id);
			}
			lines.push("  end");
		}
		for (const node of spec.nodes) {
			if (!placed.has(node.id)) lines.push(`  ${formatNode(node)}`);
		}
	} else {
		for (const node of spec.nodes) lines.push(`  ${formatNode(node)}`);
	}
	for (const edge of spec.edges) {
		const from = idMap.get(edge.from) ?? safeMermaidId(edge.from, 0);
		const to = idMap.get(edge.to) ?? safeMermaidId(edge.to, 0);
		const arrow = edge.dashed ? "-.->" : "-->";
		const label = edge.label ? `|${safeMermaidLabel(edge.label)}|` : "";
		lines.push(`  ${from} ${arrow}${label} ${to}`);
	}
	return lines.join("\n");
}

/** Renders a Mermaid source or declarative graph to terminal box-drawing lines. */
export function renderDiagramTerminal(input: DiagramGraphSpec | string, maxWidth = 80): string {
	const mermaid = typeof input === "string" ? input : diagramGraphToMermaid(input);
	const rendered = renderMermaidBox(mermaid, maxWidth);
	if (rendered !== undefined) return rendered;
	return mermaid;
}

function statusColors(status?: DiagramNode["status"]): { fill: string; stroke: string; dash: string } {
	switch (status) {
		case "next":
			return { fill: "#1b2430", stroke: "#58a6ff", dash: "6 4" };
		case "later":
			return { fill: "#181d24", stroke: "#8b949e", dash: "3 4" };
		case "warn":
			return { fill: "#2c2214", stroke: "#d29922", dash: "" };
		default:
			return { fill: "#16202a", stroke: "#3fb950", dash: "" };
	}
}

/** Renders a declarative node/edge/layer graph as a self-contained accessible SVG document. */
export function renderDiagramSvg(spec: DiagramGraphSpec, options: { title?: string; width?: number } = {}): string {
	const title = options.title ?? spec.title ?? "Diagram";
	const layerOrder = spec.layers && spec.layers.length > 0 ? spec.layers : [{ id: "__default", title: "" }];
	const grouped: Array<{ id: string; title: string; nodes: DiagramNode[] }> = [];
	const used = new Set<string>();
	for (const layer of layerOrder) {
		const members =
			layer.id === "__default" && (!spec.layers || spec.layers.length === 0)
				? [...spec.nodes]
				: spec.nodes.filter((n) => n.layer === layer.id);
		if (members.length === 0) continue;
		for (const m of members) used.add(m.id);
		grouped.push({ id: layer.id, title: layer.title, nodes: members });
	}
	const unassigned = spec.nodes.filter((n) => !used.has(n.id));
	if (unassigned.length > 0) grouped.push({ id: "__other", title: "Other", nodes: unassigned });

	const nodeW = 190;
	const nodeH = 54;
	const gapX = 36;
	const gapY = 44;
	const padX = 36;
	const padY = 64;
	const maxCols = Math.max(1, ...grouped.map((g) => g.nodes.length));
	const naturalW = padX * 2 + maxCols * nodeW + Math.max(0, maxCols - 1) * gapX;
	const svgW = Math.max(naturalW, options.width ?? 760);
	const svgH = padY + grouped.length * (nodeH + gapY + 26) + 32;

	const coords = new Map<string, { x: number; y: number; w: number; h: number }>();
	const parts: string[] = [];

	parts.push(
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" role="img" aria-label="${escapeSvgText(title)}">`,
		`<title>${escapeSvgText(title)}</title>`,
		`<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#9fb0c0"/></marker></defs>`,
		`<rect x="0" y="0" width="${svgW}" height="${svgH}" rx="10" fill="#0d1117"/>`,
		`<text x="${padX}" y="36" fill="#e6edf3" font-family="ui-sans-serif, system-ui, sans-serif" font-size="18" font-weight="600">${escapeSvgText(title)}</text>`,
	);

	grouped.forEach((group, rowIdx) => {
		const bandY = padY + rowIdx * (nodeH + gapY + 26);
		if (group.title) {
			parts.push(
				`<rect x="${padX - 12}" y="${bandY - 6}" width="${svgW - (padX - 12) * 2}" height="${nodeH + 34}" rx="8" fill="#131922" stroke="#30363d" stroke-width="1"/>`,
				`<text x="${padX}" y="${bandY + 12}" fill="#9fb0c0" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11" font-weight="600">${escapeSvgText(group.title.toUpperCase())}</text>`,
			);
		}
		const rowW = group.nodes.length * nodeW + Math.max(0, group.nodes.length - 1) * gapX;
		const startX = Math.max(padX, Math.round((svgW - rowW) / 2));
		const nodeY = group.title ? bandY + 20 : bandY;
		group.nodes.forEach((node, colIdx) => {
			const x = startX + colIdx * (nodeW + gapX);
			coords.set(node.id, { x, y: nodeY, w: nodeW, h: nodeH });
		});
	});

	for (const edge of spec.edges) {
		const src = coords.get(edge.from);
		const dst = coords.get(edge.to);
		if (!src || !dst) continue;
		const sameRow = Math.abs(src.y - dst.y) < 10;
		let x1 = src.x + src.w / 2;
		let y1 = src.y + src.h;
		let x2 = dst.x + dst.w / 2;
		let y2 = dst.y;
		if (sameRow) {
			x1 = dst.x >= src.x ? src.x + src.w : src.x;
			y1 = src.y + src.h / 2;
			x2 = dst.x >= src.x ? dst.x : dst.x + dst.w;
			y2 = dst.y + dst.h / 2;
		} else if (dst.y < src.y) {
			y1 = src.y;
			y2 = dst.y + dst.h;
		}
		const dashAttr = edge.dashed ? ' stroke-dasharray="5 4"' : "";
		parts.push(
			`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#9fb0c0" stroke-width="1.5"${dashAttr} marker-end="url(#arrow)"/>`,
		);
		if (edge.label) {
			const lx = Math.round((x1 + x2) / 2);
			const ly = Math.round((y1 + y2) / 2) - 4;
			parts.push(
				`<text x="${lx}" y="${ly}" text-anchor="middle" fill="#c9d1d9" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11">${escapeSvgText(edge.label)}</text>`,
			);
		}
	}

	for (const node of spec.nodes) {
		const box = coords.get(node.id);
		if (!box) continue;
		const style = statusColors(node.status);
		const dashAttr = style.dash ? ` stroke-dasharray="${style.dash}"` : "";
		if (node.shape === "diamond") {
			const cx = box.x + box.w / 2;
			const cy = box.y + box.h / 2;
			parts.push(
				`<polygon points="${cx},${box.y} ${box.x + box.w},${cy} ${cx},${box.y + box.h} ${box.x},${cy}" fill="${style.fill}" stroke="${style.stroke}" stroke-width="1.6"${dashAttr}/>`,
			);
		} else {
			const rx = node.shape === "round" ? Math.round(box.h / 2) : 8;
			parts.push(
				`<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" rx="${rx}" fill="${style.fill}" stroke="${style.stroke}" stroke-width="1.6"${dashAttr}/>`,
			);
		}
		const clipped = node.label.length > 26 ? `${node.label.slice(0, 25)}…` : node.label;
		parts.push(
			`<text x="${box.x + box.w / 2}" y="${box.y + box.h / 2 + 4}" text-anchor="middle" fill="#e6edf3" font-family="ui-sans-serif, system-ui, sans-serif" font-size="13">${escapeSvgText(clipped)}</text>`,
		);
	}

	parts.push("</svg>");
	return parts.join("\n");
}
