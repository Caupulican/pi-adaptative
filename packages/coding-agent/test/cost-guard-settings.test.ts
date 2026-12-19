import { getModel } from "@caupulican/pi-ai/models";
import { expect, it } from "vitest";
import { CostGuardController } from "../src/core/cost-guard-controller.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";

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

it("only lowers an over-budget turn when the provider will use less effort", () => {
	const guard = new CostGuardController({
		getSettings: () => ({ enabled: true, maxTurnUsd: 0.001, action: "downgrade" }),
		getCompactionReserveTokens: () => 4096,
		getSpawnedMeteredUsd: () => 0,
		isUnmeteredSubscription: () => false,
	});
	const claude = getModel("anthropic", "claude-opus-5-5")!;
	for (const api of ["anthropic-messages", "bedrock-converse-stream"] as const) {
		const model = { ...claude, api };
		expect(guard.resolveRequestReasoning(model, { messages: [] }, "low", undefined)).toBe("low");
		expect(guard.getLastDecision()?.over).toBe(true);
		expect(guard.resolveRequestReasoning(model, { messages: [] }, "medium", undefined)).toBe("low");
	}
	const astra = { ...getModel("openai-codex", "gpt-6.3-astra")!, cost: claude.cost };
	expect(guard.resolveRequestReasoning(astra, { messages: [] }, "ultra", undefined)).toBe("high");
	expect(guard.resolveRequestReasoning(astra, { messages: [] }, "persistent", undefined)).toBe("persistent");
});
