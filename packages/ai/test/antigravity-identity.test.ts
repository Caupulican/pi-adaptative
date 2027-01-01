import { describe, expect, it } from "vitest";
import { ANTIGRAVITY_CLIENT_CONFIG } from "../src/providers/antigravity-client-config.generated.ts";
import { antigravityHeaders, REVIEWED_ANTIGRAVITY_INSTALLATIONS } from "../src/utils/antigravity.ts";

describe("Antigravity installed identity", () => {
	it("admits AGY 1.6.7 only for its reviewed digest and keeps the user-agent shape", () => {
		const current = REVIEWED_ANTIGRAVITY_INSTALLATIONS.find((row) => row.version === "1.6.7");
		expect(current).toEqual({
			version: "1.6.7",
			sha256: "aecc6f5f38c7b8176a3b8ce4e5bf43f400a07a23d81cd892cb24cfcf73ab2eb6",
		});
		expect(ANTIGRAVITY_CLIENT_CONFIG).toEqual({
			version: "1.6.7",
			userAgentPrefix: "antigravity/cli/1.6.7",
		});
		const changed = `${current!.sha256.slice(0, -1)}0`;
		expect(REVIEWED_ANTIGRAVITY_INSTALLATIONS.some((row) => row.sha256 === changed)).toBe(false);
		expect(antigravityHeaders("token", { platform: "linux", arch: "x64" })["User-Agent"]).toBe(
			"antigravity/cli/1.6.7 (aidev_client; os_type=linux; arch=amd64; auth_method=consumer)",
		);
	});
});
