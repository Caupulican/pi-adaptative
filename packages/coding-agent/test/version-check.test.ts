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
	const fetchRelease = vi.fn(
		async () =>
			new Response(null, {
				status: 302,
				headers: { location: "https://github.com/Caupulican/pi-adaptative/releases/tag/v1.0.0" },
			}),
	);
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

it("prefers the GitHub releases redirect and falls back to the authenticated REST API", async () => {
	const fetchMock = vi.fn();
	vi.stubGlobal("fetch", fetchMock);
	try {
		vi.stubEnv("PI_OFFLINE", "0");
		vi.stubEnv("GITHUB_TOKEN", "test-token-123");
		fetchMock.mockResolvedValueOnce(
			new Response(null, {
				status: 302,
				headers: { location: "https://github.com/Caupulican/pi-adaptative/releases/tag/v2.1.0" },
			}),
		);
		expect(await getLatestPiRelease("2.0.0")).toEqual({ version: "2.1.0" });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://github.com/Caupulican/pi-adaptative/releases/latest");

		fetchMock.mockClear();
		fetchMock
			.mockResolvedValueOnce(new Response(null, { status: 500 }))
			.mockResolvedValueOnce(Response.json({ tag_name: "v2.2.0", body: "notes" }));
		expect(await getLatestPiRelease("2.0.0")).toEqual({
			version: "2.2.0",
			packageName: undefined,
			note: "notes",
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
			"https://api.github.com/repos/Caupulican/pi-adaptative/releases/latest",
		);
		const headers = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>;
		expect(headers.Authorization).toBe("Bearer test-token-123");
	} finally {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	}
});
