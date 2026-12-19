import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveExtensionIndexEntry } from "../src/core/extensions/entry-resolution.ts";
import { KeybindingsManager, readKeybindingsConfig } from "../src/core/util/keybindings.ts";
import { resolveResourceEditPath } from "../src/modes/interactive/components/profile-resource-editor.ts";

it("reloads canonical keys without rewriting the startup migration input", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bindings-"));
	try {
		const path = join(dir, "keybindings.json");
		writeFileSync(path, "{}");
		expect(readKeybindingsConfig(path)).toEqual({ config: {}, migrated: false });
		const manager = KeybindingsManager.create(dir);
		const raw = '\uFEFF{"exit":"x","app.exit":"z","clear":"c","extra":42}';
		writeFileSync(path, raw);
		manager.reload();
		expect(manager.getUserBindings()).toEqual({ "app.exit": "z", "app.clear": "c" });
		expect(readKeybindingsConfig(path)).toEqual({
			config: { ...manager.getUserBindings(), extra: 42 },
			migrated: true,
		});
		expect(readFileSync(path, "utf8")).toBe(raw);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("prefers source for editing and discovery, reserving JavaScript priority for bundled loading", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-entry-"));
	try {
		const edit = () => resolveResourceEditPath("demo", dir, "extensions");
		expect(edit()).toBe(join(dir, "index.ts"));
		writeFileSync(join(dir, "package.json"), '{"main":"main.js"}');
		writeFileSync(join(dir, "main.js"), "");
		expect(edit()).toBe(join(dir, "main.js"));
		writeFileSync(join(dir, "index.js"), "");
		expect(edit()).toBe(join(dir, "index.js"));
		writeFileSync(join(dir, "index.ts"), "");
		expect(edit()).toBe(join(dir, "index.ts"));
		expect(resolveExtensionIndexEntry(dir, dir)).toBe(join(dir, "index.js"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
