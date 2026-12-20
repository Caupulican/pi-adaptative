/** Chart bounds, preview validation and cancellation of visualization artifacts. */
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@caupulican/pi-tui";
import { expect, it, vi } from "vitest";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";
import { createVisualizeToolDefinition } from "../src/core/tools/visualize.ts";
import { renderComparisonTable, renderHeatmap, renderLineChart } from "../src/presentation/visual/tui-charts.ts";

const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (load) => ({ ...(await load<typeof import("node:child_process")>()), execFile }));

it("bounds the plot grid independently of the requested width, height and axis labels", () => {
	const lines = renderLineChart([1, 2], {
		width: 100_000,
		height: 120,
		unit: "x".repeat(1024),
		labels: ["first label", "last label"],
	}).split("\n");
	expect(lines).toHaveLength(22);
	expect(Math.max(...lines.map(visibleWidth))).toBe(512);
	expect(renderLineChart([1], { width: NaN, height: NaN })).toEqual(renderLineChart([1]));
});

it("reports omitted columns when the terminal cannot fit the full table or matrix", () => {
	const columns = Array.from({ length: 16 }, (_, i) => String(i));
	const matrix = [columns.map(Number)];
	for (const text of [
		renderComparisonTable(columns, matrix, { width: 32 }),
		renderHeatmap(["row"], columns, matrix, { width: 32 }),
	]) {
		expect(text).toContain("more columns");
		expect(text.split("\n").every((line) => visibleWidth(line) <= 32)).toBe(true);
	}
});

it("rejects mismatched data before publishing an interactive chart", async () => {
	const explainersDir = await mkdtemp(join(tmpdir(), "pi-chart-"));
	try {
		const tool = wrapToolDefinition(createVisualizeToolDefinition({ explainersDir }));
		await expect(
			tool.execute("chart", {
				kind: "interactive_html",
				title: "Example",
				chartType: "heatmap",
				data: { rows: ["one"], cols: ["a", "b"], matrix: [[1]] },
			}),
		).rejects.toThrow("matrix dimensions");
		await expect(
			tool.execute("mixed", {
				kind: "interactive_html",
				title: "Contradiction",
				chartType: "table",
				graph: { nodes: [{ id: "a", label: "Graph" }], edges: [] },
				data: { headers: ["Column"], rows: [["Table"]] },
			}),
		).rejects.toThrow("requires chartType `architecture`");
		expect(await readdir(explainersDir)).toEqual([]);
	} finally {
		await rm(explainersDir, { recursive: true, force: true });
	}
});

it.each(["abort", "failure"])("handles a flow film %s without confusing cancellation and fallback", async (mode) => {
	const explainersDir = await mkdtemp(join(tmpdir(), "pi-visualize-"));
	const caller = new AbortController();
	const reason = new Error("cancelled by caller");
	execFile.mockImplementationOnce((_file, _args, _options, done) => {
		if (mode === "abort") caller.abort(reason);
		done(new Error("renderer stopped"));
	});
	try {
		const tool = wrapToolDefinition(createVisualizeToolDefinition({ explainersDir }));
		const response = tool.execute(
			"film",
			{
				kind: "flow_film",
				title: "Example",
				flowSpec: {},
				graph: { nodes: [{ id: "a", label: "Start" }], edges: [] },
			},
			caller.signal,
		);
		if (mode === "abort") {
			await expect(response).rejects.toBe(reason);
			expect(await readdir(join(explainersDir, "example"))).not.toContain("diagram.svg");
		} else {
			await expect(response).resolves.toMatchObject({
				details: { artifacts: [{ kind: "svg" }], warnings: [expect.stringContaining("renderer stopped")] },
			});
		}
	} finally {
		await rm(explainersDir, { recursive: true, force: true });
	}
});
