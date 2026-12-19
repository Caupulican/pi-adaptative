import type { SelectItem } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import type { NormalizedProfile } from "../../../core/settings/profile-registry.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { BorderedSelectListComponent } from "./selector-list.ts";

/** Where a profile is read from, in the owner's words; the source's own id never reaches the screen. */
export function profileSourceLabel(profile: NormalizedProfile): string {
	return interfaceText().selectors.profile.sources[profile.source];
}

export class ProfileSelectorComponent extends BorderedSelectListComponent {
	constructor(
		profiles: NormalizedProfile[],
		activeProfileNames: string[],
		onSelect: (profileName: string) => void,
		onCancel: () => void,
	) {
		const text = interfaceText().selectors.profile;

		const active = new Set(activeProfileNames);
		const items: SelectItem[] = [
			{
				value: "(none)",
				label: text.noneLabel,
				description: active.size === 0 ? text.active : text.useConfigured,
			},
			...profiles.map((profile) => ({
				value: profile.name,
				label: profile.name,
				description: [
					active.has(profile.name) ? text.active : undefined,
					profileSourceLabel(profile),
					profile.description,
				]
					.filter((part): part is string => Boolean(part))
					.join(" · "),
			})),
		];

		if (profiles.length === 0) {
			items.push({
				value: "",
				label: text.empty,
				description: text.emptyHint,
			});
		}

		super({
			items,
			maxVisible: 10,
			heading: [theme.fg("accent", theme.bold(text.title))],
			initialSelectedIndex: Math.max(
				0,
				items.findIndex((item) => item.value && active.has(item.value)),
			),
			onSelect: (value) => {
				if (value) onSelect(value);
			},
			onCancel,
		});
	}
}
