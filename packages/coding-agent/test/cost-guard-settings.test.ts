import { expect, it } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.ts";

it("keeps legacy cost limits dormant and normalizes explicit choices before persistence", async () => {
	const settings = SettingsManager.inMemory({ costGuard: { maxTurnUsd: 1.25 } });
	expect(settings.getCostGuardSettings()).toEqual({ enabled: false, maxTurnUsd: 1.25, action: "warn" });
	const enabled = { enabled: true, maxTurnUsd: 1.25, action: "downgrade" } as const;
	settings.setProjectTrusted(false);
	expect(() => settings.setCostGuardSettings(enabled, "project")).toThrow("Project is not trusted");
	expect(settings.getCostGuardSettings().enabled).toBe(false);
	for (const limit of [1.25, 0, -1, Number.NaN, Infinity]) {
		settings.setCostGuardSettings({ ...enabled, maxTurnUsd: limit });
		await settings.flush();
		const expected = { ...enabled, maxTurnUsd: limit === 1.25 ? 1.25 : 0 };
		expect(settings.getGlobalSettings().costGuard).toEqual(expected);
		expect(settings.getCostGuardSettings()).toEqual(expected);
	}
});
