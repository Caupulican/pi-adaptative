/** Group worker trees derive their room from the root's durable binding and never receive owner memory tools. */

import { BOT_MAIL_TOOL_NAME } from "../../kernel/tool-contracts/bot-mail-tool-name.ts";
import { BOT_MESSAGE_TOOL_NAME } from "./bot-message-contract.ts";
import { type WorkerExecutionPlan, withoutOwnerMemory } from "./worker-execution-policy.ts";

export class BotGroupWorkerIsolation {
	private readonly isGroup: (agentId: string) => boolean;
	private readonly rootOf: (agentId: string) => string | undefined;

	constructor(isGroup: (agentId: string) => boolean, rootOf: (agentId: string) => string | undefined) {
		this.isGroup = isGroup;
		this.rootOf = rootOf;
	}

	root(agentId: string | undefined): string | undefined {
		if (!agentId) return undefined;
		if (this.isGroup(agentId)) return agentId;
		const root = this.rootOf(agentId);
		return root && this.isGroup(root) ? root : undefined;
	}

	plan(plan: WorkerExecutionPlan, child: boolean): WorkerExecutionPlan {
		const isolated = withoutOwnerMemory(plan);
		const toolManifests = isolated.toolManifests.filter(
			(manifest) =>
				manifest.toolName !== BOT_MAIL_TOOL_NAME && (!child || manifest.toolName !== BOT_MESSAGE_TOOL_NAME),
		);
		return {
			...isolated,
			toolManifests,
			requiredCapabilities: [...new Set(toolManifests.flatMap((manifest) => manifest.capabilities))],
		};
	}
}
