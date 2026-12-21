import { describe, expect, it } from "vitest";
import { ANTIGRAVITY_CLIENT_CONFIG } from "../src/providers/antigravity-client-config.generated.ts";
import { antigravityHeaders, REVIEWED_ANTIGRAVITY_INSTALLATIONS } from "../src/utils/antigravity.ts";

describe("Antigravity installed identity", () => {
	it("admits AGY 1.6.1 only for its reviewed digest and keeps the user-agent shape", () => {
		const current = REVIEWED_ANTIGRAVITY_INSTALLATIONS.find((row) => row.version === "1.6.1");
		expect(current).toEqual({
			version: "1.6.1",
			sha256: "93a2c733b736b700109b4efe9455e553fd97727d69f3dd3974cda0229b899a57",
		});
		expect(ANTIGRAVITY_CLIENT_CONFIG).toEqual({
			version: "1.6.1",
			userAgentPrefix: "antigravity/cli/1.6.1",
		});
		const changed = `${current!.sha256.slice(0, -1)}0`;
		expect(REVIEWED_ANTIGRAVITY_INSTALLATIONS.some((row) => row.sha256 === changed)).toBe(false);
		expect(antigravityHeaders("token", { platform: "linux", arch: "x64" })["User-Agent"]).toBe(
			"antigravity/cli/1.6.1 (aidev_client; os_type=linux; arch=amd64; auth_method=consumer)",
		);
		expect(antigravityHeaders("token", { platform: "linux", arch: "x64" })["X-Aicode-Account-Track"]).toBe(
			"consumer",
		);
	});
});
