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
