import { describe, expect, it } from 'vitest';
import { diffPadsNetlists } from '@easyeda-ee-mcp/ee-verifier';
import type { IndexedSchBatchOp, SchBatchApplyResult } from '@easyeda-ee-mcp/shared';
import { handleBridgeRequest } from '../src/handlers.js';
import type { EdaRuntime } from '../src/edaTypes.js';

interface MockSchState {
  components: Array<Record<string, unknown>>;
  wires: Array<Record<string, unknown>>;
  netFlags: Array<Record<string, unknown>>;
  netPorts: Array<Record<string, unknown>>;
  rectangles: Array<Record<string, unknown>>;
  texts: Array<Record<string, unknown>>;
  junctions: Array<Record<string, unknown>>;
  noConnects: Array<Record<string, unknown>>;
  nextId: number;
}

function createMockSchEda(opts?: {
  hasSaveApi?: boolean;
  blockTextDelete?: boolean;
  ercViolations?: number;
}) {
  const state: MockSchState = {
    components: [
      {
        primitiveId: 'c_u1',
        designator: 'U1',
        name: 'ESP32-S3',
        componentType: 'part',
        x: 200,
        y: 300,
        rotation: 0,
        mirror: false,
      },
      {
        primitiveId: 'c_r1',
        designator: 'R1',
        name: '10k',
        componentType: 'part',
        x: 400,
        y: 300,
        rotation: 0,
        mirror: false,
      },
      {
        primitiveId: 'c_sheet',
        name: 'A4_Frame',
        componentType: 'sheet',
        x: 0,
        y: 0,
        rotation: 0,
      },
      {
        primitiveId: 'c_nf1',
        name: 'GND',
        net: 'GND',
        identification: 'Ground',
        componentType: 'netflag',
        x: 400,
        y: 250,
        rotation: 0,
      },
      {
        primitiveId: 'c_np1',
        name: 'BPF_OUT',
        net: 'BPF_OUT',
        componentType: 'netport',
        x: 900,
        y: 320,
        rotation: 180,
      },
    ],
    wires: [
      { primitiveId: 'w_old1', line: [100, 100, 200, 100], net: 'OLD_NET' },
    ],
    netFlags: [],
    netPorts: [],
    rectangles: [
      { primitiveId: 'rect_1', topLeftX: 50, topLeftY: 50, width: 300, height: 200, lineWidth: 2 },
    ],
    texts: [
      { primitiveId: 'txt_zone1', content: 'ZONE A1', x: 60, y: 60, rotation: 0 },
    ],
    junctions: [{ primitiveId: 'j_1', x: 200, y: 100 }],
    noConnects: [{ primitiveId: 'nc_1', x: 250, y: 300 }],
    nextId: 1,
  };

  const genId = (prefix: string) => `${prefix}_${state.nextId++}`;
  const removeByIds = (arr: Array<Record<string, unknown>>, ids: string | string[]) => {
    const idSet = new Set(Array.isArray(ids) ? ids : [ids]);
    for (let i = arr.length - 1; i >= 0; i--) {
      if (idSet.has(String(arr[i].primitiveId))) arr.splice(i, 1);
    }
    return true;
  };

  const eda: EdaRuntime = {
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({ documentType: 1, uuid: 'sch-doc-1' }),
    },
    ...(opts?.hasSaveApi
      ? { dmt_Schematic: { save: async () => true } }
      : {}),
    sch_PrimitiveComponent: {
      getAll: async () => state.components as never,
      get: async (id) => state.components.find((c) => c.primitiveId === id),
      getAllPinsByPrimitiveId: async (id) =>
        id === 'c_u1'
          ? [{ primitiveId: 'p1', pinNumber: '1', pinName: 'VCC', x: 200, y: 320 }]
          : [{ primitiveId: 'p2', pinNumber: '1', pinName: '1', x: 400, y: 300 }],
      modify: async (id, prop) => {
        const comp = state.components.find((c) => c.primitiveId === id);
        if (!comp) return false;
        Object.assign(comp, prop);
        return comp;
      },
      delete: async (ids) => removeByIds(state.components, ids),
    },
    sch_PrimitiveWire: {
      getAll: async () => state.wires,
      create: async (line, net) => {
        const w = { primitiveId: genId('w'), line: [...line], net };
        state.wires.push(w);
        return w;
      },
      delete: async (ids) => removeByIds(state.wires, ids),
    },
    sch_PrimitiveNetFlag: {
      getAll: async () => state.netFlags,
      create: async (identification, net, x, y, rotation) => {
        const f = { primitiveId: genId('nf'), identification, net, x, y, rotation };
        state.netFlags.push(f);
        return f;
      },
      delete: async (ids) => removeByIds(state.netFlags, ids),
    },
    sch_PrimitiveNetPort: {
      getAll: async () => state.netPorts,
      create: async (type, net, x, y, rotation) => {
        const p = { primitiveId: genId('np'), type, net, x, y, rotation };
        state.netPorts.push(p);
        return p;
      },
      delete: async (ids) => removeByIds(state.netPorts, ids),
    },
    sch_PrimitiveRectangle: {
      getAll: async () => state.rectangles,
      create: async (topLeftX, topLeftY, width, height, _r, lineWidth) => {
        const r = { primitiveId: genId('rect'), topLeftX, topLeftY, width, height, lineWidth };
        state.rectangles.push(r);
        return r;
      },
      delete: async (ids) => removeByIds(state.rectangles, ids),
    },
    sch_PrimitiveText: {
      getAll: async () => state.texts,
      create: async (x, y, content, rotation) => {
        const t = { primitiveId: genId('txt'), x, y, content, rotation };
        state.texts.push(t);
        return t;
      },
      delete: async (ids) => {
        if (opts?.blockTextDelete) {
          // Simulate EasyEDA 4.1.128 failing to remove text primitive
          return true;
        }
        return removeByIds(state.texts, ids);
      },
    },
    sch_PrimitiveJunction: {
      getAll: async () => state.junctions,
      create: async (x, y) => {
        const j = { primitiveId: genId('j'), x, y };
        state.junctions.push(j);
        return j;
      },
      delete: async (ids) => removeByIds(state.junctions, ids),
    },
    sch_PrimitiveNoConnect: {
      getAll: async () => state.noConnects,
      create: async (x, y) => {
        const nc = { primitiveId: genId('nc'), x, y };
        state.noConnects.push(nc);
        return nc;
      },
      delete: async (ids) => removeByIds(state.noConnects, ids),
    },
    sch_Drc: {
      check: async () => ({
        passed: (opts?.ercViolations ?? 0) === 0,
        errorCount: opts?.ercViolations ?? 0,
      }),
    },
  };

  return { eda, state };
}

describe('Phase 11: Atomic Schematic Batch Engine & Typed Live Snapshot', () => {
  it('supports simultaneous move + rotate + mirror by ref without Unsafe orient block', async () => {
    const { eda, state } = createMockSchEda();
    const ops: IndexedSchBatchOp[] = [
      {
        index: 0,
        op: { op: 'move_component', ref: 'R1', x: 520, y: 410, rotation: 90, mirror: true },
      },
    ];
    const res = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      ops,
    })) as SchBatchApplyResult;

    expect(res.ok).toBe(true);
    expect(res.okCount).toBe(1);
    const r1 = state.components.find((c) => c.primitiveId === 'c_r1')!;
    expect(r1.x).toBe(520);
    expect(r1.y).toBe(410);
    expect(r1.rotation).toBe(90);
    expect(r1.mirror).toBe(true);
  });

  it('allows orthogonal cross-net wire crossings (BPF_OUT x BPF_BUF) without false-positive refusal', async () => {
    const { eda, state } = createMockSchEda();
    const ops: IndexedSchBatchOp[] = [
      { index: 0, op: { op: 'add_wire', points: [800, 320, 960, 320], net: 'BPF_BUF' } },
      { index: 1, op: { op: 'add_wire', points: [880, 240, 880, 400], net: 'BPF_OUT' } },
    ];
    const res = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      ops,
    })) as SchBatchApplyResult;

    expect(res.ok).toBe(true);
    expect(res.okCount).toBe(2);
    expect(state.wires.length).toBe(3); // 1 existing + 2 created
  });

  it('rejects diagonal wires by default and rolls back prior ops in LIFO order', async () => {
    const { eda, state } = createMockSchEda();
    const ops: IndexedSchBatchOp[] = [
      { index: 0, op: { op: 'delete_primitives', kind: 'wire', ids: ['w_old1'] } },
      { index: 1, op: { op: 'move_component', ref: 'R1', x: 600, y: 600, rotation: 180 } },
      { index: 2, op: { op: 'add_netflag', kind: 'gnd', net: 'GND', x: 600, y: 550 } },
      { index: 3, op: { op: 'add_wire', points: [100, 100, 150, 150], net: 'BAD_DIAG' } },
    ];
    const res = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      ops,
    })) as SchBatchApplyResult;

    expect(res.ok).toBe(false);
    expect(res.failedAtIndex).toBe(3);
    expect(res.failedOp).toBe('add_wire');
    expect(res.rolledBackCount).toBe(3);
    expect(res.rollbackErrors).toEqual([]);

    // Verify full LIFO restoration
    expect(state.wires.length).toBe(1);
    expect(state.wires[0].net).toBe('OLD_NET');
    const r1 = state.components.find((c) => c.primitiveId === 'c_r1')!;
    expect(r1.x).toBe(400);
    expect(r1.y).toBe(300);
    expect(r1.rotation).toBe(0);
    expect(state.netFlags.length).toBe(0);
  });

  it('auto-lifts save op to deferredOps and reports gui-required honestly without rollback on 4.1.128', async () => {
    const { eda } = createMockSchEda({ hasSaveApi: false });
    const ops: IndexedSchBatchOp[] = [
      { index: 0, op: { op: 'add_rectangle', x: 100, y: 100, width: 200, height: 150 } },
      { index: 1, op: { op: 'save' } },
    ];
    const res = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      ops,
      onSuccess: ['erc', 'audit'],
    })) as SchBatchApplyResult;

    expect(res.ok).toBe(true);
    expect(res.okCount).toBe(1);
    expect(res.rolledBackCount).toBe(0);
    expect(res.deferredOps).toEqual([{ index: 1, op: 'save' }]);
    expect(res.sheetSaved).toBe(false);
    expect(res.hookResults?.map((h) => h.hook)).toEqual(['erc', 'audit', 'save']);
    expect(res.hookResults?.find((h) => h.hook === 'save')?.status).toBe('gui-required');
    expect(res.hookResults?.find((h) => h.hook === 'erc')?.ok).toBe(true);
    expect(res.hookResults?.find((h) => h.hook === 'audit')?.ok).toBe(true);
  });

  it('probes sch_PrimitiveText.delete via readback and reports TEXT_DELETE_UNSUPPORTED_RUNTIME when stuck', async () => {
    const { eda: blockedEda } = createMockSchEda({ blockTextDelete: true });
    const resBlocked = (await handleBridgeRequest(blockedEda, 'schematic.batch_apply', {
      ops: [{ index: 0, op: { op: 'delete_primitives', kind: 'text', ids: ['txt_zone1'] } }],
    })) as SchBatchApplyResult;

    expect(resBlocked.ok).toBe(false);
    expect(resBlocked.results[0].errorCode).toBe('TEXT_DELETE_UNSUPPORTED_RUNTIME');
    expect((resBlocked.results[0].data as { remaining: unknown[] }).remaining).toHaveLength(1);

    const { eda: okEda, state: okState } = createMockSchEda({ blockTextDelete: false });
    const resOk = (await handleBridgeRequest(okEda, 'schematic.batch_apply', {
      ops: [{ index: 0, op: { op: 'delete_primitives', kind: 'text', ids: ['txt_zone1'] } }],
    })) as SchBatchApplyResult;

    expect(resOk.ok).toBe(true);
    expect(okState.texts).toHaveLength(0);
  });

  it('enriches schematic.read_snapshot by separating part/sheet/netflag/netport and including rectangles + primitiveIds', async () => {
    const { eda } = createMockSchEda();
    const snap = (await handleBridgeRequest(eda, 'schematic.read_snapshot')) as {
      components: Array<{ primitiveId?: string; ref: string }>;
      sheets?: Array<{ primitiveId?: string; name?: string }>;
      netFlags: Array<{ primitiveId?: string; net: string; kind: string }>;
      netPorts: Array<{ primitiveId?: string; net: string }>;
      rectangles?: Array<{ primitiveId?: string; width: number }>;
      wires: Array<{ primitiveId?: string }>;
      texts: Array<{ primitiveId?: string; text: string }>;
      capabilities?: { hasRectangles?: boolean; hasSheetInfo: boolean };
    };

    expect(snap.components.map((c) => c.ref)).toEqual(['U1', 'R1']);
    expect(snap.sheets).toHaveLength(1);
    expect(snap.sheets![0].primitiveId).toBe('c_sheet');
    expect(snap.netFlags).toHaveLength(1);
    expect(snap.netFlags[0]).toMatchObject({ primitiveId: 'c_nf1', kind: 'gnd', net: 'GND' });
    expect(snap.netPorts).toHaveLength(1);
    expect(snap.netPorts[0]).toMatchObject({ primitiveId: 'c_np1', net: 'BPF_OUT' });
    expect(snap.rectangles).toHaveLength(1);
    expect(snap.rectangles![0]).toMatchObject({ primitiveId: 'rect_1', width: 300 });
    expect(snap.wires[0].primitiveId).toBe('w_old1');
    expect(snap.texts[0].primitiveId).toBe('txt_zone1');
    expect(snap.capabilities?.hasRectangles).toBe(true);
    expect(snap.capabilities?.hasSheetInfo).toBe(true);
  });

  it('diffPadsNetlists verifies 100% topological parity and catches merged-net shorts & split-net opens', () => {
    const baseline = [
      '*PADS-PCB*',
      '*NET*',
      '*SIGNAL* GND',
      'U1.1 C1.2 R1.2',
      '*SIGNAL* BPF_OUT',
      'U5.1 U5.2 D1.1',
      '*SIGNAL* N$12',
      'R1.1 C1.1',
      '*END*',
    ].join('\n');

    // Renamed auto-net N$12 -> NET99, identical topology => 3/3 matched
    const equivalent = [
      '*PADS-PCB*',
      '*NET*',
      '*SIGNAL* GND',
      'C1.2 R1.2 U1.1',
      '*SIGNAL* BPF_OUT',
      'D1.1 U5.1 U5.2',
      '*SIGNAL* NET99',
      'C1.1 R1.1',
      '*END*',
    ].join('\n');

    const okDiff = diffPadsNetlists(baseline, equivalent);
    expect(okDiff.matched).toBe(true);
    expect(okDiff.matchedNetCount).toBe(3);
    expect(okDiff.mergedNetShorts).toEqual([]);
    expect(okDiff.splitNets).toEqual([]);

    // Shorted BPF_OUT into GND (Board A Run-1 failure class)
    const shorted = [
      '*PADS-PCB*',
      '*NET*',
      '*SIGNAL* GND',
      'U1.1 C1.2 R1.2 D1.1 U5.1 U5.2',
      '*SIGNAL* NET99',
      'R1.1 C1.1',
      '*END*',
    ].join('\n');

    const badDiff = diffPadsNetlists(baseline, shorted);
    expect(badDiff.matched).toBe(false);
    expect(badDiff.mergedNetShorts).toHaveLength(1);
    expect(badDiff.mergedNetShorts[0].baselineNets).toEqual(['BPF_OUT', 'GND']);
  });
});
