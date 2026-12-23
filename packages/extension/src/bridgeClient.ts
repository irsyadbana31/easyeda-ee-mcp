import {
  DEFAULT_WS_HOST,
  DEFAULT_WS_PORT,
  type BridgeHelloMessage,
  type BridgeRequest,
  type BridgeResponse,
} from '@easyeda-ee-mcp/shared';
import type { EdaRuntime } from './edaTypes.js';
import { getEditorStatus, handleBridgeRequest } from './handlers.js';

export interface MinimalWebSocket {
  send(data: string): void;
  close(): void;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  addEventListener?(event: string, listener: (ev: unknown) => void): void;
}

export interface ExtensionBridgeClientOptions {
  eda: EdaRuntime;
  url?: string;
  extensionVersion?: string;
  authToken?: string;
  createWebSocket?: (url: string) => MinimalWebSocket;
}

/**
 * Connection state shared across extension contexts.
 *
 * EasyEDA may evaluate the extension bundle in more than one JS context
 * (e.g. the header-menu handler that runs Connect vs. the one that runs
 * Show Status), so a module-level client/flag in one context is invisible
 * to the other and Show Status wrongly reported "Disconnected" while the
 * daemon held a live connection (measured 2026-12-23). Persist the state
 * on both the host `eda` object and `globalThis`, whichever the contexts
 * actually share, and read it back from either.
 */
export interface SharedBridgeState {
  connected: boolean;
  connectedAt: number | null;
  lastCloseReason: string | null;
  client: ExtensionBridgeClient | null;
  updatedAt: number;
}

const SHARED_STATE_KEY = '__eeMcpBridgeState';

function readSharedFrom(target: unknown): SharedBridgeState | null {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return null;
  const v = (target as Record<string, unknown>)[SHARED_STATE_KEY];
  return v && typeof v === 'object' ? (v as SharedBridgeState) : null;
}

function writeSharedTo(target: unknown, state: SharedBridgeState): void {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return;
  try {
    (target as Record<string, unknown>)[SHARED_STATE_KEY] = state;
  } catch {
    // Host object may be frozen/proxied; the other target may still work.
  }
}

/** Existing shared state, or null. Does not create one. */
export function peekSharedBridgeState(eda?: EdaRuntime): SharedBridgeState | null {
  const fromEda = readSharedFrom(eda);
  const fromGlobal = readSharedFrom(globalThis);
  if (fromEda && fromGlobal && fromEda !== fromGlobal) {
    return fromEda.updatedAt >= fromGlobal.updatedAt ? fromEda : fromGlobal;
  }
  return fromEda ?? fromGlobal;
}

/** Shared state, creating and attaching it to `eda` + `globalThis` if needed. */
export function getSharedBridgeState(eda?: EdaRuntime): SharedBridgeState {
  let state = peekSharedBridgeState(eda);
  if (!state) {
    state = { connected: false, connectedAt: null, lastCloseReason: null, client: null, updatedAt: 0 };
  }
  // Re-attach the winning object to both targets so contexts converge.
  writeSharedTo(eda, state);
  writeSharedTo(globalThis, state);
  return state;
}

export class ExtensionBridgeClient {
  private readonly eda: EdaRuntime;
  private readonly url: string;
  private readonly extensionVersion: string;
  private readonly authToken?: string;
  private readonly createWebSocket?: (url: string) => MinimalWebSocket;
  private readonly wsId = 'easyeda-ee-mcp-bridge';
  private socket: MinimalWebSocket | null = null;
  private connected = false;
  private connectGeneration = 0;

  constructor(options: ExtensionBridgeClientOptions) {
    this.eda = options.eda;
    this.url = options.url ?? `ws://${DEFAULT_WS_HOST}:${DEFAULT_WS_PORT}`;
    this.extensionVersion = options.extensionVersion ?? '0.1.1';
    this.authToken = options.authToken;
    this.createWebSocket = options.createWebSocket;
  }

  isConnected(): boolean {
    // Prefer the cross-context shared flag: another context may hold the
    // live socket while this instance never connected (Show Status case),
    // or may have disconnected a socket this instance opened.
    const shared = peekSharedBridgeState(this.eda);
    if (shared && shared.updatedAt > 0) return shared.connected;
    return this.connected;
  }

  private setConnected(value: boolean, reason?: string): void {
    this.connected = value;
    const shared = getSharedBridgeState(this.eda);
    shared.connected = value;
    shared.updatedAt = Date.now();
    shared.client = this;
    if (value) {
      shared.connectedAt = shared.updatedAt;
      shared.lastCloseReason = null;
    } else if (reason) {
      shared.lastCloseReason = reason;
    }
  }

  private async sendHello(sendFn: (data: string) => void): Promise<void> {
    const status = await getEditorStatus(this.eda);
    const hello: BridgeHelloMessage = {
      type: 'hello',
      extensionVersion: this.extensionVersion,
      ...(this.authToken ? { authToken: this.authToken } : {}),
      easyedaVersion: status.easyedaVersion,
      projectName: status.projectName,
      documentType: status.documentType,
      documentUuid: status.documentUuid,
    };
    sendFn(JSON.stringify(hello));
  }

  private async onRawMessage(
    raw: string,
    sendFn: (data: string) => void,
  ): Promise<void> {
    let req: BridgeRequest | null = null;
    try {
      req = JSON.parse(raw) as BridgeRequest;
    } catch {
      return;
    }

    if (!req || req.type !== 'request' || typeof req.id !== 'string') {
      return;
    }

    let response: BridgeResponse;
    try {
      const result = await handleBridgeRequest(this.eda, req.method, req.params);
      response = {
        type: 'response',
        id: req.id,
        ok: true,
        result,
      };
    } catch (err) {
      response = {
        type: 'response',
        id: req.id,
        ok: false,
        error: {
          code: 'EXTENSION_HANDLER_ERROR',
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }

    sendFn(JSON.stringify(response));
  }

  async connect(): Promise<void> {
    if (this.isConnected()) return;
    const generation = ++this.connectGeneration;

    if (this.createWebSocket) {
      const ws = this.createWebSocket(this.url);
      this.socket = ws;

      await new Promise<void>((resolve, reject) => {
        const handleOpen = async () => {
          this.setConnected(true);
          try {
            await this.sendHello((d) => ws.send(d));
            resolve();
          } catch (err) {
            reject(err);
          }
        };

        const handleMessage = (ev: unknown) => {
          const data =
            typeof ev === 'string'
              ? ev
              : ev && typeof ev === 'object' && 'data' in ev
                ? String((ev as { data: unknown }).data)
                : Buffer.isBuffer(ev)
                  ? ev.toString('utf8')
                  : String(ev);
          void this.onRawMessage(data, (d) => ws.send(d));
        };

        const handleClose = () => {
          if (generation !== this.connectGeneration) return;
          this.setConnected(false, 'socket close');
          this.socket = null;
        };

        const handleError = (err: unknown) => {
          if (generation === this.connectGeneration) this.setConnected(false, 'socket error');
          reject(err instanceof Error ? err : new Error(String(err)));
        };

        if (ws.on) {
          ws.on('open', () => void handleOpen());
          ws.on('message', (data) => handleMessage(data));
          ws.on('close', handleClose);
          ws.on('error', handleError);
        } else if (ws.addEventListener) {
          ws.addEventListener('open', () => void handleOpen());
          ws.addEventListener('message', handleMessage);
          ws.addEventListener('close', handleClose);
          ws.addEventListener('error', handleError);
        } else {
          reject(new Error('WebSocket implementation does not support event listeners'));
        }
      });
      return;
    }

    // Native EasyEDA Pro sys_WebSocket.register path (with 4s connect timeout)
    const sysWs = this.eda.sys_WebSocket;
    if (sysWs?.register && sysWs?.send) {
      try {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              try {
                sysWs.close?.(this.wsId);
              } catch {
                // ignore
              }
              reject(new Error(`Timed out connecting SYS_WebSocket to ${this.url}`));
            }
          }, 4000);

          sysWs.register!(
            this.wsId,
            this.url,
            (ev) => {
              const data =
                typeof ev === 'string'
                  ? ev
                  : ev && typeof ev === 'object' && 'data' in ev
                    ? String((ev as { data: unknown }).data)
                    : String(ev);
              void this.onRawMessage(data, (d) => sysWs.send!(this.wsId, d));
            },
            () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              this.setConnected(true);
              void this.sendHello((d) => sysWs.send!(this.wsId, d)).then(
                () => resolve(),
                (err) => reject(err),
              );
            },
            // Close/error on the register tier (previously unhandled, so
            // the connected flag could never fall when the socket died).
            // Hosts that only accept 4 register args ignore these.
            (ev?: unknown) => {
              if (generation !== this.connectGeneration) return;
              const wasSettled = settled;
              settled = true;
              clearTimeout(timer);
              this.setConnected(false, `sys_WebSocket close${ev ? `: ${String(ev)}` : ''}`);
              if (!wasSettled) reject(new Error('SYS_WebSocket closed before connect'));
            },
            (ev?: unknown) => {
              if (generation !== this.connectGeneration) return;
              const wasSettled = settled;
              settled = true;
              clearTimeout(timer);
              this.setConnected(false, `sys_WebSocket error${ev ? `: ${String(ev)}` : ''}`);
              if (!wasSettled) reject(new Error('SYS_WebSocket error before connect'));
            },
          );
        });
        return;
      } catch {
        // Fall through to sysWs.create or globalThis.WebSocket
      }
    }

    // Tier 3: sysWs.create
    if (sysWs?.create) {
      await new Promise<void>((resolve, reject) => {
        const sock = sysWs.create!(this.url);
        this.socket = sock;
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            reject(new Error(`Timed out connecting sysWs.create to ${this.url}`));
          }
        }, 4000);

        sock.onopen = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.setConnected(true);
          void this.sendHello((d) => sock.send(d)).then(() => resolve(), reject);
        };
        sock.onmessage = (ev) => {
          const data =
            typeof ev === 'string'
              ? ev
              : ev && typeof ev === 'object' && 'data' in ev
                ? String((ev as { data: unknown }).data)
                : String(ev);
          void this.onRawMessage(data, (d) => sock.send(d));
        };
        sock.onclose = () => {
          if (generation !== this.connectGeneration) return;
          this.setConnected(false, 'sysWs.create close');
          this.socket = null;
        };
        sock.onerror = (err) => {
          if (generation === this.connectGeneration) this.setConnected(false, 'sysWs.create error');
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        };
      });
      return;
    }

    // Tier 4: globalThis.WebSocket
    const GlobalWs = (globalThis as { WebSocket?: new (url: string) => MinimalWebSocket }).WebSocket;
    if (typeof GlobalWs === 'function') {
      const ws = new GlobalWs(this.url);
      this.socket = ws;
      await new Promise<void>((resolve, reject) => {
        const onOpen = () => {
          this.setConnected(true);
          void this.sendHello((d) => ws.send(d)).then(() => resolve(), reject);
        };
        const onMessage = (ev: unknown) => {
          const data =
            typeof ev === 'string'
              ? ev
              : ev && typeof ev === 'object' && 'data' in ev
                ? String((ev as { data: unknown }).data)
                : String(ev);
          void this.onRawMessage(data, (d) => ws.send(d));
        };
        const onClose = () => {
          if (generation !== this.connectGeneration) return;
          this.setConnected(false, 'WebSocket close');
          this.socket = null;
        };
        const onError = (err: unknown) => {
          if (generation === this.connectGeneration) this.setConnected(false, 'WebSocket error');
          reject(err instanceof Error ? err : new Error(String(err)));
        };
        if (ws.addEventListener) {
          ws.addEventListener('open', onOpen);
          ws.addEventListener('message', onMessage);
          ws.addEventListener('close', onClose);
          ws.addEventListener('error', onError);
        } else if (ws.on) {
          ws.on('open', onOpen);
          ws.on('message', onMessage);
          ws.on('close', onClose);
          ws.on('error', onError);
        } else {
          reject(new Error('globalThis.WebSocket lacks event listeners'));
        }
      });
      return;
    }

    throw new Error('EasyEDA SYS_WebSocket / sys_WebSocket API unavailable');
  }

  async reconnect(): Promise<void> {
    this.disconnect();
    await this.connect();
  }

  disconnect(): void {
    this.connectGeneration++;
    this.setConnected(false, 'disconnect');
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // ignore
      }
      this.socket = null;
    }
    if (this.eda.sys_WebSocket?.close) {
      try {
        this.eda.sys_WebSocket.close(this.wsId);
      } catch {
        // ignore
      }
    }
  }
}
