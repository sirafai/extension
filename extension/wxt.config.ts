import { defineConfig } from 'wxt';

// Siraf browser extension (ADR-0035 / ADR-0036).
//
// Two variants come out of ONE codebase via WXT build modes — the A+/B firewall:
//   • STORE build (default `wxt build`, mode "production"): passive capture +
//     backfill only. The experimental Active-Replay path is gated behind
//     `import.meta.env.MODE === 'experimental'`, which Vite inlines to a literal,
//     so the replay code is dead-code-eliminated and NEVER ships (ADR-0035). The
//     firewall is BUILD-TIME, not a runtime flag — a reviewer sees no replay code
//     and no replay permissions.
//   • EXPERIMENTAL build (`wxt build --mode experimental`): adds the replay path,
//     for the owner to battle-test by sideloading. Same A+ permission set — replay
//     harvests ct0 + bearer from intercepted headers and lets host_permissions send
//     the auth cookie, so even this build needs NO `cookies` permission.
//
// `manifest.key` reuses the retired seed's PINNED public key (S4 #50) so the
// unpacked dev ID stays `ifdidedpekpncgfejoehmhbeekiglnfl` — the id the desktop's
// installed dev native-messaging manifest already trusts.
//
// INSTAGRAM IS A THIRD, OFF-BY-DEFAULT AXIS (ADR-0054). `SIRAF_INSTAGRAM=1 wxt build`
// adds the two Instagram content scripts and the `https://www.instagram.com/*`
// host permission; a plain build has neither — the scripts are removed from the
// entrypoint list and the permission is never written, so the shipped extension
// asks for nothing it does not use. `verify:firewall` checks both directions.
const INSTAGRAM = process.env['SIRAF_INSTAGRAM'] === '1';

const SEED_PUBLIC_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxEyqNx2h0h1fz8T3BMh5vxvcWCfG/P8cLZnEYsJksvBrlhcumdvhEfQE6otLSqC4JqPesa6+xC9eESvHLvbRjYW5ue1BR2qq6NC10OUFpzH58248RJk0MiZ8dF76ePZeZknYYbQT+o4pBIz2C70z81qJpPx6c8hX64eyl7meLTVMKnrqJei+E2UylDdPdHRo58Ff/CNFRCcKb4jLaIOn9d4BkQRbXCgnbuySzFXCW8Fx84aSYK26zASTHD5k+S6NGE7ASns6WNaAgVdZn1Wog526xpBTFPecDMeMctJSpCXf8a0op+rSG6zD33UrRr4rNnjG+W0qveiuUWCRs6FoRwIDAQAB';

/** portless injects `PORT` and `HOST`; without them, let WXT pick (first free of
 *  3000-3010, bound to `localhost`). The host matters: `localhost` resolves to
 *  ::1 here, which the proxy — forwarding to 127.0.0.1 — cannot reach. */
function devBind(): { port?: number; host?: string } {
  const port = Number(process.env['PORT']);
  const host = process.env['HOST'];
  return {
    ...(Number.isInteger(port) && port > 0 ? { port } : {}),
    ...(host ? { host } : {}),
  };
}

/** The origin extension pages fetch dev assets (and the HMR socket) from —
 *  the bind host, NOT a local proxy's HTTPS hostname. WXT
 *  writes this origin into `script-src`, and Chrome's MV3 CSP validator accepts
 *  only bare `http://localhost` / `http://127.0.0.1` sources there; anything
 *  else and the unpacked load dies with "Insecure CSP value". Nothing is lost:
 *  the pages live on `chrome-extension://`, so a stable public hostname buys
 *  them nothing. */
function devOrigin(): { origin?: string } {
  const host = process.env['HOST'];
  return host ? { origin: `http://${host}` } : {};
}

export default defineConfig({
  imports: false,
  // Ports are never chosen here — portless hands one down (`PORT`) and binds it
  // to 127.0.0.1 (`HOST`). It must be the SAME port every run: WXT bakes it into
  // the manifest CSP, and Chrome only re-reads the manifest when the extension is
  // reloaded, so a new port each run leaves the loaded extension refusing the dev
  // client it was just told to fetch — and the SW can't reach the server to
  // self-reload out of it. Hence `appPort` pinned in package.json (outside
  // portless's random 4000-4999 pool, so nothing else drifts into it); vite runs
  // `strictPort`, so a squatter fails the run loudly instead of silently moving.
  // A local proxy's HTTPS hostname goes unused here:
  // `origin` feeds the CSP, which Chrome restricts to loopback (see
  // `devOrigin`). Outside portless, WXT falls back to its own defaults.
  dev: { server: { ...devBind(), ...devOrigin() } },
  // Don't auto-launch a throwaway Chrome in dev — it wouldn't have the native
  // messaging host (installed in your real profile) or your x.com login. Run
  // `bun run dev` for HMR, then load `.output/chrome-mv3-dev` into your OWN Chrome.
  webExt: { disabled: true },
  hooks: {
    // WXT copies a runtime-registered content script's `matches` into
    // `host_permissions`, which would put the Pinterest site back in the install
    // warning. It must be OPTIONAL only (ADR-0055), so take it out again.
    'build:manifestGenerated': (_wxt, manifest) => {
      manifest.host_permissions = (manifest.host_permissions ?? []).filter(
        (host: string) => !host.includes('pinterest.com'),
      );
    },
    'entrypoints:found': (_wxt, infos) => {
      if (INSTAGRAM) return;
      for (let i = infos.length - 1; i >= 0; i -= 1) {
        if (infos[i]?.name.startsWith('ig-')) infos.splice(i, 1);
      }
    },
  },
  // THE FILE PEOPLE INSTALL BY HAND (the launch does not use the Chrome Web
  // Store). A fixed name, so the install guide and the download link can name
  // it: `.output/siraf-extension-<version>.zip`. Unzipped, it is the folder
  // Chrome's "Load unpacked" takes. The pinned `key` above keeps its ID the one
  // the app's native host trusts. No sources zip: that is for Firefox and Opera.
  zip: { artifactTemplate: 'siraf-extension-{{version}}.zip', zipSources: false },
  manifest: ({ mode }) => ({
    name: mode === 'experimental' ? 'Siraf (experimental)' : 'Siraf',
    description: INSTAGRAM
      ? 'Save your X, Chrome and Instagram bookmarks to your local Siraf library.'
      : 'Save your X and Chrome bookmarks to your local Siraf library.',
    key: SEED_PUBLIC_KEY,
    // The A+ permission set (ADR-0035) — IDENTICAL in both variants: NO `cookies`.
    // `alarms` schedules the S8.2 Periodic Check (both builds; benign — no auth prompt).
    // `bookmarks` powers the Chrome-bookmarks adapter (ADR-0037; read-only use).
    // `scripting` registers the Pinterest content scripts at run time (ADR-0055); it
    // grants no site access and shows no warning. The site itself is OPTIONAL below.
    // `contextMenus` (popup v2): "Save page / link to Siraf" on right-click. No
    // install warning.
    // `activeTab` (popup v2): the captures read and picture the tab the reader
    // clicked the toolbar button or pressed a shortcut on — that tab only, for
    // that moment. No install warning; no standing access to any site.
    permissions: ['nativeMessaging', 'storage', 'unlimitedStorage', 'notifications', 'bookmarks', 'alarms', 'scripting', 'activeTab', 'contextMenus'],
    optional_host_permissions: ['https://*.pinterest.com/*'],
    host_permissions: INSTAGRAM ? ['https://x.com/*', 'https://www.instagram.com/*'] : ['https://x.com/*'],
    action: { default_title: 'Siraf', default_icon: { 16: 'icon-16.png', 48: 'icon-48.png', 128: 'icon.png' } },
    // Popup v2's shortcuts. Changeable in chrome://extensions/shortcuts.
    commands: {
      'capture-region': { suggested_key: { default: 'Alt+Shift+A' }, description: 'Save a region of the page to Siraf' },
      'capture-page': { suggested_key: { default: 'Alt+Shift+F' }, description: 'Save the whole page as a picture' },
      'save-page': { suggested_key: { default: 'Alt+Shift+S' }, description: 'Save this page to Siraf' },
    },
    icons: { 16: 'icon-16.png', 48: 'icon-48.png', 128: 'icon.png' },
  }),
});
