import { expect, it } from "vitest";
import { isMutatingToolCall, isProvablyObservationalToolCall } from "../src/core/model-router/tool-escalation.ts";
import { readOnlyShellPrograms, readOnlyShellViolation } from "../src/kernel/tool-contracts/read-only-shell-policy.ts";

it.each(["-e", "-u", "-eu", "-o errexit -o nounset", "-euo pipefail"])(
	"recognizes error-handling set options in a reproduction (%s)",
	(options) => {
		const command = `set ${options}\ncd .\nprintf '%s\\n' source\nrg -n match source.ts\ngit diff -- source.ts`;
		expect(readOnlyShellPrograms(command)).toEqual(["set", "cd", "printf", "rg", "git"]);
		expect(isProvablyObservationalToolCall("bash", { command })).toBe(true);
	},
);

it.each([
	"set",
	"set -o",
	"set -- private",
	"set positional",
	"set -e positional",
	"set +e",
	"set -x",
	"set -v",
	"set -f",
	"set -C",
	"set -o xtrace",
	"set -oe pipefail",
	"set -e && printf x > result",
	"set -eu && git push",
	"set -o $(printf %s pipefail)",
	"./set -e",
	"git ls-remote --upload-pack=touch origin",
	"git ls-remote --u=touch origin",
	"git ls-remote --exec=touch origin",
	"git ls-remote --exe=touch origin",
	"git ls-remote --receive-p=touch origin",
	"git ls-remote ext::sh%20-c%20id",
	"git ls-remote helper::url",
])("does not treat %s as read-only", (command) => {
	expect(readOnlyShellPrograms(command)).toBeUndefined();
});

it("treats read-only git ls-remote queries as observational while keeping network and sed/awk guards", () => {
	const command = "git ls-remote --exit-code origin refs/heads/main";
	expect(readOnlyShellPrograms(command)).toEqual(["git"]);
	expect(readOnlyShellPrograms("git ls-remote https://github.com/org/repo.git")).toEqual(["git"]);
	expect(isProvablyObservationalToolCall("bash", { command })).toBe(true);
	expect(isProvablyObservationalToolCall("bash", { command: "sed 's/a/b/' file.txt" })).toBe(false);
	expect(isProvablyObservationalToolCall("bash", { command: "awk '{print $1}' file.txt" })).toBe(false);
	expect(
		readOnlyShellViolation(command, process.cwd(), {
			lane: {
				network: false,
				scratchRoots: [],
				homeDir: process.cwd(),
				cdPath: [],
				harnessStoragePaths: [],
				confined: false,
				isDeniedPath: () => false,
			},
		}),
	).toContain("reaches the network");
});

it("keeps a read-like name distinct from a declared observation and an explicit mutation", () => {
	expect(isMutatingToolCall("read_custom")).toBe(false);
	expect(isProvablyObservationalToolCall("read_custom")).toBe(false);
	expect(isMutatingToolCall("read_and_write")).toBe(true);
	expect(isProvablyObservationalToolCall("read_and_write", {}, true)).toBe(true);
	expect(isMutatingToolCall("read_and_write", {}, true)).toBe(false);
});

it.each([
	"gh --version",
	"gh -v",
	"gh version",
	"gh status",
	"gh auth status",
	"gh run view 123",
	"gh run list --limit 5",
	"gh pr view 42 --json title",
	"gh pr list",
	"gh pr checks 42",
	"gh pr diff 42",
	"gh pr status",
	"gh issue view 7",
	"gh release list",
	"gh workflow view ci.yml",
	"gh repo view org/repo",
	"gh api repos/org/repo/actions/runs/123",
	"gh api -X GET repos/org/repo/pulls/1",
	"gh api --method HEAD repos/org/repo/releases",
	"gh api -q .status repos/org/repo/actions/runs/123",
	"gh api -iXGET repos/o/r",
	"gh api -iq .name repos/o/r",
])("admits read-only gh command: %s", (command) => {
	expect(readOnlyShellPrograms(command)).toEqual(["gh"]);
	expect(readOnlyShellViolation(command, process.cwd())).toBeUndefined();
});

it.each([
	"gh auth status -t",
	"gh auth status --show-token",
	"gh pr view 42 --web",
	"gh pr view 42 -w",
	"gh run view 123 --watch",
	"gh run watch 123",
	"gh pr checks 42 --watch",
	"gh api -X POST repos/org/repo/issues",
	"gh api -f title=hi repos/org/repo/issues",
	"gh api -F count=1 repos/org/repo/issues",
	"gh api --field a=b repos/org/repo/issues",
	"gh api --raw-field a=b repos/org/repo/issues",
	"gh api --input payload.json repos/org/repo/issues",
	"gh api --hostname evil.example repos/org/repo",
	"gh api --jq 'import \"x\"; .' repos/org/repo",
	"gh api graphql",
	"gh api https://api.github.com/repos/org/repo",
	"gh api repos/org/repo extra",
	"gh pr create --title x",
	"gh api -iXPOST repos/o/r",
	"gh api -ifx=1 repos/o/r",
	"gh api -iFdata=@/etc/passwd repos/o/r",
	"gh auth status -at",
	"gh auth status -t=true",
	"gh pr view 1 -cw",
	"gh api repos/o/r --jq env",
	"gh api repos/o/r --jq '$ENV'",
	"gh api ./graphql",
	"gh api repos/o/r/../../graphql",
])("rejects unsafe gh command: %s", (command) => {
	expect(readOnlyShellViolation(command, process.cwd())).toBeTruthy();
});

it("rejects gh in confined worker lanes", () => {
	expect(
		readOnlyShellViolation("gh pr view 42", process.cwd(), {
			lane: {
				network: true,
				scratchRoots: [],
				homeDir: process.cwd(),
				cdPath: [],
				harnessStoragePaths: [],
				confined: true,
				isDeniedPath: () => false,
			},
		}),
	).toContain("confined");
});
