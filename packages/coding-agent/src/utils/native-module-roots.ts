/** Native dependencies resolve next to the importing module first, then next to the installed executable. */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export type ModuleRequire = ((id: string) => unknown) & { resolve?(id: string): string };

const executableRequire = createRequire(join(dirname(process.execPath), "package.json"));

export function nativeModuleRoots(moduleUrl: string): readonly ModuleRequire[] {
	return [createRequire(moduleUrl), executableRequire];
}
