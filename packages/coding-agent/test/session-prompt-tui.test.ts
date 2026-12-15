import { stripVTControlCharacters } from "node:util";
import { beforeAll, expect, it } from "vitest";
import { interfaceLanguage, setInterfaceLanguage } from "../src/core/language/interface-text.ts";
import { ROUTINE_SESSION_PROMPT_TYPE } from "../src/kernel/session/parent-input-custom-types.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

beforeAll(() => initTheme("dark"));

it("shows a localized scheduled check without exposing its prompt or parent metadata", async () => {
	const previous = interfaceLanguage();
	try {
		for (const [language, expected] of [
			["en", "Scheduled check due · daily-check"],
			["pt-BR", "Verificação agendada pendente · daily-check"],
		] as const) {
			await setInterfaceLanguage(language);
			const component = new CustomMessageComponent({
				role: "custom",
				customType: ROUTINE_SESSION_PROMPT_TYPE,
				content: "private prompt",
				display: true,
				timestamp: 1,
				details: { parentInput: { deliveryId: "private metadata" }, originalDetails: { routineId: "daily-check" } },
			});
			const text = component.render(120).map(stripVTControlCharacters).join("\n");
			expect(text).toContain(expected);
			expect(text).not.toContain("private prompt");
			expect(text).not.toContain("private metadata");
			component.setExpanded(true);
			expect(component.render(120).map(stripVTControlCharacters).join("\n")).toContain(expected);
		}
		await setInterfaceLanguage("en");
		const invalid = new CustomMessageComponent({
			role: "custom",
			customType: ROUTINE_SESSION_PROMPT_TYPE,
			content: "private prompt",
			display: true,
			timestamp: 1,
			details: { routineId: "bad\nsecret" },
		});
		const text = invalid.render(120).map(stripVTControlCharacters).join("\n");
		expect(text).toContain("Scheduled check due");
		expect(text).not.toContain("secret");
		expect(text).not.toContain("private prompt");
	} finally {
		await setInterfaceLanguage(previous);
	}
});

it("keeps ordinary routine result summaries", async () => {
	const previous = interfaceLanguage();
	try {
		await setInterfaceLanguage("en");
		const component = new CustomMessageComponent({
			role: "custom",
			customType: "routine-completion",
			content: "private report",
			display: true,
			timestamp: 1,
			details: { routineId: "daily-check", outcome: "succeeded" },
		});
		const text = component.render(120).map(stripVTControlCharacters).join("\n");
		expect(text).toContain("Routine daily-check succeeded");
		expect(text).not.toContain("private report");
	} finally {
		await setInterfaceLanguage(previous);
	}
});
