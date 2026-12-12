import { Container, Spacer, Text } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import type { ProjectTrustDecision } from "../../../core/trust-manager.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { mountSelectorHeading, SelectorListState } from "./selector-list.ts";

export interface TrustSelectorOptions {
	cwd: string;
	savedDecision: ProjectTrustDecision;
	projectTrusted: boolean;
	onSelect: (trusted: boolean) => void;
	onCancel: () => void;
}

function formatDecision(decision: ProjectTrustDecision): string {
	const text = interfaceText().selectors.trust;
	if (decision === true) {
		return text.trusted;
	}
	if (decision === false) {
		return text.untrusted;
	}
	return text.none;
}

export class TrustSelectorComponent extends Container {
	private readonly handleChoice: (data: string) => void;

	constructor(options: TrustSelectorOptions) {
		super();

		const text = interfaceText().selectors;
		mountSelectorHeading(this, "select", text.trust.title, options.onCancel, undefined, options.cwd);
		this.addChild(new Text(theme.fg("muted", text.trust.savedDecision(formatDecision(options.savedDecision))), 1, 0));
		this.addChild(
			new Text(
				theme.fg(
					"muted",
					text.trust.currentSession(options.projectTrusted ? text.trust.trusted : text.trust.untrusted),
				),
				1,
				0,
			),
		);
		this.addChild(new Spacer(1));

		this.handleChoice = SelectorListState.mountChoices(this, {
			items: [true, false],
			current: options.savedDecision ?? undefined,
			label: (trusted) => {
				const words = interfaceText().selectors.trust;
				return trusted ? words.trust : words.distrust;
			},
			confirmLabel: text.shared.save,
			onSelect: options.onSelect,
			onCancel: options.onCancel,
		});
	}

	handleInput(keyData: string): void {
		this.handleChoice(keyData);
	}
}
