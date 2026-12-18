import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WebSocket } from 'ws';
import { layoutSchematic } from '../../ee-layout/src/index.js';
import { esp32S3SensorBoard } from '../../ee-layout/examples/esp32-s3-sensor-board.js';
import { createMcpServer, EasyEdaBridgeServer } from '../../mcp-server/src/index.js';
import {
  ExtensionBridgeClient,
  handleBridgeRequest,
  resolveEdaRuntime,
  type EdaComponentInfo,
  type EdaPinInfo,
  type EdaRuntime,
} from '../src/index.js';

function createMockEda(pinOffsetX: number = 0, pinOffsetY: number = 0) {
  const placed: EdaComponentInfo[] = [];
  const pinsByComp = new Map<string, EdaPinInfo[]>();
  const createdWires: Array<{ line: number[]; net?: string }> = [];
  const createdFlags: Array<{ kind: string; net: string; x: number; y: number }> = [];
  const createdTexts: Array<{ x: number; y: number; content: string }> = [];
  let seq = 1;

  // Pre-build layout lookup so mock getAllPinsByPrimitiveId can return shifted real-world coords
  const layout = layoutSchematic(esp32S3SensorBoard);

  const eda: EdaRuntime = {
    sys_Environment: {
      getEditorCurrentVersion: () => '4.1.60',
    },
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({
        documentType: 1,
        uuid: 'sch-doc-001',
        projectName: 'ESP32-S3-Sensor-Node',
      }),
    },
    lib_Device: {
      search: async (key) => [
        {
          uuid: `dev-${key}`,
          libraryUuid: 'lib-lcsc',
          name: key,
          supplierId: key,
        },
      ],
    },
    sch_PrimitiveComponent: {
      getAll: async () => placed,
      getAllPinsByPrimitiveId: async (id) => pinsByComp.get(id) ?? [],
      create: async (device, x, y, _sub, rotation) => {
        const primitiveId = `prim-${seq++}`;
        const compInfo: EdaComponentInfo = {
          primitiveId,
          name: device.name,
          x,
          y,
          rotation,
        };
        placed.push(compInfo);

        const match = layout.components.find((c) => c.body.x === x && c.body.y === y);
        if (match) {
          pinsByComp.set(
            primitiveId,
            match.pins.map((p, idx) => ({
              primitiveId: `${primitiveId}-pin-${idx}`,
              pinNumber: p.number,
              pinName: p.name,
              x: p.tipPoint.x + pinOffsetX,
              y: p.tipPoint.y + pinOffsetY,
            })),
          );
        }
        return compInfo;
      },
      modify: async (id, prop) => {
        const target = placed.find((c) => c.primitiveId === id);
        if (target && prop.designator) {
          target.designator = prop.designator;
        }
      },
    },
    sch_PrimitiveWire: {
      getAll: async () => createdWires,
      create: async (line, net) => {
        createdWires.push({ line, net });
        return { ok: true };
      },
    },
    sch_PrimitiveNetFlag: {
      create: async (kind, net, x, y) => {
        createdFlags.push({ kind, net, x, y });
        return { ok: true };
      },
    },
    sch_PrimitiveText: {
      create: async (x, y, content) => {
        createdTexts.push({ x, y, content });
        return { ok: true };
      },
    },
    sch_Drc: {
      check: async () => ({ passed: true, errors: 0 }),
    },
    dmt_Schematic: {
      save: async () => true,
    },
  };

  return { eda, placed, createdWires, createdFlags, createdTexts, layout };
}

describe('EasyEDA Pro V4 Extension & Full E2E Chain', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('snaps wires and power flags to pin-exact readback coordinates', async () => {
    const { eda, createdFlags, layout } = createMockEda(5, 5);

    const res = (await handleBridgeRequest(eda, 'schematic.apply_layout', {
      blueprint: esp32S3SensorBoard,
      layout,
    })) as {
      placedComponents: number;
      readbackPinsCount: number;
      unresolvedComponents: string[];
    };

    expect(res.placedComponents).toBe(19);
    expect(res.unresolvedComponents).toHaveLength(0);
    expect(res.readbackPinsCount).toBeGreaterThan(30);

    // Verify a top-pin VCC flag shifted by (+5, +5) from planned tipPoint
    const j1VbusPlanned = layout.components
      .find((c) => c.ref === 'J1')!
      .pins.find((p) => p.name === 'VBUS')!.tipPoint;

    const matchingFlag = createdFlags.find(
      (f) =>
        f.net === '+5V_VBUS' &&
        f.x === j1VbusPlanned.x + 5 &&
        f.y === j1VbusPlanned.y + 5,
    );
    expect(matchingFlag).toBeDefined();
  });

  it('completes full E2E chain from MCP Client -> Verifier -> Layout -> WS Bridge -> Extension -> Mock EasyEDA', async () => {
    const { eda, placed } = createMockEda(0, 0);

    const bridge = new EasyEdaBridgeServer({ host: '127.0.0.1', port: 0, requestTimeoutMs: 5000 });
    const bound = await bridge.start();
    const mcpServer = createMcpServer(bridge);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'e2e-client', version: '0.1.0' });

    await Promise.all([
      mcpServer.connect(serverTransport),
      mcpClient.connect(clientTransport),
    ]);

    const extClient = new ExtensionBridgeClient({
      eda,
      url: `ws://127.0.0.1:${bound.port}`,
      createWebSocket: (u) => new WebSocket(u) as unknown as import('../src/index.js').MinimalWebSocket,
    });
    await extClient.connect();
    await new Promise((r) => setTimeout(r, 30));

    cleanups.push(async () => {
      extClient.disconnect();
      await mcpClient.close();
      await bridge.stop();
    });

    const docRes = await mcpClient.callTool({ name: 'ee_doctor', arguments: {} });
    const docData = JSON.parse((docRes.content as Array<{ text: string }>)[0].text) as {
      connected: boolean;
      easyedaVersion: string;
      documentType: string;
    };
    expect(docData.connected).toBe(true);
    expect(docData.easyedaVersion).toBe('4.1.60');
    expect(docData.documentType).toBe('schematic');

    const applyRes = await mcpClient.callTool({
      name: 'ee_apply_schematic',
      arguments: { blueprint: esp32S3SensorBoard, confirmWrite: true },
    });
    expect(applyRes.isError).toBeFalsy();
    const applyData = JSON.parse((applyRes.content as Array<{ text: string }>)[0].text) as {
      applied: boolean;
      remoteResult: { placedComponents: number; unresolvedComponents: string[] };
    };
    expect(applyData.applied).toBe(true);
    expect(applyData.remoteResult.placedComponents).toBe(19);
    expect(applyData.remoteResult.unresolvedComponents).toHaveLength(0);
    expect(placed).toHaveLength(19);

    const snapRes = await mcpClient.callTool({ name: 'ee_read_live_schematic', arguments: {} });
    const snapData = JSON.parse((snapRes.content as Array<{ text: string }>)[0].text) as {
      componentCount: number;
    };
    expect(snapData.componentCount).toBe(19);
  });

  it('fails closed on LCSC mismatch and reports real ERC violations', async () => {
    const { eda, layout } = createMockEda(0, 0);
    eda.lib_Device!.search = async (query: string) => [
      { uuid: 'dev-wrong', libraryUuid: 'lib-1', name: 'WRONG_PART', supplierId: 'C9999999', description: query },
    ];
    eda.sch_Drc = {
      check: async () => ({ passed: false, errorCount: 2, errors: ['E1', 'E2'] }),
    };

    const bridge = new EasyEdaBridgeServer({ host: '127.0.0.1', port: 0, requestTimeoutMs: 5000 });
    const bound = await bridge.start();
    const mcpServer = createMcpServer(bridge);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'e2e-fail-closed', version: '0.1.0' });
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

    const extClient = new ExtensionBridgeClient({
      eda,
      url: `ws://127.0.0.1:${bound.port}`,
      createWebSocket: (u) => new WebSocket(u) as unknown as import('../src/index.js').MinimalWebSocket,
    });
    await extClient.connect();
    await new Promise((r) => setTimeout(r, 30));

    cleanups.push(async () => {
      extClient.disconnect();
      await mcpClient.close();
      await bridge.stop();
    });

    const applyRes = await mcpClient.callTool({
      name: 'ee_apply_schematic',
      arguments: { blueprint: esp32S3SensorBoard, confirmWrite: true },
    });
    expect(applyRes.isError).toBe(true);
    const applyData = JSON.parse((applyRes.content as Array<{ text: string }>)[0].text) as {
      applied: boolean;
      reason: string;
      unresolvedComponents: string[];
    };
    expect(applyData.applied).toBe(false);
    expect(applyData.reason).toBe('UNRESOLVED_COMPONENTS');
    expect(applyData.unresolvedComponents.length).toBeGreaterThan(0);

    const ercRes = (await handleBridgeRequest(eda, 'erc.run')) as {
      ok: boolean;
      violationCount: number;
    };
    expect(ercRes.ok).toBe(false);
    expect(ercRes.violationCount).toBe(2);
    expect(layout.components.length).toBe(19);
  });

  it('resolves EasyEDA 4.1.128 uppercase globals & uses collision-free eeMcp* menu handlers', async () => {
    const extJsonPath = resolve(dirname(fileURLToPath(import.meta.url)), '../extension.json');
    const manifest = JSON.parse(readFileSync(extJsonPath, 'utf8')) as {
      allowExternalInteraction?: boolean;
      headerMenus: Record<
        string,
        Array<{ id: string; menuItems: Array<{ id: string; registerFn: string }> }>
      >;
    };
    expect(manifest.allowExternalInteraction).toBe(true);
    const seenIds = new Set<string>();
    for (const ctxMenus of Object.values(manifest.headerMenus)) {
      for (const group of ctxMenus) {
        expect(seenIds.has(group.id)).toBe(false);
        seenIds.add(group.id);
        for (const item of group.menuItems) {
          expect(seenIds.has(item.id)).toBe(false);
          seenIds.add(item.id);
          expect(item.registerFn.startsWith('eeMcp')).toBe(true);
        }
      }
    }

    const g = globalThis as Record<string, unknown>;
    expect(typeof g.eeMcpConnect).toBe('function');
    expect(g.connect).toBeUndefined();

    const prevWs = g.SYS_WebSocket;
    const prevSch = g.SCH_PrimitiveComponent;
    const prevDmt = g.DMT_SelectControl;
    const prevEnv = g.SYS_Environment;
    try {
      g.SYS_WebSocket = { register: () => {}, send: () => {}, close: () => {} };
      g.SCH_PrimitiveComponent = { createNetFlag: async () => ({ ok: true }) };
      g.DMT_SelectControl = { getCurrentDocumentInfo: async () => ({ documentType: 1, projectName: 'Dummy' }) };
      g.SYS_Environment = { getEditorCurrentVersion: () => '4.1.128' };

      const shim = resolveEdaRuntime();
      expect(shim.sys_WebSocket).toBeDefined();
      expect(shim.sch_PrimitiveNetFlag?.create).toBeDefined();
      const status = await handleBridgeRequest(shim, 'status.get') as {
        easyedaVersion: string;
        documentType: string;
      };
      expect(status.easyedaVersion).toBe('4.1.128');
      expect(status.documentType).toBe('schematic');
    } finally {
      g.SYS_WebSocket = prevWs;
      g.SCH_PrimitiveComponent = prevSch;
      g.DMT_SelectControl = prevDmt;
      g.SYS_Environment = prevEnv;
    }
  });
});
