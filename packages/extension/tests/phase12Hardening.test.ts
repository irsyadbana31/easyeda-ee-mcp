import { describe, expect, it } from 'vitest';
import {
  extractLiveWireSegments,
  type LiveSchematicSnapshot,
  type SchBatchApplyResult,
} from '@easyeda-ee-mcp/shared';
import { auditLiveSchematic } from '@easyeda-ee-mcp/ee-verifier';
import { handleBridgeRequest } from '../src/handlers.js';
import { computeConnectivityFingerprint } from '../src/edaHelpers.js';
import type { EdaRuntime } from '../src/edaTypes.js';

function createBaseMockEda(initialWires: Array<{ primitiveId: string; line: unknown; net?: string }> = []): {
  eda: EdaRuntime;
  wires: Array<{ primitiveId: string; line: unknown; net?: string }>;
} {
  const wires = [...initialWires];
  let seq = 1;
  const eda: EdaRuntime = {
    dmt_Project: {
      async getCurrentProjectInfo() {
        return { uuid: 'proj-p12', name: 'Phase12Test' };
      },
    },
    dmt_SelectControl: {
      async getCurrentDocumentInfo() {
        return { uuid: 'doc-p12', documentType: 1, projectName: 'Phase12Test' };
      },
    },
    sch_PrimitiveComponent: {
      async getAll() {
        return [
          {
            getState_PrimitiveId: () => 'c_u1',
            getState_Designator: () => 'U1',
            getState_Name: () => 'ESP32',
            getState_X: () => 100,
            getState_Y: () => 100,
            getState_Rotation: () => 0,
            getState_ComponentType: () => 'part',
          },
          {
            getState_PrimitiveId: () => 'c_r1',
            getState_Designator: () => 'R1',
            getState_Name: () => '10k',
            getState_X: () => 300,
            getState_Y: () => 100,
            getState_Rotation: () => 0,
            getState_ComponentType: () => 'part',
          },
        ];
      },
      async getAllPinsByPrimitiveId(id: string) {
        if (id === 'c_u1') {
          return [
            { getState_PinNumber: () => '1', getState_PinName: () => 'SIG', getState_X: () => 100, getState_Y: () => 100 },
            { getState_PinNumber: () => '2', getState_PinName: () => 'GND', getState_X: () => 100, getState_Y: () => 140 },
          ];
        }
        return [
          { getState_PinNumber: () => '1', getState_PinName: () => '1', getState_X: () => 300, getState_Y: () => 100 },
          { getState_PinNumber: () => '2', getState_PinName: () => '2', getState_X: () => 300, getState_Y: () => 140 },
        ];
      },
    },
    sch_PrimitiveWire: {
      async getAll() {
        return wires.map((w) => ({
          getState_PrimitiveId: () => w.primitiveId,
          getState_Line: () => w.line,
          getState_Net: () => w.net,
        }));
      },
      async create(points: number[], net?: string) {
        const id = `w_new_${seq++}`;
        wires.push({ primitiveId: id, line: points, net });
        return { getState_PrimitiveId: () => id };
      },
      async delete(ids: string | string[]) {
        const arr = Array.isArray(ids) ? ids : [ids];
        for (const id of arr) {
          const idx = wires.findIndex((w) => w.primitiveId === id);
          if (idx >= 0) wires.splice(idx, 1);
        }
        return true;
      },
    },
    sch_PrimitiveNetFlag: { async getAll() { return []; } },
    sch_PrimitiveNetPort: { async getAll() { return []; } },
    sch_PrimitiveText: { async getAll() { return []; } },
    sch_PrimitiveRectangle: { async getAll() { return []; } },
  };
  return { eda, wires };
}

describe('Phase 12 Hardening — 2D Wire Segments, Async Wire Auto-Merge Readback & Canonical Fingerprint', () => {
  it('Rank 1: preserves 2D EasyEDA wire segment arrays and flat 4-tuple segments without false diagonal wires in live audit', async () => {
    const { eda } = createBaseMockEda([
      {
        primitiveId: 'w_merged_2d',
        line: [
          [100, 100, 200, 100],
          [300, 200, 300, 260],
        ],
        net: 'SIG_A',
      },
    ]);

    const snap = (await handleBridgeRequest(eda, 'schematic.read_snapshot')) as LiveSchematicSnapshot;
    expect(snap.wires).toHaveLength(1);
    expect(snap.wires[0].segments).toEqual([
      [100, 100, 200, 100],
      [300, 200, 300, 260],
    ]);

    const audit = auditLiveSchematic(snap);
    const diagErrors = audit.diagnostics.filter((d) => d.code === 'SCH_DIAGONAL_OR_OFF_GRID_WIRE');
    expect(diagErrors).toHaveLength(0);

    // Also verify already-flattened 1D 4-tuple disjoint orthogonal segments
    const flatExtracted = extractLiveWireSegments([100, 100, 200, 100, 300, 200, 300, 260]);
    expect(flatExtracted.segments).toEqual([
      [100, 100, 200, 100],
      [300, 200, 300, 260],
    ]);

    // Real diagonal wire must still be flagged
    const badSnap: LiveSchematicSnapshot = {
      ...snap,
      wires: [{ primitiveId: 'w_diag', points: [100, 100, 200, 200] }],
    };
    const badAudit = auditLiveSchematic(badSnap);
    expect(badAudit.diagnostics.some((d) => d.code === 'SCH_DIAGONAL_OR_OFF_GRID_WIRE')).toBe(true);
  });

  it('Rank 2: settles async sch_PrimitiveWire.getAll() lag and accepts EasyEDA wire auto-merge when endpoints match', async () => {
    const { eda } = createBaseMockEda([]);
    let getAllCallsAfterBatch = 0;
    let inPostReadback = false;

    eda.sch_PrimitiveWire!.create = async (_points: number[], _net?: string) => {
      inPostReadback = true;
      return { getState_PrimitiveId: () => `ephemeral_${Math.random()}` };
    };
    eda.sch_PrimitiveWire!.getAll = async () => {
      if (!inPostReadback) return [];
      getAllCallsAfterBatch++;
      // Simulate EasyEDA Pro 4.1.128 async lag: 1st read returns 0 wires, 2nd read returns 1 auto-merged 2D wire
      if (getAllCallsAfterBatch === 1) return [];
      return [
        {
          getState_PrimitiveId: () => 'w_auto_merged_1',
          getState_Line: () => [
            [100, 100, 200, 100],
            [200, 100, 300, 100],
          ],
          getState_Net: () => 'SIG_A',
        },
      ];
    };

    const res = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      settleMs: 500,
      ops: [
        { index: 0, op: { op: 'add_wire', points: [100, 100, 200, 100], net: 'SIG_A' } },
        { index: 1, op: { op: 'add_wire', points: [200, 100, 300, 100] } },
      ],
    })) as SchBatchApplyResult;

    expect(res.ok).toBe(true);
    expect(res.readbackDelta?.ok).toBe(true);
    expect(res.readbackDelta?.after.wire).toBe(1);
    expect(res.readbackDelta?.mismatches).toHaveLength(0);
    expect(res.readbackDelta?.missingCreatedIds).toBeUndefined();
    expect(res.readbackDelta?.warnings?.[0]).toMatch(/wire auto-merged by EasyEDA/);
  });

  it('Phase 12.1: does not exit settle loop prematurely when pre-existing wires return stale unchanged list across multiple polls', async () => {
    const existingWire = {
      getState_PrimitiveId: () => 'w_existing_1',
      getState_Line: () => [100, 140, 200, 140],
      getState_Net: () => 'GND',
    };
    const { eda } = createBaseMockEda([]);
    let postPollCount = 0;
    let inPostReadback = false;

    eda.sch_PrimitiveWire!.create = async () => {
      inPostReadback = true;
      return { getState_PrimitiveId: () => `ephemeral_${Math.random()}` };
    };
    eda.sch_PrimitiveWire!.getAll = async () => {
      if (!inPostReadback) return [existingWire];
      postPollCount++;
      // Polls 1..3 return stale unchanged existingWire (list.length === 1 > 0!);
      // Poll 4 finally exposes the newly indexed auto-merged wire.
      if (postPollCount <= 3) return [existingWire];
      return [
        existingWire,
        {
          getState_PrimitiveId: () => 'w_auto_merged_2',
          getState_Line: () => [
            [100, 100, 200, 100],
            [200, 100, 300, 100],
          ],
          getState_Net: () => 'SIG_A',
        },
      ];
    };

    const res = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      settleMs: 1500,
      ops: [
        { index: 0, op: { op: 'add_wire', points: [100, 100, 200, 100], net: 'SIG_A' } },
        { index: 1, op: { op: 'add_wire', points: [200, 100, 300, 100] } },
      ],
    })) as SchBatchApplyResult;

    expect(postPollCount).toBeGreaterThanOrEqual(4);
    expect(res.ok).toBe(true);
    expect(res.readbackDelta?.ok).toBe(true);
    expect(res.readbackDelta?.after.wire).toBe(2);
    expect(res.readbackDelta?.warnings?.[0]).toMatch(/wire auto-merged by EasyEDA/);
  });

  it('Rank 3: connectivityFingerprint is invariant under wire splitting/merging, 2D encoding, and redundant net labels', () => {
    const baseComps = [
      {
        ref: 'U1',
        x: 100,
        y: 100,
        rotation: 0,
        pins: [
          { number: '1', x: 100, y: 100 },
          { number: '2', x: 100, y: 140 },
        ],
      },
      {
        ref: 'R1',
        x: 300,
        y: 100,
        rotation: 0,
        pins: [
          { number: '1', x: 300, y: 100 },
          { number: '2', x: 300, y: 140 },
        ],
      },
      {
        ref: 'C1',
        x: 200,
        y: 100,
        rotation: 0,
        pins: [{ number: '1', x: 200, y: 100 }],
      },
    ];

    // Variant A: 2 separate wires, both labeled 'SIG_A', GND connected via netFlags
    const fpSplitLabeled = computeConnectivityFingerprint({
      components: baseComps,
      wires: [
        { points: [100, 100, 200, 100], net: 'SIG_A' },
        { points: [200, 100, 300, 100], net: 'SIG_A' },
      ],
      netFlags: [
        { kind: 'gnd', net: 'GND', x: 100, y: 140 },
        { kind: 'gnd', net: 'GND', x: 300, y: 140 },
      ],
      netPorts: [],
    });

    // Variant B: 1 merged wire with 2D segments, net label on only the merged wire
    const fpMerged2D = computeConnectivityFingerprint({
      components: baseComps,
      wires: [
        {
          points: [100, 100, 200, 100, 200, 100, 300, 100],
          segments: [
            [100, 100, 200, 100],
            [200, 100, 300, 100],
          ],
          net: 'SIG_A',
        },
      ],
      netFlags: [
        { kind: 'gnd', net: 'GND', x: 100, y: 140 },
        { kind: 'gnd', net: 'GND', x: 300, y: 140 },
      ],
      netPorts: [],
    });

    // Variant C: 1 single straight wire from U1.1 to R1.1 with C1.1 tapped mid-segment (T-junction)
    const fpSingleTJunction = computeConnectivityFingerprint({
      components: baseComps,
      wires: [{ points: [100, 100, 300, 100], net: 'SIG_A' }],
      netFlags: [
        { kind: 'gnd', net: 'GND', x: 100, y: 140 },
        { kind: 'gnd', net: 'GND', x: 300, y: 140 },
      ],
      netPorts: [],
    });

    expect(fpSplitLabeled).toBe(fpMerged2D);
    expect(fpSplitLabeled).toBe(fpSingleTJunction);

    // Variant D: electrically different (R1.1 disconnected from SIG_A) MUST differ
    const fpDisconnected = computeConnectivityFingerprint({
      components: baseComps,
      wires: [{ points: [100, 100, 200, 100], net: 'SIG_A' }],
      netFlags: [
        { kind: 'gnd', net: 'GND', x: 100, y: 140 },
        { kind: 'gnd', net: 'GND', x: 300, y: 140 },
      ],
      netPorts: [],
    });
    expect(fpDisconnected).not.toBe(fpSplitLabeled);
  });
});
