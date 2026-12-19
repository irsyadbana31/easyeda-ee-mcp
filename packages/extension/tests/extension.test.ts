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

  it('re-routes orthogonally on real EasyEDA 4.1.128 pin-mismatch, static class save, Blob BOM & schematic DRC', async () => {
    const g = globalThis as Record<string, unknown>;
    const prev = {
      SYS_Environment: g.SYS_Environment,
      DMT_SelectControl: g.DMT_SelectControl,
      SCH_Document: g.SCH_Document,
      LIB_Device: g.LIB_Device,
      SCH_PrimitiveComponent: g.SCH_PrimitiveComponent,
      SCH_PrimitiveWire: g.SCH_PrimitiveWire,
      SCH_PrimitiveText: g.SCH_PrimitiveText,
      SCH_ManufactureData: g.SCH_ManufactureData,
      PCB_Drc: g.PCB_Drc,
    };

    const refBlueprint = {
      title: 'ESP32-S3 Minimal Reference',
      revision: '1.0',
      blocks: [
        {
          id: 'power',
          title: 'Power Supply (5V to 3V3)',
          role: 'power' as const,
          components: [
            {
              ref: 'U1',
              kind: 'ic' as const,
              value: 'AP2112K-3.3',
              lcsc: 'C51118',
              roleHint: 'main' as const,
              pins: [
                { number: '1', name: 'VIN', side: 'left' as const, electricalType: 'power_in' as const },
                { number: '3', name: 'EN', side: 'left' as const, electricalType: 'input' as const },
                { number: '5', name: 'VOUT', side: 'right' as const, electricalType: 'power_out' as const },
                { number: '2', name: 'GND', side: 'bottom' as const, electricalType: 'gnd' as const },
              ],
            },
            {
              ref: 'C1',
              kind: 'capacitor' as const,
              value: '10uF',
              lcsc: 'C15850',
              roleHint: 'decoupling' as const,
              pins: [
                { number: '1', name: '1', side: 'top' as const, electricalType: 'passive' as const },
                { number: '2', name: '2', side: 'bottom' as const, electricalType: 'passive' as const },
              ],
            },
            {
              ref: 'C2',
              kind: 'capacitor' as const,
              value: '100nF',
              lcsc: 'C14663',
              roleHint: 'decoupling' as const,
              pins: [
                { number: '1', name: '1', side: 'top' as const, electricalType: 'passive' as const },
                { number: '2', name: '2', side: 'bottom' as const, electricalType: 'passive' as const },
              ],
            },
          ],
        },
      ],
      nets: [
        { name: '+5V', kind: 'power' as const, connections: [{ ref: 'U1', pin: 'VIN' }, { ref: 'U1', pin: 'EN' }, { ref: 'C1', pin: '1' }] },
        { name: '+3V3', kind: 'power' as const, connections: [{ ref: 'U1', pin: 'VOUT' }, { ref: 'C2', pin: '1' }] },
        { name: 'GND', kind: 'gnd' as const, connections: [{ ref: 'U1', pin: 'GND' }, { ref: 'C1', pin: '2' }, { ref: 'C2', pin: '2' }] },
      ],
    };

    const refLayout = layoutSchematic(refBlueprint);
    const nativeComps: Array<{
      id: string;
      designator: string;
      name: string;
      supplierId: string;
      pins: Array<{ getState_PrimitiveId: () => string; getState_PinNumber: () => string; getState_PinName: () => string; getState_X: () => number; getState_Y: () => number; getState_Rotation: () => number }>;
    }> = [];
    const nativeWires: Array<{ line: number[]; net?: string }> = [];
    const nativeFlags: Array<{ kind: string; net: string; x: number; y: number }> = [];
    let seq = 1;

    try {
      g.SYS_Environment = { getEditorCurrentVersion: () => '4.1.128' };
      g.DMT_SelectControl = {
        getCurrentDocumentInfo: async () => ({ documentType: 1, uuid: 'sch-4128', projectName: 'Dummy' }),
      };
      // Static class API (typeof === 'function')
      g.SCH_Document = class {
        static async save() {
          return true;
        }
      };
      g.LIB_Device = {
        search: async (q: string) => [{ uuid: `dev-${q}`, libraryUuid: 'lib-1', name: q, supplierId: q }],
      };
      g.SCH_PrimitiveComponent = {
        getAll: async () =>
          nativeComps.map((c) => ({
            getState_PrimitiveId: () => c.id,
            getState_Designator: () => c.designator,
            getState_Name: () => c.name,
            getState_SupplierId: () => c.supplierId,
          })),
        get: async (id: string) => {
          const c = nativeComps.find((x) => x.id === id);
          return c ? { getState_PrimitiveId: () => c.id, getState_X: () => 0, getState_Y: () => 0 } : null;
        },
        create: async (dev: { uuid: string }, x: number, y: number) => {
          const id = `nat-${seq++}`;
          const lcsc = dev.uuid.replace(/^dev-/, '');
          const makePin = (num: string, name: string, px: number, py: number, rot: number) => ({
            getState_PrimitiveId: () => `${id}-p-${num}`,
            getState_PinNumber: () => num,
            getState_PinName: () => name,
            getState_X: () => px,
            getState_Y: () => py,
            getState_Rotation: () => rot,
          });
          // Simulate real EasyEDA symbol geometry mismatch: U1.VIN at (120, 170) instead of planned (150, 180)
          const pins =
            lcsc === 'C51118'
              ? [
                  makePin('1', 'VIN', 120, 170, 180),
                  makePin('3', 'EN', 120, 150, 180),
                  makePin('5', 'VOUT', 220, 170, 0),
                  makePin('2', 'GND', 120, 130, 180),
                ]
              : [
                  makePin('1', '1', x, y + 20, 90),
                  makePin('2', '2', x, y - 20, 270),
                ];
          nativeComps.push({ id, designator: '', name: '', supplierId: lcsc, pins });
          return { getState_PrimitiveId: () => id };
        },
        modify: async (id: string, prop: Record<string, unknown>) => {
          const c = nativeComps.find((x) => x.id === id);
          if (c) {
            if (typeof prop.designator === 'string') c.designator = prop.designator;
            if (typeof prop.name === 'string') c.name = prop.name;
          }
        },
        getAllPinsByPrimitiveId: async (id: string) => nativeComps.find((x) => x.id === id)?.pins ?? [],
        createNetFlag: async (kind: string, net: string, x: number, y: number) => {
          nativeFlags.push({ kind, net, x, y });
          return { getState_PrimitiveId: () => `flag-${nativeFlags.length}` };
        },
      };
      g.SCH_PrimitiveWire = {
        create: async (line: number[], net?: string) => {
          for (let i = 0; i + 3 < line.length; i += 2) {
            if (line[i] !== line[i + 2] && line[i + 1] !== line[i + 3]) {
              throw new Error('create failed! non-orthogonal wire');
            }
          }
          nativeWires.push({ line, net });
          return { getState_PrimitiveId: () => `wire-${nativeWires.length}` };
        },
      };
      g.SCH_PrimitiveText = {
        create: async () => ({ getState_PrimitiveId: () => 'txt-1' }),
      };
      g.SCH_ManufactureData = {
        getBomFile: async () => new Blob(['reference,value\nU1,AP2112K-3.3\n'], { type: 'text/csv' }),
      };
      g.PCB_Drc = {
        check: async () => {
          throw new Error('DRC cannot run on schematic');
        },
      };

      const eda = resolveEdaRuntime();
      const applyRes = (await handleBridgeRequest(eda, 'schematic.apply_layout', {
        blueprint: refBlueprint,
        layout: refLayout,
      })) as {
        placedComponents: number;
        placedWires: number;
        placedPowerFlags: number;
        reroutedFromReadback: boolean;
        yAxis: string;
        unresolvedComponents: string[];
      };

      expect(applyRes.placedComponents).toBe(3);
      expect(applyRes.unresolvedComponents).toHaveLength(0);
      expect(applyRes.reroutedFromReadback).toBe(true);
      expect(applyRes.yAxis).toBe('up');
      expect(applyRes.placedWires).toBeGreaterThan(0);
      expect(applyRes.placedPowerFlags).toBeGreaterThan(0);
      // Verify first wire starts from real U1.VIN (120, 170) orthogonally
      expect(nativeWires.some((w) => w.line[0] === 120 && w.line[1] === 170)).toBe(true);

      const saveRes = (await handleBridgeRequest(eda, 'document.save')) as { saved: boolean };
      expect(saveRes.saved).toBe(true);

      const bomRes = (await handleBridgeRequest(eda, 'export.fab', { format: 'bom' })) as {
        text?: string;
        sizeBytes?: number;
      };
      expect(bomRes.text).toContain('U1,AP2112K-3.3');

      const drcRes = (await handleBridgeRequest(eda, 'drc.run')) as {
        ok: boolean;
        code?: string;
      };
      expect(drcRes.ok).toBe(false);
      expect(drcRes.code).toBe('WRONG_DOCUMENT_TYPE');
    } finally {
      Object.assign(g, prev);
    }
  });

  it('runs 2-pass true-geometry re-layout on oversized native EasyEDA 4.1.128 symbols & flips inverted vertical cap polarity', async () => {
    const g = globalThis as Record<string, unknown>;
    const prev = {
      SYS_Environment: g.SYS_Environment,
      DMT_SelectControl: g.DMT_SelectControl,
      LIB_Device: g.LIB_Device,
      SCH_PrimitiveComponent: g.SCH_PrimitiveComponent,
      SCH_PrimitiveWire: g.SCH_PrimitiveWire,
      SCH_PrimitiveText: g.SCH_PrimitiveText,
    };

    const nativeComps: Array<{
      id: string;
      designator: string;
      name: string;
      supplierId: string;
      x: number;
      y: number;
      rotation: number;
      pins: Array<{ getState_PrimitiveId: () => string; getState_PinNumber: () => string; getState_PinName: () => string; getState_X: () => number; getState_Y: () => number; getState_Rotation: () => number }>;
    }> = [];
    const nativeWires: Array<{ line: number[]; net?: string }> = [];
    const nativeFlags: Array<{ kind: string; net: string; x: number; y: number }> = [];
    let seq = 1;

    const bp = {
      title: '2-Pass Oversized Symbol Test',
      revision: '1.0',
      blocks: [
        {
          id: 'pwr',
          title: 'Regulator',
          role: 'power' as const,
          components: [
            {
              ref: 'U1',
              kind: 'ic' as const,
              value: 'AP2112K',
              lcsc: 'C51118',
              roleHint: 'main' as const,
              pins: [
                { number: '1', name: 'VIN', side: 'left' as const, electricalType: 'power_in' as const },
                { number: '5', name: 'VOUT', side: 'right' as const, electricalType: 'power_out' as const },
                { number: '2', name: 'GND', side: 'bottom' as const, electricalType: 'gnd' as const },
              ],
            },
            {
              ref: 'C1',
              kind: 'capacitor' as const,
              value: '10uF',
              lcsc: 'C15850',
              roleHint: 'decoupling' as const,
              pins: [
                { number: '1', name: '1', side: 'top' as const, electricalType: 'passive' as const },
                { number: '2', name: '2', side: 'bottom' as const, electricalType: 'passive' as const },
              ],
            },
          ],
        },
      ],
      nets: [
        { name: '+5V', kind: 'power' as const, connections: [{ ref: 'U1', pin: 'VIN' }] },
        { name: '+3V3', kind: 'power' as const, connections: [{ ref: 'U1', pin: 'VOUT' }, { ref: 'C1', pin: '1' }] },
        { name: 'GND', kind: 'gnd' as const, connections: [{ ref: 'U1', pin: 'GND' }, { ref: 'C1', pin: '2' }] },
      ],
    };

    try {
      g.SYS_Environment = { getEditorCurrentVersion: () => '4.1.128' };
      g.DMT_SelectControl = {
        getCurrentDocumentInfo: async () => ({ documentType: 1, uuid: 'sch-2pass', projectName: 'Test' }),
      };
      g.LIB_Device = {
        search: async (q: string) => [{ uuid: `dev-${q}`, libraryUuid: 'lib-1', name: q, supplierId: q }],
      };
      g.SCH_PrimitiveComponent = {
        getAll: async () =>
          nativeComps.map((c) => ({
            getState_PrimitiveId: () => c.id,
            getState_Designator: () => c.designator,
            getState_Name: () => c.name,
            getState_X: () => c.x,
            getState_Y: () => c.y,
            getState_Rotation: () => c.rotation,
            getState_SupplierId: () => c.supplierId,
          })),
        get: async (id: string) => {
          const c = nativeComps.find((x) => x.id === id);
          return c ? { getState_PrimitiveId: () => c.id, getState_X: () => c.x, getState_Y: () => c.y } : null;
        },
        create: async (dev: { uuid: string }, x: number, y: number, _sub?: string, rotation: number = 0) => {
          const id = `p2-${seq++}`;
          const lcsc = dev.uuid.replace(/^dev-/, '');
          const makePin = (num: string, name: string, px: number, py: number, rot: number) => ({
            getState_PrimitiveId: () => `${id}-p-${num}`,
            getState_PinNumber: () => num,
            getState_PinName: () => name,
            getState_X: () => px,
            getState_Y: () => py,
            getState_Rotation: () => rot,
          });
          // Simulate oversized U1 (220x120) and C1 inverted at rot=90 (pin 1 below pin 2), corrected at rot=270!
          const pins =
            lcsc === 'C51118'
              ? [
                  makePin('1', 'VIN', x, y + 80, 180),
                  makePin('5', 'VOUT', x + 220, y + 80, 0),
                  makePin('2', 'GND', x + 110, y, 270),
                ]
              : rotation === 270
                ? [makePin('1', '1', x, y + 40, 90), makePin('2', '2', x, y, 270)]
                : [makePin('1', '1', x, y, 270), makePin('2', '2', x, y + 40, 90)];
          nativeComps.push({ id, designator: '', name: '', supplierId: lcsc, x, y, rotation, pins });
          return { getState_PrimitiveId: () => id };
        },
        modify: async (id: string, prop: Record<string, unknown>) => {
          const c = nativeComps.find((x) => x.id === id);
          if (c) {
            if (typeof prop.designator === 'string') c.designator = prop.designator;
            if (typeof prop.name === 'string') c.name = prop.name;
          }
        },
        delete: async (ids: string | string[]) => {
          const set = new Set(Array.isArray(ids) ? ids : [ids]);
          for (let i = nativeComps.length - 1; i >= 0; i--) {
            if (set.has(nativeComps[i].id)) nativeComps.splice(i, 1);
          }
        },
        getAllPinsByPrimitiveId: async (id: string) => nativeComps.find((x) => x.id === id)?.pins ?? [],
        createNetFlag: async (kind: string, net: string, x: number, y: number) => {
          nativeFlags.push({ kind, net, x, y });
          return { getState_PrimitiveId: () => `flag-${nativeFlags.length}` };
        },
      };
      g.SCH_PrimitiveWire = {
        getAll: async () => nativeWires.map((w) => ({ line: w.line, net: w.net })),
        create: async (line: number[], net?: string) => {
          nativeWires.push({ line, net });
          return { getState_PrimitiveId: () => `wire-${nativeWires.length}` };
        },
      };
      g.SCH_PrimitiveText = {
        getAll: async () => [],
        create: async () => ({ getState_PrimitiveId: () => 'txt-1' }),
      };

      const eda = resolveEdaRuntime();
      const layout = layoutSchematic(bp);
      const res = (await handleBridgeRequest(eda, 'schematic.apply_layout', {
        blueprint: bp,
        layout,
      })) as {
        placedComponents: number;
        usedTwoPassRelayout: boolean;
        yAxis: string;
      };

      expect(res.usedTwoPassRelayout).toBe(true);
      expect(res.yAxis).toBe('up');
      expect(res.placedComponents).toBe(2);
      // C1 should have been flipped from 90 -> 270 so pin 1 (+3V3) is above pin 2 (GND)
      const c1 = nativeComps.find((c) => c.designator === 'C1')!;
      expect(c1.rotation).toBe(270);
      expect(c1.pins[0].getState_Y()).toBeGreaterThan(c1.pins[1].getState_Y());
    } finally {
      Object.assign(g, prev);
    }
  });

  it('auto-activates schematic page via DMT_Schematic + DMT_EditorControl.openDocument when connected from Home', async () => {
    const g = globalThis as Record<string, unknown>;
    const prev = {
      SYS_Environment: g.SYS_Environment,
      DMT_SelectControl: g.DMT_SelectControl,
      DMT_EditorControl: g.DMT_EditorControl,
      DMT_Schematic: g.DMT_Schematic,
      SCH_Document: g.SCH_Document,
      SCH_PrimitiveComponent: g.SCH_PrimitiveComponent,
      SCH_PrimitiveWire: g.SCH_PrimitiveWire,
      SCH_PrimitiveText: g.SCH_PrimitiveText,
    };

    let activePageUuid: string | null = null;
    try {
      g.SYS_Environment = { getEditorCurrentVersion: () => '4.1.128' };
      g.DMT_SelectControl = {
        getCurrentDocumentInfo: async () =>
          activePageUuid
            ? { documentType: 1, uuid: activePageUuid, projectName: 'LapTimer-Board-A' }
            : null,
      };
      g.DMT_Schematic = {
        getAllSchematicPagesInfo: async () => [{ uuid: 'sch-page-a1', name: 'P1' }],
      };
      g.SCH_Document = class {
        static async save() {
          return true;
        }
      };
      g.DMT_EditorControl = {
        openDocument: async (uuid: string) => {
          activePageUuid = uuid;
          return true;
        },
      };
      g.SCH_PrimitiveComponent = {
        getAll: async () => {
          if (!activePageUuid) {
            throw new Error(
              '请先调用 dmt_EditorControl.openDocument(<原理图图页 uuid>) 激活目标图页（uuid 取自 dmt_Schematic.getAllSchematicPagesInfo()）后重试',
            );
          }
          return [
            {
              getState_PrimitiveId: () => 'comp-u1',
              getState_Designator: () => 'U1',
              getState_Name: () => 'TP4056',
              getState_X: () => 200,
              getState_Y: () => 300,
            },
          ];
        },
        getAllPinsByPrimitiveId: async () => [
          {
            getState_PrimitiveId: () => 'pin-1',
            getState_PinNumber: () => '1',
            getState_PinName: () => 'TEMP',
            getState_X: () => 180,
            getState_Y: () => 300,
          },
        ],
      };
      g.SCH_PrimitiveWire = { getAll: async () => [] };
      g.SCH_PrimitiveText = { getAll: async () => [] };

      const eda = resolveEdaRuntime();
      const statusBefore = await handleBridgeRequest(eda, 'status.get') as {
        documentType: string;
        availableSchematicPages?: number;
      };
      expect(statusBefore.documentType).toBe('none');
      expect(statusBefore.availableSchematicPages).toBe(1);

      const snap = (await handleBridgeRequest(eda, 'schematic.read_snapshot')) as {
        componentCount: number;
      };
      expect(activePageUuid).toBe('sch-page-a1');
      expect(snap.componentCount).toBe(1);

      // Merged dmt_Schematic + SCH_Document keeps save() working too
      const saveRes = (await handleBridgeRequest(eda, 'document.save')) as { saved: boolean };
      expect(saveRes.saved).toBe(true);
    } finally {
      Object.assign(g, prev);
    }
  });

  it('executes 20+ mixed PCB batch ops in 1 call and rolls back atomically on mid-batch failure', async () => {
    const g = globalThis as Record<string, unknown>;
    const prev = {
      DMT_SelectControl: g.DMT_SelectControl,
      DMT_EditorControl: g.DMT_EditorControl,
      DMT_Pcb: g.DMT_Pcb,
      PCB_Document: g.PCB_Document,
      PCB_PrimitiveComponent: g.PCB_PrimitiveComponent,
      PCB_PrimitiveLine: g.PCB_PrimitiveLine,
      PCB_PrimitiveVia: g.PCB_PrimitiveVia,
      PCB_PrimitiveString: g.PCB_PrimitiveString,
      PCB_PrimitivePour: g.PCB_PrimitivePour,
      PCB_Drc: g.PCB_Drc,
    };

    let activePcbUuid: string | null = null;
    const comps = new Map<string, { id: string; designator: string; x: number; y: number; rotation: number; layer: number }>([
      ['comp-d4', { id: 'comp-d4', designator: 'D4', x: 220, y: 366, rotation: 0, layer: 1 }],
      ['comp-c19', { id: 'comp-c19', designator: 'C19', x: 3180, y: 1440, rotation: 0, layer: 1 }],
    ]);
    const tracks = new Map<string, { id: string; net: string }>();
    const vias = new Map<string, { id: string; net: string }>();
    const texts = new Map<string, { id: string; text: string; mirror: boolean }>([
      ['txt-rev', { id: 'txt-rev', text: 'Rev v5.3', mirror: true }],
    ]);
    let seq = 1;
    let poursRebuilt = 0;
    let savedCount = 0;
    let failVia = false;

    try {
      g.DMT_SelectControl = {
        getCurrentDocumentInfo: async () =>
          activePcbUuid ? { documentType: 3, uuid: activePcbUuid, projectName: 'LapTimer-PCB' } : null,
      };
      g.DMT_Pcb = { getAllPcbsInfo: async () => [{ uuid: 'pcb-doc-1' }] };
      g.PCB_Document = class {
        static async save() {
          savedCount++;
          return true;
        }
      };
      g.DMT_EditorControl = {
        openDocument: async (uuid: string) => {
          activePcbUuid = uuid;
          return true;
        },
      };
      g.PCB_PrimitiveComponent = {
        getAll: async () =>
          Array.from(comps.values()).map((c) => ({
            getState_PrimitiveId: () => c.id,
            getState_Designator: () => c.designator,
            getState_X: () => c.x,
            getState_Y: () => c.y,
            getState_Rotation: () => c.rotation,
            getState_Layer: () => c.layer,
          })),
        get: async (id: string) => {
          const c = comps.get(id);
          return c
            ? {
                getState_PrimitiveId: () => c.id,
                getState_X: () => c.x,
                getState_Y: () => c.y,
                getState_Rotation: () => c.rotation,
                getState_Layer: () => c.layer,
              }
            : null;
        },
        modify: async (id: string, prop: Record<string, unknown>) => {
          const c = comps.get(id);
          if (!c) return false;
          if (typeof prop.x === 'number') c.x = prop.x;
          if (typeof prop.y === 'number') c.y = prop.y;
          if (typeof prop.rotation === 'number') c.rotation = prop.rotation;
          if (typeof prop.layer === 'number') c.layer = prop.layer;
          return true;
        },
      };
      g.PCB_PrimitiveLine = {
        create: async (net: string) => {
          const id = `trk-${seq++}`;
          tracks.set(id, { id, net });
          return { getState_PrimitiveId: () => id };
        },
        delete: async (ids: string | string[]) => {
          for (const id of Array.isArray(ids) ? ids : [ids]) tracks.delete(id);
          return true;
        },
      };
      g.PCB_PrimitiveVia = {
        create: async (net: string) => {
          if (failVia) throw new Error('Via DRC clearance error');
          const id = `via-${seq++}`;
          vias.set(id, { id, net });
          return { getState_PrimitiveId: () => id };
        },
        delete: async (ids: string | string[]) => {
          for (const id of Array.isArray(ids) ? ids : [ids]) vias.delete(id);
          return true;
        },
      };
      g.PCB_PrimitiveString = {
        get: async (id: string) => {
          const t = texts.get(id);
          return t ? { getState_Text: () => t.text, getState_Mirror: () => t.mirror } : null;
        },
        create: async (_l: number, _x: number, _y: number, text: string, _f?: string, _fs?: number, _lw?: number, _a?: unknown, _rot?: number, mirror: boolean = false) => {
          const id = `txt-${seq++}`;
          texts.set(id, { id, text, mirror });
          return { getState_PrimitiveId: () => id };
        },
        modify: async (id: string, prop: Record<string, unknown>) => {
          const t = texts.get(id);
          if (!t) return false;
          if (typeof prop.text === 'string') t.text = prop.text;
          if (typeof prop.mirror === 'boolean') t.mirror = prop.mirror;
          return true;
        },
        delete: async (ids: string | string[]) => {
          for (const id of Array.isArray(ids) ? ids : [ids]) texts.delete(id);
          return true;
        },
      };
      g.PCB_PrimitivePour = {
        rebuildAll: async () => {
          poursRebuilt++;
          return true;
        },
      };
      g.PCB_Drc = {
        check: async () => ({ passed: true, errorCount: 0 }),
      };

      const eda = resolveEdaRuntime();

      // 1. Happy path: 20 mixed PCB operations in a single batch call
      const happyOps: Array<Record<string, unknown>> = [
        { op: 'move_component', ref: 'D4', x: 500, y: 215, rotation: 0 },
        { op: 'move_component', ref: 'C19', x: 3235, y: 1320, rotation: 0 },
        { op: 'modify_text', id: 'txt-rev', text: 'Rev v5.4', mirror: false },
        { op: 'add_text', layer: 4, x: 1500, y: 500, text: 'KART ID: [____]', mirror: false },
        ...Array.from({ length: 10 }, (_, k) => ({
          op: 'add_track',
          net: 'USB_DP',
          layer: 1,
          x1: 400 + k * 10,
          y1: 200,
          x2: 410 + k * 10,
          y2: 200,
          width: 9,
        })),
        ...Array.from({ length: 3 }, (_, k) => ({
          op: 'add_via',
          net: 'GND',
          x: 500 + k * 20,
          y: 250,
          holeDiameter: 12,
          diameter: 24,
        })),
        { op: 'rebuild_pours' },
        { op: 'drc', strict: false, failOnViolations: true },
        { op: 'save' },
      ];

      const res1 = (await handleBridgeRequest(eda, 'pcb.batch_apply', { ops: happyOps })) as {
        ok: boolean;
        okCount: number;
        rolledBackCount: number;
        deferredOps?: Array<{ index: number; op: string }>;
        boardSaved?: boolean;
      };
      expect(activePcbUuid).toBe('pcb-doc-1');
      expect(res1.ok).toBe(true);
      expect(res1.okCount).toBe(18);
      expect(res1.deferredOps).toHaveLength(2);
      expect(res1.boardSaved).toBe(true);
      expect(res1.rolledBackCount).toBe(0);
      expect(comps.get('comp-d4')!.x).toBe(500);
      expect(texts.get('txt-rev')!.mirror).toBe(false);
      expect(poursRebuilt).toBe(1);
      expect(savedCount).toBe(1);
      expect(tracks.size).toBe(10);
      expect(vias.size).toBe(3);

      // 2. Mid-batch failure -> automatic LIFO rollback restores D4 & deletes new track
      failVia = true;
      const failRes = (await handleBridgeRequest(eda, 'pcb.batch_apply', {
        ops: [
          { op: 'move_component', ref: 'D4', x: 999, y: 888, rotation: 90 },
          { op: 'add_track', net: 'TEMP', layer: 1, x1: 0, y1: 0, x2: 10, y2: 0, width: 10 },
          { op: 'add_via', net: 'TEMP', x: 10, y: 0, holeDiameter: 12, diameter: 24 },
          { op: 'save' },
        ],
        stopOnError: true,
        rollbackOnError: true,
      })) as {
        ok: boolean;
        applied: boolean;
        failedAtIndex: number;
        rolledBackCount: number;
      };
      expect(failRes.ok).toBe(false);
      expect(failRes.applied).toBe(false);
      expect(failRes.failedAtIndex).toBe(2);
      expect(failRes.rolledBackCount).toBe(2);
      // D4 restored to (500, 215, 0), temp track deleted, save NOT called again
      expect(comps.get('comp-d4')!.x).toBe(500);
      expect(comps.get('comp-d4')!.rotation).toBe(0);
      expect(tracks.size).toBe(10);
      expect(savedCount).toBe(1);
    } finally {
      Object.assign(g, prev);
    }
  });
});
