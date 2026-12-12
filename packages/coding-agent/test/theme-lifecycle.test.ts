import { EventEmitter } from "node:events";
import { type FSWatcher, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ENV_AGENT_DIR, getCustomThemesDir, getThemesDir } from "../src/config.ts";
import {
	getResolvedThemeColors,
	initTheme,
	onThemeChange,
	setRegisteredThemes,
	setTheme,
	stopThemeWatcher,
} from "../src/presentation/theme/theme.ts";
import { ThemeJsonSchema } from "../src/presentation/theme/theme-schema.ts";
import { getEditorTheme, getMarkdownTheme, getSettingsListTheme, theme } from "../src/presentation/theme-model.ts";
import { fsWatchSeam } from "../src/utils/fs-watch.ts";

it("keeps the bundled theme's declared and required colors aligned with the runtime schema", () => {
	const read = (name: string) => JSON.parse(readFileSync(join(getThemesDir(), name), "utf8"));
	const matrix = read("matrix-machine.json");
	expect(matrix.$schema).toBe("./theme-schema.json");
	expect(matrix.colors.workbenchSurface).toBeDefined();
	const published = read("theme-schema.json").properties.colors;
	const runtime = ThemeJsonSchema.properties.colors;
	expect(Object.keys(published.properties).sort()).toEqual(Object.keys(runtime.properties).sort());
	expect(new Set(published.required)).toEqual(new Set(runtime.required));
});

it("keeps initialization silent and rejects stale theme reloads, errors and unsubscriptions", () => {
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
	const previous = onThemeChange(changed);
	const unsubscribe = onThemeChange(changed);
	try {
		previous();
		mkdirSync(getCustomThemesDir(), { recursive: true });
		const file = join(getCustomThemesDir(), "local.json");
		const data = JSON.parse(readFileSync(join(getThemesDir(), "dark.json"), "utf8"));
		data.name = "local";
		delete data.colors.inlineCodeBg;
		delete data.colors.workbenchSurface;
		data.colors.extensionTone = "#123456";
		writeFileSync(file, JSON.stringify(data));
		initTheme("local", true);
		const markdown = getMarkdownTheme();
		const editor = getEditorTheme();
		const settings = getSettingsListTheme();
		expect(markdown.code("x")).toBe(theme.fg("mdCode", "x"));
		expect(theme.getBgAnsi("workbenchSurface")).toBe(theme.getBgAnsi("customMessageBg"));
		expect(getResolvedThemeColors().extensionTone).toBe("#123456");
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
		data.colors.workbenchSurface = "#102030";
		data.colors.mdReference = "#405060";
		writeFileSync(file, JSON.stringify(data));
		watchers[1]!.emit("change", "change", "local.json");
		watchers[1]!.emit("change", "rename", null);
		vi.advanceTimersByTime(99);
		expect(changed).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(1);
		expect(changed).toHaveBeenCalledTimes(2);
		expect(theme.hasFg("mdReference")).toBe(true);
		expect(theme.getBgAnsi("workbenchSurface")).toBe(theme.getBgAnsi("inlineCodeBg"));
		expect(markdown.code("x")).toBe(theme.bg("inlineCodeBg", theme.fg("mdCode", " x ")));
		expect(editor.selectList.selectedText("x")).toBe(settings.selectedRow!(theme.fg("accent", "x")));
		expect(editor.code!.plain!("x")).toBe(markdown.codeBlock("x"));

		expect(setTheme("missing", true).success).toBe(false);
		expect(watchers[1]!.close).toHaveBeenCalledOnce();
		expect(theme.name).toBe("dark");
		expect(changed).toHaveBeenCalledTimes(2);
		unsubscribe();
		expect(setTheme("light").success).toBe(true);
		expect(changed).toHaveBeenCalledTimes(2);
	} finally {
		stopThemeWatcher();
		unsubscribe();
		setRegisteredThemes([]);
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.useRealTimers();
		initTheme("dark");
		rmSync(root, { recursive: true, force: true });
	}
});
