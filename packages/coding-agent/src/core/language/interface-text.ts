/**
 * The active interface language and the catalogue that goes with it. Render code reads the text it shows through
 * `interfaceText()` at the moment it draws, never through a constant captured at import time, so a language change
 * reaches the next frame.
 */

import { type InterfaceText, registerInterfaceTextCatalog } from "../../kernel/interface-text-port.ts";
import * as EN from "./catalogue-en.ts";
import type { Language } from "./language.ts";

type EnglishCatalogue = typeof EN;

declare module "../../kernel/interface-text-port.ts" {
	interface InterfaceText extends EnglishCatalogue {}
}

export type { InterfaceText };

// Check both directions so a translator cannot omit a formatter argument that the caller supplies.
type TextSignatures<T> = T extends (...args: infer Args) => unknown
	? Args
	: T extends object
		? { [Key in keyof T]: TextSignatures<T[Key]> }
		: T;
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

const CATALOGUES: Partial<Record<Language, InterfaceText>> = { en: EN };

const listeners = new Set<() => void>();

let active: Language = "en";
let requested: Language = active;

/** Set the language the interface draws in. Listeners run only when the language actually changes. */
export function setInterfaceLanguage(language: Language): void | Promise<void> {
	requested = language;
	const publish = () => {
		if (requested !== language || active === language) return;
		active = language;
		for (const listener of [...listeners]) listener();
	};
	if (CATALOGUES[language]) {
		publish();
		return;
	}
	return import("./catalogue-pt-br.ts").then((catalogue: PortugueseCatalogue) => {
		CATALOGUES[language] = catalogue;
		publish();
	});
}

/** The language the interface draws in now. */
export function interfaceLanguage(): Language {
	return active;
}

/** The catalogue of the active language. */
export function interfaceText(): InterfaceText {
	return CATALOGUES[active] ?? EN;
}

/**
 * The English catalogue, whatever language the interface draws in. A text a model reads, a record and a diagnostic are
 * worded with it. A sentence that goes both to a model and to the screen has one formatter that takes its words, so the
 * sentence is written once per language and only the caller chooses which.
 */
export function englishText(): InterfaceText {
	return EN;
}

/** Listen for a language change. The returned function removes the listener. */
export function onInterfaceLanguageChange(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

registerInterfaceTextCatalog({ englishText, interfaceText });
