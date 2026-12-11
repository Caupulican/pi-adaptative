import { expect, it } from "vitest";
import { comparePackageVersions, isNewerPackageVersion } from "../src/utils/version-check.ts";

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
