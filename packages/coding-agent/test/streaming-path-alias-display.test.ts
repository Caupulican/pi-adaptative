import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { renderPathAliasLegend } from "../src/core/comms/host-injection-records.ts";
import { expandMessageTextForDisplay, StreamingPathAliasDisplay } from "../src/core/context/path-alias-display.ts";
import { PathAliasRuntime } from "../src/core/context/path-alias-session.ts";
import { expandParams, type PathAliasTable } from "../src/core/context/path-alias-table.ts";
import { createCustomMessage } from "../src/kernel/messages.ts";
import type { AgentMessage } from "../src/kernel/types.ts";

it("matches full display expansion across token seams, source replacement and legend changes", () => {
	const display = new StreamingPathAliasDisplay();
	const legend: PathAliasTable = {
		cwd: "/project",
		entries: [
			{ id: "p/file", path: "src/deep/file.ts" },
			{ id: "p/file/name", path: "src/deep/other.ts" },
		],
	};
	const check = (content: string, table = legend) => {
		const message: AgentMessage = { role: "user", content, timestamp: 1 };
		expect(display.expand(table, message)).toEqual(expandMessageTextForDisplay(table, message));
	};
	for (const text of [
		"file: p/",
		"file: p/file",
		"file: p/file/",
		"file: p/file/name",
		"file: p/file/name and !p/file",
		"p/file.",
	]) {
		check(text);
	}
	check("p/file.", { ...legend, entries: [{ id: "p/file", path: "src/new.ts" }] });
});

it("stops rewriting new messages and suppresses repeated path_alias_legend churn after pause under ICM turn slicing", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-alias-pause-churn-"));
	let runtime: PathAliasRuntime | undefined;
	try {
		runtime = new PathAliasRuntime(
			() => "/project",
			() => join(dir, "aliases.sqlite"),
			() => 1,
			{ requireExistingTargets: false },
		);
		const makePaths = (offset: number, count: number) =>
			Array.from(
				{ length: count },
				(_, idx) =>
					`packages/coding-agent/src/core/feature/deep/submodule-${offset + idx}/implementation-file-${offset + idx}.ts`,
			);
		const batchA = makePaths(0, 35);
		const batchB = makePaths(35, 35);
		const msgA: AgentMessage = { role: "user", content: batchA.join("\n"), timestamp: 1 };
		const syncA = runtime.sync([msgA], false);
		const legendA = syncA.legendFor!([], [])!;
		expect(legendA.paused).toBe(false);
		syncA.commitTable?.();
		const legendMsgA = createCustomMessage(
			"path_alias_legend",
			renderPathAliasLegend(legendA),
			false,
			{ record: legendA },
			"1970-01-01T00:00:01.000Z",
		);
		runtime.sync([msgA, legendMsgA], false).commitTable?.();

		// Second batch pushes emittedLegendChars > LEGEND_BUDGET_FLOOR_CHARS (4096) and > savedChars.
		const msgB: AgentMessage = { role: "user", content: batchB.join("\n"), timestamp: 2 };
		const syncB = runtime.sync([msgB], false);
		const legendB = syncB.legendFor!([], [])!;
		expect(legendB.paused).toBe(false);
		syncB.commitTable?.();
		const legendMsgB = createCustomMessage(
			"path_alias_legend",
			renderPathAliasLegend(legendB),
			false,
			{ record: legendB },
			"1970-01-01T00:00:02.000Z",
		);
		runtime.sync([msgB, legendMsgB], false).commitTable?.();

		// Sliced turn 1 (ICM drops earlier legend records, flips paused = true): new message must NOT rewrite with aliases.
		const samplePath = batchA[0]!;
		const slicedTurn1: AgentMessage = { role: "user", content: `Inspect ${samplePath} next.`, timestamp: 3 };
		const pauseSync = runtime.sync([slicedTurn1], false);
		expect(runtime.getAliasEconomics().paused).toBe(true);
		expect(JSON.stringify(pauseSync.messages)).toContain(samplePath);
		expect(pauseSync.legendFor?.([], [])).toBeUndefined();
		pauseSync.commitTable?.();

		// Even if a sliced turn carries an existing alias token (e.g. from historical replay/model output),
		// at most one session-level pause notice is emitted and no further legend churn occurs.
		const firstAlias = legendA.entries[0]!.id;
		const historicalAliasTurn1: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: `Read ${firstAlias}` }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "m",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 4,
		};
		const s1 = runtime.sync([historicalAliasTurn1], false);
		const l1 = s1.legendFor?.([], []);
		expect(l1?.paused).toBe(true);
		s1.commitTable?.();

		const charsAfterFirstPause = runtime.getAliasEconomics().legendChars;
		const historicalAliasTurn2: AgentMessage = {
			role: "user",
			content: `Follow up on ${legendB.entries[0]!.id} and ${batchA[2]}`,
			timestamp: 5,
		};
		const s2 = runtime.sync([historicalAliasTurn2], false);
		expect(JSON.stringify(s2.messages)).toContain(batchA[2]);
		expect(s2.legendFor?.([], [])).toBeUndefined();
		s2.commitTable?.();
		expect(runtime.getAliasEconomics().paused).toBe(true);
		expect(runtime.getAliasEconomics().legendChars).toBe(charsAfterFirstPause);

		// Tool argument decoding for previously minted aliases continues to work while paused.
		expect(expandParams(runtime.peekTable(), { path: firstAlias }, true)).toEqual({
			path: resolve("/project", samplePath),
		});
	} finally {
		runtime?.close();
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

it("resets pauseNoticeEmitted when pause clears so a subsequent pause re-emits its notice once", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-alias-pause-reset-"));
	let runtime: PathAliasRuntime | undefined;
	try {
		runtime = new PathAliasRuntime(
			() => "/project",
			() => join(dir, "aliases.sqlite"),
			() => 1,
			{ requireExistingTargets: false },
		);
		const makePaths = (offset: number, count: number) =>
			Array.from(
				{ length: count },
				(_, idx) =>
					`packages/coding-agent/src/core/feature/deep/submodule-${offset + idx}/implementation-file-${offset + idx}.ts`,
			);
		// Historical pause record on the wire while budget is still below floor -> runtime clears pause with resumed: true.
		const priorPauseRecord = {
			v: 1 as const,
			k: "path_alias_legend" as const,
			paused: true,
			entries: [{ id: "p/seed", path: "packages/coding-agent/src/core/seed-entry.ts" }],
		};
		const priorPauseMsg = createCustomMessage(
			"path_alias_legend",
			renderPathAliasLegend(priorPauseRecord),
			false,
			{ record: priorPauseRecord },
			"1970-01-01T00:00:00.000Z",
		);
		const batchA = makePaths(0, 35);
		const msgA: AgentMessage = { role: "user", content: batchA.join("\n"), timestamp: 1 };
		const resumeSync = runtime.sync([priorPauseMsg, msgA], false);
		const resumeLegend = resumeSync.legendFor?.([], []);
		expect(resumeLegend?.resumed).toBe(true);
		expect(resumeLegend?.paused).toBe(false);
		resumeSync.commitTable?.();

		const legendMsgA = createCustomMessage(
			"path_alias_legend",
			renderPathAliasLegend(resumeLegend!),
			false,
			{ record: resumeLegend! },
			"1970-01-01T00:00:01.000Z",
		);
		runtime.sync([priorPauseMsg, msgA, legendMsgA], false).commitTable?.();

		// Push emittedLegendChars past LEGEND_BUDGET_FLOOR_CHARS (4096) with a second batch.
		const batchB = makePaths(35, 35);
		const msgB: AgentMessage = { role: "user", content: batchB.join("\n"), timestamp: 2 };
		const syncB = runtime.sync([msgB], false);
		const legendB = syncB.legendFor?.([], []);
		expect(legendB).toBeDefined();
		if (!legendB) throw new Error("Expected legendB");
		syncB.commitTable?.();
		const legendMsgB = createCustomMessage(
			"path_alias_legend",
			renderPathAliasLegend(legendB),
			false,
			{ record: legendB },
			"1970-01-01T00:00:02.000Z",
		);
		runtime.sync([msgB, legendMsgB], false).commitTable?.();

		// Now minting pauses on a sliced turn without a visible pause notice -> must emit paused: true once.
		const slicedTurn: AgentMessage = {
			role: "user",
			content: `Inspect ${legendB.entries[0]!.id} and ${batchA[0]}`,
			timestamp: 3,
		};
		const pauseSync = runtime.sync([slicedTurn], false);
		expect(runtime.getAliasEconomics().paused).toBe(true);
		const pauseLegend = pauseSync.legendFor?.([], []);
		expect(pauseLegend?.paused).toBe(true);
		pauseSync.commitTable?.();
	} finally {
		runtime?.close();
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});
