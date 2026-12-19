import { stripVTControlCharacters } from "node:util";
import { getKeybindings, setKeybindings, type TUI, wrapBracketedPaste } from "@caupulican/pi-tui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/util/keybindings.ts";
import { LoginDialogComponent } from "../src/modes/interactive/components/login-dialog.ts";
import { keyText } from "../src/presentation/keybinding-hints.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";
import { copyToClipboard } from "../src/utils/clipboard.ts";

vi.mock("../src/utils/clipboard.ts", () => ({ copyToClipboard: vi.fn(), readClipboardText: vi.fn() }));
vi.mock("../src/utils/open-browser.ts", () => ({ openBrowser: vi.fn() }));

const originalBindings = getKeybindings();
const url = "https://example.com/authorize";

beforeEach(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
	vi.mocked(copyToClipboard).mockReset().mockResolvedValue(undefined);
});

afterEach(() => setKeybindings(originalBindings));

function login(requestRender = vi.fn()) {
	const tui = { requestRender } as unknown as TUI;
	return new LoginDialogComponent(tui, "test", vi.fn());
}

it("advertises copy only for the primary URL and ignores Kitty key releases", () => {
	const dialog = login();
	const manual = "https://example.com/manual";
	dialog.showAuth(url, undefined, manual);
	const lines = dialog.render(120).map(stripVTControlCharacters);
	const primary = lines.findIndex((line) => line.includes(url));
	const secondary = lines.findIndex((line) => line.includes(manual));
	expect(primary).toBeGreaterThanOrEqual(0);
	expect(secondary).toBeGreaterThan(primary);
	expect(lines[primary + 1]).toContain("c to copy URL");
	expect(lines[secondary + 1]).toContain("click to open");
	expect(lines[secondary + 1]).not.toContain("copy");
	dialog.handleInput("c");
	dialog.handleInput("\x1b[99;1:3u");
	expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith(url);
});

it.each(["c", "C"])("keeps a leading %s in manual input and copies with the configured binding", async (first) => {
	const dialog = login();
	dialog.showAuth(url);
	const result = dialog.showManualInput("Enter code");
	expect(dialog.render(120).join("\n")).toContain(`${keyText("app.conversation.copy")} to copy URL`);
	for (const char of `${first}1234`) dialog.handleInput(char);
	expect(copyToClipboard).not.toHaveBeenCalled();
	dialog.handleInput("\x1bc");
	dialog.handleInput("\x1b[99;3:3u");
	expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith(url);
	dialog.handleInput("\x1b[<0;10;4M");
	dialog.handleInput(wrapBracketedPaste("code"));
	dialog.handleInput("\r");
	await expect(result).resolves.toBe(`${first}1234code`);
	expect(dialog.render(120).join("\n")).toContain("c to copy URL");
});

it("keeps a printable copy binding available for typing throughout a manual prompt", async () => {
	setKeybindings(new KeybindingsManager({ "app.conversation.copy": "c" }));
	const dialog = login();
	dialog.showAuth(url);
	const result = dialog.showManualInput("Enter code");
	expect(dialog.render(120).join("\n")).not.toContain("to copy URL");
	for (const char of "c1234") dialog.handleInput(char);
	dialog.handleInput("\r");
	await expect(result).resolves.toBe("c1234");
	expect(copyToClipboard).not.toHaveBeenCalled();
	dialog.handleInput("c");
	expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith(url);
});

it.each(["c", "C", "\x1bc"])("copies the device verification URI with %j", async (key) => {
	const dialog = login();
	dialog.showDeviceCode({ verificationUri: url, userCode: "ABCD" });
	dialog.handleInput(key);
	expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith(url);
	const result = dialog.showManualInput("Paste code");
	dialog.handleInput("code-from-browser");
	dialog.handleInput("\r");
	await expect(result).resolves.toBe("code-from-browser");
});

it("keeps the newest copy result when the same login URL is copied twice", async () => {
	const older = Promise.withResolvers<void>();
	vi.mocked(copyToClipboard).mockReturnValueOnce(older.promise).mockRejectedValueOnce(new Error("latest failure"));
	const render = vi.fn();
	const dialog = login(render);
	dialog.showAuth(url);
	dialog.handleInput("c");
	dialog.handleInput("c");
	await Promise.resolve();
	expect(dialog.render(120).join("\n")).toContain("latest failure");
	render.mockClear();
	older.resolve();
	await Promise.resolve();
	expect(render).not.toHaveBeenCalled();
	expect(dialog.render(120).join("\n")).toContain("latest failure");
});

it("drops a late clipboard error after the login address changes", async () => {
	const copy = Promise.withResolvers<void>();
	vi.mocked(copyToClipboard).mockReturnValueOnce(copy.promise);
	const dialog = login();
	dialog.showAuth(url);
	dialog.handleInput("c");
	dialog.showDeviceCode({ verificationUri: "https://example.com/device", userCode: "ABCD" });
	copy.reject(new Error("clipboard unavailable"));
	await Promise.resolve();
	expect(dialog.render(100).join("\n")).not.toContain("clipboard unavailable");
});

it("ignores a clipboard completion after the dialog closes", async () => {
	const copy = Promise.withResolvers<void>();
	vi.mocked(copyToClipboard).mockReturnValueOnce(copy.promise);
	const render = vi.fn();
	const dialog = login(render);
	dialog.showAuth(url);
	dialog.handleInput("c");
	dialog.close();
	render.mockClear();
	copy.resolve();
	await Promise.resolve();
	expect(render).not.toHaveBeenCalled();
	expect(dialog.render(120).join("\n")).not.toContain("Copied login URL");
});

it("settles a pending prompt on close without aborting authentication", async () => {
	const dialog = login();
	const result = dialog.showPrompt("Enter code");
	dialog.close();
	await expect(result).rejects.toThrow("Login dialog closed");
	expect(dialog.signal.aborted).toBe(false);
});

it("aborts authentication and rejects the pending prompt on cancellation", async () => {
	const dialog = login();
	const result = dialog.showPrompt("Enter code");
	dialog.cancel();
	await expect(result).rejects.toThrow("Login cancelled");
	expect(dialog.signal.aborted).toBe(true);
});

it("keeps the replacement prompt editable after superseding a pending prompt", async () => {
	const dialog = login();
	dialog.showAuth(url);
	const previous = dialog.showPrompt("First code");
	const current = dialog.showPrompt("Second code");
	await expect(previous).rejects.toThrow("Login input superseded");
	dialog.handleInput("c");
	dialog.handleInput("\r");
	await expect(current).resolves.toBe("c");
	expect(copyToClipboard).not.toHaveBeenCalled();
});
