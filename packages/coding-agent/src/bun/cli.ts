#!/usr/bin/env node
import { APP_NAME, VERSION } from "../core/storage/runtime-config.ts";

process.title = APP_NAME;
process.emitWarning = (() => {}) as typeof process.emitWarning;

const cliArgs = process.argv.slice(2);
const [firstArg] = cliArgs;
if ((firstArg === "--version" || firstArg === "-v") && cliArgs.length === 1) {
	console.log(VERSION);
	process.exit(0);
}

await import("../entry/host-extension-modules.ts");
const { restoreSandboxEnv } = await import("./restore-sandbox-env.ts");
restoreSandboxEnv();
await import("./register-bedrock.ts");
await import("../cli.ts");
