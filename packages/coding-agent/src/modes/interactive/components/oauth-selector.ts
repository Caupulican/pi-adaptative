import { getKeybindings, Spacer, TruncatedText } from "@caupulican/pi-tui";
import type { AuthStatus, AuthStorage } from "../../../core/auth-storage.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { authStatusDetail } from "../../../presentation/oauth-status.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { SearchableListSurface, SelectorListState } from "./selector-list.ts";

export type AuthSelectorProvider = {
	id: string;
	name: string;
	authType: "oauth" | "api_key";
	removalPending?: boolean;
	/** Secondary line shown under the provider name, e.g. "Sign in with SuperGrok or X Premium". */
	loginLabel?: string;
};

/**
 * Component that renders an auth provider selector
 */
export class OAuthSelectorComponent extends SearchableListSurface {
	private allProviders: AuthSelectorProvider[];
	private readonly listState = new SelectorListState<AuthSelectorProvider>(() => this.updateList());
	private mode: "login" | "logout";
	private authStorage: AuthStorage;
	private getAuthStatus: (providerId: string) => AuthStatus;
	private onSelectCallback: (providerId: string) => void;
	private onCancelCallback: () => void;

	constructor(
		mode: "login" | "logout",
		authStorage: AuthStorage,
		providers: AuthSelectorProvider[],
		onSelect: (providerId: string) => void,
		onCancel: () => void,
		getAuthStatus?: (providerId: string) => AuthStatus,
	) {
		super();

		this.mode = mode;
		this.authStorage = authStorage;
		this.getAuthStatus = getAuthStatus ?? ((providerId) => this.authStorage.getAuthStatus(providerId));
		this.allProviders = providers;
		this.onSelectCallback = onSelect;
		this.onCancelCallback = onCancel;

		// Add top border
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		// Add title
		const words = interfaceText().dialogs.oauth;
		const title = mode === "login" ? words.titleLogin : words.titleLogout;
		this.addChild(new TruncatedText(theme.fg("accent", theme.bold(title)), 1, 0));
		this.mountSearch();
		this.searchInput.onSubmit = () => this.confirmSelected();

		this.addChild(new Spacer(1));

		// Add bottom border
		this.addChild(new DynamicBorder());

		// Initial render
		this.filterProviders();
	}

	private confirmSelected(): void {
		const provider = this.listState.selected;
		if (provider) this.onSelectCallback(provider.id);
	}

	private filterProviders(): void {
		this.listState.refresh(
			this.filterItems(this.allProviders, (provider) => `${provider.name} ${provider.id} ${provider.authType}`),
		);
	}

	private updateList(): void {
		const { listContainer } = this;
		listContainer.clear();
		const range = this.listState.visitVisible(8, (provider, _index, isSelected) => {
			const statusIndicator = this.formatStatusIndicator(provider);
			const loginLabelSuffix = provider.loginLabel ? theme.fg("muted", ` — ${provider.loginLabel}`) : "";
			const prefix = isSelected ? theme.fg("accent", "→ ") : "  ";
			const name = theme.fg(isSelected ? "accent" : "text", provider.name);
			listContainer.addChild(new TruncatedText(prefix + name + statusIndicator + loginLabelSuffix, 1, 0));
		});
		const scrollText = this.listState.getScrollText(range);
		if (scrollText) listContainer.addChild(new TruncatedText(scrollText, 1, 0));

		// Show "no providers" if empty
		if (this.listState.items.length === 0) {
			const words = interfaceText().dialogs.oauth;
			const message =
				this.allProviders.length === 0
					? this.mode === "login"
						? words.noProviders
						: words.noLoggedIn
					: words.noMatching;
			listContainer.addChild(new TruncatedText(theme.fg("muted", `  ${message}`), 1, 0));
		}
	}

	private formatStatusIndicator(provider: AuthSelectorProvider): string {
		const credential = this.authStorage.get(provider.id);
		const words = interfaceText().dialogs.oauth;
		if (!credential && provider.removalPending) return theme.fg("warning", words.removalPending);
		const status: AuthStatus =
			this.mode === "logout"
				? (this.authStorage.getStoredAuthStatus(provider.id) ?? { configured: false })
				: this.getAuthStatus(provider.id);
		if (status.source === "runtime") return theme.fg("muted", words.runtimeKey);
		if (status.source === "session" || provider.authType === "oauth") {
			const detail = authStatusDetail(status);
			if (detail) return theme.fg(detail.warning ? "warning" : "muted", " • " + detail.text);
		}
		if (credential?.type === provider.authType) return theme.fg("success", words.configured);
		if (credential) {
			const label = credential.type === "oauth" ? words.subscriptionConfigured : words.apiKeyConfigured;
			return theme.fg("muted", " • ") + theme.fg("warning", label);
		}
		if (provider.authType !== "api_key") return theme.fg("muted", ` • ${words.unconfigured}`);

		switch (status.source) {
			case "environment":
				return theme.fg("success", words.environmentKey(status.label ?? words.environmentKeyDefault));
			case "fallback":
				return theme.fg("success", words.customKey);
			case "models_json_key":
				return theme.fg("success", words.modelsJsonKey);
			case "models_json_command":
				return theme.fg("success", words.modelsJsonCommand);
			default:
				return theme.fg("muted", ` • ${words.unconfigured}`);
		}
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (this.listState.handleNavigation(keyData, "clamp", kb)) return;
		if (kb.matches(keyData, "tui.select.confirm")) this.confirmSelected();
		else if (kb.matches(keyData, "tui.select.cancel")) this.onCancelCallback();
		else {
			this.searchInput.handleInput(keyData);
			this.filterProviders();
		}
	}
}
