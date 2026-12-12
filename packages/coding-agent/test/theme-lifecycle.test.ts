import { EventEmitter } from "node:events";
import { type FSWatcher, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ENV_AGENT_DIR, getCustomThemesDir, getThemesDir } from "../src/config.ts";
import {
	initTheme,
	onThemeChange,
	setRegisteredThemes,
	setTheme,
	stopThemeWatcher,
} from "../src/presentation/theme/theme.ts";
import { getEditorTheme, getMarkdownTheme, getSettingsListTheme, theme } from "../src/presentation/theme-model.ts";
import { fsWatchSeam } from "../src/utils/fs-watch.ts";

it("keeps initialization silent and rejects stale reloads and errors across same-name theme changes", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-theme-"));
	const changed = vi.fn();
	const watchers: FSWatcher[] = [];
	vi.stubEnv(ENV_AGENT_DIR, root);
	vi.useFakeTimers();
	vi.spyOn(fsWatchSeam, "watchPath").mockImplementation((_dir, _options, listener) => {
		const watcher = Object.assign(new EventEmitter(), { close: vi.fn() }) as unknown as FSWatcher;
		watcher.on("change", listener);
		watchers.push(watcher);
		return watcher;
	});
	try {
		mkdirSync(getCustomThemesDir(), { recursive: true });
		const file = join(getCustomThemesDir(), "local.json");
		const data = JSON.parse(readFileSync(join(getThemesDir(), "dark.json"), "utf8"));
		data.name = "local";
		delete data.colors.inlineCodeBg;
		writeFileSync(file, JSON.stringify(data));
		onThemeChange(changed);
		initTheme("local", true);
		const markdown = getMarkdownTheme();
		const editor = getEditorTheme();
		const settings = getSettingsListTheme();
		expect(markdown.code("x")).toBe(theme.fg("mdCode", "x"));
		expect(changed).not.toHaveBeenCalled();
		watchers[0]!.emit("change", "rename", "local.json");
		expect(setTheme("local", true).success).toBe(true);
		expect(changed).toHaveBeenCalledOnce();
		expect(watchers[0]!.close).toHaveBeenCalledOnce();
		watchers[0]!.emit("error", new Error("stale watcher"));
		watchers[0]!.emit("change", "change", "local.json");
		vi.advanceTimersByTime(100);
		expect(changed).toHaveBeenCalledOnce();
		expect(watchers[1]!.close).not.toHaveBeenCalled();

		data.colors.inlineCodeBg = "#102030";
		writeFileSync(file, JSON.stringify(data));
		watchers[1]!.emit("change", "change", "local.json");
		watchers[1]!.emit("change", "rename", null);
		vi.advanceTimersByTime(99);
		expect(changed).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(1);
		expect(changed).toHaveBeenCalledTimes(2);
		expect(markdown.code("x")).toBe(theme.bg("inlineCodeBg", theme.fg("mdCode", " x ")));
		expect(editor.selectList.selectedText("x")).toBe(settings.selectedRow!(theme.fg("accent", "x")));
		expect(editor.code!.plain!("x")).toBe(markdown.codeBlock("x"));

		expect(setTheme("missing", true).success).toBe(false);
		expect(watchers[1]!.close).toHaveBeenCalledOnce();
		expect(theme.name).toBe("dark");
		expect(changed).toHaveBeenCalledTimes(2);
	} finally {
		stopThemeWatcher();
		onThemeChange(() => {});
		setRegisteredThemes([]);
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.useRealTimers();
		initTheme("dark");
		rmSync(root, { recursive: true, force: true });
	}
});
