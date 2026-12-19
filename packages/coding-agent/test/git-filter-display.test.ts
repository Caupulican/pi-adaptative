import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installedPythonCandidates } from "../src/core/python-installed.ts";
import { createBashTool } from "../src/core/tools/bash.ts";
import { executeBashWithOperations } from "../src/core/tools/bash-executor.ts";
import { classifyGitCommand, executeFilteredGit } from "../src/core/tools/git-filter.ts";
import { prepareFilteredGitDisplay } from "../src/core/tools/git-filter-display.ts";
import { OutputAccumulator } from "../src/core/tools/output-accumulator.ts";
import type { BashOperations } from "../src/core/tools/schemas/bash.ts";
import { disposeShellExecutionSessionAndWait } from "../src/core/tools/shell-execution-session.ts";
import { acquireShellSessionLanes } from "../src/core/tools/shell-lane-pool.ts";
import {
	applyEngineFrame,
	getOrCreateWindowsShellState,
	resolveEffectiveCwd,
} from "../src/core/tools/windows-shell-state.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "../src/kernel/utils/truncate.ts";

describe("filtered Git output for Bash and recorded commands", () => {
	let directory: string;
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "pi-git-display-"));
	});
	afterEach(async () => {
		await disposeShellExecutionSessionAndWait(directory);
		await rm(directory, { force: true, recursive: true });
	});
	const gitTool = () =>
		createBashTool(directory, {
			sessionKey: directory,
			forceCwd: true,
			outputDirectory: directory,
			// Discover from the isolated fixture and PATH. Only the real shell starts the interpreter.
			windowsShellEngineOptions: {
				resolveRuntime: async () => {
					const pythonPath = installedPythonCandidates(directory, () => undefined)[0];
					if (!pythonPath) throw new Error("The Windows Git shell fixture requires Python on PATH");
					return { status: "ready", uvPath: "", pythonPath, pythonInstalled: false };
				},
			},
		});

	it("gates interactive commits and keeps failed Git output out of success summaries", async () => {
		expect(classifyGitCommand("cd sub && git commit").eligible).toBe(false);
		expect(classifyGitCommand("cd sub && git commit -- -m").eligible).toBe(false);
		expect(classifyGitCommand("cd sub && git commit -m message").eligible).toBe(true);
		expect(classifyGitCommand("yadm status").eligible).toBe(false);
		expect((await executeFilteredGit(directory, "commit", [], [])).exitCode).toBe(-100);
		execFileSync("git", ["init", "--quiet"], { cwd: directory });
		const list = await executeFilteredGit(directory, "worktree", [], []);
		expect(list.exitCode).toBe(0);
		expect(list.output).toContain(basename(directory));
		const failed = await executeFilteredGit(directory, "worktree", [], ["invalid-subcommand"]);
		expect(failed.exitCode).toBeGreaterThan(0);
		expect(failed.output).toBe(failed.rawOut);
		expect(failed.rawOut.trim()).not.toBe("");
	});

	it("uses the same live directory for recorded and model Git and leaves unsupported commands intact", async () => {
		const repo = join(directory, "actual");
		execFileSync("git", ["init", "--quiet", repo], { cwd: directory });
		await writeFile(join(repo, "live-file"), "here");
		execFileSync("git", ["add", "--force", "live-file"], { cwd: repo });
		for (const platform of ["linux", "win32"] as const) {
			const sessionKey = `${directory}-${platform}`;
			const exec = vi.fn<BashOperations["exec"]>(async (command, cwd, { onData }) => {
				if (command === "cd missing") {
					onData(Buffer.from("missing directory"));
					return { exitCode: 1 };
				}
				if (command === "cd alias") {
					onData(Buffer.from("cd diagnostic"));
					if (platform === "win32") {
						const state = getOrCreateWindowsShellState(sessionKey);
						resolveEffectiveCwd(state, cwd);
						applyEngineFrame(state, { cwd: repo, envDelta: {} });
					} else acquireShellSessionLanes(sessionKey).currentCwd = repo;
				}
				return { exitCode: 0, cwd: repo };
			});
			const onChunk = vi.fn();
			const run = (command: string) =>
				executeBashWithOperations(
					command,
					directory,
					{ exec },
					{ enableGitFilter: true, sessionKey, platform, onChunk },
				);
			try {
				const moved = await run("cd alias && git status");
				expect(moved.output).toContain("live-file");
				expect(onChunk.mock.calls).toEqual([[moved.output]]);
				expect((await run("git status")).output).toContain("live-file");
				expect(await run("cd missing && git status")).toMatchObject({ exitCode: 1, output: "missing directory" });
				const tool = createBashTool(directory, { sessionKey, platform, outputDirectory: directory });
				const status = await tool.execute("live-git", { command: "git status" });
				expect(status.content).toEqual([expect.objectContaining({ text: expect.stringContaining("live-file") })]);
				await run("yadm status");
				await run("cd sub && git commit");
				expect(exec.mock.calls.map(([command]) => command)).toEqual([
					"cd alias",
					"cd missing",
					"yadm status",
					"cd sub && git commit",
				]);
			} finally {
				await disposeShellExecutionSessionAndWait(sessionKey);
			}
		}
	});

	it("keeps full Git output on the live shell without adding a filter summary", async () => {
		execFileSync("git", ["init", "--quiet"], { cwd: directory });
		const tool = gitTool();
		const status = (id: string) => tool.execute(id, { command: "git status --short", fullOutput: true });
		const rawStatus = await status("raw-git-status");
		expect(rawStatus.details?.displayTruncated).toBeUndefined();
		expect(rawStatus.content).toEqual([{ type: "text", text: "(no output)" }]);
		await writeFile(join(directory, "live-file"), "here");
		execFileSync("git", ["add", "--force", "live-file"], { cwd: directory });
		const changed = await status("raw-git-staged");
		expect(changed.details?.displayTruncated).toBeUndefined();
		expect(changed.content).toEqual([{ type: "text", text: expect.stringMatching(/^A {2}live-file\s*$/u) }]);
	});

	it("bounds filtered output at both model entry points and reports Git failures", async () => {
		const git = (args: string[], input?: string) =>
			execFileSync("git", args, { cwd: directory, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
		git(["init", "--quiet"]);
		await writeFile(join(directory, "sample.txt"), "seed\n");
		const staged = await executeFilteredGit(directory, "add", [], ["sample.txt"]);
		expect(staged.exitCode).toBe(0);
		expect(staged.rawBytes?.toString()).toContain("sample.txt");
		// Keep the witness a full preview budget away from either end for every head/tail split.
		const omittedLine = `commit message line ${DEFAULT_MAX_LINES + 1}`;
		const message = Array.from({ length: DEFAULT_MAX_LINES * 3 }, (_, i) => `commit message line ${i}`).join("\n");
		git(
			[
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.invalid",
				"-c",
				"commit.gpgSign=false",
				"commit",
				"--quiet",
				"-F",
				"-",
			],
			message,
		);
		const command = "git log -1 --format=%B";
		const tool = gitTool();
		const run = await tool.execute("git-log", { command });
		expect(run.details?.displayTruncated).toBe(true);
		const rendered = run.content[0];
		if (rendered?.type !== "text") throw new Error("Expected Git text");
		expect(rendered.text).toContain("middle omitted");
		expect(rendered.text).not.toContain(omittedLine);
		const chunks: string[] = [];
		const unused = {
			exec: async (): Promise<never> => {
				throw new Error("Expected filtered Git");
			},
		};
		const recorded = await executeBashWithOperations(command, directory, unused, {
			enableGitFilter: true,
			onChunk: (text) => chunks.push(text),
		});
		try {
			expect(recorded.truncated).toBe(true);
			expect(recorded.output).toBe(chunks.join(""));
			expect(recorded.output).not.toContain(omittedLine);
			expect(Buffer.byteLength(recorded.output)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
			const raw = await readFile(recorded.fullOutputPath!, "utf8");
			expect(raw).toContain(omittedLine);
			expect(raw).toBe(await readFile(run.details!.fullOutputPath!, "utf8"));
		} finally {
			if (recorded.fullOutputPath) await rm(recorded.fullOutputPath, { force: true });
		}
		await expect(tool.execute("git-fails", { command: "git show refs/heads/missing-fixture-ref" })).rejects.toThrow();
		const failed = await executeBashWithOperations("git show refs/heads/missing-fixture-ref", directory, unused, {
			enableGitFilter: true,
		});
		expect(failed.exitCode).not.toBe(0);
		expect(failed.output).toContain("missing-fixture-ref");
	});

	it("preserves the process exit and recovery path when a failing Git query overflows", async () => {
		execFileSync("git", ["init", "--quiet"], { cwd: directory });
		await writeFile(join(directory, "changed-file.txt"), "added\n");
		execFileSync("git", ["add", "changed-file.txt"], { cwd: directory });
		vi.stubEnv("PI_GIT_FILTER_MAX_RETAINED_BYTES", "8");
		try {
			const tool = gitTool();
			await expect(
				tool.execute("git-exits-one", { command: "git diff --cached --name-only --exit-code" }),
			).rejects.toThrow(/Raw Git output:[^\n]+[\s\S]*Command exited with code 1/u);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("bounds the selected lines and preserves the complete raw stream across repeated publication", async () => {
		const rawBytes = Buffer.from("original Git stream\n");
		const output = Array.from({ length: DEFAULT_MAX_LINES + 25 }, (_, i) => `branch-${i}`).join("\n");
		const result = { output, rawOut: rawBytes.toString(), rawBytes, exitCode: 0 };
		const raw = new OutputAccumulator({ tempDirectory: directory });
		const capped = await prepareFilteredGitDisplay(result, undefined, raw);
		expect(capped.display.truncatedBy).toBe("lines");
		expect(capped.display.outputLines).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
		expect(capped.display.content).toContain("branch-0");
		expect(capped.display.content).toContain(`branch-${DEFAULT_MAX_LINES + 24}`);
		expect(capped.toolText).toContain(capped.fullOutputPath);
		expect((await raw.publishSnapshot(true)).fullOutputPath).toBe(capped.fullOutputPath);
		expect(await readFile(capped.fullOutputPath!)).toEqual(rawBytes);

		const selected = await prepareFilteredGitDisplay(
			result,
			{ kind: "tail", lines: 1 },
			new OutputAccumulator({ tempDirectory: directory }),
		);
		expect(selected.partial).toBe(false);
		expect(selected.toolText).toBe(`branch-${DEFAULT_MAX_LINES + 24}\n`);
		expect(selected.fullOutputPath).toBeUndefined();
	});

	it("caps an oversized multibyte line and never advertises a retained head as a full file", async () => {
		const line = "界".repeat(DEFAULT_MAX_BYTES);
		const result = { output: line, rawOut: line, exitCode: 0 };
		const clipped = await prepareFilteredGitDisplay(
			result,
			undefined,
			new OutputAccumulator({ tempDirectory: directory }),
		);
		expect(clipped.display.content).toMatch(/^界+$/u);
		expect(Buffer.byteLength(clipped.display.content)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
		expect(clipped.partial).toBe(true);
		expect(clipped.fullOutputPath).toBeUndefined();
		expect(clipped.toolText).toContain("Full output unavailable");
		const archived = await prepareFilteredGitDisplay(
			{ ...result, fullOutputPath: "/producer/full.log" },
			undefined,
			new OutputAccumulator({ tempDirectory: directory }),
		);
		expect(archived.fullOutputPath).toBe("/producer/full.log");
		expect(archived.toolText).toContain("/producer/full.log");
		expect(await readdir(directory)).toEqual([]);
	});
});
