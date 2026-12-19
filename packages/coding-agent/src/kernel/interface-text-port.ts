/** Layer 0 port for active interface text and English catalogue access. `core/language/interface-text.ts` augments {@link InterfaceText} with the concrete English catalogue shape (`typeof EN`) and calls {@link registerInterfaceTextCatalog} at module load so L0/L2A/L2B callers retain exact formatter typing without importing L3 language modules. Startup contract: calling {@link englishText} or {@link interfaceText} before the catalogue is registered throws explicitly rather than returning empty text. */

export interface InterfaceText {}

/** Runtime provider installed by `core/language/interface-text.ts`. */
export interface InterfaceTextCatalog {
	englishText(): InterfaceText;
	interfaceText(): InterfaceText;
}

let registeredCatalog: InterfaceTextCatalog | undefined;

/** Register the live language catalogue backing {@link englishText} and {@link interfaceText}. */
export function registerInterfaceTextCatalog(catalog: InterfaceTextCatalog): void {
	registeredCatalog = catalog;
}

function requireCatalog(): InterfaceTextCatalog {
	if (!registeredCatalog) {
		throw new Error(
			"Interface text catalog is not registered. Import core/language/interface-text.ts before calling englishText() or interfaceText().",
		);
	}
	return registeredCatalog;
}

/** The active interface language catalogue, or throws if no catalogue has been registered. */
export function interfaceText(): InterfaceText {
	return requireCatalog().interfaceText();
}

/** The English catalogue regardless of the active interface language, or throws if unregistered. */
export function englishText(): InterfaceText {
	return requireCatalog().englishText();
}
