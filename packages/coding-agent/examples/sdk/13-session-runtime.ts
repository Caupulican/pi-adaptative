/**
 * Session runtime
 *
 * Use AgentSessionRuntime when you need to replace the active AgentSession,
 * for example for new-session, resume, fork, or import flows.
 *
 * The important pattern is: after the runtime replaces the active session,
 * rebind any session-local subscriptions and extension bindings to `runtime.session`.
 * Prepare cwd-bound services first; construct the session only in activate(),
 * using the manager supplied after the previous session has retired.
 */

import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	getAgentDir,
	ownerSessionStorageRoots,
	prepareAgentSessionRuntime,
	SessionManager,
} from "@caupulican/pi-adaptative";

const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionStartEvent }) => {
	const services = await createAgentSessionServices({ cwd, agentDir });
	return prepareAgentSessionRuntime({
		activate: async (sessionManager) => {
			const activated = await createAgentSessionFromServices({
				services,
				sessionManager,
				sessionStartEvent,
			});
			return {
				...activated,
				services,
				diagnostics: [...services.diagnostics, ...(activated.diagnostics ?? [])],
			};
		},
		dispose: () => services.resourceLoader.dispose?.(),
	});
};
const runtime = await createAgentSessionRuntime(createRuntime, {
	cwd: process.cwd(),
	agentDir: getAgentDir(),
	sessionManager: SessionManager.create(process.cwd(), ownerSessionStorageRoots(getAgentDir())),
});

let unsubscribe: (() => void) | undefined;

async function bindSession() {
	unsubscribe?.();
	const session = runtime.session;
	await session.bindExtensions({});
	unsubscribe = session.subscribe((event) => {
		if (event.type === "queue_update") {
			console.log("Queued:", event.steering.length + event.followUp.length);
		}
	});
	return session;
}

let session = await bindSession();
const originalSessionFile = session.sessionFile;
console.log("Initial session:", originalSessionFile);

await runtime.newSession();
session = await bindSession();
console.log("After newSession():", session.sessionFile);

if (originalSessionFile) {
	await runtime.switchSession(originalSessionFile);
	session = await bindSession();
	console.log("After switchSession():", session.sessionFile);
}

unsubscribe?.();
await runtime.dispose();
