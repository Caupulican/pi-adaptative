import { isEnabledSwitch } from "../kernel/utils/environment-flags.ts";
import type { Settings } from "./settings/settings-schema.ts";

export interface ResolvedToolRepairSettings {
	teach: boolean;
	textProtocol: boolean | undefined;
	logging: boolean;
}

export function resolveToolRepairSettings(
	settings: Pick<Settings, "toolRepair">,
	env: Record<string, string | undefined> = process.env,
): ResolvedToolRepairSettings {
	return {
		teach: !isEnabledSwitch(env.PI_TOOL_REPAIR_TEACH_DISABLED) && settings.toolRepair?.teach !== false,
		textProtocol: isEnabledSwitch(env.PI_TEXT_TOOL_CALL_PROTOCOL_DISABLED)
			? false
			: settings.toolRepair?.textProtocol,
		logging: settings.toolRepair?.logging !== false,
	};
}
