import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import {
  DEFAULT_WS_HOST,
  DEFAULT_WS_PORT,
  type BridgeHelloMessage,
  type BridgeMethod,
  type BridgeRequest,
  type BridgeResponse,
  type BridgeSessionInfo,
} from '@easyeda-ee-mcp/shared';

export class BridgeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BridgeError';
  }
}

export interface BridgeServerOptions {
  host?: string;
  port?: number;
  requestTimeoutMs?: number;
  authToken?: string;
  fallbackOnPortInUse?: boolean;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class EasyEdaBridgeServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly requestTimeoutMs: number;
  private readonly authToken?: string;
  private readonly fallbackOnPortInUse: boolean;
  private boundPort: number;
  private portConflictPort?: number;
  private wss: WebSocketServer | null = null;
  private activeClient: WebSocket | null = null;
  private sessionInfo: BridgeSessionInfo = { connected: false };
  private readonly pending = new Map<string, PendingRequest>();

  constructor(options: BridgeServerOptions = {}) {
    this.host = options.host ?? DEFAULT_WS_HOST;
    this.requestedPort = options.port ?? DEFAULT_WS_PORT;
    this.boundPort = this.requestedPort;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.authToken = options.authToken;
    this.fallbackOnPortInUse = options.fallbackOnPortInUse ?? false;
  }

  private bindPort(port: number): Promise<{ host: string; port: number }> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host: this.host,
        port,
        verifyClient: (info: { req: { headers: { origin?: string } } }) => {
          const origin = info.req.headers.origin;
          if (!origin || origin === 'null') return true;
          if (/^(file|app):\/\//i.test(origin)) return true;
          if (/^https:\/\/([a-z0-9-]+\.)*(lceda\.cn|easyeda\.com)(:\d+)?$/i.test(origin)) {
            return true;
          }
          if (/^https?:\/\//i.test(origin)) {
            return false;
          }
          return true;
        },
      });

      const onStartupError = (err: Error) => {
        wss.removeAllListeners();
        reject(err);
      };

      wss.once('error', onStartupError);
      wss.once('listening', () => {
        wss.removeListener('error', onStartupError);
        const addr = wss.address() as AddressInfo | null;
        this.boundPort = addr?.port ?? port;
        this.wss = wss;
        this.attachHandlers(wss);
        resolve({ host: this.host, port: this.boundPort });
      });
    });
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.wss) {
      return { host: this.host, port: this.boundPort };
    }

    try {
      return await this.bindPort(this.requestedPort);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EADDRINUSE' && this.fallbackOnPortInUse && this.requestedPort !== 0) {
        this.portConflictPort = this.requestedPort;
        return this.bindPort(0);
      }
      throw err;
    }
  }

  private attachHandlers(wss: WebSocketServer): void {
    wss.on('connection', (ws) => {
      let authenticated = false;
      const helloTimer = setTimeout(() => {
        if (!authenticated) {
          ws.close(1008, 'Bridge hello timeout');
        }
      }, 3000);

      ws.on('message', (raw) => {
        let msg: BridgeHelloMessage | BridgeResponse | null = null;
        try {
          msg = JSON.parse(raw.toString()) as BridgeHelloMessage | BridgeResponse;
        } catch {
          return;
        }

        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'hello') {
          if (this.authToken && msg.authToken !== this.authToken) {
            clearTimeout(helloTimer);
            ws.close(1008, 'Invalid bridge auth token');
            return;
          }
          authenticated = true;
          clearTimeout(helloTimer);
          if (this.activeClient && this.activeClient !== ws) {
            this.activeClient.close(1000, 'Replaced by newer EasyEDA bridge connection');
          }
          this.activeClient = ws;
          this.sessionInfo = {
            connected: true,
            connectedAt: new Date().toISOString(),
            extensionVersion: msg.extensionVersion,
            easyedaVersion: msg.easyedaVersion,
            projectName: msg.projectName,
            documentType: msg.documentType,
            documentUuid: msg.documentUuid,
          };
          return;
        }

        if (!authenticated || this.activeClient !== ws) {
          return;
        }

        if (msg.type === 'response' && typeof msg.id === 'string') {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.ok) {
            entry.resolve(msg.result);
          } else {
            entry.reject(
              new BridgeError(
                msg.error?.code ?? 'BRIDGE_REMOTE_ERROR',
                msg.error?.message ?? 'EasyEDA bridge returned an error',
              ),
            );
          }
        }
      });

      ws.on('close', () => {
        clearTimeout(helloTimer);
        if (this.activeClient === ws) {
          this.activeClient = null;
          this.sessionInfo = { connected: false };
          this.rejectAllPending(
            new BridgeError('BRIDGE_DISCONNECTED', 'EasyEDA Pro extension disconnected'),
          );
        }
      });
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  getStatus(): BridgeSessionInfo & {
    host: string;
    port: number;
    portConflictPort?: number;
  } {
    return {
      ...this.sessionInfo,
      host: this.host,
      port: this.boundPort,
      ...(this.portConflictPort !== undefined ? { portConflictPort: this.portConflictPort } : {}),
    };
  }

  async request<T = unknown>(
    method: BridgeMethod,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    const client = this.activeClient;
    if (!client || client.readyState !== WebSocket.OPEN) {
      throw new BridgeError(
        'BRIDGE_NOT_CONNECTED',
        `EasyEDA Pro extension is not connected on ws://${this.host}:${this.boundPort}. Open EasyEDA Pro and enable the easyeda-ee-mcp bridge extension.`,
      );
    }

    const effectiveTimeout = timeoutMs ?? this.requestTimeoutMs;
    const id = randomUUID();
    const payload: BridgeRequest = {
      type: 'request',
      id,
      method,
      params,
    };

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new BridgeError(
            'BRIDGE_TIMEOUT',
            `EasyEDA bridge request "${method}" timed out after ${effectiveTimeout}ms`,
          ),
        );
      }, effectiveTimeout);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      client.send(JSON.stringify(payload), (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new BridgeError('BRIDGE_SEND_FAILED', err.message));
        }
      });
    });
  }

  async stop(): Promise<void> {
    this.rejectAllPending(
      new BridgeError('BRIDGE_STOPPED', 'Bridge server is shutting down'),
    );
    if (this.activeClient) {
      this.activeClient.close();
      this.activeClient = null;
    }
    this.sessionInfo = { connected: false };
    if (this.wss) {
      const wss = this.wss;
      this.wss = null;
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    }
  }
}
