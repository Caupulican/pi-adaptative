/**
 * The two catalogues map the same interface areas and argument contracts. Portuguese dictionaries
 * are loaded on first use so English startup does not evaluate or retain their entries.
 */

import type { InterfaceText } from "./interface-text.ts";
import { AGENTS_OVERLAY } from "./text-en/agents-overlay.ts";
import { AUTO_LEARN } from "./text-en/auto-learn.ts";
import { AUTONOMY_COMMANDS } from "./text-en/autonomy-commands.ts";
import { AUTONOMY_STATUS } from "./text-en/autonomy-status.ts";
import { BOT_TEAM } from "./text-en/bot-team.ts";
import { CHAT } from "./text-en/chat.ts";
import { COMMAND_CONTROLLER } from "./text-en/command-controller.ts";
import { COMMANDS } from "./text-en/commands.ts";
import { COMMON } from "./text-en/common.ts";
import { CONFIG_SCREEN } from "./text-en/config-screen.ts";
import { CONVERSATION } from "./text-en/conversation.ts";
import { DIALOGS } from "./text-en/dialogs.ts";
import { FRAME } from "./text-en/frame.ts";
import { GRAPH } from "./text-en/graph.ts";
import { INSPECTOR } from "./text-en/inspector.ts";
import { INTERACTIVE } from "./text-en/interactive.ts";
import { KEYS } from "./text-en/keys.ts";
import { KNOWLEDGE_COMMANDS } from "./text-en/knowledge-commands.ts";
import { LABELS } from "./text-en/labels.ts";
import { LIBRARY } from "./text-en/library.ts";
import { LOCAL_MODELS } from "./text-en/local-models.ts";
import { MACHINES } from "./text-en/machines.ts";
import { NOTICES } from "./text-en/notices.ts";
import { PANES } from "./text-en/panes.ts";
import { PROFILES_SCREEN } from "./text-en/profiles-screen.ts";
import { QUEUE } from "./text-en/queue.ts";
import { REPORTS } from "./text-en/reports.ts";
import { RESOURCES } from "./text-en/resources.ts";
import { SECRETS_SCREEN } from "./text-en/secrets-screen.ts";
import { SELECTORS } from "./text-en/selectors.ts";
import { SESSIONS } from "./text-en/sessions.ts";
import { SETTINGS } from "./text-en/settings.ts";
import { SETTINGS_SCREEN } from "./text-en/settings-screen.ts";
import { SMALL_COMMANDS } from "./text-en/small-commands.ts";
import { STATUS } from "./text-en/status.ts";

/** Every area of the interface this build translates. */
export const EN = {
	agentsOverlay: AGENTS_OVERLAY,
	autoLearn: AUTO_LEARN,
	autonomyCommands: AUTONOMY_COMMANDS,
	autonomyStatus: AUTONOMY_STATUS,
	botTeam: BOT_TEAM,
	chat: CHAT,
	commandController: COMMAND_CONTROLLER,
	commands: COMMANDS,
	common: COMMON,
	configScreen: CONFIG_SCREEN,
	conversation: CONVERSATION,
	dialogs: DIALOGS,
	frame: FRAME,
	graph: GRAPH,
	inspector: INSPECTOR,
	interactive: INTERACTIVE,
	keys: KEYS,
	knowledgeCommands: KNOWLEDGE_COMMANDS,
	labels: LABELS,
	library: LIBRARY,
	localModels: LOCAL_MODELS,
	machines: MACHINES,
	notices: NOTICES,
	panes: PANES,
	profilesScreen: PROFILES_SCREEN,
	queue: QUEUE,
	reports: REPORTS,
	resources: RESOURCES,
	secretsScreen: SECRETS_SCREEN,
	selectors: SELECTORS,
	sessions: SESSIONS,
	settings: SETTINGS,
	settingsScreen: SETTINGS_SCREEN,
	smallCommands: SMALL_COMMANDS,
	status: STATUS,
} satisfies InterfaceText;

type TextSignatures<T> = {
	[Area in keyof T]: {
		[Key in keyof T[Area]]: T[Area][Key] extends (...args: infer Args) => string ? Args : string;
	};
};
type Portuguese = typeof import("./catalogue-pt-br.ts");
type EnglishSignatures = TextSignatures<InterfaceText>;
type PortugueseSignatures = TextSignatures<Portuguese>;
type CompatibleCatalogue<T extends InterfaceText, _Exact extends true> = T;
type PortugueseCatalogue = CompatibleCatalogue<
	Portuguese,
	PortugueseSignatures extends EnglishSignatures
		? EnglishSignatures extends PortugueseSignatures
			? true
			: false
		: false
>;

let portuguese: Promise<PortugueseCatalogue> | undefined;

/** The Portuguese catalogue: the same areas, the same entries, the same arguments. */
export function loadPortugueseCatalogue(): Promise<InterfaceText> {
	portuguese ??= import("./catalogue-pt-br.ts").catch((error: unknown) => {
		portuguese = undefined;
		throw error;
	});
	return portuguese;
}
