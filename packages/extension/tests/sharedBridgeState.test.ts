import { afterEach, describe, expect, it } from 'vitest';
import {
  ExtensionBridgeClient,
  peekSharedBridgeState,
  type EdaRuntime,
} from '../src/index.js';

/**
 * Regression for the 2026-12-23 Show Status bug: Connect ran in one
 * extension context, Show Status in another where the module-level
 * client was null, so the toast said Disconnected while the daemon
 * held a live connection. State must persist across contexts (eda
 * object + globalThis), and the sys_WebSocket.register tier must
 * report close/error so the flag can fall.
 */
describe('shared bridge state across extension contexts', () => {
  const clients: ExtensionBridgeClient[] = [];
  afterEach(() => {
    while (clients.length) clients.pop()!.disconnect();
  });

  function mockRegisterEda() {
    const captured: {
      onMessage?: (ev: { data: string }) => void;
      onConnected?: () => void;
      onClose?: (ev?: unknown) => void;
      onError?: (ev?: unknown) => void;
      sent: string[];
      closedIds: string[];
    } = { sent: [], closedIds: [] };
    const eda: EdaRuntime = {
      sys_Environment: { getEditorCurrentVersion: () => '4.1.128' },
      dmt_SelectControl: {
        getCurrentDocumentInfo: async () => ({ documentType: 0, uuid: '', projectName: '' }),
      },
      sys_WebSocket: {
        register: (_id, _url, onMessage, onConnected, onClose, onError) => {
          captured.onMessage = onMessage;
          captured.onConnected = onConnected;
          captured.onClose = onClose;
          captured.onError = onError;
          queueMicrotask(() => onConnected?.());
        },
        send: (_id, data) => captured.sent.push(data),
        close: (id) => captured.closedIds.push(id),
      },
    };
    return { eda, captured };
  }

  it('register tier connects, sends hello, and a second context sees connected', async () => {
    const { eda, captured } = mockRegisterEda();
    const ctxA = new ExtensionBridgeClient({ eda });
    clients.push(ctxA);
    await ctxA.connect();
    expect(ctxA.isConnected()).toBe(true);
    expect(captured.sent.some((d) => JSON.parse(d).type === 'hello')).toBe(true);
    expect(JSON.parse(captured.sent[0]).extensionVersion).toBe('0.1.1');

    // Fresh instance = the other menu context that never ran Connect.
    const ctxB = new ExtensionBridgeClient({ eda });
    clients.push(ctxB);
    expect(ctxB.isConnected()).toBe(true);
    expect(peekSharedBridgeState(eda)?.connected).toBe(true);
    expect(peekSharedBridgeState(eda)?.client).toBe(ctxA);
  });

  it('register close handler drops the shared flag', async () => {
    const { eda, captured } = mockRegisterEda();
    const ctxA = new ExtensionBridgeClient({ eda });
    clients.push(ctxA);
    await ctxA.connect();
    expect(ctxA.isConnected()).toBe(true);

    captured.onClose?.('1006');
    expect(ctxA.isConnected()).toBe(false);
    const ctxB = new ExtensionBridgeClient({ eda });
    clients.push(ctxB);
    expect(ctxB.isConnected()).toBe(false);
    expect(peekSharedBridgeState(eda)?.lastCloseReason).toContain('sys_WebSocket close');
  });

  it('disconnect from the other context clears shared state', async () => {
    const { eda } = mockRegisterEda();
    const ctxA = new ExtensionBridgeClient({ eda });
    clients.push(ctxA);
    await ctxA.connect();
    const sharedClient = peekSharedBridgeState(eda)?.client;
    expect(sharedClient).toBe(ctxA);
    sharedClient!.disconnect();
    expect(ctxA.isConnected()).toBe(false);
    expect(peekSharedBridgeState(eda)?.connected).toBe(false);
  });
});
