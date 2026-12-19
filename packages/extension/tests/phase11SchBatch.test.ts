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
  silentWireNoOp?: boolean;
  projectUuid?: string;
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
    dmt_Project: {
      getCurrentProjectInfo: async () => ({
        uuid: opts?.projectUuid ?? 'proj-dummy-001',
        name: 'DummyProject',
      }),
    },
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
        if (!opts?.silentWireNoOp) {
          state.wires.push(w);
        }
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
      modify: async (id, prop) => {
        const t = state.texts.find((item) => item.primitiveId === id);
        if (!t) return false;
        Object.assign(t, prop);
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

  it('validates ops in dryRun=true with zero mutations and catches missing IDs', async () => {
    const { eda, state } = createMockSchEda();
    const validDry = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      dryRun: true,
      ops: [
        { index: 0, op: { op: 'move_component', ref: 'R1', x: 500, y: 500, rotation: 90 } },
        { index: 1, op: { op: 'delete_primitives', kind: 'wire', ids: ['w_old1'] } },
      ],
    })) as SchBatchApplyResult;

    expect(validDry.ok).toBe(true);
    expect(validDry.applied).toBe(false);
    expect(validDry.dryRun).toBe(true);
    expect(state.wires).toHaveLength(1);
    expect(state.components.find((c) => c.primitiveId === 'c_r1')!.x).toBe(400);

    const invalidDry = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      dryRun: true,
      ops: [{ index: 0, op: { op: 'delete_primitives', kind: 'wire', ids: ['w_nonexistent'] } }],
    })) as SchBatchApplyResult;

    expect(invalidDry.ok).toBe(false);
    expect(invalidDry.failedAtIndex).toBe(0);
  });

  it('catches silent native no-ops via built-in readback delta verification (Run-1 regression)', async () => {
    const { eda } = createMockSchEda({ silentWireNoOp: true });
    const res = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      ops: [{ index: 0, op: { op: 'add_wire', points: [100, 100, 200, 100], net: 'GHOST' } }],
    })) as SchBatchApplyResult;

    expect(res.ok).toBe(false);
    expect(res.readbackDelta?.ok).toBe(false);
    expect(res.readbackDelta?.mismatches).toEqual([{ kind: 'wire', expected: 1, actual: 0 }]);
  });

  it('neutralizes stuck text primitives honestly when neutralizeTextOnFailure=true', async () => {
    const { eda, state } = createMockSchEda({ blockTextDelete: true });
    const res = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      neutralizeTextOnFailure: true,
      ops: [{ index: 0, op: { op: 'delete_primitives', kind: 'text', ids: ['txt_zone1'] } }],
    })) as SchBatchApplyResult;

    expect(res.ok).toBe(true);
    expect(res.textNeutralized).toEqual(['txt_zone1']);
    expect(res.results[0].status).toBe('neutralized');
    expect(state.texts[0].content).toBe('');
    expect(state.texts[0].x).toBe(-5000);
    expect(state.texts[0].y).toBe(-5000);
  });

  it('supports modify_text with LIFO rollback and reports rollbackIdMap on recreated primitives', async () => {
    const { eda, state } = createMockSchEda();
    const res = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      ops: [
        { index: 0, op: { op: 'delete_primitives', kind: 'wire', ids: ['w_old1'] } },
        { index: 1, op: { op: 'modify_text', id: 'txt_zone1', text: 'RENAMED', x: 99, y: 88 } },
        { index: 2, op: { op: 'add_wire', points: [0, 0, 50, 50], net: 'DIAG_FAIL' } },
      ],
    })) as SchBatchApplyResult;

    expect(res.ok).toBe(false);
    expect(res.rolledBackCount).toBe(2);
    expect(res.rollbackIdMap?.w_old1).toBeTruthy();
    expect(state.texts[0].content).toBe('ZONE A1');
    expect(state.texts[0].x).toBe(60);
    expect(state.wires).toHaveLength(1);
  });

  it('enforces expectedProjectUuid guard and returns stable connectivityFingerprint', async () => {
    const { eda } = createMockSchEda({ projectUuid: 'proj-board-b' });
    await expect(
      handleBridgeRequest(eda, 'schematic.read_snapshot', {
        expectedProjectUuid: 'proj-board-a',
      }),
    ).rejects.toThrow(/PROJECT_IDENTITY_MISMATCH/);

    const snap1 = (await handleBridgeRequest(eda, 'schematic.read_snapshot', {
      expectedProjectUuid: 'proj-board-b',
    })) as { projectUuid: string; connectivityFingerprint: string; counts: Record<string, number> };
    const snap2 = (await handleBridgeRequest(eda, 'schematic.read_snapshot', {
      expectedProjectUuid: 'proj-board-b',
    })) as { connectivityFingerprint: string };

    expect(snap1.projectUuid).toBe('proj-board-b');
    expect(snap1.connectivityFingerprint).toBe(snap2.connectivityFingerprint);
    expect(snap1.counts.components).toBe(2);
    expect(snap1.counts.wires).toBe(1);
  });

  it('reverts destructive live edits back to baseline snapshot with matching connectivityFingerprint', async () => {
    const { eda, state } = createMockSchEda();
    const baseline = (await handleBridgeRequest(eda, 'schematic.read_snapshot')) as Record<
      string,
      unknown
    >;

    // Apply destructive edits: delete original wire, add bogus wire, move & rotate R1
    const editRes = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      ops: [
        { index: 0, op: { op: 'delete_primitives', kind: 'wire', ids: ['w_old1'] } },
        { index: 1, op: { op: 'add_wire', points: [300, 300, 500, 300], net: 'BOGUS' } },
        { index: 2, op: { op: 'move_component', ref: 'R1', x: 777, y: 888, rotation: 270 } },
      ],
    })) as SchBatchApplyResult;
    expect(editRes.ok).toBe(true);

    // Revert using snapshot
    const revertRes = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      revertToSnapshot: baseline,
    })) as SchBatchApplyResult;

    expect(revertRes.ok).toBe(true);
    expect(revertRes.revertSummary?.fingerprintMatched).toBe(true);
    expect(state.wires).toHaveLength(1);
    expect(state.wires[0].net).toBe('OLD_NET');
    const r1 = state.components.find((c) => c.primitiveId === 'c_r1')!;
    expect(r1.x).toBe(400);
    expect(r1.y).toBe(300);
    expect(r1.rotation).toBe(0);
  });

  it('Phase 11.2 Defect 1 regression: tolerates EasyEDA move_component zero-length stub wire cleanup with warning while still failing silent no-ops', async () => {
    const { eda, state } = createMockSchEda();
    const origModify = eda.sch_PrimitiveComponent!.modify!;
    eda.sch_PrimitiveComponent!.modify = async (id, prop) => {
      // Simulate EasyEDA 4.1.128 auto-deleting an old zero-length wire stub when moving a component
      const idx = state.wires.findIndex((w) => w.primitiveId === 'w_old1');
      if (idx >= 0) state.wires.splice(idx, 1);
      return origModify(id, prop);
    };

    const res = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      ops: [
        { index: 0, op: { op: 'move_component', ref: 'R1', x: 520, y: 410, rotation: 180 } },
        { index: 1, op: { op: 'add_wire', points: [300, 300, 420, 300], net: 'EE_P11_TEST' } },
      ],
    })) as SchBatchApplyResult;

    expect(res.ok).toBe(true);
    expect(res.readbackDelta?.ok).toBe(true);
    expect(res.readbackDelta?.warnings?.length).toBe(1);
    expect(res.readbackDelta?.warnings?.[0]).toMatch(/auto-cleaned 1 zero-length stub/);
  });

  it('Phase 11.2 Defect 2 regression: preserves this=api binding and falls back to single-string delete on SCH_PrimitiveRectangle.delete', async () => {
    const { eda, state } = createMockSchEda();
    const origDel = eda.sch_PrimitiveRectangle!.delete!;
    const rectApi = eda.sch_PrimitiveRectangle!;
    rectApi.delete = async function (this: unknown, ids: string | string[]) {
      if (this !== rectApi) {
        throw new Error('DETACHED_RECEIVER: this !== sch_PrimitiveRectangle');
      }
      if (Array.isArray(ids)) {
        throw new Error('错误：删除操作无法正确执行，可能是图元的 ID 不正确或数据格式错误。');
      }
      return origDel(ids);
    };

    const res = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      ops: [{ index: 0, op: { op: 'delete_primitives', kind: 'rectangle', ids: ['rect_1'] } }],
    })) as SchBatchApplyResult;

    expect(res.ok).toBe(true);
    expect(state.rectangles).toHaveLength(0);
    expect(res.readbackDelta?.ok).toBe(true);
  });

  it('Phase 11.2 Defect 3 regression: captures & restores netflag/netport from sch_PrimitiveComponent when getAll is absent, and never falsely marks unrolled ops as rolled_back', async () => {
    const { eda, state } = createMockSchEda();
    // Simulate EasyEDA Pro 4.1.128 where SCH_PrimitiveNetFlag/NetPort have no getAll()
    // and delete routes through sch_PrimitiveComponent.delete
    eda.sch_PrimitiveNetFlag = {
      create: async (identification, net, x, y, rotation) => {
        const f = {
          primitiveId: `nf_re_${state.nextId++}`,
          componentType: 'netflag',
          identification,
          name: net,
          net,
          x,
          y,
          rotation,
        };
        state.components.push(f);
        return f;
      },
      delete: eda.sch_PrimitiveComponent!.delete,
    };
    eda.sch_PrimitiveNetPort = {
      create: async (type, net, x, y, rotation) => {
        const p = {
          primitiveId: `np_re_${state.nextId++}`,
          componentType: 'netport',
          type,
          name: net,
          net,
          x,
          y,
          rotation,
        };
        state.components.push(p);
        return p;
      },
      delete: eda.sch_PrimitiveComponent!.delete,
    };

    // Verify snapshot does not falsely report netFlags/netPorts in missingKinds
    const snap = (await handleBridgeRequest(eda, 'schematic.read_snapshot')) as {
      missingKinds?: string[];
    };
    expect(snap.missingKinds ?? []).not.toContain('netFlags');
    expect(snap.missingKinds ?? []).not.toContain('netPorts');

    // Delete netflag + netport, then fail on op 2 => both MUST be restored via rollback!
    const res = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      ops: [
        { index: 0, op: { op: 'delete_primitives', kind: 'netflag', ids: ['c_nf1'] } },
        { index: 1, op: { op: 'delete_primitives', kind: 'netport', ids: ['c_np1'] } },
        { index: 2, op: { op: 'add_wire', points: [0, 0, 50, 50], net: 'FORCE_FAIL' } },
      ],
    })) as SchBatchApplyResult;

    expect(res.ok).toBe(false);
    expect(res.rolledBackCount).toBe(2);
    expect(res.rollbackIncomplete).toBeUndefined();
    expect(res.rollbackIdMap?.c_nf1).toBeTruthy();
    expect(res.rollbackIdMap?.c_np1).toBeTruthy();
    expect(state.components.filter((c) => c.componentType === 'netflag')).toHaveLength(1);
    expect(state.components.filter((c) => c.componentType === 'netport')).toHaveLength(1);
  });
});
