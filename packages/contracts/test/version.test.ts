import { test, expect, describe } from 'bun:test';
import {
  versionCompat,
  PROTOCOL_VERSION,
  MIN_SUPPORTED_VERSION,
} from '@siraf/contracts';

describe('version constants', () => {
  // ADR-0053 bumped the wire to v2 (`article` + `links`), then to v3 (`thread`).
  // MIN_SUPPORTED stays 1: unknown fields strip, so an older extension's payload
  // is still perfectly valid.
  test('PROTOCOL_VERSION is 5 and MIN_SUPPORTED_VERSION stays 1', () => {
    expect(PROTOCOL_VERSION).toBe(5);
    expect(MIN_SUPPORTED_VERSION).toBe(1);
  });

  // The stamp only does its job if it MOVES when the payload shape does. Each of
  // these fields was a wire addition; a build that carries one and stamps an
  // older version tells the desktop nothing has changed, and the desktop then
  // strips the field in silence.
  test('every wire field addition so far is reflected in the version', () => {
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(3);
  });

  test('the floor never rises above the ceiling', () => {
    expect(MIN_SUPPORTED_VERSION).toBeLessThanOrEqual(PROTOCOL_VERSION);
  });
});

describe('versionCompat', () => {
  test('below MIN_SUPPORTED_VERSION is too_old', () => {
    expect(versionCompat(0)).toBe('too_old');
  });

  test('the current version is ok', () => {
    expect(versionCompat(PROTOCOL_VERSION)).toBe('ok');
  });

  test('a still-supported older version is ok', () => {
    expect(versionCompat(MIN_SUPPORTED_VERSION)).toBe('ok');
  });

  test('above PROTOCOL_VERSION is newer_than_supported', () => {
    expect(versionCompat(PROTOCOL_VERSION + 1)).toBe('newer_than_supported');
  });
});
