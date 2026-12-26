import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WebSocket } from 'ws';
import type { BridgeRequest, BridgeResponse } from '@easyeda-ee-mcp/shared';
import { esp32S3SensorBoard } from '../../ee-layout/examples/esp32-s3-sensor-board.js';
import { createMcpServer, EasyEdaBridgeServer } from '../src/index.js';

function parseToolJson(result: unknown): Record<string, unknown> {
  const res = result as { content: Array<{ type: string; text: string }>; isError?: boolean };
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

describe('MCP Server & WebSocket Bridge Integration', () => {
  let bridge: EasyEdaBridgeServer;
  let boundPort: number;
  let client: Client;
  let wsClient: WebSocket | null = null;

  beforeEach(async () => {
    bridge = new EasyEdaBridgeServer({ host: '127.0.0.1', port: 0, requestTimeoutMs: 5000 });
    const bound = await bridge.start();
    boundPort = bound.port;

    const mcpServer = createMcpServer(bridge);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test-client', version: '0.1.0' });

    await Promise.all([
      mcpServer.connect(serverTransport),
      client.connect(clientTransport),
    ]);
  });

  afterEach(async () => {
    if (wsClient && wsClient.readyState === WebSocket.OPEN) {
      wsClient.close();
    }
    wsClient = null;
    await client.close();
    await bridge.stop();
  });

  async function connectMockEasyEda(): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${boundPort}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
    });
    ws.send(
      JSON.stringify({
        type: 'hello',
        extensionVersion: '0.1.0',
        easyedaVersion: '4.1.60',
        projectName: 'ESP32-S3-Node',
        documentType: 'schematic',
        documentUuid: 'doc-123',
      }),
    );
    // Allow bridge server message loop to process hello
    await new Promise((r) => setTimeout(r, 30));
    wsClient = ws;
    return ws;
  }

  it('registers 19 focused MCP tools (13 core EE + 6 sidecar)', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'ee_apply_schematic',
      'ee_audit_live_pcb',
      'ee_audit_live_schematic',
      'ee_batch_pcb_ops',
      'ee_batch_sch_ops',
      'ee_doctor',
      'ee_export_bundle',
      'ee_layout_schematic',
      'ee_read_live_schematic',
      'ee_render_svg',
      'ee_run_checks_and_export',
      'ee_search_library',
      'ee_verify_schematic',
      'sidecar_audit_snapshot',
      'sidecar_import_placement_context',
      'sidecar_journal_manage',
      'sidecar_merge_and_simulate_patches',
      'sidecar_parse_jlcpcb_csvs',
      'sidecar_verify_disk_artifacts',
    ]);
  });

  it('forwards ee_audit_live_pcb over WS bridge and reports pour_island_unavailable honestly', async () => {
    const ws = await connectMockEasyEda();
    ws.on('message', (raw) => {
      const req = JSON.parse(raw.toString()) as BridgeRequest;
      if (req.type === 'request' && req.method === 'pcb.read_geometry') {
        ws.send(
          JSON.stringify({
            type: 'response',
            id: req.id,
            ok: true,
            result: {
              pcbUuid: 'pcb-audit-1',
              projectUuid: 'proj-1',
              pads: [],
              silkTexts: [],
              tracks: [
                { net: 'USB_DP', layer: 1, layerName: 'TopLayer', x1Mil: 0, y1Mil: 0, x2Mil: 100, y2Mil: 0, widthMil: 8 },
                { net: 'USB_DM', layer: 1, layerName: 'TopLayer', x1Mil: 0, y1Mil: 20, x2Mil: 100, y2Mil: 20, widthMil: 8 },
              ],
              arcs: [],
              vias: [],
              pours: [
                {
                  id: 'pour-gnd',
                  net: 'GND',
                  layer: 1,
                  layerName: 'TopLayer',
                  sourcePolygon: [
                    { xMil: 0, yMil: 0 },
                    { xMil: 500, yMil: 0 },
                    { xMil: 500, yMil: 500 },
                    { xMil: 0, yMil: 500 },
                  ],
                  islandSource: 'unavailable',
                },
              ],
              fills: [],
              regions: [],
              outlineSegments: [],
              capabilities: {
                hasPads: true,
                hasSilkTexts: true,
                hasTracks: true,
                hasArcs: true,
                hasVias: true,
                hasFills: true,
                hasPours: true,
                hasPourIslands: false,
                hasRegions: true,
                hasPolylines: true,
                hasOutlineSegments: false,
              },
              counts: { components: 0, pads: 0, silkTexts: 0, freeSilkTexts: 0, designatorSilkTexts: 0, tracks: 2, pours: 1 },
              warnings: [],
            },
          }),
        );
      }
    });

    const res = await client.callTool({
      name: 'ee_audit_live_pcb',
      arguments: {
        expectedProjectUuid: 'proj-1',
        keepoutZones: [{ name: 'ANT', minXmm: 0, minYmm: 0, maxXmm: 10, maxYmm: 10, layers: [1] }],
        diffPairs: [{ name: 'USB', netP: 'USB_DP', netN: 'USB_DM', maxSkewMm: 0.1 }],
      },
    });
    expect(res.isError).toBe(false);
    const body = parseToolJson(res) as {
      ok: boolean;
      keepoutCopper: { status: string; zones: Array<{ byLayer: Array<{ copperPercent: number | null; source: string }> }> };
      diffPairs: Array<{ skewMm: number; passed: boolean }>;
    };
    expect(body.ok).toBe(true);
    expect(body.keepoutCopper.status).toBe('pour_island_unavailable');
    expect(body.keepoutCopper.zones[0].byLayer[0].copperPercent).toBeNull();
    expect(body.keepoutCopper.zones[0].byLayer[0].source).toBe('pour_island_unavailable');
    expect(body.diffPairs[0].skewMm).toBe(0);
    expect(body.diffPairs[0].passed).toBe(true);
  });

  it('reports ee_doctor versionCheck for 4.1.128 and 4.1.140, mismatch warning for 4.1.60, and unknown when disconnected', async () => {
    const disconn = parseToolJson(await client.callTool({ name: 'ee_doctor', arguments: {} })) as {
      versionCheck: { verified: string; detected: string | null; status: string };
    };
    expect(disconn.versionCheck).toEqual({
      verified: '4.1.128, 4.1.140',
      detected: null,
      status: 'unknown',
    });

    const ws = await connectMockEasyEda();
    // Default mock hello sends easyedaVersion: '4.1.60' -> mismatch
    const mismatch = parseToolJson(await client.callTool({ name: 'ee_doctor', arguments: {} })) as {
      versionCheck: { verified: string; detected: string | null; status: string };
      hint: string;
    };
    expect(mismatch.versionCheck).toEqual({
      verified: '4.1.128, 4.1.140',
      detected: '4.1.60',
      status: 'mismatch',
    });
    expect(mismatch.hint).toContain('WARNING');
    ws.close();
    await new Promise((r) => setTimeout(r, 30));

    // Connect with verified version 4.1.128 -> ok
    const wsOk = new WebSocket(`ws://127.0.0.1:${boundPort}`);
    await new Promise<void>((resolve, reject) => {
      wsOk.once('open', () => resolve());
      wsOk.once('error', reject);
    });
    wsOk.send(
      JSON.stringify({
        type: 'hello',
        extensionVersion: '0.1.0',
        easyedaVersion: '4.1.128',
        documentType: 'pcb',
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    wsClient = wsOk;
    const okRes = parseToolJson(await client.callTool({ name: 'ee_doctor', arguments: {} })) as {
      versionCheck: { verified: string; detected: string | null; status: string };
      hint: string;
    };
    expect(okRes.versionCheck).toEqual({
      verified: '4.1.128, 4.1.140',
      detected: '4.1.128',
      status: 'ok',
    });
    expect(okRes.hint).not.toContain('WARNING');
    wsOk.close();
    await new Promise((r) => setTimeout(r, 30));

    // Connect with verified version 4.1.140 -> ok
    const wsOk140 = new WebSocket(`ws://127.0.0.1:${boundPort}`);
    await new Promise<void>((resolve, reject) => {
      wsOk140.once('open', () => resolve());
      wsOk140.once('error', reject);
    });
    wsOk140.send(
      JSON.stringify({
        type: 'hello',
        extensionVersion: '0.1.1',
        easyedaVersion: '4.1.140',
        documentType: 'pcb',
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    wsClient = wsOk140;
    const okRes140 = parseToolJson(await client.callTool({ name: 'ee_doctor', arguments: {} })) as {
      versionCheck: { verified: string; detected: string | null; status: string };
      hint: string;
    };
    expect(okRes140.versionCheck).toEqual({
      verified: '4.1.128, 4.1.140',
      detected: '4.1.140',
      status: 'ok',
    });
    expect(okRes140.hint).not.toContain('WARNING');
  });

  it('computes schematic .asc vs PCB pad net parity inside ee_audit_live_pcb', async () => {
    const asc = ['*NET*', '*SIGNAL* +3V3', 'U1.1 C1.1', '*SIGNAL* GND', 'U1.2 C1.2', '*END*'].join('\n');
    const res = await client.callTool({
      name: 'ee_audit_live_pcb',
      arguments: {
        schematicNetlist: asc,
        ignoreParityRefs: ['MH1'],
        snapshot: {
          pads: [
            { componentRef: 'U1', padNumber: '1', net: '+3V3', layer: 'top', xMil: 100, yMil: 100, widthMil: 20, heightMil: 20, rotationDeg: 0, shape: 'rect' },
            { componentRef: 'U1', padNumber: '2', net: 'GND', layer: 'top', xMil: 150, yMil: 100, widthMil: 20, heightMil: 20, rotationDeg: 0, shape: 'rect' },
            { componentRef: 'C1', padNumber: '1', net: '+3V3', layer: 'top', xMil: 200, yMil: 100, widthMil: 20, heightMil: 20, rotationDeg: 0, shape: 'rect' },
            { componentRef: 'C1', padNumber: '2', net: 'GND', layer: 'top', xMil: 250, yMil: 100, widthMil: 20, heightMil: 20, rotationDeg: 0, shape: 'rect' },
            { componentRef: 'MH1', padNumber: '1', layer: 'multi', xMil: 50, yMil: 50, widthMil: 80, heightMil: 80, rotationDeg: 0, shape: 'circle', throughHole: true },
          ],
          silkTexts: [],
          counts: { components: 3, pads: 5, silkTexts: 0, freeSilkTexts: 0, designatorSilkTexts: 0 },
          warnings: [],
        },
      },
    });
    expect(res.isError).toBe(false);
    const body = parseToolJson(res) as {
      ok: boolean;
      schematicPcbParity: { matched: boolean; ignoredRefs: string[]; unassignedPcbPads: string[]; note: string };
    };
    expect(body.ok).toBe(true);
    expect(body.schematicPcbParity.matched).toBe(true);
    expect(body.schematicPcbParity.ignoredRefs).toEqual(['MH1']);
    expect(body.schematicPcbParity.unassignedPcbPads).toEqual([]);
    expect(body.schematicPcbParity.note).toBe('pad_net_assignment_only_not_copper_continuity');
  });

  it('forwards ee_batch_sch_ops over WS bridge and signals isError=true on failure', async () => {
    const ws = await connectMockEasyEda();
    ws.on('message', (raw) => {
      const req = JSON.parse(raw.toString()) as BridgeRequest;
      if (req.type === 'request' && req.method === 'schematic.batch_apply') {
        ws.send(
          JSON.stringify({
            type: 'response',
            id: req.id,
            ok: true,
            result: {
              ok: false,
              applied: false,
              totalOps: 1,
              executedCount: 1,
              okCount: 0,
              skippedCount: 0,
              failedCount: 1,
              failedAtIndex: 0,
              failedOp: 'add_wire',
              rolledBackCount: 0,
              rollbackErrors: [],
              totalDurationMs: 2,
              results: [
                {
                  index: 0,
                  op: 'add_wire',
                  status: 'failed',
                  error: 'Non-orthogonal wire rejected',
                  durationMs: 2,
                },
              ],
            },
          }),
        );
      }
    });

    const denied = await client.callTool({
      name: 'ee_batch_sch_ops',
      arguments: {
        confirmWrite: false,
        ops: [{ op: 'add_wire', points: [100, 100, 200, 100], net: 'NET1' }],
      },
    });
    expect(denied.isError).toBe(true);

    const failed = await client.callTool({
      name: 'ee_batch_sch_ops',
      arguments: {
        confirmWrite: true,
        ops: [{ op: 'add_wire', points: [100, 100, 150, 150], net: 'BAD' }],
      },
    });
    expect(failed.isError).toBe(true);
    const parsed = JSON.parse((failed.content as Array<{ text: string }>)[0].text);
    expect(parsed.ok).toBe(false);
    expect(parsed.failedOp).toBe('add_wire');
  });

  it('guards ee_batch_pcb_ops with IdempotencyJournal and skips committed ops on resume', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ee-batch-journal-'));
    const journalPath = join(tmp, 'batch.jsonl');
    const ws = await connectMockEasyEda();
    const seenBatches: Array<Array<{ index: number; op: { op: string } }>> = [];
    let failSecondOp = true;

    ws.on('message', (raw) => {
      const req = JSON.parse(raw.toString()) as BridgeRequest;
      if (req.type === 'request' && req.method === 'pcb.batch_apply') {
        const ops = (req.params?.ops ?? []) as Array<{ index: number; op: { op: string } }>;
        seenBatches.push(ops);
        const results = ops.map((item, pos) => {
          if (failSecondOp && item.index === 1) {
            return { index: item.index, op: item.op.op, status: 'failed', error: 'simulated fail', durationMs: 1 };
          }
          return { index: item.index, op: item.op.op, status: 'ok', primitiveId: `p-${pos}`, durationMs: 1 };
        });
        const failed = results.find((r) => r.status === 'failed');
        ws.send(
          JSON.stringify({
            type: 'response',
            id: req.id,
            ok: true,
            result: {
              ok: !failed,
              applied: true,
              totalOps: ops.length,
              executedCount: results.length,
              okCount: results.filter((r) => r.status === 'ok').length,
              skippedCount: 0,
              failedCount: failed ? 1 : 0,
              ...(failed ? { failedAtIndex: failed.index, failedOp: failed.op } : {}),
              rolledBackCount: 0,
              rollbackErrors: [],
              totalDurationMs: 2,
              results,
            },
          }),
        );
      }
    });

    try {
      const batchOps = [
        { op: 'add_track', net: 'GND', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 },
        { op: 'add_via', net: 'GND', x: 100, y: 0, holeDiameter: 12, diameter: 24 },
      ];

      // Run 1: op 0 commits, op 1 fails
      const res1 = await client.callTool({
        name: 'ee_batch_pcb_ops',
        arguments: {
          ops: batchOps,
          confirmWrite: true,
          rollbackOnError: false,
          journalPath,
          boardUuid: 'board-a',
          batchId: 'run1',
        },
      });
      expect(res1.isError).toBe(true);
      const d1 = parseToolJson(res1) as { ok: boolean; okCount: number; failedCount: number };
      expect(d1.ok).toBe(false);
      expect(d1.okCount).toBe(1);
      expect(d1.failedCount).toBe(1);
      expect(seenBatches[0]).toHaveLength(2);

      // Run 2 (resume): op 0 is skipped_committed, only op 1 is sent over bridge
      failSecondOp = false;
      const res2 = await client.callTool({
        name: 'ee_batch_pcb_ops',
        arguments: {
          ops: batchOps,
          confirmWrite: true,
          rollbackOnError: false,
          journalPath,
          boardUuid: 'board-a',
          batchId: 'run1',
        },
      });
      expect(res2.isError).toBeFalsy();
      const d2 = parseToolJson(res2) as {
        ok: boolean;
        skippedCount: number;
        results: Array<{ index: number; status: string }>;
      };
      expect(d2.ok).toBe(true);
      expect(d2.skippedCount).toBe(1);
      expect(seenBatches[1]).toHaveLength(1);
      expect(seenBatches[1][0].index).toBe(1);
      expect(d2.results.map((r) => r.status)).toEqual(['skipped_committed', 'ok']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('audits schematic snapshots offline via ee_audit_live_schematic', async () => {
    const res = await client.callTool({
      name: 'ee_audit_live_schematic',
      arguments: {
        snapshot: {
          sheet: { paper: 'A4', width: 1170, height: 830 },
          components: [
            {
              ref: 'C1',
              value: '100nF',
              x: 100,
              y: 100,
              pins: [
                { number: '1', name: '1', x: 80, y: 100 },
                { number: '2', name: '2', x: 120, y: 100 },
              ],
            },
          ],
          wires: [
            { points: [80, 100, 50, 100], net: '+3V3' },
            { points: [120, 100, 150, 100], net: 'GND' },
          ],
          netFlags: [],
          netPorts: [
            { net: '+3V3', x: 50, y: 100 },
            { net: 'GND', x: 150, y: 100 },
          ],
          texts: [],
        },
      },
    });
    expect(res.isError).toBeFalsy();
    const data = parseToolJson(res) as { passed: boolean; diagnostics: Array<{ code: string }> };
    expect(data.passed).toBe(false);
    expect(data.diagnostics.some((d) => d.code === 'SCH_HORIZONTAL_POWER_PASSIVE')).toBe(true);
  });

  it('reports disconnected then connected status via ee_doctor', async () => {
    const res1 = await client.callTool({ name: 'ee_doctor', arguments: {} });
    const data1 = parseToolJson(res1);
    expect(data1.connected).toBe(false);

    await connectMockEasyEda();

    const res2 = await client.callTool({ name: 'ee_doctor', arguments: {} });
    const data2 = parseToolJson(res2);
    expect(data2.connected).toBe(true);
    expect(data2.easyedaVersion).toBe('4.1.60');
    expect(data2.projectName).toBe('ESP32-S3-Node');
  });

  it('verifies schematics and renders SVG offline', async () => {
    const verifyRes = await client.callTool({
      name: 'ee_verify_schematic',
      arguments: { blueprint: esp32S3SensorBoard },
    });
    const verifyData = parseToolJson(verifyRes) as { summary: { passed: boolean; errorCount: number } };
    expect(verifyData.summary.passed).toBe(true);
    expect(verifyData.summary.errorCount).toBe(0);

    const svgRes = await client.callTool({
      name: 'ee_render_svg',
      arguments: { blueprint: esp32S3SensorBoard },
    });
    const svgData = parseToolJson(svgRes) as { svg: string; metrics: { visualOverlaps: number } };
    expect(svgData.metrics.visualOverlaps).toBe(0);
    expect(svgData.svg.startsWith('<svg ')).toBe(true);
  });

  it('enforces confirmWrite and verification gates on ee_apply_schematic and forwards valid writes', async () => {
    // Gate 1: confirmWrite=false
    const res1 = await client.callTool({
      name: 'ee_apply_schematic',
      arguments: { blueprint: esp32S3SensorBoard, confirmWrite: false },
    });
    expect(res1.isError).toBe(true);
    expect(parseToolJson(res1).reason).toBe('CONFIRM_WRITE_REQUIRED');

    // Gate 2: verification fails (LED directly across 3V3 and GND)
    const badBp = structuredClone(esp32S3SensorBoard);
    const pwr = badBp.nets.find((n) => n.name === '+3V3')!;
    const ledNet = badBp.nets.find((n) => n.name === 'PWR_LED_K')!;
    ledNet.connections = ledNet.connections.filter((c) => c.ref !== 'LED1');
    pwr.connections.push({ ref: 'LED1', pin: 'A' });

    const res2 = await client.callTool({
      name: 'ee_apply_schematic',
      arguments: { blueprint: badBp, confirmWrite: true },
    });
    expect(res2.isError).toBe(true);
    expect(parseToolJson(res2).reason).toBe('VERIFICATION_FAILED');

    // Valid write over WS bridge
    const ws = await connectMockEasyEda();
    let receivedMethod = '';
    ws.on('message', (raw) => {
      const req = JSON.parse(raw.toString()) as BridgeRequest;
      if (req.type === 'request') {
        receivedMethod = req.method;
        const resp: BridgeResponse = {
          type: 'response',
          id: req.id,
          ok: true,
          result: { placedComponents: 19, placedWires: 34 },
        };
        ws.send(JSON.stringify(resp));
      }
    });

    const res3 = await client.callTool({
      name: 'ee_apply_schematic',
      arguments: { blueprint: esp32S3SensorBoard, confirmWrite: true },
    });
    expect(res3.isError).toBeFalsy();
    const data3 = parseToolJson(res3);
    expect(receivedMethod).toBe('schematic.apply_layout');
    expect(data3.applied).toBe(true);
  });

  it('forwards ee_read_live_schematic over the WebSocket bridge', async () => {
    const ws = await connectMockEasyEda();
    ws.on('message', (raw) => {
      const req = JSON.parse(raw.toString()) as BridgeRequest;
      if (req.type === 'request' && req.method === 'schematic.read_snapshot') {
        const resp: BridgeResponse = {
          type: 'response',
          id: req.id,
          ok: true,
          result: { title: 'Live Board', components: [{ ref: 'U1' }] },
        };
        ws.send(JSON.stringify(resp));
      }
    });

    const res = await client.callTool({ name: 'ee_read_live_schematic', arguments: {} });
    expect(res.isError).toBeFalsy();
    const data = parseToolJson(res);
    expect(data.title).toBe('Live Board');
  });

  it('rejects browser Origin and invalid authToken on the WS bridge', async () => {
    const authedBridge = new EasyEdaBridgeServer({
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret-phase6-token',
    });
    const bound = await authedBridge.start();
    try {
      await expect(
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${bound.port}`, {
            headers: { Origin: 'http://localhost:3000' },
          });
          ws.on('open', () => {
            ws.close();
            resolve();
          });
          ws.on('error', (err) => reject(err));
        }),
      ).rejects.toThrow();

      await new Promise<void>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${bound.port}`);
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'hello', extensionVersion: '0.1.0', authToken: 'wrong' }));
        });
        ws.on('close', (code) => {
          expect(code).toBe(1008);
          resolve();
        });
      });
      expect(authedBridge.getStatus().connected).toBe(false);

      // Official EasyEDA Desktop Origin should be allowed
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${bound.port}`, {
          headers: { Origin: 'https://pro.lceda.cn' },
        });
        ws.on('open', () => {
          ws.close();
          resolve();
        });
        ws.on('error', reject);
      });
    } finally {
      await authedBridge.stop();
    }
  });

  it('gracefully falls back to ephemeral port on EADDRINUSE when fallbackOnPortInUse is enabled', async () => {
    const primary = new EasyEdaBridgeServer({ host: '127.0.0.1', port: 0 });
    const primaryBound = await primary.start();
    const secondary = new EasyEdaBridgeServer({
      host: '127.0.0.1',
      port: primaryBound.port,
      fallbackOnPortInUse: true,
    });
    try {
      const secondaryBound = await secondary.start();
      expect(secondaryBound.port).not.toBe(primaryBound.port);
      expect(secondaryBound.port).toBeGreaterThan(0);
      expect(secondary.getStatus().portConflictPort).toBe(primaryBound.port);
    } finally {
      await secondary.stop();
      await primary.stop();
    }
  });
});
