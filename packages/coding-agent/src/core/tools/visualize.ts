/**
 * Native Layer 5 visualize tool for terminal charts, Mermaid/SVG diagrams, flow films, and offline interactive HTML.
 * Writes discardable artifacts under PI_EXPLAINERS_DIR/<slug>/ with strict slug sanitization and OSC 8 links.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { getCapabilities, hyperlink } from "@caupulican/pi-tui";
import { type Static, Type } from "typebox";
import {
	type CoworkReviewConfig,
	type HtmlChartKind,
	isLoopbackReviewEndpoint,
	renderInteractiveHtml,
} from "../../presentation/visual/html-templates.ts";
import {
	type DiagramGraphSpec,
	renderDiagramSvg,
	renderDiagramTerminal,
} from "../../presentation/visual/mermaid-canvas.ts";
import {
	type BarChartDatum,
	type GroupedBarSeries,
	renderBarChart,
	renderComparisonTable,
	renderGroupedBarChart,
	renderHeatmap,
	renderLineChart,
	renderSparkline,
} from "../../presentation/visual/tui-charts.ts";
import type { ToolDefinition } from "../extensions/types.ts";

const execFileAsync = promisify(execFile);

const visualizeSchema = Type.Object({
	kind: Type.Union([
		Type.Literal("tui_chart"),
		Type.Literal("diagram"),
		Type.Literal("flow_film"),
		Type.Literal("interactive_html"),
	]),
	title: Type.String({ description: "Short title for the chart, diagram, or explainer." }),
	slug: Type.Optional(Type.String({ description: "Optional artifact directory slug (sanitized to [a-z0-9_-])." })),
	subtitle: Type.Optional(Type.String({ description: "Optional subtitle or reading guide." })),
	chartType: Type.Optional(
		Type.Union([
			Type.Literal("bar"),
			Type.Literal("grouped_bar"),
			Type.Literal("sparkline"),
			Type.Literal("line"),
			Type.Literal("area"),
			Type.Literal("scatter"),
			Type.Literal("heatmap"),
			Type.Literal("table"),
			Type.Literal("sankey"),
			Type.Literal("treemap"),
			Type.Literal("architecture"),
		]),
	),
	unit: Type.Optional(Type.String({ description: "Optional numeric unit (e.g. ms, %, KB)." })),
	width: Type.Optional(Type.Number({ description: "Target terminal width in columns (default 80)." })),
	mermaid: Type.Optional(Type.String({ description: "Mermaid diagram source for diagram or flow_film." })),
	graph: Type.Optional(
		Type.Object({
			direction: Type.Optional(Type.Union([Type.Literal("TD"), Type.Literal("LR")])),
			layers: Type.Optional(Type.Array(Type.Object({ id: Type.String(), title: Type.String() }))),
			nodes: Type.Array(
				Type.Object({
					id: Type.String(),
					label: Type.String(),
					layer: Type.Optional(Type.String()),
					shape: Type.Optional(Type.Union([Type.Literal("box"), Type.Literal("round"), Type.Literal("diamond")])),
					status: Type.Optional(
						Type.Union([Type.Literal("live"), Type.Literal("next"), Type.Literal("later"), Type.Literal("warn")]),
					),
				}),
			),
			edges: Type.Array(
				Type.Object({
					from: Type.String(),
					to: Type.String(),
					label: Type.Optional(Type.String()),
					dashed: Type.Optional(Type.Boolean()),
				}),
			),
		}),
	),
	flowSpec: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
	data: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
	coworkReview: Type.Optional(
		Type.Object({
			endpoint: Type.String({ description: "Loopback HTTP endpoint for accept/block/comment review actions." }),
			token: Type.Optional(Type.String()),
			artifactId: Type.Optional(Type.String()),
		}),
	),
});

export type VisualizeInput = Static<typeof visualizeSchema>;

export interface VisualizeArtifact {
	readonly kind: "html" | "svg" | "json" | "mermaid";
	readonly path: string;
	readonly url: string;
}

export interface VisualizeToolDetails {
	readonly kind: VisualizeInput["kind"];
	readonly slug: string;
	readonly title: string;
	readonly artifacts: readonly VisualizeArtifact[];
	readonly preview: string;
	readonly warnings: readonly string[];
	readonly engine?: "explain-flow" | "builtin";
}

export interface VisualizeToolOptions {
	/** Override base output directory (defaults to PI_EXPLAINERS_DIR or ${TMPDIR:-/tmp}/pi-explainers). */
	readonly explainersDir?: string;
	/** Override bundled skills directory used to locate explain-flow/scripts/flow-film.mjs. */
	readonly bundledSkillsDir?: string;
	/** Default terminal rendering width in columns. */
	readonly defaultWidth?: number;
}

/** Sanitizes an untrusted slug into a single safe directory segment with no traversal characters. */
export function sanitizeVisualSlug(raw?: string): string {
	const base = (raw ?? "visual")
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^[-_]+|[-_]+$/g, "")
		.slice(0, 64);
	return base || "visual";
}

function resolveExplainersRoot(override?: string): string {
	const envDir = process.env.PI_EXPLAINERS_DIR?.trim();
	return resolve(
		override ?? (envDir && envDir.length > 0 ? envDir : join(process.env.TMPDIR || tmpdir(), "pi-explainers")),
	);
}

async function ensureArtifactDir(baseDir: string, slug: string): Promise<string> {
	const rootResolved = resolve(baseDir);
	const target = resolve(rootResolved, slug);
	if (!target.startsWith(rootResolved + sep)) {
		throw new Error(`Refusing artifact path outside explainers directory: ${slug}`);
	}
	await mkdir(target, { recursive: true });
	return target;
}

function findFlowFilmScript(bundledSkillsDir?: string): string | undefined {
	const here = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		...(bundledSkillsDir ? [join(bundledSkillsDir, "explain-flow", "scripts", "flow-film.mjs")] : []),
		resolve(here, "../../bundled-resources/skills/explain-flow/scripts/flow-film.mjs"),
		join(dirname(process.execPath), "bundled-resources", "skills", "explain-flow", "scripts", "flow-film.mjs"),
	];
	return candidates.find((candidate) => existsSync(candidate));
}

function formatArtifactLink(artifact: VisualizeArtifact): string {
	if (getCapabilities().hyperlinks) return hyperlink(artifact.path, artifact.url);
	return `${artifact.path} (${artifact.url})`;
}

function asArray<T>(value: unknown): readonly T[] {
	return Array.isArray(value) ? (value as readonly T[]) : [];
}

function renderChartPreview(input: VisualizeInput, width: number): string {
	const data = input.data ?? {};
	const common = { title: input.title, width, unit: input.unit };
	switch (input.chartType ?? "bar") {
		case "grouped_bar":
			return renderGroupedBarChart(asArray<string>(data.labels), asArray<GroupedBarSeries>(data.series), common);
		case "sparkline":
			return renderSparkline(asArray<number>(data.values), { label: input.title, width, showRange: true });
		case "line":
		case "area":
			return renderLineChart(asArray<number>(data.values), { ...common, labels: asArray<string>(data.labels) });
		case "heatmap":
			return renderHeatmap(
				asArray<string>(data.rows),
				asArray<string>(data.cols),
				asArray<readonly number[]>(data.matrix),
				{ ...common, showValues: true },
			);
		case "table":
			return renderComparisonTable(
				asArray<string>(data.headers),
				asArray<readonly (string | number)[]>(data.rows),
				common,
			);
		case "scatter": {
			const pts = asArray<{ x: number; y: number; label?: string }>(data.points);
			const rows = pts.map((p) => [p.label ?? "pt", p.x, p.y]);
			return renderComparisonTable(["Point", "X", "Y"], rows, common);
		}
		case "sankey": {
			const links = asArray<{ from: string; to: string; value: number }>(data.links);
			return renderComparisonTable(
				["From", "To", "Value"],
				links.map((l) => [l.from, l.to, l.value]),
				common,
			);
		}
		case "treemap":
		case "bar":
			return renderBarChart(asArray<BarChartDatum>(data.items), common);
		case "architecture": {
			const spec: DiagramGraphSpec = {
				title: input.title,
				layers: asArray<{ id: string; title: string }>(data.layers),
				nodes: asArray<{ id: string; label: string; layer?: string }>(data.nodes),
				edges: asArray<{ from: string; to: string; label?: string }>(data.edges),
			};
			return renderDiagramTerminal(spec, width);
		}
	}
}

function toHtmlChartKind(chartType?: VisualizeInput["chartType"]): HtmlChartKind {
	switch (chartType) {
		case "line":
		case "area":
		case "scatter":
		case "heatmap":
		case "sankey":
		case "treemap":
		case "architecture":
		case "bar":
			return chartType;
		case "grouped_bar":
			return "bar";
		default:
			return "bar";
	}
}

async function runFlowFilm(
	scriptPath: string,
	outDir: string,
	input: VisualizeInput,
	signal?: AbortSignal,
): Promise<{ htmlPath?: string; specPath?: string; warnings: string[] }> {
	const warnings: string[] = [];
	const specPath = join(outDir, "spec.json");
	const htmlPath = join(outDir, "index.html");
	if (input.flowSpec) {
		await writeFile(specPath, `${JSON.stringify(input.flowSpec, null, 2)}\n`, "utf8");
	} else if (input.mermaid) {
		const mmdPath = join(outDir, "diagram.mmd");
		await writeFile(mmdPath, `${input.mermaid}\n`, "utf8");
		const { stdout } = await execFileAsync(
			"node",
			[scriptPath, "import", mmdPath, "--out", specPath, "--title", input.title],
			{ timeout: 15_000, signal },
		);
		if (stdout.trim()) warnings.push(...stdout.trim().split("\n").slice(1, 5));
	} else {
		warnings.push("flow_film requires flowSpec or mermaid source; falling back to static preview.");
		return { warnings };
	}
	await execFileAsync("node", [scriptPath, "html", specPath, "--out", htmlPath], { timeout: 15_000, signal });
	return { htmlPath, specPath, warnings };
}

/** Creates the native Layer 5 `visualize` tool definition for charts, diagrams, flow films, and HTML views. */
export function createVisualizeToolDefinition(
	options: VisualizeToolOptions = {},
): ToolDefinition<typeof visualizeSchema, VisualizeToolDetails> {
	return {
		name: "visualize",
		label: "Visualize",
		description:
			"Render terminal charts, Mermaid/SVG diagrams, explain-flow animations, or offline interactive HTML visualizations. Writes artifacts under PI_EXPLAINERS_DIR/<slug>/ and returns an inline TUI preview with clickable file links.",
		promptSnippet: "Render TUI charts, Mermaid/SVG diagrams, flow films, or offline HTML visuals",
		parameters: visualizeSchema,
		async execute(_toolCallId, input, signal) {
			signal?.throwIfAborted();
			const width = Math.max(32, Math.floor(input.width ?? options.defaultWidth ?? 80));
			const slug = sanitizeVisualSlug(input.slug ?? input.title);
			const warnings: string[] = [];
			const artifacts: VisualizeArtifact[] = [];
			let preview = "";
			let engine: VisualizeToolDetails["engine"] = "builtin";

			const registerArtifact = (kind: VisualizeArtifact["kind"], filePath: string) => {
				artifacts.push({ kind, path: filePath, url: pathToFileURL(filePath).href });
			};

			if (input.kind === "tui_chart") {
				preview = renderChartPreview(input, width);
			} else if (input.kind === "diagram") {
				const outDir = await ensureArtifactDir(resolveExplainersRoot(options.explainersDir), slug);
				if (input.graph) {
					preview = renderDiagramTerminal(input.graph, width);
					const svgPath = join(outDir, "diagram.svg");
					await writeFile(svgPath, renderDiagramSvg(input.graph, { title: input.title }), "utf8");
					registerArtifact("svg", svgPath);
				} else if (input.mermaid) {
					preview = renderDiagramTerminal(input.mermaid, width);
					const mmdPath = join(outDir, "diagram.mmd");
					await writeFile(mmdPath, `${input.mermaid}\n`, "utf8");
					registerArtifact("mermaid", mmdPath);
				} else {
					throw new Error("diagram visualization requires either `mermaid` or `graph`.");
				}
			} else if (input.kind === "flow_film") {
				const outDir = await ensureArtifactDir(resolveExplainersRoot(options.explainersDir), slug);
				const scriptPath = findFlowFilmScript(options.bundledSkillsDir);
				if (input.mermaid) preview = renderDiagramTerminal(input.mermaid, width);
				else if (input.graph) preview = renderDiagramTerminal(input.graph, width);
				else preview = `${input.title} (flow film spec)`;

				if (!scriptPath) {
					warnings.push("Bundled explain-flow engine not found; emitted static preview only.");
				} else {
					try {
						const film = await runFlowFilm(scriptPath, outDir, input, signal);
						warnings.push(...film.warnings);
						if (film.specPath) registerArtifact("json", film.specPath);
						if (film.htmlPath) {
							registerArtifact("html", film.htmlPath);
							engine = "explain-flow";
						}
					} catch (error) {
						warnings.push(`explain-flow failed: ${error instanceof Error ? error.message : String(error)}`);
					}
				}
				if (artifacts.length === 0 && input.graph) {
					const svgPath = join(outDir, "diagram.svg");
					await writeFile(svgPath, renderDiagramSvg(input.graph, { title: input.title }), "utf8");
					registerArtifact("svg", svgPath);
				}
			} else {
				const outDir = await ensureArtifactDir(resolveExplainersRoot(options.explainersDir), slug);
				let coworkReview: CoworkReviewConfig | undefined;
				if (input.coworkReview) {
					if (isLoopbackReviewEndpoint(input.coworkReview.endpoint)) {
						coworkReview = input.coworkReview;
					} else {
						warnings.push(
							"Ignored non-loopback coworkReview endpoint; only localhost/127.0.0.1/::1 URLs are allowed.",
						);
					}
				}
				const htmlKind = input.graph && !input.chartType ? "architecture" : toHtmlChartKind(input.chartType);
				const htmlData =
					htmlKind === "architecture" && input.graph
						? { layers: input.graph.layers ?? [], nodes: input.graph.nodes, edges: input.graph.edges }
						: (input.data ?? {});
				const html = renderInteractiveHtml({
					kind: htmlKind,
					title: input.title,
					subtitle: input.subtitle,
					unit: input.unit,
					data: htmlData,
					coworkReview,
				});
				const htmlPath = join(outDir, "index.html");
				await writeFile(htmlPath, html, "utf8");
				registerArtifact("html", htmlPath);
				preview = input.graph ? renderDiagramTerminal(input.graph, width) : renderChartPreview(input, width);
			}

			const lines = [preview];
			if (artifacts.length > 0) {
				lines.push("", "Artifacts:");
				for (const artifact of artifacts) {
					lines.push(`- [${artifact.kind}] ${formatArtifactLink(artifact)}`);
				}
			}
			if (warnings.length > 0) {
				lines.push("", "Warnings:");
				for (const warning of warnings) lines.push(`- ${warning}`);
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { kind: input.kind, slug, title: input.title, artifacts, preview, warnings, engine },
			};
		},
	};
}
