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

export class ExtensionBridgeClient {
  private readonly eda: EdaRuntime;
  private readonly url: string;
  private readonly extensionVersion: string;
  private readonly authToken?: string;
  private readonly createWebSocket?: (url: string) => MinimalWebSocket;
  private readonly wsId = 'easyeda-ee-mcp-bridge';
  private socket: MinimalWebSocket | null = null;
  private connected = false;

  constructor(options: ExtensionBridgeClientOptions) {
    this.eda = options.eda;
    this.url = options.url ?? `ws://${DEFAULT_WS_HOST}:${DEFAULT_WS_PORT}`;
    this.extensionVersion = options.extensionVersion ?? '0.1.0';
    this.authToken = options.authToken;
    this.createWebSocket = options.createWebSocket;
  }

  isConnected(): boolean {
    return this.connected;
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
    if (this.connected) return;

    if (this.createWebSocket) {
      const ws = this.createWebSocket(this.url);
      this.socket = ws;

      await new Promise<void>((resolve, reject) => {
        const handleOpen = async () => {
          this.connected = true;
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
          this.connected = false;
          this.socket = null;
        };

        const handleError = (err: unknown) => {
          this.connected = false;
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
              this.connected = true;
              void this.sendHello((d) => sysWs.send!(this.wsId, d)).then(
                () => resolve(),
                (err) => reject(err),
              );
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
          this.connected = true;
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
          this.connected = false;
          this.socket = null;
        };
        sock.onerror = (err) => {
          this.connected = false;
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
          this.connected = true;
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
          this.connected = false;
          this.socket = null;
        };
        const onError = (err: unknown) => {
          this.connected = false;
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
    this.connected = false;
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
