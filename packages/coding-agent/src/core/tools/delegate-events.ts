import type { OrchestrationPanelModel } from "../../kernel/tool-contracts/tool-helper-contracts.ts";
import {
	createDelegateEventParameterSchemas,
	DELEGATE_EVENT_ACTIONS,
	type DelegateEventAction,
	type DelegateEventInput,
	type DelegateEventToolDetails,
	executeDelegateEventAction,
} from "../execution/runtime-ports.ts";

export {
	createDelegateEventParameterSchemas,
	DELEGATE_EVENT_ACTIONS,
	type DelegateEventAction,
	type DelegateEventInput,
	type DelegateEventToolDetails,
	executeDelegateEventAction,
};

export function delegateEventPanelModel(details: DelegateEventToolDetails): OrchestrationPanelModel {
	return {
		label: "task events",
		action: details.changed ? "subscriptions saved" : "recalled",
		status: "success",
		summary: [`${details.count} ${details.action}`, ...(details.taskId ? [`task ${details.taskId}`] : [])],
	};
}
