import { describe, expect, it, vi } from 'vitest';

/** A fresh copy of the module: nothing but English loaded yet. */
async function fresh() {
  vi.resetModules();
  return import('./i18n');
}

describe('activateLanguage', () => {
  it('starts in English and switches once the catalog has arrived', async () => {
    const { i18n, activateLanguage, languageReady } = await fresh();
    await languageReady;
    await activateLanguage('en');
    const done = activateLanguage('de');
    expect(i18n.locale).toBe('en');
    await done;
    expect(i18n.locale).toBe('de');
  });

  it('keeps the language asked for last when an earlier one loads later', async () => {
    const { i18n, activateLanguage, languageReady } = await fresh();
    await languageReady;
    const slow = activateLanguage('ja');
    await activateLanguage('en');
    await slow;
    expect(i18n.locale).toBe('en');
  });

  it('falls back to English for an unknown language', async () => {
    const { i18n, activateLanguage } = await fresh();
    await activateLanguage('de');
    await activateLanguage('xx');
    expect(i18n.locale).toBe('en');
  });

  it('keeps the current language when a catalog cannot be loaded', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.doMock('./locales/fr/messages', () => {
      throw new Error('offline');
    });
    const { i18n, activateLanguage, languageReady } = await fresh();
    await languageReady;
    await activateLanguage('en');
    await activateLanguage('fr');
    expect(i18n.locale).toBe('en');
    expect(error).toHaveBeenCalled();
    vi.doUnmock('./locales/fr/messages');
    error.mockRestore();
  });
});
