import { expect, it } from "vitest";
import { readOnlyShellPrograms } from "../src/core/model-router/read-only-shell-policy.ts";
import { isProvablyObservationalToolCall } from "../src/core/model-router/tool-escalation.ts";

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
])("does not treat %s as read-only", (command) => {
	expect(readOnlyShellPrograms(command)).toBeUndefined();
});
