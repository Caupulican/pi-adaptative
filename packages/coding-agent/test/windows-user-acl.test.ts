import { afterEach, expect, it, vi } from "vitest";
import { assertWindowsCurrentUserOnly, parseWindowsAclEntries } from "../src/core/util/windows-user-acl.ts";

const { realpath, icacls } = vi.hoisted(() => ({ realpath: vi.fn(), icacls: vi.fn() }));
vi.mock("node:fs", async (load) => ({
	...(await load<typeof import("node:fs")>()),
	realpathSync: { native: realpath },
}));
vi.mock("node:child_process", async (load) => ({
	...(await load<typeof import("node:child_process")>()),
	spawnSync: icacls,
}));
vi.mock("node:os", async (load) => ({
	...(await load<typeof import("node:os")>()),
	userInfo: () => ({ username: "fixture" }),
}));

const shortName = "C:\\Users\\FIXTUR~1\\AppData\\Local\\Temp\\private data";
const longName = "C:\\Users\\fixture admin\\AppData\\Local\\Temp\\private data";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetAllMocks();
});

it("uses the long form for both the ACL lookup and the echoed path, including spaces and case differences", () => {
	vi.stubEnv("USERDOMAIN", "HOST");
	realpath.mockReturnValue(longName);
	icacls.mockReturnValue({ status: 0, stdout: `${longName.toUpperCase()} HOST\\fixture:(OI)(CI)(F)\r\n` });
	assertWindowsCurrentUserOnly(shortName);
	expect(realpath).toHaveBeenCalledWith(shortName);
	expect(icacls).toHaveBeenCalledWith(expect.any(String), [longName], expect.anything());
});

it.each(["HOST\\other", "OTHER\\fixture", "BUILTIN\\Users"])("continues to refuse access for %s", (principal) => {
	vi.stubEnv("USERDOMAIN", "HOST");
	realpath.mockReturnValue(longName);
	icacls.mockReturnValue({ status: 0, stdout: `${longName} HOST\\fixture:(F)\r\n    ${principal}:(I)(RX)\r\n` });
	expect(() => assertWindowsCurrentUserOnly(shortName)).toThrow("another principal");
});

it("keeps unrecognized entries from disappearing behind a valid owner grant", () => {
	expect(() => parseWindowsAclEntries(`${longName} HOST\\fixture:(F)\n    unexpected:(??? )`, longName)).toThrow(
		"unknown rights",
	);
});
