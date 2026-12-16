/* THE POPUP'S LOCALE LAYER — thirty lines instead of a framework (ADR-0010).
 *
 * WHY NOT i18next, which the desktop runs. The desktop has a React tree, a
 * language switcher, two catalogs of two hundred keys and a plural rule that has
 * to be right in both languages. This is a 248px popup that builds its DOM by
 * hand and says about twenty things. What i18next would add here is a
 * dependency in an MV3 bundle and an init the popup has to await before it can
 * paint; what it would answer is interpolation and a two-form plural, which are
 * the two functions below.
 *
 * WHERE THE LANGUAGE COMES FROM: the browser, via `chrome.i18n.getUILanguage()`.
 * An extension has no settings surface worth the name, and the person whose
 * Chrome is in Persian is the person reading this popup. The desktop's own
 * choice is in ITS localStorage, on the other side of a native-messaging socket
 * — not something a popup can read, and not something it should wait on.
 *
 * PLURALS are `_one` / `_other`, matching the desktop's spelling so the two
 * catalogs read alike. The rule is deliberately the simple one — `n === 1` — and
 * that is correct for both languages this build ships: English turns over at
 * one, and Farsi's `_other` is the same sentence anyway.
 */
import en from '../locales/en/common';
import fa from '../locales/fa/common';

const CATALOGS = { en, fa } as const;

type Locale = keyof typeof CATALOGS;
type Dir = 'ltr' | 'rtl';

const RTL: ReadonlySet<Locale> = new Set<Locale>(['fa']);
const DEFAULT_LOCALE: Locale = 'en';

function isLocale(value: string): value is Locale {
  return value in CATALOGS;
}

/** The browser's UI language, narrowed to what this build ships. Matched on the
 *  BASE tag, so `fa-IR` finds `fa`.
 *
 *  Resolved LAZILY, and defensively: `chrome` itself is absent outside an
 *  extension page, and reading `chrome.i18n` at module scope made importing this
 *  file throw — which put the popup's strings permanently out of reach of a
 *  test. Detection is cheap and the answer never changes within a page, so it is
 *  memoised on first use instead. */
function detect(): Locale {
  const tag = globalThis.chrome?.i18n?.getUILanguage?.() ?? DEFAULT_LOCALE;
  const base = tag.toLowerCase().split('-')[0] ?? '';
  return isLocale(base) ? base : DEFAULT_LOCALE;
}

let resolved: Locale | undefined;
function currentLocale(): Locale {
  return (resolved ??= detect());
}

/** The reading direction for the resolved locale (ADR-0010). */
export function direction(): Dir {
  return RTL.has(currentLocale()) ? 'rtl' : 'ltr';
}

/** The resolved language tag, for `<html lang>`. */
export function language(): Locale {
  return currentLocale();
}

/** Re-resolve the locale. Tests use it; nothing in the extension does. */
export function resetLocale(): void {
  resolved = undefined;
}

/** Dotted path into the catalog. Not typed as a key union — the popup is one
 *  file and the catalog one object, so the distance between a typo and finding
 *  it is a glance rather than a debugging session. */
type Key = string;

function lookup(catalog: unknown, path: string): string | undefined {
  const value = path
    .split('.')
    .reduce<unknown>(
      (node, part) =>
        node !== null && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined,
      catalog,
    );
  return typeof value === 'string' ? value : undefined;
}

/**
 * Translate, interpolate, and pick a plural form.
 *
 * `count` does two jobs, exactly as it does in i18next: it selects the `_one` /
 * `_other` variant AND interpolates as `{{count}}`, in the locale's own digits.
 *
 * Falls back to English, then to the key itself — a key on screen is ugly and
 * unmistakable, which is the right failure for a missing string.
 */
export function t(key: Key, vars: Record<string, string | number> = {}): string {
  const count = vars['count'];
  const suffixed = typeof count === 'number' ? `${key}_${count === 1 ? 'one' : 'other'}` : key;

  const locale = currentLocale();
  const template =
    lookup(CATALOGS[locale], suffixed) ??
    lookup(CATALOGS[locale], key) ??
    lookup(CATALOGS[DEFAULT_LOCALE], suffixed) ??
    lookup(CATALOGS[DEFAULT_LOCALE], key) ??
    key;

  return template.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => {
    const value = vars[name];
    if (value === undefined) return whole;
    return typeof value === 'number' ? formatNumber(value) : value;
  });
}

/** A count in the reader's own digits — Persian numerals under a Persian
 *  browser, which `Intl` supplies without a table here. */
export function formatNumber(value: number): string {
  return new Intl.NumberFormat(currentLocale()).format(value);
}
