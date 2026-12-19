import { Container, getCapabilities, getKeybindings, setCapabilities, setKeybindings, TUI } from "@caupulican/pi-tui";
import { expect, it, vi } from "vitest";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { runStandaloneScreen } from "../src/modes/interactive/standalone/standalone-screen.ts";

it("stops input inside the first completion before another batched key can run", async () => {
	const capabilities = getCapabilities();
	const keys = getKeybindings();
	const stop = vi.spyOn(TUI.prototype, "stop").mockImplementation(() => {});
	vi.spyOn(TUI.prototype, "requestRender").mockImplementation(() => {});
	let finish!: (value: string) => void;
	let stopsBeforeSecondKey = 0;
	vi.spyOn(TUI.prototype, "start").mockImplementation(() => {
		finish("cancel");
		stopsBeforeSecondKey = stop.mock.calls.length;
		finish("select");
	});
	try {
		const result = await runStandaloneScreen<string>(SettingsManager.inMemory(), (_ui, done) => {
			finish = done;
			const component = new Container();
			return { component, focus: component };
		});
		expect(result).toBe("cancel");
		expect(stopsBeforeSecondKey).toBe(1);
		expect(stop).toHaveBeenCalledTimes(1);
	} finally {
		vi.restoreAllMocks();
		setCapabilities(capabilities);
		setKeybindings(keys);
	}
});
