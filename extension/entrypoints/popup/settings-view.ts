// Popup v2's Settings, behind the gear: one switch per source, each with one
// honest line about what it does — and, for the sites whose terms forbid this
// kind of tool, that accounts are sometimes restricted. Then the shortcuts.

import { chromeStore } from '../../lib/chrome-store';
import { isRealtimeEnabled, setRealtimeEnabled } from '../../lib/chrome-realtime';
import { isPeriodicAvailable, isPeriodicEnabled, setPeriodicEnabled } from '../../lib/periodic-check';
import { isSourceEnabled, setSourceEnabled } from '../../lib/source-switch';
import { SHORTCUTS_URL } from '../../lib/links';
import { t } from '../../lib/i18n';
import { wirePinterest } from './pinterest-row';

type Key = Parameters<typeof t>[0];

/** A switch's checkbox, typed before anything reads or sets its state. */
function checkbox(): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'checkbox';
  return input;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

/** One row: the source's name, its line, a switch. `warn` draws the line as a
 *  caution. */
function row(title: Key, note: Key, toggle: HTMLInputElement, warn = false): HTMLElement {
  const label = node('label', 'switch-row');
  const text = node('span', 'switch-text');
  text.append(node('strong', '', t(title)), node('span', warn ? 'switch-note warn' : 'switch-note', t(note)));
  toggle.setAttribute('role', 'switch');
  toggle.className = 'switch';
  label.append(text, toggle);
  return label;
}

function bind(toggle: HTMLInputElement, read: () => Promise<boolean>, write: (on: boolean) => Promise<void>): HTMLInputElement {
  void read().then((on) => (toggle.checked = on), () => undefined);
  toggle.addEventListener('change', () => void write(toggle.checked).catch(() => undefined));
  return toggle;
}

/** Whether this build carries the Instagram source (ADR-0054: build flag). */
function instagramBuilt(): boolean {
  const manifest = chrome.runtime.getManifest();
  return ((manifest.host_permissions ?? []) as string[]).some((host: string) => host.includes('instagram.com'));
}

/** The shortcuts by the names the grid uses, in the reader's language (the
 *  manifest's own descriptions are English only). */
const COMMAND_NAMES: Record<string, Key> = {
  'capture-region': 'v2.region',
  'capture-page': 'v2.fullPage',
  'save-page': 'v2.savePage',
};

export function renderSettings(app: HTMLElement): void {
  const list = node('section', 'settings');
  list.append(node('h3', '', t('v2.sourcesHeading')));

  list.append(
    row(
      'v2.xTitle',
      'v2.xNote',
      bind(checkbox(), () => isSourceEnabled(chromeStore, 'x'), (on) => setSourceEnabled(chromeStore, 'x', on)),
    ),
  );

  const sync = bind(checkbox(), () => isPeriodicEnabled(chromeStore, 'x'), (on) => setPeriodicEnabled(chromeStore, 'x', on));
  const syncRow = row('popup.syncHeading', 'popup.syncNote', sync);
  list.append(syncRow);
  void isPeriodicAvailable(chromeStore, 'x').then((available) => {
    if (available) return;
    sync.disabled = true;
    syncRow.querySelector('.switch-note')!.textContent = t('v2.syncLater');
  });

  list.append(
    row('v2.chromeTitle', 'v2.chromeNote', bind(checkbox(), () => isRealtimeEnabled(chromeStore), (on) => setRealtimeEnabled(chromeStore, on))),
  );

  const pinterest = checkbox();
  wirePinterest(pinterest);
  list.append(row('v2.pinterestTitle', 'v2.pinterestNote', pinterest, true));

  if (instagramBuilt()) {
    list.append(
      row(
        'v2.instagramTitle',
        'v2.instagramNote',
        bind(checkbox(), () => isSourceEnabled(chromeStore, 'instagram'), (on) => setSourceEnabled(chromeStore, 'instagram', on)),
        true,
      ),
    );
  } else {
    const off = checkbox();
    off.disabled = true;
    list.append(row('v2.instagramTitle', 'v2.instagramMissing', off));
  }

  // The shortcuts, as Chrome has them now, and where to change them.
  const keys = node('section', 'settings');
  keys.append(node('h3', '', t('v2.shortcutsHeading')));
  const table = node('div', 'shortcut-list');
  keys.append(table);
  void chrome.commands.getAll().then((all) => {
    for (const command of all) {
      if (!command.name || command.name.startsWith('_')) continue;
      const line = node('div', 'shortcut');
      const name = COMMAND_NAMES[command.name];
      line.append(node('span', '', name ? t(name) : (command.description ?? command.name)), node('kbd', '', command.shortcut || t('v2.noShortcut')));
      table.append(line);
    }
  });
  const change = node('button', 'block', t('v2.changeShortcuts'));
  change.addEventListener('click', () => void chrome.tabs.create({ url: SHORTCUTS_URL }));
  keys.append(change);

  app.append(list, keys);
}
