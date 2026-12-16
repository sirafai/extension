import { test, expect, describe, afterEach } from 'bun:test';

import { direction, formatNumber, language, resetLocale, t } from '../lib/i18n';

// This file used to be unreachable from a test: it read `chrome.i18n` at module
// scope, so importing it outside an extension page threw `ReferenceError: chrome
// is not defined`. The popup's entire string layer — including a four-step
// fallback that every counted string silently depends on — went unexercised.

/** Pretend to be a browser set to `tag`. */
function browserLanguage(tag: string | undefined): void {
  resetLocale();
  if (tag === undefined) {
    delete (globalThis as { chrome?: unknown }).chrome;
    return;
  }
  (globalThis as { chrome?: unknown }).chrome = { i18n: { getUILanguage: () => tag } };
}

afterEach(() => {
  delete (globalThis as { chrome?: unknown }).chrome;
  resetLocale();
});

describe('locale detection', () => {
  test('follows the browser, matched on the base tag', () => {
    browserLanguage('fa-IR');
    expect(language()).toBe('fa');
    expect(direction()).toBe('rtl');

    browserLanguage('en-GB');
    expect(language()).toBe('en');
    expect(direction()).toBe('ltr');
  });

  test('falls back to English for a language this build does not ship', () => {
    browserLanguage('de');
    expect(language()).toBe('en');
    expect(direction()).toBe('ltr');
  });

  test('survives having no `chrome` at all', () => {
    // The case that used to throw on import.
    browserLanguage(undefined);
    expect(language()).toBe('en');
    expect(t('popup.title')).toBe('Siraf');
  });
});

describe('t — lookup and fallback', () => {
  test('reads the catalog for the resolved locale', () => {
    browserLanguage('fa');
    expect(t('popup.connectedOpen')).toBe('سیراف باز است');
  });

  test('interpolates named variables', () => {
    browserLanguage('en');
    expect(t('overlay.canceled', { imported: 12 })).toBe('Import canceled — imported 12.');
  });

  test('a key with no plural forms still resolves when given a count', () => {
    // `popup.lastN` has no `_one`/`_other`, so the first two lookups always miss
    // and the plain-key fallback is what rescues it. Load-bearing and silent.
    browserLanguage('en');
    expect(t('popup.lastN', { count: 25 })).toBe('Last 25');
  });

  test('picks the plural form from the count', () => {
    browserLanguage('en');
    expect(t('popup.queued', { count: 1 })).toBe('1 capture queued — will sync when Siraf is open.');
    expect(t('popup.queued', { count: 3 })).toBe('3 captures queued — will sync when Siraf is open.');
  });

  test('a missing key renders as itself, which is unmistakable', () => {
    browserLanguage('en');
    expect(t('popup.doesNotExist')).toBe('popup.doesNotExist');
  });

  test('an unknown placeholder is left alone rather than blanked', () => {
    browserLanguage('en');
    expect(t('overlay.canceled', {})).toContain('{{imported}}');
  });
});

describe('the notification catalog', () => {
  // Eight OS notification strings used to be hardcoded English in the service
  // worker — the surface most likely to be read away from Siraf was the one
  // surface with no translation at all.
  test('every run outcome has a sentence in both languages', () => {
    const keys = [
      'notify.backfillEmpty',
      'notify.canceled',
      'notify.signedOut',
      'notify.challenge',
      'notify.rateLimited',
      'notify.failed',
      'notify.openFirst',
      'notify.replayNeedsTemplate',
      'notify.chromeImportNudge',
    ];
    for (const locale of ['en', 'fa']) {
      browserLanguage(locale);
      for (const key of keys) expect(t(key)).not.toBe(key);
    }
  });

  test('the counted ones resolve a plural form in both languages', () => {
    for (const locale of ['en', 'fa']) {
      browserLanguage(locale);
      for (const key of ['notify.backfillDone', 'notify.replayDone', 'notify.chromeDone', 'notify.queueFull']) {
        expect(t(key, { count: 1 })).not.toContain(key);
        expect(t(key, { count: 5 })).not.toContain(key);
      }
    }
  });
});

describe('formatNumber', () => {
  test('uses the reader’s own digits', () => {
    browserLanguage('en');
    expect(formatNumber(1234)).toBe('1,234');
    browserLanguage('fa');
    expect(formatNumber(1234)).toBe('۱٬۲۳۴');
  });
});
