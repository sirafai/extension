// Toolbar popup: choose a backfill size (Last 25 / 50 / 100 / All), gate "All"
// behind a consent confirm, refuse when the desktop is closed, and show live
// progress + a Cancel while a run is in flight. All the work happens in the SW;
// this is just the control surface.

import { BACKFILL, CHROME, REPLAY, SAVE, emptyStatus } from '../../lib/messages';
import type { BackfillStatus, BackfillTarget, MediaResult, SaveOutcome, SaveResult, StartResult } from '../../lib/messages';
import { viewFor } from '../../lib/popup-view';
import type { ErrorReason, PopupView } from '../../lib/popup-view';
import type { ChromeImportResult } from '../../lib/chrome-import';
import { renderSettings } from './settings-view';
import { EXPERIMENTAL } from '../../lib/flags';
import { direction, formatNumber, language, t } from '../../lib/i18n';
import { DOWNLOAD_URL, OPEN_APP_URL } from '../../lib/links';

const app = document.getElementById('app');
const BOUNDED: number[] = [25, 50, 100];
let pollTimer: ReturnType<typeof setInterval> | undefined;
let busy = false; // guards a double-click from firing two starts

/** The SW's status, or null when the SW did not answer at all (it was still
 *  starting: the popup opened in the same instant the worker woke). */
async function getStatus(): Promise<BackfillStatus | null> {
  try {
    const reply = (await chrome.runtime.sendMessage({ type: BACKFILL.status })) as
      | Partial<BackfillStatus>
      | undefined;
    // A missing field is a closed Siraf, not a crash — and `emptyStatus` is the
    // one definition of what "nothing yet" looks like.
    return emptyStatus(reply ?? {});
  } catch {
    return null;
  }
}

/** Stop the status poll. A screen that must stay put asks for this by name. */
function stopPolling(): void {
  if (pollTimer === undefined) return;
  clearInterval(pollTimer);
  pollTimer = undefined;
}

/** Start or stop the poll to match what the view asked for. */
function syncPolling(poll: boolean): void {
  if (poll && pollTimer === undefined) pollTimer = setInterval(() => void refresh(), 1_000);
  else if (!poll) stopPolling();
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function clear(): void {
  if (app) app.textContent = '';
}

/* ICONS: stroke glyphs drawn like the app's (Hugeicons stroke-rounded, 24 grid,
 * 1.5 stroke). Inlined rather than depending on the icon package: six shapes. */
const ICONS = {
  ready:
    '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.4 2.4 4.6-5.3"/>',
  closed:
    '<path d="M12 3v8"/><path d="M7.05 6.6a7 7 0 1 0 9.9 0"/>',
  approval:
    '<path d="M12 3 4.5 6v5.5c0 4.4 3.1 8.1 7.5 9.5 4.4-1.4 7.5-5.1 7.5-9.5V6L12 3Z"/><path d="M12 10v3.5"/><circle cx="12" cy="16.5" r=".6" fill="currentColor"/>',
  denied:
    '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/>',
  saving:
    '<path d="M12 3a9 9 0 1 0 9 9"/>',
  saved:
    '<path d="M6 4.5h12a1 1 0 0 1 1 1V21l-7-4.2L5 21V5.5a1 1 0 0 1 1-1Z"/><path d="m9 10.5 2 2 4-4.5"/>',
  /* Popup v2's capture grid, drawn for Siraf in the same stroke. */
  region:
    '<path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16"/><rect x="8.5" y="8.5" width="7" height="7" rx="1"/>',
  visible:
    '<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M8.5 20h7M12 16.5V20"/>',
  fullPage:
    '<path d="M7 3h7l4 4v12.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19.5v-15A1.5 1.5 0 0 1 7.5 3Z"/><path d="M14 3v4h4M9 11h6M9 14.5h6M9 18h4"/>',
  savePage:
    '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.3 2.3 3.4 5.2 3.4 8.5s-1.1 6.2-3.4 8.5c-2.3-2.3-3.4-5.2-3.4-8.5S9.7 5.8 12 3.5Z"/>',
  saveLink:
    '<path d="M6.5 3.5h11a1 1 0 0 1 1 1V21L12 17l-6.5 4V4.5a1 1 0 0 1 1-1Z"/>',
  addFile:
    '<path d="M13.5 3H7.5A1.5 1.5 0 0 0 6 4.5v15A1.5 1.5 0 0 0 7.5 21h9a1.5 1.5 0 0 0 1.5-1.5V7.5L13.5 3Z"/><path d="M13.5 3v4.5H18M12 11v6M9 14h6"/>',
  error:
    '<path d="M10.3 4.2 2.9 17.3A2 2 0 0 0 4.6 20.3h14.8a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0Z"/><path d="M12 9.5v4"/><circle cx="12" cy="16.6" r=".6" fill="currentColor"/>',
} as const;

function glyph(name: keyof typeof ICONS, spin = false): HTMLElement {
  const box = el('div', { className: 'glyph' });
  box.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${spin ? ' class="spin"' : ''}>${ICONS[name]}</svg>`;
  return box;
}

type Tone = 'ok' | 'wait' | 'bad' | 'quiet';

/** The state card: a glyph, a title, a sentence, and anything below them. */
function card(tone: Tone, icon: keyof typeof ICONS, title: string, body: string | null, ...below: HTMLElement[]): HTMLElement {
  const text = el('div', {}, el('h2', {}, title));
  if (body) text.append(el('p', {}, body));
  const node = el('section', { className: `card ${tone}` }, glyph(icon, icon === 'saving'), text);
  for (const extra of below) {
    extra.classList.add('wide');
    node.append(extra);
  }
  return node;
}

/** The masthead's pill: one word on the one fact a popup is opened for —
 *  connected shows the open library's name (popup v2). */
function paintPill(view: PopupView, library: string | null): void {
  const pill = document.getElementById('pill');
  const text = document.getElementById('pill-text');
  if (!pill || !text) return;
  const kind = view.screen.kind;
  const [tone, label] = !view.connection.open
    ? (['bad', t('popup.pillClosed')] as const)
    : kind === 'approval'
      ? (['wait', t('popup.pillWaiting')] as const)
      : kind === 'denied'
        ? (['bad', t('popup.pillBlocked')] as const)
        : kind === 'error'
          ? (['bad', t('popup.pillProblem')] as const)
          : (['ok', library ?? t('v2.pillConnected')] as const);
  pill.className = `pill ${tone}`;
  text.textContent = label;
}

function queuedNote(queued: number, key: 'popup.queued' | 'popup.heldQueued' = 'popup.queued'): HTMLElement | null {
  return queued > 0 ? el('p', { className: 'note' }, t(key, { count: queued })) : null;
}

/** The Settings view is up (the gear): the status poll repaints the pill but
 *  leaves the page alone, so a switch is not redrawn under the reader's finger. */
let settingsOpen = false;

function toggleSettings(): void {
  settingsOpen = !settingsOpen;
  paintGear();
  if (settingsOpen && app) {
    stopPolling();
    clear();
    renderSettings(app);
  } else {
    void refresh();
  }
}

const GEAR =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1Z"/></svg>';
const BACK =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';

function paintGear(): void {
  const gear = document.getElementById('gear');
  if (!gear) return;
  gear.hidden = false;
  gear.innerHTML = settingsOpen ? BACK : GEAR;
  gear.setAttribute('aria-label', settingsOpen ? t('v2.back') : t('v2.settings'));
  gear.title = settingsOpen ? t('v2.back') : t('v2.settings');
  gear.onclick = toggleSettings;
}

/** Paint the view `viewFor` chose. Decides nothing itself. */
function render(status: BackfillStatus): void {
  if (!app) return;
  const view = viewFor(status);
  paintPill(view, status.library);
  if (settingsOpen) return;
  clear();
  const queued = queuedNote(view.connection.queued);

  switch (view.screen.kind) {
    case 'running':
      renderRunning(status);
      break;
    case 'replaying':
      renderReplaying(status);
      break;
    case 'app-closed':
      renderNotRunning(queued);
      break;
    case 'approval': {
      const code = el('div', { className: 'code' }, el('span', {}, t('popup.codeLabel')), el('strong', {}, view.screen.code ?? '····'));
      const held = queuedNote(view.connection.queued, 'popup.heldQueued');
      app.append(
        card('wait', 'approval', t('popup.approvalTitle'), t('popup.approvalBody'), code, held ?? el('p', { className: 'note' }, t('popup.approvalNote'))),
      );
      break;
    }
    case 'denied': {
      const held = queuedNote(view.connection.queued, 'popup.heldQueued');
      app.append(card('bad', 'denied', t('popup.deniedTitle'), t('popup.deniedBody'), ...(held ? [held] : [])));
      break;
    }
    case 'saving':
      app.append(card('quiet', 'saving', t('popup.savingTitle'), t('popup.savingBody')));
      break;
    case 'saved':
      app.append(
        card(
          'ok',
          'saved',
          t('popup.savedTitle'),
          /* Isolated left-to-right (LRI … PDI): a handle inside a Persian sentence
             would otherwise put its @ on the wrong end. */
          view.screen.label ? t('popup.savedFrom', { label: `\u2066${view.screen.label}\u2069` }) : t('popup.savedBody'),
        ),
      );
      break;
    case 'error':
      renderError(view.screen.reason);
      break;
    case 'chooser':
      app.append(card('ok', 'ready', t('popup.readyTitle'), t('popup.readyBody'), ...(queued ? [queued] : [])));
      break;
  }

  // Popup v2: the capture grid whenever Siraf is open and allows this
  // extension, and nothing is running over it.
  const connected = view.connection.open && (view.screen.kind === 'chooser' || view.screen.kind === 'saved' || view.screen.kind === 'saving' || (view.screen.kind === 'error' && view.screen.reason !== 'version'));
  if (connected) {
    renderGrid();
    renderMedia();
  }
  if (view.screen.kind === 'chooser' || view.screen.kind === 'saved') renderChooser();

  // Chrome-bookmarks Batch Import (ADR-0037) — a separate source from X; shown in
  // every idle state (its own app-open gating lives in the SW).
  if (view.showSources && view.connection.open) renderImports();

  syncPolling(view.poll);
}

/** Ask Chrome to open Siraf through its `siraf://` link. On the tab in front,
 *  so Chrome's "Open Siraf?" question appears over the page the reader is on;
 *  an external link does not navigate the tab. */
async function openSiraf(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  if (tab?.id !== undefined && /^https?:/.test(tab.url ?? '')) {
    await chrome.tabs.update(tab.id, { url: OPEN_APP_URL }).catch(() => undefined);
  } else {
    await chrome.tabs.create({ url: OPEN_APP_URL }).catch(() => undefined);
  }
}

/** Siraf is not running: say so, open it, or get it. */
function renderNotRunning(queued: HTMLElement | null): void {
  if (!app) return;
  const actions = el(
    'div',
    { className: 'actions start' },
    el('button', { className: 'primary', textContent: t('v2.openSiraf'), onclick: () => void openSiraf() }),
    el('button', {
      className: 'link',
      textContent: t('v2.download'),
      onclick: () => void chrome.tabs.create({ url: DOWNLOAD_URL }),
    }),
  );
  app.append(card('bad', 'closed', t('v2.notRunningTitle'), t('v2.notRunningBody'), actions, ...(queued ? [queued] : [])));
}

/* ── Popup v2: the capture grid ─────────────────────────────── */

const OUTCOME_KEY: Record<SaveOutcome, Parameters<typeof t>[0]> = {
  stored: 'v2.outStored',
  duplicate: 'v2.outDuplicate',
  tombstoned: 'v2.outTombstoned',
  queued: 'v2.outQueued',
  sent: 'v2.outSent',
  canceled: 'v2.outCanceled',
  not_a_page: 'v2.outNotAPage',
  too_large: 'v2.outTooLarge',
  unsupported: 'v2.outUnsupported',
  closed: 'v2.outClosed',
  not_paired: 'v2.outNotPaired',
  failed: 'v2.outFailed',
};

/** The shortcut each command has right now, as Chrome shows it (the reader may
 *  have changed it in chrome://extensions/shortcuts). */
async function shortcuts(): Promise<Record<string, string>> {
  try {
    const all = await chrome.commands.getAll();
    return Object.fromEntries(all.filter((c) => c.name && c.shortcut).map((c) => [c.name!, c.shortcut!]));
  } catch {
    return {};
  }
}

async function frontTab(): Promise<number | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  return tab?.id;
}

/** Six ways to save what is in front of you. A region is dragged on the page,
 *  so the popup gets out of the way; a file is picked on a page of its own
 *  (a file dialog closes a popup). The rest answer here, in one line. */
function renderGrid(): void {
  if (!app) return;
  const result = el('p', { className: 'note grid-result' });
  const grid = el('div', { className: 'grid' });
  const tiles: Array<[keyof typeof ICONS, Parameters<typeof t>[0], string | null, () => void]> = [
    ['region', 'v2.region', 'capture-region', () => void regionCapture()],
    ['visible', 'v2.visible', null, () => void runCapture(SAVE.visible)],
    ['fullPage', 'v2.fullPage', 'capture-page', () => void runCapture(SAVE.full)],
    ['savePage', 'v2.savePage', 'save-page', () => void runCapture(SAVE.page)],
    ['saveLink', 'v2.saveLink', null, () => void runCapture(SAVE.link)],
    ['addFile', 'v2.addFile', null, () => void addFile()],
  ];
  const keys: HTMLElement[] = [];
  for (const [icon, label, command, onclick] of tiles) {
    const key = el('span', { className: 'key' });
    if (command) key.dataset['command'] = command;
    keys.push(key);
    grid.append(el('button', { className: 'tile', onclick }, glyph(icon), el('span', {}, t(label)), key));
  }
  void shortcuts().then((map) => {
    for (const key of keys) key.textContent = map[key.dataset['command'] ?? ''] ?? '';
  });

  async function runCapture(type: string): Promise<void> {
    if (busy) return;
    busy = true;
    grid.classList.add('working');
    result.textContent = t('v2.outSent');
    try {
      const reply = (await chrome.runtime
        .sendMessage({ type, tabId: await frontTab() })
        .catch(() => undefined)) as SaveResult | undefined;
      result.textContent = t(OUTCOME_KEY[reply?.outcome ?? 'failed']);
      result.className = `note grid-result ${reply?.ok ? 'ok' : 'bad'}`;
    } finally {
      busy = false;
      grid.classList.remove('working');
    }
  }

  async function regionCapture(): Promise<void> {
    await chrome.runtime.sendMessage({ type: SAVE.region, tabId: await frontTab() }).catch(() => undefined);
    window.close();
  }

  function addFile(): void {
    void chrome.tabs.create({ url: chrome.runtime.getURL('/addfile.html') });
    window.close();
  }

  app.append(el('section', { className: 'group' }, el('h3', {}, t('v2.captureHeading')), grid, result));
}

/* ── Popup v2: Download media ──────────────────────────────── */

/** The media answer for the tab, asked once per popup open: the status poll
 *  repaints every second while something is moving, and each repaint must not
 *  ask Siraf again. */
let mediaAnswer: Promise<{ url: string; result: MediaResult } | null> | null = null;
function askMedia(download = false): Promise<{ url: string; result: MediaResult } | null> {
  return (async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    const url = tab?.url;
    if (!url || !/^https?:/.test(url)) return null;
    const result = (await chrome.runtime.sendMessage({ type: SAVE.media, url, download }).catch(() => undefined)) as
      | MediaResult
      | undefined;
    return result ? { url, result } : null;
  })();
}

/** When the page in front is a save: say so, and offer to fetch what of its
 *  media is not on this Mac yet. Nothing when it is not a save. */
function renderMedia(): void {
  if (!app) return;
  const row = el('div', { className: 'media-row' });
  row.hidden = true;
  app.append(row);
  mediaAnswer ??= askMedia();
  void mediaAnswer.then((answer) => {
    if (!answer?.result.found) return;
    row.hidden = false;
    const { missing } = answer.result;
    if (missing === 0) {
      row.append(glyph('saved'), el('span', {}, t('v2.inSiraf')));
      return;
    }
    const button = el('button', {
      className: 'block',
      textContent: t('v2.downloadMedia', { count: missing }),
      onclick: () => {
        button.disabled = true;
        void askMedia(true).then((next) => {
          button.textContent = next?.result.downloading ? t('v2.downloading') : t('v2.outFailed');
          if (next) mediaAnswer = Promise.resolve({ ...next, result: { ...next.result, missing } });
        });
      },
    });
    row.append(el('span', {}, t('v2.mediaMissing', { count: missing })), button);
  });
}

const ERROR_TEXT: Record<ErrorReason, [string, string]> = {
  version: ['popup.errorVersionTitle', 'popup.errorVersionBody'],
  signed_out: ['popup.errorSignedOutTitle', 'popup.errorSignedOutBody'],
  rate_limited: ['popup.errorRateTitle', 'popup.errorRateBody'],
  challenge: ['popup.errorChallengeTitle', 'popup.errorChallengeBody'],
  failed: ['popup.errorFailedTitle', 'popup.errorFailedBody'],
};

function renderError(reason: ErrorReason): void {
  if (!app) return;
  const [title, body] = ERROR_TEXT[reason];
  /* Only a failed save has something to retry: the version needs an update and
     X's refusals need the reader, not this button. */
  const retry =
    reason === 'failed'
      ? [el('button', { className: 'block', textContent: t('popup.retry'), onclick: () => void refresh() })]
      : [];
  app.append(card('bad', 'error', t(title), t(body), ...retry));
}

function renderChooser(): void {
  if (!app) return;
  const row = el('div', { className: 'row' });
  for (const count of BOUNDED) {
    row.append(el('button', { textContent: t('popup.lastN', { count }), onclick: () => start(count) }));
  }
  const group = el(
    'section',
    { className: 'group' },
    el('h3', {}, t('popup.xHeading')),
    row,
    el('button', { className: 'block primary', textContent: t('popup.importAll'), onclick: confirmAll }),
  );

  // EXPERIMENTAL only (ADR-0035) — dead-code-eliminated from the store build.
  if (EXPERIMENTAL) {
    group.append(
      el('button', {
        className: 'block',
        textContent: t('popup.replayExperimental'),
        onclick: () => start('all', REPLAY.start),
      }),
    );
  }
  app.append(group);
}

/** The one-shot imports: Chrome's whole bookmark tree. (X's imports are the
 *  "Last N" row above.) The switches that used to sit here are in Settings. */
function renderImports(): void {
  if (!app) return;
  app.append(
    el(
      'section',
      { className: 'group' },
      el('h3', {}, t('popup.chromeHeading')),
      el('button', { className: 'block', textContent: t('popup.importChrome'), onclick: importChrome }),
    ),
  );
}

async function importChrome(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const res = (await chrome.runtime
      .sendMessage({ type: CHROME.import })
      .catch(() => undefined)) as ChromeImportResult | undefined;
    if (!app) return;
    // A result screen is not a status screen: hold it until the reader leaves it.
    stopPolling();
    clear();
    const back = el('button', { className: 'block', textContent: t('popup.back'), onclick: () => void refresh() });
    if (!res || !res.ok) {
      // Say the actual cause: "Open Siraf first" is wrong and confusing when
      // Siraf is open and simply busy with another run.
      app.append(
        card('bad', 'error', t('popup.errorFailedTitle'), res?.reason === 'busy' ? t('popup.busy') : t('popup.chromeOpenFirst'), back),
      );
    } else {
      app.append(card('ok', 'saved', t('popup.savedTitle'), t('popup.chromeImported', { count: res.imported }), back));
    }
  } finally {
    busy = false;
  }
}

function confirmAll(): void {
  if (!app) return;
  clear();
  app.append(
    card(
      'wait',
      'approval',
      t('popup.importAll'),
      t('popup.confirmAll'),
      el(
        'div',
        { className: 'actions' },
        el('button', { textContent: t('popup.back'), onclick: () => void refresh() }),
        el('button', { className: 'primary', textContent: t('popup.confirmAllYes'), onclick: () => start('all') }),
      ),
    ),
  );
}

function renderRunning(status: BackfillStatus): void {
  if (!app) return;
  app.append(
    card(
      'quiet',
      'saving',
      t('popup.savingImportTitle'),
      t('popup.importing', {
        imported: formatNumber(status.imported),
        scanned: formatNumber(status.scanned),
      }),
      el('button', { className: 'block', textContent: t('popup.cancelImport'), onclick: cancel }),
    ),
  );
}

function renderReplaying(status: BackfillStatus): void {
  if (!app) return;
  app.append(
    card(
      'quiet',
      'saving',
      t('popup.replaying', { imported: formatNumber(status.replayImported) }),
      t('popup.replayingNote'),
      el('button', { className: 'block', textContent: t('popup.cancelImport'), onclick: cancel }),
    ),
  );
}

/** Ask the SW to start a run. `type` is narrowed to the two that take a target. */
async function start(
  target: BackfillTarget,
  type: typeof BACKFILL.start | typeof REPLAY.start = BACKFILL.start,
): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const result = (await chrome.runtime.sendMessage({ type, target }).catch((error: unknown) => {
      console.warn('[siraf popup] sendMessage failed:', error);
      return undefined;
    })) as StartResult | undefined;
    await refresh();
    // A refused start used to repaint the chooser and look like nothing
    // happened. Say why, under the buttons.
    if (result && !result.ok && app) {
      app.append(el('p', { className: 'note' }, result.reason === 'busy' ? t('popup.busy') : t('popup.openFirst')));
    }
  } finally {
    busy = false;
  }
}

async function cancel(): Promise<void> {
  await chrome.runtime.sendMessage({ type: BACKFILL.cancel }).catch(() => undefined);
  await refresh();
}

/* No answer is not "Siraf is closed": ask again shortly, a few times, before
 * letting the closed card stand (it does not poll). */
let unanswered = 0;
async function refresh(): Promise<void> {
  const status = await getStatus();
  if (status === null && unanswered < 5) {
    unanswered += 1;
    setTimeout(() => void refresh(), 400);
  } else if (status !== null) {
    unanswered = 0;
  }
  render(status ?? emptyStatus());
}

/* The masthead, and which way the popup runs. Both live here rather than in
 * `index.html` because markup has no way to reach a catalog — and `dir` has to
 * be stamped before anything paints, or a Persian popup lays out
 * left-to-right for a frame (ADR-0010). */
function paintChrome(): void {
  document.documentElement.dir = direction();
  // `index.html` is static `lang="en"`; without this a Persian popup renders
  // `dir="rtl" lang="en"`, which is wrong for a screen reader and for font
  // fallback.
  document.documentElement.lang = language();
  const heading = document.getElementById('heading');
  if (heading) heading.textContent = t('popup.title');
}

paintChrome();
paintGear();
void refresh();
