import { test, expect, describe } from 'bun:test';
import { PROTOCOL_VERSION } from '@siraf/contracts';
import { helloMessage, ingestMessage } from '../lib/native-messages';

describe('native-messaging envelope builders', () => {
  test('helloMessage carries the protocol version', () => {
    expect(helloMessage()).toEqual({ type: 'hello', protocolVersion: PROTOCOL_VERSION });
  });

  test('ingestMessage carries the requestId, version, and items', () => {
    const items = [{ platform: 'x' as const, sourceId: '1' }];
    expect(ingestMessage(7, items)).toEqual({
      type: 'ingest',
      protocolVersion: PROTOCOL_VERSION,
      requestId: 7,
      items,
    });
  });
});
