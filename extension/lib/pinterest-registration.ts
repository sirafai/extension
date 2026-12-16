// Pinterest access on demand (ADR-0055 amendment). The extension ships NO
// Pinterest site permission and NO Pinterest content script in its manifest, so
// Chrome has nothing to warn about at install or update. Both appear only when
// the owner turns the Pinterest switch on and says yes in Chrome's own prompt:
//
//   switch on  +  permission granted  =>  the two scripts are registered
//   anything else                     =>  they are not
//
// `reconcile` is that one rule, applied from whatever event fired (the switch
// changed, the permission was granted or taken away, the browser started, the
// extension updated), so no path can leave a script registered without the
// switch and the permission both holding. Chrome-free: every browser call is an
// injected function, as in `chrome-realtime`.

import type { QueueStore } from './offline-queue';
import { isPinterestEnabled } from './pinterest-switch';

/** The only site Pinterest access reaches. */
export const PINTEREST_ORIGINS = ['https://*.pinterest.com/*'];

/** Where WXT puts the two content scripts (they are built, just not in the manifest). */
export const PINTEREST_MAIN_FILE = 'content-scripts/pinterest-main.js';
export const PINTEREST_ORCHESTRATOR_FILE = 'content-scripts/pinterest.js';

export interface PinterestScript {
  id: string;
  matches: string[];
  js: string[];
  runAt: 'document_start';
  world?: 'MAIN';
  persistAcrossSessions: true;
}

/** The two scripts, exactly as the manifest used to declare them. */
export function pinterestScripts(): PinterestScript[] {
  return [
    {
      id: 'siraf-pinterest-main',
      matches: PINTEREST_ORIGINS,
      js: [PINTEREST_MAIN_FILE],
      runAt: 'document_start',
      world: 'MAIN',
      persistAcrossSessions: true,
    },
    {
      id: 'siraf-pinterest',
      matches: PINTEREST_ORIGINS,
      js: [PINTEREST_ORCHESTRATOR_FILE],
      runAt: 'document_start',
      persistAcrossSessions: true,
    },
  ];
}

export interface RegistrationDeps {
  /** Is the switch on? */
  isEnabled: () => Promise<boolean>;
  /** Does the extension hold the Pinterest site permission right now? */
  hasPermission: () => Promise<boolean>;
  /** Ids of this extension's dynamically registered scripts. */
  registeredIds: () => Promise<string[]>;
  register: (scripts: PinterestScript[]) => Promise<void>;
  unregister: (ids: string[]) => Promise<void>;
}

export type Reconciled = 'registered' | 'unregistered' | 'unchanged';

/** Make the registration match `switch on AND permission granted`. Idempotent. */
export async function reconcile(deps: RegistrationDeps): Promise<Reconciled> {
  const scripts = pinterestScripts();
  const ids = scripts.map((s) => s.id);
  const have = (await deps.registeredIds()).filter((id) => ids.includes(id));
  const want = (await deps.isEnabled()) && (await deps.hasPermission());

  if (!want) {
    if (have.length === 0) return 'unchanged';
    await deps.unregister(have);
    return 'unregistered';
  }
  if (have.length === ids.length) return 'unchanged';
  // A partial registration is worse than none: drop it and start clean.
  if (have.length > 0) await deps.unregister(have);
  await deps.register(scripts);
  return 'registered';
}

/** The browser bindings, for the service worker and the popup. */
export function chromeRegistrationDeps(store: QueueStore): RegistrationDeps {
  return {
    isEnabled: () => isPinterestEnabled(store),
    hasPermission: () => chrome.permissions.contains({ origins: PINTEREST_ORIGINS }),
    registeredIds: async () => (await chrome.scripting.getRegisteredContentScripts()).map((s) => s.id),
    register: (scripts) => chrome.scripting.registerContentScripts(scripts),
    unregister: (ids) => chrome.scripting.unregisterContentScripts({ ids }),
  };
}
