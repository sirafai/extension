# Siraf browser extension

The Chrome extension for [Siraf](https://getsiraf.com), a local-first bookmark
library for the Mac. It saves what you bookmark on X, posts from Instagram and
Pinterest (when you switch those on), your Chrome bookmarks, and any page or
screenshot you choose — into the Siraf app running on the same Mac. Nothing goes
to a server: the extension talks only to the app, over Chrome's native
messaging.

## What the extension does, and what it does not

- It **watches** the responses the sites already send to your browser, and the
  pages you open. It sends them, **unparsed**, to the Siraf app, which reads them
  and decides what to keep. The extension itself contains no parser for any
  site's data.
- The one thing it **fetches** on its own is narrow: an X Article's body or a
  thread's other posts, for a post you saved, in your own tab, paced.
- The first time it connects, the Siraf app **asks you** to allow it, showing a
  four-character code that the popup also shows. Until you allow it, nothing it
  sends is stored; captures wait in the extension.
- Permissions: `nativeMessaging`, `storage`, `unlimitedStorage`, `notifications`,
  `bookmarks`, `alarms`, `scripting`, `activeTab`, `contextMenus`, and the
  `x.com` site. Pinterest access is optional and asked for only when you switch
  Pinterest on. There is no `cookies` permission.

## Layout

```
extension/            the extension (WXT, Manifest V3, TypeScript)
  entrypoints/        background service worker, popup, content scripts
  lib/                everything the entrypoints are wired from, unit-tested
  lib/routes/         which endpoints and pages are watched (routing only)
  locales/            Persian (first) and English
packages/contracts/   the wire protocol between extension and app
```

## Build

Requires [Bun](https://bun.sh) 1.1 or later.

```bash
bun install
bun run build          # → extension/.output/chrome-mv3
bun run zip            # → extension/.output/siraf-extension-<version>.zip
```

Check it:

```bash
bun run typecheck
bun run lint
bun run test
bun run verify:firewall   # the store build has no replay code and no cookies permission
```

## Load it in Chrome

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose `extension/.output/chrome-mv3`.
3. Open the Siraf app on the same Mac. Click the Siraf icon in Chrome's toolbar;
   the app asks you to allow the extension, with the same code the popup shows.

The extension's ID is fixed by the public key in `extension/wxt.config.ts`, so
the app recognises it. A build with a different key gets a different ID, which
the app will not talk to.

## Variants

- `bun run --cwd extension build` — the store build.
- `bun run --cwd extension build:experimental` — adds an experimental
  "active replay" import, for testing only.
- `bun run --cwd extension build:instagram` — adds the Instagram source.

## Notes for contributors

Comments cite decision records as `ADR-00xx`. Those records live with the app,
which is not public; each comment says what the decision is where it matters.

## License

MIT — see `LICENSE`. Copyright (c) 2026 Siraf.
