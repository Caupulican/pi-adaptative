import { expect, it, vi } from "vitest";
import { resolveToolRepairSettings } from "../src/core/tool-repair-settings.ts";
import { comparePackageVersions, getLatestPiRelease, isNewerPackageVersion } from "../src/utils/version-check.ts";

it("orders numeric parts by value, not by text", () => {
	expect(comparePackageVersions("0.105.24", "0.105.9")).toBe(1);
	expect(comparePackageVersions("0.105.9", "0.105.24")).toBe(-1);
});

it("orders prerelease identifiers by the SemVer rules", () => {
	expect(comparePackageVersions("0.106.0-rc.10", "0.106.0-rc.9")).toBe(1);
	expect(comparePackageVersions("0.106.0-alpha", "0.106.0-alpha.1")).toBe(-1);
	expect(comparePackageVersions("0.106.0-alpha.1", "0.106.0-beta")).toBe(-1);
	expect(comparePackageVersions("0.106.0-1", "0.106.0-alpha")).toBe(-1);
	expect(comparePackageVersions("0.106.0", "0.106.0-rc.1")).toBe(1);
});

it("treats equal versions as neither newer nor older", () => {
	expect(comparePackageVersions("0.105.24", "0.105.24")).toBe(0);
	expect(isNewerPackageVersion("0.105.24", "0.105.24")).toBe(false);
});

it("never calls an unparsable version newer", () => {
	expect(comparePackageVersions("nightly", "0.105.24")).toBeUndefined();
	expect(isNewerPackageVersion("nightly", "0.105.24")).toBe(false);
	expect(isNewerPackageVersion("0.105.24", "nightly")).toBe(false);
	for (const malformed of ["v0.106.0-rc..1", "v00.106.0", "v0.106.0-rc.01", "v0.106.0+"]) {
		expect(comparePackageVersions(malformed, "0.105.24")).toBeUndefined();
		expect(isNewerPackageVersion(malformed, "0.105.24")).toBe(false);
	}
});

it("orders integers beyond the number precision limit", () => {
	expect(comparePackageVersions("1.0.0-9007199254740993", "1.0.0-9007199254740992")).toBe(1);
	expect(comparePackageVersions("9007199254740993.0.0", "9007199254740992.0.0")).toBe(1);
});

it("uses the documented offline flags while tool switches also recognize trimmed on", async () => {
	const fetchRelease = vi.fn(async () => Response.json({ tag_name: "v1.0.0" }));
	vi.stubGlobal("fetch", fetchRelease);
	try {
		for (const value of ["1", "TRUE", "Yes", "0", "false", " on "]) {
			vi.stubEnv("PI_OFFLINE", value);
			vi.stubEnv("PI_TOOL_REPAIR_TEACH_DISABLED", value);
			fetchRelease.mockClear();
			await getLatestPiRelease("0.9.0");
			const online = ["0", "false", " on "].includes(value);
			expect(fetchRelease).toHaveBeenCalledTimes(online ? 1 : 0);
			expect(resolveToolRepairSettings({}).teach).toBe(online && value !== " on ");
		}
	} finally {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	}
});
