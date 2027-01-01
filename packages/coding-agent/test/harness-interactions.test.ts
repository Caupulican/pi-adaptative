/**
 * Four Vitest entry files run composed journeys in separate forks. This file (harness-interactions.test.ts)
 * runs journey 1 with System One on, and harness-interactions-standalone-off.test.ts runs it with System One off.
 * harness-interactions-orchestration.test.ts and harness-interactions-plans-fleet.test.ts run the other journeys.
 * Each fork has its own lockfileFs.current and V8 heap. Phases under ./fixtures/harness/journeys/ run together
 * in their journey's world.
 */

import "./fixtures/harness/builtin-install.ts";
import { describe, expect, it } from "vitest";
import { workerAuthorIdentity } from "../src/core/autonomy/worker-git-identity.ts";
import { workerMachinePathRoots } from "../src/core/util/worker-machine-scope.ts";
import { canonicalPathScopeIdentity } from "../src/kernel/path-scope.ts";
import { runJourney1, STANDALONE_TIMEOUT_MS } from "./fixtures/harness/journeys/journey-1.ts";
import { VirtualGit } from "./fixtures/harness/session-fixture.ts";
import { VirtualFileSystem } from "./fixtures/harness/virtual-io.ts";

it("models scoped worker commits in virtual Git without consuming unrelated index entries", () => {
	const io = new VirtualFileSystem();
	const git = new VirtualGit(io, io.cwd);
	git.configureIdentity("owner@example.invalid");
	const selected = "one file.ts";
	git.initialize("main", { [selected]: "original", "other.ts": "original" });
	io.seed(selected, "reviewed");
	io.seed("other.ts", "pending");
	const run = (...args: string[]) => {
		const result = git.run(args, io.cwd);
		expect(result.code, result.stderr).toBe(0);
		return result.stdout;
	};
	const status = run(
		"--no-optional-locks",
		"-c",
		"core.fsmonitor=false",
		"status",
		"--porcelain=v2",
		"--branch",
		"-z",
		"--no-renames",
		"--untracked-files=no",
		"--ignore-submodules=none",
	);
	expect(status).toContain("# branch.head main\0");
	expect(status).toContain(` ${selected}\0`);
	const author = workerAuthorIdentity("worker-one");
	run("--literal-pathspecs", "commit", "-m", "reviewed", "--author", author, "--only", "--", selected);
	expect(run("log", "--fixed-strings", `--author=${author}`, "--format=%s")).toBe("reviewed\n");
	expect(run("show", `HEAD:${selected}`)).toBe("reviewed");
	expect(run("diff", "--name-only", "-z", "--")).toBe("other.ts\0");
	expect(run("diff", "--cached", "--name-only", "-z", "--")).toBe("");
	run("--literal-pathspecs", "add", "--", "other.ts");
	io.seed(selected, "revision");
	run("--literal-pathspecs", "commit", "-m", "revision", "--only", "--", selected);
	expect(run("show", "HEAD:other.ts")).toBe("original");
	expect(run("diff", "--cached", "--name-only", "-z", "--")).toBe("other.ts\0");
});

it.skipIf(process.platform !== "win32")(
	"resolves the reservation drive spelling in the seeded virtual namespace",
	() => {
		const io = new VirtualFileSystem("D:\\harness\\project");
		io.seed("C:\\tools\\runtime.exe", "virtual runtime");
		const drives = workerMachinePathRoots(io.cwd, "win32", (root) => io.existsSync(root));
		expect(drives).toEqual(["C:\\", "D:\\"]);
		for (const drive of drives) expect(io.realpathSync(canonicalPathScopeIdentity(drive))).toBe(drive);
		expect(io.readFileSync("c:\\tools\\runtime.exe", "utf8")).toBe("virtual runtime");
		expect(io.existsSync("c:\\tools\\absent.exe")).toBe(false);
		const scope = canonicalPathScopeIdentity(io.cwd);
		expect(io.realpathSync(scope)).toBe(io.cwd);
		io.seed("marker", "held");
		io.symlinkSync(`${scope}\\marker`, "linked");
		expect(io.readFileSync("linked", "utf8")).toBe("held");
		expect(io.existsSync(`${scope}\\absent`)).toBe(false);
		expect(() => io.realpathSync("e:\\")).toThrow(/ENOENT/);
	},
);

describe("Adaptive harness composed journeys", () => {
	it(
		"standalone root conversation: greeting, task with tools and memory, compaction, queued input, continuation",
		() => runJourney1([true]),
		STANDALONE_TIMEOUT_MS,
	);
});
