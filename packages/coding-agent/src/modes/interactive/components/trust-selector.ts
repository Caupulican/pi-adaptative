import { Spacer, Text, truncateToWidth, visibleWidth } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import type { ProjectTrustDecision } from "../../../core/trust-manager.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { ChoiceSelectorSurface, mountSelectorHeading } from "./selector-list.ts";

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

export class TrustSelectorComponent extends ChoiceSelectorSurface {
	private canConfirm = true;
	private readonly projectPath: Text;
	private readonly handleChoice: (data: string) => void;

	constructor(options: TrustSelectorOptions) {
		super();

		const text = interfaceText().selectors;
		this.projectPath = new Text(theme.fg("muted", options.cwd), 0, 0);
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

		this.handleChoice = this.mountChoices({
			items: [true, false],
			current: options.savedDecision ?? undefined,
			label: (trusted) => {
				const words = interfaceText().selectors.trust;
				return trusted ? words.trust : words.distrust;
			},
			confirmLabel: text.shared.save,
			onSelect: (trusted) => {
				if (this.canConfirm) options.onSelect(trusted);
			},
			onCancel: options.onCancel,
		});
	}

	override render(width: number): string[] {
		this.canConfirm = true;
		return super.render(width);
	}

	protected override compactHeading(width: number): string[] {
		return this.projectPath.render(width);
	}

	override renderInViewport(width: number, height: number): string[] {
		const text = interfaceText().selectors.trust;
		const path = this.compactHeading(width);
		this.canConfirm =
			path.length < height && width >= 2 + Math.max(visibleWidth(text.trust), visibleWidth(text.distrust));
		if (!this.canConfirm) return [theme.fg("warning", truncateToWidth(text.resize, width)), ...path].slice(0, height);
		return super.renderInViewport(width, height);
	}

	handleInput(keyData: string): void {
		this.handleChoice(keyData);
	}
}
