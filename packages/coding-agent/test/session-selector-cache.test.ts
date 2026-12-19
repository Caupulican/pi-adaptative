import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { CURSOR_MARKER, getKeybindings, setKeybindings } from "@caupulican/pi-tui";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { canonicalPath } from "../src/core/orchestration/orchestration-homes.ts";
import { KeybindingsManager } from "../src/core/util/keybindings.ts";
import type { SessionInfo } from "../src/kernel/node.ts";
import { SessionSelectorComponent } from "../src/modes/interactive/components/session-selector.ts";
import {
	beginSessionListLoad,
	clearSessionListCacheForTests,
	finishSessionListLoad,
	getCachedSessionList,
	getSessionListCacheMetricsForTests,
	publishSessionListCache,
	sessionCacheKey,
} from "../src/modes/interactive/components/session-selector-cache.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

const deleteHook = vi.hoisted(() => ({
	handler: undefined as ((sessionPath: string) => Promise<unknown>) | undefined,
}));

vi.mock("../src/core/session-artifact-bundle.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/core/session-artifact-bundle.ts")>();
	return {
		...actual,
		deleteForegroundSessionBundle: (opts: Parameters<typeof actual.deleteForegroundSessionBundle>[0]) =>
			deleteHook.handler
				? (deleteHook.handler(opts.sessionPath) as ReturnType<typeof actual.deleteForegroundSessionBundle>)
				: actual.deleteForegroundSessionBundle(opts),
	};
});

const tempDirs: string[] = [];

beforeAll(() => {
	initTheme("dark");
});

afterEach(() => {
	deleteHook.handler = undefined;
	clearSessionListCacheForTests();
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function makeSession(path: string, name: string, cwd: string, offsetMs = 0): SessionInfo {
	const t = new Date(1_700_000_000_000 + offsetMs);
	return {
		path,
		id: name,
		cwd,
		name,
		created: t,
		modified: t,
		messageCount: 1,
		firstMessage: name,
		allMessagesText: name,
	};
}

function flushMicrotasks(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("SessionSelectorComponent cache isolation, revalidation, and load races (M8)", () => {
	it("keeps the actionable session in view through paging, rename, resize and delete confirmation", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-compact-session-"));
		tempDirs.push(agentDir);
		const sessions = Array.from({ length: 22 }, (_, n) => {
			const name = `pick-${String(n).padStart(2, "0")}`;
			return makeSession(join(agentDir, `${name}.jsonl`), name, agentDir, 1000 * n);
		});
		const previous = getKeybindings();
		const keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		onTestFinished(() => setKeybindings(previous));
		const select = vi.fn();
		const picker = new SessionSelectorComponent(
			async () => sessions,
			async () => sessions,
			select,
			vi.fn(),
			vi.fn(),
			vi.fn(),
			{
				agentDir,
				cwd: agentDir,
				sessionDir: agentDir,
				keybindings,
				renameSession: vi.fn(),
			},
		);
		onTestFinished(() => picker.dispose());
		await flushMicrotasks();
		const list = picker.getSessionList();
		picker.focused = true;
		const draw = (height: number) => {
			const frame = picker.renderInViewport(48, height);
			expect(frame.length).toBeLessThanOrEqual(height);
			return frame;
		};
		const selected = () => sessions.find((row) => row.path === list.getSelectedSessionPath())!;
		const first = selected();
		draw(5);
		picker.handleInput("\x1b[6~");
		const second = selected();
		expect(Math.abs(sessions.indexOf(second) - sessions.indexOf(first))).toBe(1);
		for (let i = 0; i < 12; i++) picker.handleInput("\x1b[B");
		const target = selected();
		for (const height of [10, 5, 3, 8]) {
			const frame = draw(height);
			expect(frame.filter((row) => row.includes(CURSOR_MARKER))).toHaveLength(1);
			expect(stripVTControlCharacters(frame.join("\n"))).toContain(`› ${target.name}`);
		}
		picker.handleInput("\x12");
		expect(list.focused).toBe(false);
		const renameRows = draw(3).filter((row) => row.includes(CURSOR_MARKER));
		expect(renameRows).toHaveLength(1);
		expect(stripVTControlCharacters(renameRows[0]!)).toContain(target.name);
		picker.handleInput("\x1b");
		expect(list.focused).toBe(true);
		const remove = vi.fn(async () => {});
		list.onDeleteSession = remove;
		draw(5);
		picker.handleInput("\x04");
		expect(draw(1).join("")).toContain(target.name);
		picker.handleInput("\r");
		expect(remove).not.toHaveBeenCalled();
		const confirmed = draw(2);
		expect(stripVTControlCharacters(confirmed[0]!)).toMatch(/delete/i);
		expect(confirmed[1]).toContain(target.name);
		picker.handleInput("\r");
		expect(remove).toHaveBeenCalledExactlyOnceWith(target.path);
		draw(5);
		picker.handleInput("\x04");
		list.setSessions([first], false);
		expect(draw(5).join("")).toContain(first.name);
		picker.handleInput("\r");
		expect(remove).toHaveBeenCalledTimes(1);
		expect(select).toHaveBeenCalledExactlyOnceWith(first.path);
	});

	it("invalidates the pending current list when an empty all-scope result cancels the picker", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-picker-cancel-"));
		tempDirs.push(agentDir);
		const cancel = vi.fn();
		let complete!: (sessions: SessionInfo[]) => void;
		const selector = new SessionSelectorComponent(
			() =>
				new Promise((resolve) => {
					complete = resolve;
				}),
			async () => [],
			vi.fn(),
			cancel,
			vi.fn(),
			vi.fn(),
			{
				agentDir,
				cwd: agentDir,
				sessionDir: agentDir,
				allSessionDir: agentDir,
				allScopeMode: "flat",
				keybindings: KeybindingsManager.create(agentDir),
			},
		);
		selector.handleInput("\t");
		await flushMicrotasks();
		expect(cancel).toHaveBeenCalledTimes(1);
		complete([makeSession(join(agentDir, "late.jsonl"), "late", agentDir)]);
		await flushMicrotasks();
		const root = canonicalPath(agentDir);
		const key = sessionCacheKey({
			agentDir,
			scope: "current",
			cwdRoot: root,
			sessionDirRoot: root,
			allSessionDirRoot: root,
			allScopeMode: "flat",
		});
		expect(getCachedSessionList(key)).toBeUndefined();
	});

	it("isolates SWR cache entries by cwd and sessionDir roots when sharing an agentDir", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-sess-agent-"));
		tempDirs.push(agentDir);
		const rootA = join(agentDir, "project-a");
		const rootB = join(agentDir, "project-b");
		const dirA = join(agentDir, "sessions", "proj-a");
		const dirB = join(agentDir, "sessions", "proj-b");

		const sA = makeSession(join(dirA, "a.jsonl"), "alpha-session", rootA, 1000);
		const sB = makeSession(join(dirB, "b.jsonl"), "beta-session", rootB, 2000);

		const selectorA = new SessionSelectorComponent(
			async () => [sA],
			async () => [sA],
			() => {},
			() => {},
			() => {},
			() => {},
			{ agentDir, cwd: rootA, sessionDir: dirA, keybindings: KeybindingsManager.create(agentDir) },
			sA.path,
		);
		await flushMicrotasks();
		expect(selectorA.getSessionList().getSelectedSessionPath()).toBe(sA.path);

		// Different cwd/sessionDir sharing agentDir must not paint alpha-session from cache before or after loading.
		let resolveCurrentB!: (sessions: SessionInfo[]) => void;
		const selectorB = new SessionSelectorComponent(
			() =>
				new Promise<SessionInfo[]>((resolve) => {
					resolveCurrentB = resolve;
				}),
			async () => [sB],
			() => {},
			() => {},
			() => {},
			() => {},
			{ agentDir, cwd: rootB, sessionDir: dirB, keybindings: KeybindingsManager.create(agentDir) },
			sB.path,
		);
		expect(selectorB.getSessionList().getSelectedSessionPath()).toBeUndefined();
		// Navigating while the list is empty must not strand the first result at index -1.
		selectorB.handleInput("\x1b[B");
		selectorB.handleInput("\x1b[6~");
		resolveCurrentB([sB]);
		await flushMicrotasks();
		expect(selectorB.getSessionList().getSelectedSessionPath()).toBe(sB.path);

		// All-scope tab on selectorB must not show selectorA's cached "all" list either.
		selectorA.handleInput("\t");
		await flushMicrotasks();
		selectorB.handleInput("\t");
		await flushMicrotasks();
		expect(stripVTControlCharacters(selectorB.render(120).join("\n"))).toContain("beta-session");
		expect(stripVTControlCharacters(selectorB.render(120).join("\n"))).not.toContain("alpha-session");
	});

	it("paints warmed all-scope SWR cache immediately and still revalidates external additions and removals", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-sess-reval-"));
		tempDirs.push(agentDir);
		const cwd = join(agentDir, "workspace");
		const sessionDir = join(agentDir, "sessions", "workspace");
		const s1 = makeSession(join(sessionDir, "s1.jsonl"), "initial-session", cwd, 1000);
		const s2 = makeSession(join(sessionDir, "s2.jsonl"), "external-session", cwd, 2000);

		let diskAll = [s1];
		const allLoader = vi.fn(async () => diskAll);

		const first = new SessionSelectorComponent(
			async () => [s1],
			allLoader,
			() => {},
			() => {},
			() => {},
			() => {},
			{ agentDir, cwd, sessionDir, keybindings: KeybindingsManager.create(agentDir) },
		);
		await flushMicrotasks();
		first.handleInput("\t");
		await flushMicrotasks();
		expect(allLoader).toHaveBeenCalledTimes(1);
		expect(first.getSessionList().getSelectedSessionPath()).toBe(s1.path);

		// External process removes s1 and writes s2 while selector is closed.
		diskAll = [s2];
		let resolveRevalidation!: (sessions: SessionInfo[]) => void;
		const secondAllLoader = vi.fn(
			() =>
				new Promise<SessionInfo[]>((resolve) => {
					resolveRevalidation = resolve;
				}),
		);

		const second = new SessionSelectorComponent(
			async () => diskAll,
			secondAllLoader,
			() => {},
			() => {},
			() => {},
			() => {},
			{ agentDir, cwd, sessionDir, keybindings: KeybindingsManager.create(agentDir) },
		);
		await flushMicrotasks();

		// Toggling to warmed "all" paints cached s1 right away AND kicks off background revalidation.
		second.handleInput("\t");
		expect(second.getSessionList().getSelectedSessionPath()).toBe(s1.path);
		expect(secondAllLoader).toHaveBeenCalledTimes(1);

		resolveRevalidation([s2]);
		await flushMicrotasks();
		expect(second.getSessionList().getSelectedSessionPath()).toBe(s2.path);
	});

	it("ignores stale out-of-order loadScope completions and rejections before updating cache or state", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-sess-race-"));
		tempDirs.push(agentDir);
		const cwd = join(agentDir, "race-ws");
		const sessionDir = join(agentDir, "sessions", "race-ws");
		const stale = makeSession(join(sessionDir, "stale.jsonl"), "stale-entry", cwd, 1000);
		const fresh = makeSession(join(sessionDir, "fresh.jsonl"), "fresh-entry", cwd, 2000);

		let callCount = 0;
		let rejectStale!: (err: Error) => void;
		let resolveFresh!: (sessions: SessionInfo[]) => void;

		const selector = new SessionSelectorComponent(
			() => {
				callCount++;
				if (callCount === 1) {
					return new Promise<SessionInfo[]>((_, reject) => {
						rejectStale = reject;
					});
				}
				return new Promise<SessionInfo[]>((resolve) => {
					resolveFresh = resolve;
				});
			},
			async () => [fresh],
			() => {},
			() => {},
			() => {},
			() => {},
			{ agentDir, cwd, sessionDir, keybindings: KeybindingsManager.create(agentDir) },
		);

		// Kick off a newer load (seq 2) while seq 1 is still pending, then let seq 2 win.
		const secondPending = (
			selector as unknown as { loadScope: (scope: "current" | "all", reason: "refresh") => Promise<void> }
		).loadScope("current", "refresh");
		resolveFresh([fresh]);
		await secondPending;
		expect(selector.getSessionList().getSelectedSessionPath()).toBe(fresh.path);

		// Now seq 1 rejects late: must NOT overwrite fresh selection or show stale loadFailed error!
		rejectStale(new Error("late failure"));
		await flushMicrotasks();
		expect(selector.getSessionList().getSelectedSessionPath()).toBe(fresh.path);
		expect(stripVTControlCharacters(selector.render(120).join("\n"))).not.toContain("could not be loaded");

		// Also verify out-of-order resolution (seq 1 resolves with [stale] after seq 2 resolves with [fresh]).
		let seq = 0;
		let resolveSlow!: (sessions: SessionInfo[]) => void;
		let resolveFast!: (sessions: SessionInfo[]) => void;
		const selector2 = new SessionSelectorComponent(
			() => {
				seq++;
				return seq === 1
					? new Promise<SessionInfo[]>((resolve) => {
							resolveSlow = resolve;
						})
					: new Promise<SessionInfo[]>((resolve) => {
							resolveFast = resolve;
						});
			},
			async () => [fresh],
			() => {},
			() => {},
			() => {},
			() => {},
			{
				agentDir,
				cwd: join(agentDir, "race-ws-2"),
				sessionDir: join(agentDir, "sessions", "race-ws-2"),
				keybindings: KeybindingsManager.create(agentDir),
			},
		);
		const fastLoad = (
			selector2 as unknown as { loadScope: (scope: "current" | "all", reason: "refresh") => Promise<void> }
		).loadScope("current", "refresh");
		resolveFast([fresh]);
		await fastLoad;
		resolveSlow([stale]);
		await flushMicrotasks();
		expect(selector2.getSessionList().getSelectedSessionPath()).toBe(fresh.path);
	});

	it("keeps two unpersisted sessions with distinct configured roots isolated and prevents closed selectors from overwriting newer shared cache", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-sess-cross-"));
		tempDirs.push(agentDir);
		const rootA = join(agentDir, "unpersisted-a");
		const rootB = join(agentDir, "unpersisted-b");
		const dirA = join(agentDir, "sessions", "unpersisted-a");
		const dirB = join(agentDir, "sessions", "unpersisted-b");
		const sessA = makeSession(join(dirA, "only-a.jsonl"), "root-a-only", rootA, 1000);
		const sessB = makeSession(join(dirB, "only-b.jsonl"), "root-b-only", rootB, 2000);

		// Two unpersisted selectors (no currentSessionFilePath) with distinct cwd/sessionDir do not collide on warm SWR cache.
		const unpersistedA = new SessionSelectorComponent(
			async () => [sessA],
			async () => [sessA],
			() => {},
			() => {},
			() => {},
			() => {},
			{
				agentDir,
				cwd: rootA,
				sessionDir: dirA,
				allSessionDir: dirA,
				keybindings: KeybindingsManager.create(agentDir),
			},
		);
		await flushMicrotasks();
		unpersistedA.handleInput("\t");
		await flushMicrotasks();

		let resolveUnpersistedB!: (sessions: SessionInfo[]) => void;
		const unpersistedB = new SessionSelectorComponent(
			() =>
				new Promise<SessionInfo[]>((resolve) => {
					resolveUnpersistedB = resolve;
				}),
			async () => [sessB],
			() => {},
			() => {},
			() => {},
			() => {},
			{
				agentDir,
				cwd: rootB,
				sessionDir: dirB,
				allSessionDir: dirB,
				keybindings: KeybindingsManager.create(agentDir),
			},
		);
		expect(unpersistedB.getSessionList().getSelectedSessionPath()).toBeUndefined();
		unpersistedB.handleInput("\t");
		await flushMicrotasks();
		expect(stripVTControlCharacters(unpersistedB.render(120).join("\n"))).toContain("root-b-only");
		expect(stripVTControlCharacters(unpersistedB.render(120).join("\n"))).not.toContain("root-a-only");
		resolveUnpersistedB([sessB]);
		await flushMicrotasks();

		// Cross-instance race on the same key: A closes while loading; B publishes fresher list; late A completion must not overwrite B.
		const sharedCwd = join(agentDir, "shared-ws");
		const sharedDir = join(agentDir, "sessions", "shared-ws");
		const staleA = makeSession(join(sharedDir, "old.jsonl"), "stale-from-closed-selector", sharedCwd, 1000);
		const newerB = makeSession(join(sharedDir, "new.jsonl"), "fresh-from-active-selector", sharedCwd, 3000);

		let resolveClosedA!: (sessions: SessionInfo[]) => void;
		const closedA = new SessionSelectorComponent(
			() =>
				new Promise<SessionInfo[]>((resolve) => {
					resolveClosedA = resolve;
				}),
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ agentDir, cwd: sharedCwd, sessionDir: sharedDir, keybindings: KeybindingsManager.create(agentDir) },
		);
		// Close selector A while its loader is still pending, then open selector B for the same key and let B publish.
		closedA.dispose();

		const activeB = new SessionSelectorComponent(
			async () => [newerB],
			async () => [newerB],
			() => {},
			() => {},
			() => {},
			() => {},
			{ agentDir, cwd: sharedCwd, sessionDir: sharedDir, keybindings: KeybindingsManager.create(agentDir) },
		);
		await flushMicrotasks();
		expect(activeB.getSessionList().getSelectedSessionPath()).toBe(newerB.path);

		// Late completion of closed selector A must NOT overwrite the shared cache with staleA.
		resolveClosedA([staleA]);
		await flushMicrotasks();

		const openedC = new SessionSelectorComponent(
			() => new Promise<SessionInfo[]>(() => {}),
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ agentDir, cwd: sharedCwd, sessionDir: sharedDir, keybindings: KeybindingsManager.create(agentDir) },
		);
		expect(openedC.getSessionList().getSelectedSessionPath()).toBe(newerB.path);
		openedC.dispose();
	});

	it("settles overlapping live pickers without stranding either in loading state (M7)", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-sess-m7-"));
		tempDirs.push(agentDir);
		const cwd = join(agentDir, "ws");
		const sessionDir = join(agentDir, "sessions", "ws");
		const rowA = makeSession(join(sessionDir, "a.jsonl"), "picker-a-row", cwd, 1000);
		const rowB = makeSession(join(sessionDir, "b.jsonl"), "picker-b-row", cwd, 2000);

		let resolveA!: (rows: SessionInfo[]) => void;
		let resolveB!: (rows: SessionInfo[]) => void;
		const pickerA = new SessionSelectorComponent(
			() =>
				new Promise<SessionInfo[]>((r) => {
					resolveA = r;
				}),
			async () => [rowA],
			() => {},
			() => {},
			() => {},
			() => {},
			{ agentDir, cwd, sessionDir, keybindings: KeybindingsManager.create(agentDir) },
		);
		const pickerB = new SessionSelectorComponent(
			() =>
				new Promise<SessionInfo[]>((r) => {
					resolveB = r;
				}),
			async () => [rowB],
			() => {},
			() => {},
			() => {},
			() => {},
			{ agentDir, cwd, sessionDir, keybindings: KeybindingsManager.create(agentDir) },
		);

		// B bumps epoch after A, A resolves FIRST -> A must NOT stay stuck loading even though B bumped epoch.
		resolveA([rowA]);
		await flushMicrotasks();
		expect(pickerA.getSessionList().getSelectedSessionPath()).toBe(rowA.path);
		expect(stripVTControlCharacters(pickerA.render(120).join("\n"))).not.toContain("Loading");

		resolveB([rowB]);
		await flushMicrotasks();
		expect(pickerB.getSessionList().getSelectedSessionPath()).toBe(rowB.path);

		// Opposite completion order + cancellation of second picker.
		clearSessionListCacheForTests();
		let resolveA2!: (rows: SessionInfo[]) => void;
		const pickerA2 = new SessionSelectorComponent(
			() =>
				new Promise<SessionInfo[]>((r) => {
					resolveA2 = r;
				}),
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ agentDir, cwd, sessionDir, keybindings: KeybindingsManager.create(agentDir) },
		);
		const pickerB2 = new SessionSelectorComponent(
			() => new Promise<SessionInfo[]>(() => {}),
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ agentDir, cwd, sessionDir, keybindings: KeybindingsManager.create(agentDir) },
		);
		pickerB2.dispose();
		resolveA2([rowA]);
		await flushMicrotasks();
		expect(pickerA2.getSessionList().getSelectedSessionPath()).toBe(rowA.path);
		expect(stripVTControlCharacters(pickerA2.render(120).join("\n"))).not.toContain("Loading");
	});

	it("fences deleted rows across shared current/all cache keys and ignores late stale readers (M8)", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-sess-m8-"));
		tempDirs.push(agentDir);
		const cwd = join(agentDir, "ws");
		const sessionDir = join(agentDir, "sessions", "ws");
		const s1 = makeSession(join(sessionDir, "s1.jsonl"), "delete-me", cwd, 1000);
		const s2 = makeSession(join(sessionDir, "s2.jsonl"), "keep-me", cwd, 2000);
		const sNew = makeSession(join(sessionDir, "sNew.jsonl"), "created-mid-delete", cwd, 3000);

		const pickerA = new SessionSelectorComponent(
			async () => [s1, s2],
			async () => [s1, s2],
			() => {},
			() => {},
			() => {},
			() => {},
			{
				agentDir,
				cwd,
				sessionDir,
				allSessionDir: sessionDir,
				allScopeMode: "flat",
				keybindings: KeybindingsManager.create(agentDir),
			},
		);
		await flushMicrotasks();
		pickerA.handleInput("\t");
		await flushMicrotasks();

		let resolveDelete!: (res: unknown) => void;
		deleteHook.handler = () =>
			new Promise((r) => {
				resolveDelete = r;
			});

		// A starts deleting s1 from its private snapshot.
		const deleting = (
			pickerA.getSessionList() as unknown as { onDeleteSession: (path: string) => Promise<void> }
		).onDeleteSession(s1.path);

		// Competing picker B publishes sNew onto both current and all; stale reader C is in flight with s1.
		const pickerB = new SessionSelectorComponent(
			async () => [s1, s2, sNew],
			async () => [s1, s2, sNew],
			() => {},
			() => {},
			() => {},
			() => {},
			{
				agentDir,
				cwd,
				sessionDir,
				allSessionDir: sessionDir,
				allScopeMode: "flat",
				keybindings: KeybindingsManager.create(agentDir),
			},
		);
		await flushMicrotasks();
		pickerB.handleInput("\t");
		await flushMicrotasks();

		let resolveStaleReader!: (rows: SessionInfo[]) => void;
		const pickerC = new SessionSelectorComponent(
			() =>
				new Promise<SessionInfo[]>((r) => {
					resolveStaleReader = r;
				}),
			async () => [s1, s2],
			() => {},
			() => {},
			() => {},
			() => {},
			{
				agentDir,
				cwd,
				sessionDir,
				allSessionDir: sessionDir,
				allScopeMode: "flat",
				keybindings: KeybindingsManager.create(agentDir),
			},
		);

		// Dispose picker A mid-delete before completion -> shared cache still removes s1 without erasing sNew.
		pickerA.dispose();
		resolveDelete({
			foreground: { ok: true, method: "unlink" },
			journal: { ok: true, method: "absent" },
			watches: { ok: true, method: "absent" },
			workerArtifacts: { ok: true, method: "absent" },
			complete: true,
		});
		await deleting;

		const sessionRoot = canonicalPath(sessionDir);
		const roots = {
			agentDir,
			cwdRoot: canonicalPath(cwd),
			sessionDirRoot: sessionRoot,
			allSessionDirRoot: sessionRoot,
			allScopeMode: "flat",
		} as const;
		const currentKey = sessionCacheKey({ ...roots, scope: "current" });
		const allKey = sessionCacheKey({ ...roots, scope: "all" });
		expect(getCachedSessionList(currentKey)?.map((s) => s.path)).toEqual([s2.path, sNew.path]);
		expect(getCachedSessionList(allKey)?.map((s) => s.path)).toEqual([s2.path, sNew.path]);

		// In-flight reader C resolving late must NOT republish deleted s1 back into shared cache.
		resolveStaleReader([s1, s2]);
		await flushMicrotasks();
		expect(getCachedSessionList(currentKey)?.map((s) => s.path)).toEqual([s2.path, sNew.path]);
		pickerB.dispose();
		pickerC.dispose();
	});

	it("encodes flat vs recursive and delimiter-containing keys without collision and bounds retained cache bytes (L2, M15)", () => {
		const agentDir = "/tmp/agent-root";
		const flatKey = sessionCacheKey({
			agentDir,
			scope: "all",
			cwdRoot: "/ws",
			sessionDirRoot: "/sessions",
			allSessionDirRoot: "/sessions",
			allScopeMode: "flat",
		});
		const recursiveKey = sessionCacheKey({
			agentDir,
			scope: "all",
			cwdRoot: "/ws",
			sessionDirRoot: "/sessions",
			allSessionDirRoot: "/sessions",
			allScopeMode: "recursive",
		});
		expect(flatKey).not.toBe(recursiveKey);

		const tupleA = sessionCacheKey({
			agentDir,
			scope: "current",
			cwdRoot: "/a::b",
			sessionDirRoot: "/c",
			allSessionDirRoot: "",
			allScopeMode: "recursive",
		});
		const tupleB = sessionCacheKey({
			agentDir,
			scope: "current",
			cwdRoot: "/a",
			sessionDirRoot: "b::/c",
			allSessionDirRoot: "",
			allScopeMode: "recursive",
		});
		expect(tupleA).not.toBe(tupleB);

		// M15: Oversized firstMessage/allMessagesText are clamped and inactive roots evict within key & byte ceilings.
		clearSessionListCacheForTests();
		const huge = "x".repeat(512_000);
		for (let i = 0; i < 30; i++) {
			const key = sessionCacheKey({
				agentDir,
				scope: "current",
				cwdRoot: `/ws-${i}`,
				sessionDirRoot: `/sess-${i}`,
				allSessionDirRoot: "",
				allScopeMode: "recursive",
			});
			const epoch = beginSessionListLoad(key);
			const raw = makeSession(`/sess-${i}/big.jsonl`, `big-${i}`, `/ws-${i}`, i);
			raw.firstMessage = huge;
			raw.allMessagesText = huge;
			expect(publishSessionListCache(key, epoch, [raw])).toBe(true);
			finishSessionListLoad(key);
			const cached = getCachedSessionList(key)!;
			expect(cached[0]!.firstMessage.length).toBeLessThanOrEqual(1024);
			expect(cached[0]!.allMessagesText.length).toBeLessThanOrEqual(4096);
		}
		const metrics = getSessionListCacheMetricsForTests();
		expect(metrics.keyCount).toBeLessThanOrEqual(24);
		expect(metrics.totalBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
		expect(metrics.epochCount).toBeLessThanOrEqual(24);
	});
});
