import { afterEach, expect, it, vi } from "vitest";
import { assertWindowsCurrentUserOnly, restrictWindowsToCurrentUser } from "../src/core/util/windows-user-acl.ts";

const native = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (load) => ({
	...(await load<typeof import("node:child_process")>()),
	spawnSync: native,
}));

const target = "C:\\Users\\FIXTUR~1\\AppData\\Local\\Temp\\private [O'Brien] ü";
const account = "S-1-5-21-123-456-789-1001";
const other = "S-1-5-21-900-800-700-1001";
const grant = `AccessAllowed ${account}`;
afterEach(() => vi.resetAllMocks());

it.each(["check", "file", "directory"])(
	"passes literal paths separately and verifies a %s operation by SID",
	(mode) => {
		native.mockReturnValue({ status: 0, stdout: [account, grant, `AccessDenied ${other}`].join("\r\n") });
		if (mode === "check") assertWindowsCurrentUserOnly(target);
		else restrictWindowsToCurrentUser(target, mode === "directory");
		expect(native).toHaveBeenCalledTimes(1);
		const [, args, options] = native.mock.calls[0]!;
		expect(args.join(" ")).not.toContain(target);
		expect(options.env).toMatchObject({ PI_ACL_MODE: mode, PI_ACL_TARGET: target });
	},
);

it.each([`AccessAllowed ${other}`, "AccessAllowed S-1-5-32-545", `Unknown ${account}`, "unreadable"])(
	"refuses a foreign or unsupported access entry alongside the current account (%s)",
	(entry) => {
		native.mockReturnValue({ status: 0, stdout: [account, grant, entry].join("\r\n") });
		expect(() => assertWindowsCurrentUserOnly(target)).toThrow("another principal");
	},
);

it.each(["", account, `${account}\nAccessDenied ${account}`, "unknown\nAccessAllowed unknown"])(
	"requires an explicit, readable current-account grant (%s)",
	(stdout) => {
		native.mockReturnValue({ status: 0, stdout });
		expect(() => assertWindowsCurrentUserOnly(target)).toThrow("No current-account grant");
	},
);

it("rejects failed verification even if partial output includes a grant", () => {
	native.mockReturnValue({ status: 1, stdout: `${account}\n${grant}` });
	expect(() => restrictWindowsToCurrentUser(target, true)).toThrow("could not check");
});
