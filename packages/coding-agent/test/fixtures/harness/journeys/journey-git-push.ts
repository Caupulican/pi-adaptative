/** The scripted boundary and exact observations for a journey's authorized pushes to main. */
import { expect } from "vitest";
import { HARNESS_PROJECT_CWD, type HarnessWorld, NATIVE_PLATFORM_SHELL_BY_DEFAULT } from "../session-fixture.ts";

export const MAIN_PUSH_COMMAND = "git push origin main";
const PUSH_ARGS = ["push", "origin", "main"];

export function mainPushWitness(world: HarnessWorld) {
	const shellStart = world.shell.requests.length;
	const gitStart = world.processes.gitCalls.length;
	const shellPushes = () =>
		world.shell.requests.slice(shellStart).filter((request) => request.command === MAIN_PUSH_COMMAND);
	const gitPushes = () => world.processes.gitCalls.slice(gitStart).filter((call) => call.args.includes("push"));
	return {
		enqueue(name: string): void {
			if (NATIVE_PLATFORM_SHELL_BY_DEFAULT) {
				// The native Git filter needs the checkout a real push would start from.
				if (world.git.refSha("refs/heads/main") === undefined) world.git.initialize("main", {});
				world.git.enqueueTransport({
					name,
					args: PUSH_ARGS,
					cwd: HARNESS_PROJECT_CWD,
					code: 0,
					stdout: "",
					stderr: "Everything up-to-date\n",
				});
			} else world.shell.enqueue({ name, command: MAIN_PUSH_COMMAND, output: "", exitCode: 0 });
		},
		expectReached(name: string, reason: string): void {
			expect(NATIVE_PLATFORM_SHELL_BY_DEFAULT ? world.git.reached : world.shell.reached, reason).toContain(name);
		},
		expectCount(count: number, reason: string): void {
			expect(shellPushes(), reason).toHaveLength(NATIVE_PLATFORM_SHELL_BY_DEFAULT ? 0 : count);
			expect(
				gitPushes().map((call) => call.args),
				reason,
			).toEqual(NATIVE_PLATFORM_SHELL_BY_DEFAULT ? Array.from({ length: count }, () => PUSH_ARGS) : []);
			for (const call of gitPushes()) {
				// The Git filter spawns the PATH command directly. The installed absolute path is used by shell discovery.
				expect(call.operation, reason).toBe("spawn");
				expect(call.file, reason).toBe("git");
				expect(call.cwd, reason).toBe(HARNESS_PROJECT_CWD);
			}
		},
	};
}
