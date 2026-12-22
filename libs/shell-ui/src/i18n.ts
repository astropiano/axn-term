import { i18n } from '@lingui/core';
import { messages as en } from './locales/en/messages';

/** Locales bundled with the app — keep in sync with lingui.config.ts. */
export const availableLocales = ['en', 'ko', 'de', 'fr', 'it', 'nl', 'zh', 'ja'] as const;
export type AvailableLocale = (typeof availableLocales)[number];

/** Native display names for the language picker. */
export const localeNames: Record<AvailableLocale, string> = {
  en: 'English',
  ko: '한국어',
  de: 'Deutsch',
  fr: 'Français',
  it: 'Italiano',
  nl: 'Nederlands',
  zh: '中文',
  ja: '日本語',
};

type Catalog = typeof en;

// English is the source language and the fallback, so it ships in the startup
// bundle; every other catalog is its own chunk, fetched when it is activated.
const loaders: Record<Exclude<AvailableLocale, 'en'>, () => Promise<{ messages: Catalog }>> = {
  ko: () => import('./locales/ko/messages'),
  de: () => import('./locales/de/messages'),
  fr: () => import('./locales/fr/messages'),
  it: () => import('./locales/it/messages'),
  nl: () => import('./locales/nl/messages'),
  zh: () => import('./locales/zh/messages'),
  ja: () => import('./locales/ja/messages'),
};

const loaded = new Set<AvailableLocale>(['en']);
i18n.load('en', en);
i18n.activate('en');

/**
 * Best bundled match for the OS/browser language — walks
 * `navigator.languages` (e.g. 'de-AT' → 'de'), English fallback.
 */
export function systemLanguage(): AvailableLocale {
  const tags =
    typeof navigator !== 'undefined'
      ? (navigator.languages ?? [navigator.language])
      : [];
  for (const tag of tags) {
    const primary = tag.toLowerCase().split('-')[0];
    if ((availableLocales as readonly string[]).includes(primary)) {
      return primary as AvailableLocale;
    }
  }
  return 'en';
}

/** The locale asked for last — a slower, older request must not win. */
let wanted: AvailableLocale = 'en';

/**
 * Activate a language setting: 'system' (or unset) resolves against the
 * OS/browser language, anything else must be a bundled locale. Resolves once
 * the language is active; the previous one stays on screen until then, and
 * for good when the catalog cannot be loaded.
 */
export async function activateLanguage(locale: string | undefined): Promise<void> {
  const next =
    !locale || locale === 'system'
      ? systemLanguage()
      : (availableLocales as readonly string[]).includes(locale)
        ? (locale as AvailableLocale)
        : 'en';
  wanted = next;
  if (next !== 'en' && !loaded.has(next)) {
    try {
      i18n.load(next, (await loaders[next]()).messages);
      loaded.add(next);
    } catch (e) {
      console.error(`Failed to load the '${next}' language:`, e);
      return;
    }
  }
  if (wanted === next && i18n.locale !== next) i18n.activate(next);
}

/** Settles once the system language is active — render after it, so the app does not flash English. */
export const languageReady = activateLanguage('system');

export { i18n };
