// Popup v2's "Add file": pick or drop files; each goes to Siraf as its bytes
// (the service worker's `save_file`), with a line saying what became of it.
import { SAVE } from '../../lib/messages';
import type { SaveOutcome, SaveResult } from '../../lib/messages';
import { FILE_MAX_BYTES, bytesToBase64 } from '../../lib/screen-capture';
import { direction, language, t } from '../../lib/i18n';

document.documentElement.dir = direction();
document.documentElement.lang = language();
const $ = (id: string): HTMLElement => document.getElementById(id)!;
$('title').textContent = t('v2.addFileTitle');
$('body').textContent = t('v2.addFileBody');
$('hint').textContent = t('v2.addFileHint');
$('choose').textContent = t('v2.addFileChoose');

const input = $('input') as HTMLInputElement;
const drop = $('drop');
$('choose').addEventListener('click', (event) => {
  event.preventDefault();
  input.click();
});
input.addEventListener('change', () => {
  if (input.files) void send([...input.files]);
  input.value = '';
});
drop.addEventListener('dragover', (event) => {
  event.preventDefault();
  drop.classList.add('over');
});
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (event) => {
  event.preventDefault();
  drop.classList.remove('over');
  if (event.dataTransfer?.files) void send([...event.dataTransfer.files]);
});

const KEYS: Record<SaveOutcome, Parameters<typeof t>[0]> = {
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

/** One at a time: a video is large, and Siraf stores files in order anyway. */
async function send(files: File[]): Promise<void> {
  for (const file of files) {
    const state = document.createElement('span');
    state.textContent = t('v2.outSent');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = file.name;
    const row = document.createElement('li');
    row.append(name, state);
    $('list').prepend(row);
    let result: SaveResult;
    if (file.size > FILE_MAX_BYTES) {
      result = { ok: false, outcome: 'too_large' };
    } else {
      const data = bytesToBase64(new Uint8Array(await file.arrayBuffer()));
      result = ((await chrome.runtime.sendMessage({ type: SAVE.file, name: file.name, data }).catch(() => undefined)) as
        | SaveResult
        | undefined) ?? { ok: false, outcome: 'failed' };
    }
    state.textContent = t(KEYS[result.outcome]);
    state.className = result.ok ? 'ok' : 'bad';
  }
}
