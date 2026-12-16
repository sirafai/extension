import { describe, expect, test } from 'bun:test';

import { PINTEREST_ORIGINS, pinterestScripts, reconcile } from '../lib/pinterest-registration';
import type { PinterestScript, RegistrationDeps } from '../lib/pinterest-registration';

// ADR-0055 amendment: the Pinterest scripts are registered only while the switch
// is on AND the site permission is held; every other state has none registered.

function world(initial: { enabled: boolean; permission: boolean; registered?: string[] }) {
  const state = { ...initial, registered: [...(initial.registered ?? [])] };
  const calls: string[] = [];
  const deps: RegistrationDeps = {
    isEnabled: async () => state.enabled,
    hasPermission: async () => state.permission,
    registeredIds: async () => [...state.registered],
    register: async (scripts: PinterestScript[]) => {
      calls.push('register');
      state.registered.push(...scripts.map((s) => s.id));
    },
    unregister: async (ids) => {
      calls.push('unregister');
      state.registered = state.registered.filter((id) => !ids.includes(id));
    },
  };
  return { state, calls, deps };
}

const ALL = pinterestScripts().map((s) => s.id);

describe('the scripts', () => {
  test('the same two the manifest used to declare, on Pinterest only', () => {
    const scripts = pinterestScripts();
    expect(scripts.map((s) => s.js)).toEqual([['content-scripts/pinterest-main.js'], ['content-scripts/pinterest.js']]);
    expect(scripts.map((s) => s.world)).toEqual(['MAIN', undefined]);
    for (const s of scripts) {
      expect(s.matches).toEqual(PINTEREST_ORIGINS);
      expect(s.runAt).toBe('document_start');
    }
    expect(PINTEREST_ORIGINS).toEqual(['https://*.pinterest.com/*']);
  });
});

describe('reconcile', () => {
  test('switch off, no permission: nothing registered, nothing done', async () => {
    const w = world({ enabled: false, permission: false });
    expect(await reconcile(w.deps)).toBe('unchanged');
    expect(w.calls).toEqual([]);
  });

  test('switch on but the prompt not accepted: still nothing', async () => {
    const w = world({ enabled: true, permission: false });
    expect(await reconcile(w.deps)).toBe('unchanged');
    expect(w.state.registered).toEqual([]);
  });

  test('permission held but switch off: nothing', async () => {
    const w = world({ enabled: false, permission: true });
    expect(await reconcile(w.deps)).toBe('unchanged');
    expect(w.state.registered).toEqual([]);
  });

  test('both hold: registers both scripts, once', async () => {
    const w = world({ enabled: true, permission: true });
    expect(await reconcile(w.deps)).toBe('registered');
    expect(w.state.registered).toEqual(ALL);
    expect(await reconcile(w.deps)).toBe('unchanged');
    expect(w.calls).toEqual(['register']);
  });

  test('switch turned off: the registration is removed', async () => {
    const w = world({ enabled: true, permission: true, registered: ALL });
    w.state.enabled = false;
    expect(await reconcile(w.deps)).toBe('unregistered');
    expect(w.state.registered).toEqual([]);
  });

  test('permission taken away in Chrome: the registration goes too', async () => {
    const w = world({ enabled: true, permission: true, registered: ALL });
    w.state.permission = false;
    expect(await reconcile(w.deps)).toBe('unregistered');
    expect(w.state.registered).toEqual([]);
  });

  test('a half registration is replaced, not extended', async () => {
    const w = world({ enabled: true, permission: true, registered: [ALL[0]!] });
    expect(await reconcile(w.deps)).toBe('registered');
    expect(w.state.registered).toEqual(ALL);
    expect(w.calls).toEqual(['unregister', 'register']);
  });

  test('leaves scripts it does not own alone', async () => {
    const w = world({ enabled: false, permission: false, registered: ['somebody-else'] });
    expect(await reconcile(w.deps)).toBe('unchanged');
    expect(w.state.registered).toEqual(['somebody-else']);
  });
});
