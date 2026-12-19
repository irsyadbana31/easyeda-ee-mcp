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

export type BridgeRole = 'owner' | 'follower' | 'fallback';

export interface BridgeServerOptions {
  host?: string;
  port?: number;
  requestTimeoutMs?: number;
  authToken?: string;
  fallbackOnPortInUse?: boolean;
  followerOnPortInUse?: boolean;
}

interface FollowerHelloMessage {
  type: 'follower_hello';
  authToken?: string;
  pid?: number;
}

interface FollowerStatusMessage {
  type: 'follower_status';
  sessionInfo: BridgeSessionInfo;
}

interface FollowerRequestMessage {
  type: 'follower_request';
  id: string;
  method: BridgeMethod;
  params?: Record<string, unknown>;
  timeoutMs?: number;
}

interface FollowerResponseMessage {
  type: 'follower_response';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

type InboundOwnerMessage =
  | BridgeHelloMessage
  | BridgeResponse
  | FollowerHelloMessage
  | FollowerRequestMessage;

type InboundFollowerMessage = FollowerStatusMessage | FollowerResponseMessage;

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
  private readonly followerOnPortInUse: boolean;
  private boundPort: number;
  private portConflictPort?: number;
  private bridgeRole: BridgeRole = 'owner';
  private wss: WebSocketServer | null = null;
  private activeClient: WebSocket | null = null;
  private readonly followers = new Set<WebSocket>();
  private followerSocket: WebSocket | null = null;
  private sessionInfo: BridgeSessionInfo = { connected: false };
  private readonly pending = new Map<string, PendingRequest>();
  private requestQueue: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(options: BridgeServerOptions = {}) {
    this.host = options.host ?? DEFAULT_WS_HOST;
    this.requestedPort = options.port ?? DEFAULT_WS_PORT;
    this.boundPort = this.requestedPort;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.authToken = options.authToken;
    this.fallbackOnPortInUse = options.fallbackOnPortInUse ?? false;
    this.followerOnPortInUse = options.followerOnPortInUse ?? false;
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

  private connectAsFollower(port: number): Promise<{ host: string; port: number }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://${this.host}:${port}`);
      let settled = false;

      const handshakeTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.terminate();
          reject(new Error(`Follower handshake timeout on ws://${this.host}:${port}`));
        }
      }, 1500);

      ws.once('error', (err) => {
        clearTimeout(handshakeTimer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      ws.once('open', () => {
        const hello: FollowerHelloMessage = {
          type: 'follower_hello',
          ...(this.authToken ? { authToken: this.authToken } : {}),
          pid: process.pid,
        };
        ws.send(JSON.stringify(hello));
      });

      ws.on('message', (raw) => {
        let msg: InboundFollowerMessage | null = null;
        try {
          msg = JSON.parse(raw.toString()) as InboundFollowerMessage;
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'follower_status') {
          this.sessionInfo = msg.sessionInfo ?? { connected: false };
          if (!settled) {
            settled = true;
            clearTimeout(handshakeTimer);
            this.bridgeRole = 'follower';
            this.boundPort = port;
            this.portConflictPort = port;
            this.followerSocket = ws;
            resolve({ host: this.host, port });
          }
          return;
        }

        if (msg.type === 'follower_response' && typeof msg.id === 'string') {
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
                msg.error?.message ?? 'Owner bridge returned an error',
              ),
            );
          }
        }
      });

      ws.on('close', () => {
        clearTimeout(handshakeTimer);
        if (!settled) {
          settled = true;
          reject(new Error(`Follower socket closed before handshake on ws://${this.host}:${port}`));
          return;
        }
        if (this.followerSocket === ws) {
          this.followerSocket = null;
          this.sessionInfo = { connected: false };
          this.rejectAllPending(
            new BridgeError('BRIDGE_DISCONNECTED', 'Primary EasyEDA bridge owner disconnected'),
          );
          if (!this.stopped) {
            const retryTimer = setTimeout(() => {
              void this.attemptFailover();
            }, 150);
            retryTimer.unref?.();
          }
        }
      });
    });
  }

  private async attemptFailover(): Promise<void> {
    if (this.stopped || this.wss || this.followerSocket) return;
    try {
      await this.bindPort(this.requestedPort);
      this.bridgeRole = 'owner';
      this.portConflictPort = undefined;
    } catch {
      if (this.stopped) return;
      try {
        await this.connectAsFollower(this.requestedPort);
      } catch {
        // Owner still absent; leave disconnected until next retry or manual restart
      }
    }
  }

  private broadcastFollowerStatus(): void {
    if (this.followers.size === 0) return;
    const msg: FollowerStatusMessage = {
      type: 'follower_status',
      sessionInfo: this.sessionInfo,
    };
    const serialized = JSON.stringify(msg);
    for (const fws of this.followers) {
      if (fws.readyState === WebSocket.OPEN) {
        fws.send(serialized);
      }
    }
  }

  async start(): Promise<{ host: string; port: number }> {
    this.stopped = false;
    if (this.wss || this.followerSocket) {
      return { host: this.host, port: this.boundPort };
    }

    try {
      const bound = await this.bindPort(this.requestedPort);
      this.bridgeRole = 'owner';
      return bound;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EADDRINUSE' && this.requestedPort !== 0) {
        if (this.followerOnPortInUse) {
          try {
            return await this.connectAsFollower(this.requestedPort);
          } catch {
            if (!this.fallbackOnPortInUse) throw err;
          }
        }
        if (this.fallbackOnPortInUse) {
          this.portConflictPort = this.requestedPort;
          this.bridgeRole = 'fallback';
          return this.bindPort(0);
        }
      }
      throw err;
    }
  }

  private attachHandlers(wss: WebSocketServer): void {
    wss.on('connection', (ws) => {
      let authenticated = false;
      let isFollower = false;
      const helloTimer = setTimeout(() => {
        if (!authenticated) {
          ws.close(1008, 'Bridge hello timeout');
        }
      }, 3000);

      ws.on('message', (raw) => {
        let msg: InboundOwnerMessage | null = null;
        try {
          msg = JSON.parse(raw.toString()) as InboundOwnerMessage;
        } catch {
          return;
        }

        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'follower_hello') {
          if (this.authToken && msg.authToken !== this.authToken) {
            clearTimeout(helloTimer);
            ws.close(1008, 'Invalid bridge auth token');
            return;
          }
          authenticated = true;
          isFollower = true;
          clearTimeout(helloTimer);
          this.followers.add(ws);
          const statusMsg: FollowerStatusMessage = {
            type: 'follower_status',
            sessionInfo: this.sessionInfo,
          };
          ws.send(JSON.stringify(statusMsg));
          return;
        }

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
          this.broadcastFollowerStatus();
          return;
        }

        if (!authenticated) {
          return;
        }

        if (isFollower && msg.type === 'follower_request' && typeof msg.id === 'string') {
          const reqId = msg.id;
          void this.request(msg.method, msg.params, msg.timeoutMs)
            .then((result) => {
              if (ws.readyState === WebSocket.OPEN) {
                const resp: FollowerResponseMessage = {
                  type: 'follower_response',
                  id: reqId,
                  ok: true,
                  result,
                };
                ws.send(JSON.stringify(resp));
              }
            })
            .catch((err) => {
              if (ws.readyState === WebSocket.OPEN) {
                const resp: FollowerResponseMessage = {
                  type: 'follower_response',
                  id: reqId,
                  ok: false,
                  error: {
                    code: err instanceof BridgeError ? err.code : 'BRIDGE_REMOTE_ERROR',
                    message: err instanceof Error ? err.message : String(err),
                  },
                };
                ws.send(JSON.stringify(resp));
              }
            });
          return;
        }

        if (this.activeClient !== ws) {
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
        if (isFollower) {
          this.followers.delete(ws);
          return;
        }
        if (this.activeClient === ws) {
          this.activeClient = null;
          this.sessionInfo = { connected: false };
          this.broadcastFollowerStatus();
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
    bridgeRole: BridgeRole;
    followerCount?: number;
    portConflictPort?: number;
  } {
    return {
      ...this.sessionInfo,
      host: this.host,
      port: this.boundPort,
      bridgeRole: this.bridgeRole,
      ...(this.bridgeRole === 'owner' && this.followers.size > 0
        ? { followerCount: this.followers.size }
        : {}),
      ...(this.portConflictPort !== undefined ? { portConflictPort: this.portConflictPort } : {}),
    };
  }

  private sendDirectRequest<T = unknown>(
    method: BridgeMethod,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    const client = this.activeClient;
    if (!client || client.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new BridgeError(
          'BRIDGE_NOT_CONNECTED',
          `EasyEDA Pro extension is not connected on ws://${this.host}:${this.boundPort}. Open EasyEDA Pro and enable the easyeda-ee-mcp bridge extension.`,
        ),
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

  async request<T = unknown>(
    method: BridgeMethod,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    if (this.bridgeRole === 'follower') {
      const fws = this.followerSocket;
      if (!fws || fws.readyState !== WebSocket.OPEN) {
        throw new BridgeError(
          'BRIDGE_NOT_CONNECTED',
          `Follower bridge is not connected to primary owner on ws://${this.host}:${this.requestedPort}.`,
        );
      }
      const effectiveTimeout = timeoutMs ?? this.requestTimeoutMs;
      const id = randomUUID();
      const payload: FollowerRequestMessage = {
        type: 'follower_request',
        id,
        method,
        params,
        timeoutMs: effectiveTimeout,
      };
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(
            new BridgeError(
              'BRIDGE_TIMEOUT',
              `Follower bridge request "${method}" timed out after ${effectiveTimeout}ms`,
            ),
          );
        }, effectiveTimeout + 500);

        this.pending.set(id, {
          resolve: resolve as (value: unknown) => void,
          reject,
          timer,
        });

        fws.send(JSON.stringify(payload), (err) => {
          if (err) {
            clearTimeout(timer);
            this.pending.delete(id);
            reject(new BridgeError('BRIDGE_SEND_FAILED', err.message));
          }
        });
      });
    }

    // Serialize all owner + follower-forwarded requests FIFO to avoid concurrent EasyEDA mutations
    const run = this.requestQueue.then(() => this.sendDirectRequest<T>(method, params, timeoutMs));
    this.requestQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.rejectAllPending(
      new BridgeError('BRIDGE_STOPPED', 'Bridge server is shutting down'),
    );
    if (this.followerSocket) {
      this.followerSocket.close(1000, 'Follower bridge shutting down');
      this.followerSocket = null;
    }
    for (const fws of this.followers) {
      fws.close(1001, 'Owner bridge shutting down');
    }
    this.followers.clear();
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
