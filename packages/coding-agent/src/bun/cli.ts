#!/usr/bin/env node
import { APP_NAME, VERSION } from "../core/storage/runtime-config.ts";
import { isFastPathCliArgs, isVersionOnlyArgs } from "../kernel/cli-command-ids.ts";

process.title = APP_NAME;
process.emitWarning = (() => {}) as typeof process.emitWarning;

const cliArgs = process.argv.slice(2);
if (isVersionOnlyArgs(cliArgs)) {
	console.log(VERSION);
	process.exit(0);
}

const isFastPath = isFastPathCliArgs(cliArgs);

if (!isFastPath) {
	await import("../entry/host-extension-modules.ts");
}
const { restoreSandboxEnv } = await import("./restore-sandbox-env.ts");
restoreSandboxEnv();
if (!isFastPath) {
	await import("./register-bedrock.ts");
}
await import("../cli.ts");
