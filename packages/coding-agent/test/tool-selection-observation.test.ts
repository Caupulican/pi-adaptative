import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ToolPerformanceStore } from "../src/core/tool-selection/tool-performance-store.ts";
import {
	estimateContentTokens,
	ToolSelectionController,
} from "../src/core/tool-selection/tool-selection-controller.ts";

it("skips argument serialization, tool queries and stats reads when observations are disabled", () => {
	const getActiveTools = vi.fn(() => []);
	const getStatsForModel = vi.fn(() => []);
	const args = { toJSON: vi.fn(() => ({ path: "a.txt" })) };
	const controller = new ToolSelectionController({
		store: { getStatsForModel } as unknown as ToolPerformanceStore,
		getActiveTools,
		getModelRef: () => "fixture",
		env: { PI_TOOL_SELECTION_OBSERVE: "0" },
	});

	expect(controller.begin("call", "read", args, { modelRef: "fixture" })).toBeUndefined();
	expect(controller.getPromptHints()).toEqual([]);
	controller.complete("call", false);
	expect(getActiveTools).not.toHaveBeenCalled();
	expect(getStatsForModel).not.toHaveBeenCalled();
	expect(args.toJSON).not.toHaveBeenCalled();
});

it("counts UTF-16 text and the same separators for non-text blocks", () => {
	expect(estimateContentTokens([])).toBeUndefined();
	expect(estimateContentTokens([{ type: "image" }])).toBeUndefined();
	expect(estimateContentTokens([{ type: "text", text: "😀😀" }, { type: "image" }])).toBe(2);
});

it("freezes prompt evidence until the model changes while keeping tool access and hint controls live", () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-tool-hints-"));
	const store = new ToolPerformanceStore(join(home.path, "tool-performance.json"), {
		fingerprint: () => ({ id: "fixture", cpu: "cpu", cores: 8, totalMemGb: 32 }),
		readOnly: false,
		writeBehind: {},
	});
	const env = { PI_TOOL_SELECTION_HINTS: "1" };
	let modelRef = "a/chat";
	let allowed = true;
	const controller = new ToolSelectionController({
		store,
		env,
		getModelRef: () => modelRef,
		getActiveTools: () => [{ name: "read" }],
		isCandidateAllowed: () => allowed,
	});
	const reads = vi.spyOn(store, "getStatsForModel");
	try {
		expect(controller.getPromptHints()).toEqual([]);
		for (let i = 0; i < 3; i++) {
			controller.begin("call", "read", {}, { modelRef });
			controller.complete("call", true);
		}
		const learned = controller.getActiveHints();
		expect(learned).toMatchObject([{ modelRef, tool: "read" }]);
		reads.mockClear();
		expect(controller.getPromptHints()).toEqual([]);
		modelRef = "b/chat";
		expect(controller.getPromptHints()).toEqual([]);
		modelRef = "a/chat";
		expect(controller.getPromptHints()).toEqual(learned);
		allowed = false;
		expect(controller.getPromptHints()).toEqual([]);
		allowed = true;
		env.PI_TOOL_SELECTION_HINTS = "0";
		expect(controller.getPromptHints()).toEqual([]);
		env.PI_TOOL_SELECTION_HINTS = "1";
		expect(controller.getPromptHints()).toEqual(learned);
		modelRef = "b/chat";
		expect(controller.getPromptHints()).toEqual([]);
		expect(reads.mock.calls).toEqual([["b/chat"], ["a/chat"], ["b/chat"]]);
	} finally {
		reads.mockRestore();
		store.close();
	}
});

it("prunes folded legacy host entries on write and shares cached state across instances", () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-tool-hints-legacy-"));
	const file = join(home.path, "tool-performance.json");
	const open = (id: string) =>
		new ToolPerformanceStore(file, {
			fingerprint: () => ({ id, cpu: "cpu", cores: 8, totalMemGb: 32 }),
			readOnly: false,
			writeBehind: {},
		});
	const legacy = open("cpu-8c-32g");
	const legacyController = new ToolSelectionController({
		store: legacy,
		getModelRef: () => "m",
		getActiveTools: () => [{ name: "read" }],
		env: {},
	});
	try {
		legacyController.begin("call", "read", {}, { modelRef: "m" });
		legacyController.complete("call", true);
	} finally {
		legacy.close();
	}
	const saved = JSON.parse(readFileSync(file, "utf8")).hosts["cpu-8c-32g"];
	writeFileSync(file, JSON.stringify({ version: 1, hosts: { "cpu-8c-32g": saved } }));
	const current = open("current");
	const reader = open("current");
	try {
		expect(current.getStatsForModel("m", "read")).toMatchObject([{ tool: "read", sampleCount: 1 }]);
		expect(reader.getStatsForModel("m", "read")).toMatchObject([{ tool: "read", sampleCount: 1 }]);
		current.recordValidation({ modelRef: "m", intentClass: "read", tool: "read" }, "repaired");
	} finally {
		current.close();
		reader.close();
	}
	const hosts = JSON.parse(readFileSync(file, "utf8")).hosts;
	expect(Object.keys(hosts)).toEqual(["current"]);
});
