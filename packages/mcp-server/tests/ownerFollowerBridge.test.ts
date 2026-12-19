import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { EasyEdaBridgeServer } from '../src/bridgeServer.js';

async function attachMockExtension(
  port: number,
  onRequest: (method: string, params?: Record<string, unknown>) => Promise<unknown> | unknown,
  authToken?: string,
): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => {
      ws.send(
        JSON.stringify({
          type: 'hello',
          extensionVersion: '0.1.0-test',
          easyedaVersion: '4.1.128',
          projectName: 'LapTimer',
          documentType: 'schematic',
          documentUuid: 'doc-123',
          ...(authToken ? { authToken } : {}),
        }),
      );
      resolve();
    });
    ws.once('error', reject);
  });

  ws.on('message', async (raw) => {
    const msg = JSON.parse(raw.toString()) as {
      type: string;
      id: string;
      method: string;
      params?: Record<string, unknown>;
    };
    if (msg.type !== 'request') return;
    try {
      const result = await onRequest(msg.method, msg.params);
      ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result }));
    } catch (err) {
      ws.send(
        JSON.stringify({
          type: 'response',
          id: msg.id,
          ok: false,
          error: { code: 'MOCK_ERR', message: err instanceof Error ? err.message : String(err) },
        }),
      );
    }
  });

  // Allow owner to process hello
  await new Promise((r) => setTimeout(r, 30));
  return ws;
}

describe('Phase 12 Rank 4 — Owner/Follower Bridge Proxy Mode', () => {
  it('connects secondary session as follower, syncs live status, and proxies requests FIFO through owner', async () => {
    const owner = new EasyEdaBridgeServer({ host: '127.0.0.1', port: 0 });
    const bound = await owner.start();
    const order: string[] = [];

    const extWs = await attachMockExtension(bound.port, async (method, params) => {
      const tag = String(params?.tag ?? method);
      order.push(`start:${tag}`);
      await new Promise((r) => setTimeout(r, tag === 'first' ? 40 : 5));
      order.push(`end:${tag}`);
      return { handled: tag };
    });

    const follower = new EasyEdaBridgeServer({
      host: '127.0.0.1',
      port: bound.port,
      followerOnPortInUse: true,
      fallbackOnPortInUse: true,
    });

    try {
      const followerBound = await follower.start();
      expect(followerBound.port).toBe(bound.port);
      expect(follower.getStatus().bridgeRole).toBe('follower');
      expect(follower.getStatus().connected).toBe(true);
      expect(follower.getStatus().projectName).toBe('LapTimer');
      expect(owner.getStatus().bridgeRole).toBe('owner');
      expect(owner.getStatus().followerCount).toBe(1);

      // Fire concurrent requests from owner and follower; owner must serialize FIFO
      const [r1, r2] = await Promise.all([
        owner.request<{ handled: string }>('project.info', { tag: 'first' }),
        follower.request<{ handled: string }>('project.info', { tag: 'second' }),
      ]);

      expect(r1).toEqual({ handled: 'first' });
      expect(r2).toEqual({ handled: 'second' });
      expect(order).toEqual(['start:first', 'end:first', 'start:second', 'end:second']);
    } finally {
      extWs.close();
      await follower.stop();
      await owner.stop();
    }
  });

  it('falls back to ephemeral port when follower auth token is rejected, and promotes follower to owner on owner exit', async () => {
    const owner = new EasyEdaBridgeServer({
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret-token',
    });
    const bound = await owner.start();

    const wrongFollower = new EasyEdaBridgeServer({
      host: '127.0.0.1',
      port: bound.port,
      authToken: 'wrong-token',
      followerOnPortInUse: true,
      fallbackOnPortInUse: true,
    });

    const goodFollower = new EasyEdaBridgeServer({
      host: '127.0.0.1',
      port: bound.port,
      authToken: 'secret-token',
      followerOnPortInUse: true,
      fallbackOnPortInUse: true,
    });

    try {
      const wrongBound = await wrongFollower.start();
      expect(wrongBound.port).not.toBe(bound.port);
      expect(wrongFollower.getStatus().bridgeRole).toBe('fallback');

      await goodFollower.start();
      expect(goodFollower.getStatus().bridgeRole).toBe('follower');

      // Stop owner -> goodFollower should auto-promote to owner on the same port
      await owner.stop();
      await new Promise((r) => setTimeout(r, 300));
      expect(goodFollower.getStatus().bridgeRole).toBe('owner');
      expect(goodFollower.getStatus().port).toBe(bound.port);
    } finally {
      await wrongFollower.stop();
      await goodFollower.stop();
      await owner.stop();
    }
  });
});
