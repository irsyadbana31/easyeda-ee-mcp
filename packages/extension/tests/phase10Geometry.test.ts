import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import WebSocket from 'ws';
import type { PcbLiveGeometrySnapshot } from '@easyeda-ee-mcp/shared';
import {
  EasyEdaBridgeServer,
  createMcpServer,
} from '@easyeda-ee-mcp/mcp-server';
import type { EdaRuntime } from '../src/edaTypes.js';
import { handleBridgeRequest } from '../src/handlers.js';

function makeLivePcbGeometryEda(): EdaRuntime {
  const comps = [
    { getState_PrimitiveId: () => 'comp-c19', getState_Designator: () => 'C19', getState_Layer: () => 1 },
    { getState_PrimitiveId: () => 'comp-c23', getState_Designator: () => 'C23', getState_Layer: () => 1 },
    { getState_PrimitiveId: () => 'comp-rf1', getState_Designator: () => 'RF1', getState_Layer: () => 1 },
  ];

  const pads = [
    // EasyEDA Pro tuple Pad format: [shape, width, height]
    {
      getState_PrimitiveId: () => 'pad-c19-1',
      getState_ComponentPrimitiveId: () => 'comp-c19',
      getState_PadNumber: () => '1',
      getState_Net: () => '+12V_PWR',
      getState_Layer: () => 1,
      getState_X: () => 200,
      getState_Y: () => 200,
      getState_Pad: () => ['RECT', 40, 58.5],
      getState_Rotation: () => 0,
    },
    // Scalar Width/Height format, overlapping C19.1 by 11.5 x 58.5 mil on same net
    {
      getState_PrimitiveId: () => 'pad-c23-1',
      getState_ComponentPrimitiveId: () => 'comp-c23',
      getState_PadNumber: () => '1',
      getState_Net: () => '+12V_PWR',
      getState_Layer: () => 1,
      getState_X: () => 228.5,
      getState_Y: () => 200,
      getState_Width: () => 40,
      getState_Height: () => 58.5,
      getState_Shape: () => 'RECT',
      getState_Rotation: () => 0,
    },
  ];

  const strings = [
    // Bottom silk (layer 4) with mirror=false -> extends leftward past x=0
    {
      getState_PrimitiveId: () => 'str-rev',
      getState_Layer: () => 4,
      getState_Text: () => 'GEGAZ LapTimer Board B - Rev v5.4 (2026-12)',
      getState_X: () => 200,
      getState_Y: () => 190,
      getState_Rotation: () => 0,
      getState_Mirror: () => false,
      getState_FontSize: () => 45,
      getState_LineWidth: () => 6,
    },
    // Top silk designator RF1 overhang (allowed via silkOverhangAllow)
    {
      getState_PrimitiveId: () => 'str-rf1',
      getState_Layer: () => 3,
      getState_ComponentPrimitiveId: () => 'comp-rf1',
      getState_Text: () => 'RF1',
      getState_IsDesignator: () => true,
      getState_X: () => 1950,
      getState_Y: () => 600,
      getState_Bounds: () => ({ minX: 1940, minY: 580, maxX: 1995, maxY: 620 }),
    },
    // Copper layer text (layer 1) -> MUST be ignored by silk collector
    {
      getState_PrimitiveId: () => 'str-copper',
      getState_Layer: () => 1,
      getState_Text: () => 'COPPER_ONLY',
      getState_X: () => 500,
      getState_Y: () => 500,
    },
  ];

  const outlineLines = [
    { getState_Layer: () => 11, getState_StartX: () => 0, getState_StartY: () => 0, getState_EndX: () => 1968.5, getState_EndY: () => 0 },
    { getState_Layer: () => 11, getState_StartX: () => 1968.5, getState_StartY: () => 0, getState_EndX: () => 1968.5, getState_EndY: () => 1181.1 },
    { getState_Layer: () => 11, getState_StartX: () => 1968.5, getState_StartY: () => 1181.1, getState_EndX: () => 0, getState_EndY: () => 1181.1 },
    { getState_Layer: () => 11, getState_StartX: () => 0, getState_StartY: () => 1181.1, getState_EndX: () => 0, getState_EndY: () => 0 },
  ];

  return {
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb-live-b' }),
    },
    pcb_PrimitiveComponent: {
      getAll: async () => comps,
    },
    pcb_PrimitivePad: {
      getAll: async () => pads,
    },
    pcb_PrimitiveString: {
      getAll: async () => strings,
    },
    pcb_PrimitiveLine: {
      getAll: async () => outlineLines,
    },
  };
}

describe('Phase 10 — Live .eext PCB Geometry Producer (pcb.read_geometry + enrichFromLiveBridge)', () => {
  it('extracts pads (tuple + scalar), GTO/GBO silk texts, and outline bounds cleanly', async () => {
    const eda = makeLivePcbGeometryEda();
    const geom = (await handleBridgeRequest(eda, 'pcb.read_geometry')) as PcbLiveGeometrySnapshot;

    expect(geom.pcbUuid).toBe('pcb-live-b');
    expect(geom.counts.components).toBe(3);
    expect(geom.counts.pads).toBe(2);
    expect(geom.counts.silkTexts).toBe(2);
    expect(geom.counts.freeSilkTexts).toBe(1);
    expect(geom.counts.designatorSilkTexts).toBe(1);
    expect(geom.pads.map((p) => `${p.componentRef}.${p.padNumber}`)).toEqual([
      'C19.1',
      'C23.1',
    ]);
    expect(geom.pads[0].widthMil).toBe(40);
    expect(geom.pads[0].heightMil).toBe(58.5);
    expect(geom.outlineBoundsMil).toEqual({
      minX: 0,
      minY: 0,
      maxX: 1968.5,
      maxY: 1181.1,
    });
  });

  it('enriches blind oaslananka snapshot via MCP sidecar_audit_snapshot(enrichFromLiveBridge=true) and fails closed when disconnected', async () => {
    const bridge = new EasyEdaBridgeServer({ port: 0 });
    await bridge.start();
    const server = createMcpServer(bridge);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'phase10-test', version: '0.1.0' });
    await client.connect(clientTransport);

    const blindSnapshot = {
      boardUuid: 'board-b',
      boardName: 'BoardB',
      widthMil: 1968.5,
      heightMil: 1181.1,
      layerCount: 4 as const,
      components: [
        { ref: 'C19', value: '10uF', lcsc: 'C15850', layer: 'top' as const, xMil: 200, yMil: 200, rotationDeg: 0, widthMil: 80, heightMil: 60 },
        { ref: 'C23', value: '10uF', lcsc: 'C15850', layer: 'top' as const, xMil: 400, yMil: 200, rotationDeg: 0, widthMil: 80, heightMil: 60 },
      ],
      tracks: [],
      vias: [],
      keepouts: [],
    };

    try {
      // 1. Disconnected -> fail closed with BRIDGE_NOT_CONNECTED
      const disconn = await client.callTool({
        name: 'sidecar_audit_snapshot',
        arguments: {
          snapshot: blindSnapshot,
          enrichFromLiveBridge: true,
        },
      });
      expect(disconn.isError).toBe(true);
      const disconnPayload = JSON.parse((disconn.content as Array<{ text: string }>)[0].text);
      expect(disconnPayload.code).toBe('BRIDGE_NOT_CONNECTED');

      // 2. Connect mock .eext client to bridge
      const eda = makeLivePcbGeometryEda();
      const st = bridge.getStatus();
      const ws = new WebSocket(`ws://${st.host}:${st.port}`);
      await new Promise<void>((resolve, reject) => {
        ws.on('open', () => {
          ws.send(
            JSON.stringify({
              type: 'hello',
              extensionVersion: '0.1.0',
              easyedaVersion: '4.1.128',
              documentType: 'pcb',
              documentUuid: 'pcb-live-b',
            }),
          );
          resolve();
        });
        ws.on('error', reject);
      });
      ws.on('message', async (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'request') {
          try {
            const result = await handleBridgeRequest(eda, msg.method, msg.params);
            ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result }));
          } catch (err) {
            ws.send(
              JSON.stringify({
                type: 'response',
                id: msg.id,
                ok: false,
                error: { code: 'ERR', message: String(err) },
              }),
            );
          }
        }
      });

      // Wait briefly for hello handshake
      await new Promise((r) => setTimeout(r, 80));

      const enrichedRes = await client.callTool({
        name: 'sidecar_audit_snapshot',
        arguments: {
          snapshot: blindSnapshot,
          silkOverhangAllow: ['RF1'],
          enrichFromLiveBridge: true,
        },
      });
      expect(enrichedRes.isError).toBe(false);
      const payload = JSON.parse((enrichedRes.content as Array<{ text: string }>)[0].text);
      expect(payload.liveEnrichment?.applied).toBe(true);
      expect(payload.liveEnrichment?.counts.pads).toBe(2);
      expect(payload.padOverlapCount).toBe(1);
      expect(payload.silkOffBoardCount).toBe(1);
      expect(payload.allowedOverhang).toHaveLength(1);
      expect(payload.allowedOverhang[0].ref).toBe('RF1');

      ws.close();
    } finally {
      await client.close();
      await server.close();
      await bridge.stop();
    }
  });
});
