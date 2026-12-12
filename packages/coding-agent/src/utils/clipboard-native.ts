import { type ModuleRequire, nativeModuleRoots } from "./native-module-roots.ts";
export type ClipboardModule = {
	setText: (text: string) => Promise<void>;
	getText: () => Promise<string>;
	hasImage: () => boolean;
	getImageBinary: () => Promise<Array<number>>;
};

const moduleRoots = nativeModuleRoots(import.meta.url);
const hasDisplay = process.platform !== "linux" || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);

export function loadClipboardNative(requires: readonly ModuleRequire[] = moduleRoots): ClipboardModule | null {
	for (const requireClipboard of requires) {
		try {
			return requireClipboard("@mariozechner/clipboard") as ClipboardModule;
		} catch {
			// Try the next resolution root.
		}
	}
	return null;
}

const clipboard = !process.env.TERMUX_VERSION && hasDisplay ? loadClipboardNative() : null;

export { clipboard };
