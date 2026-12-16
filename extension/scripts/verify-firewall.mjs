// Firewall check (ADR-0035): the STORE build must contain NEITHER the Active-Replay
// code NOR a `cookies` permission. Wired as `verify:firewall` (which builds the
// store variant first). The experimental variant deliberately DOES contain the
// replay code — that's the point — so only the store output is inspected here.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const outDir = fileURLToPath(new URL('../.output/chrome-mv3/', import.meta.url));

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(path));
    else files.push(path);
  }
  return files;
}

// Markers that exist ONLY in the replay path (lib/replay.ts + the harvest tag).
const SENTINELS = ['SIRAF_ACTIVE_REPLAY_a91f', 'siraf-x-replay'];

const jsFiles = walk(outDir).filter((f) => f.endsWith('.js'));
const codeHits = [];
for (const file of jsFiles) {
  const source = readFileSync(file, 'utf8');
  for (const sentinel of SENTINELS) {
    if (source.includes(sentinel)) codeHits.push(`${file} contains "${sentinel}"`);
  }
}

const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'));
const permissions = manifest.permissions ?? [];
const hasCookies = permissions.includes('cookies');

let ok = true;
if (codeHits.length > 0) {
  ok = false;
  console.error('FAIL: store bundle contains Active-Replay code:');
  for (const hit of codeHits) console.error('  - ' + hit);
}
if (hasCookies) {
  ok = false;
  console.error('FAIL: store manifest requests the `cookies` permission.');
}

// Instagram is opt-in at build time (ADR-0054): the default build must carry no
// Instagram host permission, no Instagram content script and no Instagram code.
const hosts = [...(manifest.host_permissions ?? []), ...(manifest.content_scripts ?? []).flatMap((s) => s.matches ?? [])];
if (hosts.some((h) => h.includes('instagram.com'))) {
  ok = false;
  console.error('FAIL: default manifest names instagram.com (host permission or content script).');
}
if (jsFiles.some((f) => /(^|\/)ig-/.test(f) || readFileSync(f, 'utf8').includes('/api/v1/feed/saved/posts'))) {
  ok = false;
  console.error('FAIL: default bundle contains the Instagram capture code.');
}

if (!ok) process.exit(1);
console.log('OK: store build contains no replay code, no `cookies` permission and nothing for Instagram.');
console.log('  permissions: ' + JSON.stringify(permissions));
console.log('  scanned ' + jsFiles.length + ' JS file(s).');
