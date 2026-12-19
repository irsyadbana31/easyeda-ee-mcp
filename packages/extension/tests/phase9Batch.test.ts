import { describe, expect, it, vi } from 'vitest';
import type { EdaRuntime } from '../src/edaTypes.js';
import { handlePcbBatchApply } from '../src/pcbBatchHandler.js';

function makeBasePcbEda(overrides: Partial<EdaRuntime> = {}): EdaRuntime {
  const tracks = new Map<string, Record<string, unknown>>();
  let seq = 1;
  return {
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb-1' }),
    },
    pcb_PrimitiveLine: {
      getAll: async () => [...tracks.values()],
      create: async (net, layer, x1, y1, x2, y2, width) => {
        const id = `trk_${seq++}`;
        const obj = {
          getState_PrimitiveId: () => id,
          getState_Net: () => net,
          getState_Layer: () => layer,
          getState_StartX: () => x1,
          getState_StartY: () => y1,
          getState_EndX: () => x2,
          getState_EndY: () => y2,
          getState_Width: () => width,
        };
        tracks.set(id, obj);
        return obj;
      },
      delete: async (ids) => {
        const list = Array.isArray(ids) ? ids : [ids];
        for (const id of list) tracks.delete(id);
        return true;
      },
    },
    ...overrides,
  };
}

describe('Phase 9.2 — Post-Batch Hooks & Deferred Ops (Zero Rollback on Save/Pour)', () => {
  it('lifts mid-batch save op to deferred hook with 0 rollback when save API is unavailable', async () => {
    const eda = makeBasePcbEda(); // no dmt_Pcb.save
    const res = await handlePcbBatchApply(eda, {
      ops: [
        { op: 'add_track', net: 'N1', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 },
        { op: 'add_track', net: 'N2', layer: 1, x1: 0, y1: 20, x2: 100, y2: 20, width: 10 },
        { op: 'save' },
        { op: 'add_track', net: 'N3', layer: 1, x1: 0, y1: 40, x2: 100, y2: 40, width: 10 },
      ],
    });

    expect(res.ok).toBe(true);
    expect(res.applied).toBe(true);
    expect(res.okCount).toBe(3);
    expect(res.rolledBackCount).toBe(0);
    expect(res.deferredOps).toEqual([{ index: 2, op: 'save' }]);
    expect(res.boardSaved).toBe(false);
    expect(res.hookResults).toHaveLength(1);
    expect(res.hookResults?.[0].hook).toBe('save');
    expect(res.hookResults?.[0].ok).toBe(false);
    expect(res.hookResults?.[0].status).toBe('gui-required');
  });

  it('executes onSuccess rebuild_pours and save hooks via feature-detected APIs', async () => {
    const rebuildAll = vi.fn(async () => true);
    const saveDoc = vi.fn(async () => true);
    const eda = makeBasePcbEda({
      pcb_PrimitivePour: { rebuildAll },
      dmt_EditorControl: { saveDocument: saveDoc },
    });

    const res = await handlePcbBatchApply(eda, {
      ops: [
        { op: 'add_track', net: 'GND', layer: 1, x1: 0, y1: 0, x2: 50, y2: 0, width: 20 },
      ],
      onSuccess: ['rebuild_pours', 'save'],
    });

    expect(res.ok).toBe(true);
    expect(res.applied).toBe(true);
    expect(res.boardSaved).toBe(true);
    expect(rebuildAll).toHaveBeenCalledTimes(1);
    expect(saveDoc).toHaveBeenCalledTimes(1);
    expect(res.hookResults?.map((h) => [h.hook, h.ok, h.status])).toEqual([
      ['rebuild_pours', true, 'ok'],
      ['save', true, 'ok'],
    ]);
  });

  it('does NOT rollback batch when rebuild_pours hook fails', async () => {
    const eda = makeBasePcbEda({
      pcb_PrimitivePour: { rebuildAll: async () => false },
    });

    const res = await handlePcbBatchApply(eda, {
      ops: [
        { op: 'add_track', net: 'N1', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 },
      ],
      onSuccess: ['rebuild_pours'],
    });

    expect(res.ok).toBe(true);
    expect(res.applied).toBe(true);
    expect(res.rolledBackCount).toBe(0);
    expect(res.hookResults?.[0].ok).toBe(false);
    expect(res.hookResults?.[0].status).toBe('failed');
  });
});

describe('Phase 9.3 — Teardrop list_teardrops & delete_teardrops', () => {
  function makeTeardropEda() {
    const regions = new Map<string, Record<string, unknown>>([
      [
        'td_valid',
        {
          getState_PrimitiveId: () => 'td_valid',
          getState_Net: () => 'VIN',
          getState_Layer: () => 1,
          getState_RegionName: () => 'TearDrop',
          getState_RuleType: () => [2],
          getState_ComplexPolygon: () => [0, 0, 20, 0, 20, 20, 0, 20],
        },
      ],
      [
        'td_orphan_geo',
        {
          getState_PrimitiveId: () => 'td_orphan_geo',
          getState_Net: () => 'OLD_NET',
          getState_Layer: () => 1,
          getState_RegionName: () => 'TearDrop',
          getState_RuleType: () => [2],
          getState_ComplexPolygon: () => [500, 500, 520, 500, 520, 520, 500, 520],
        },
      ],
      [
        'td_orphan_drc',
        {
          getState_PrimitiveId: () => 'td_orphan_drc',
          getState_Net: () => 'VIN',
          getState_Layer: () => 1,
          getState_RegionName: () => 'CustomLocalized',
          getState_RuleType: () => [2],
          getState_ComplexPolygon: () => [10, 10, 30, 10, 30, 30, 10, 30],
        },
      ],
      [
        'reg_normal',
        {
          getState_PrimitiveId: () => 'reg_normal',
          getState_Net: () => 'GND',
          getState_Layer: () => 1,
          getState_RegionName: () => 'SolidRegion',
          getState_RuleType: () => [1],
          getState_ComplexPolygon: () => [0, 0, 100, 0, 100, 100, 0, 100],
        },
      ],
    ]);

    const recreated: unknown[] = [];

    const eda = makeBasePcbEda({
      pcb_PrimitiveLine: {
        getAll: async () => [
          {
            getState_PrimitiveId: () => 'ln_vin',
            getState_Net: () => 'VIN',
            getState_StartX: () => 0,
            getState_StartY: () => 10,
            getState_EndX: () => 100,
            getState_EndY: () => 10,
          },
        ],
      },
      pcb_Drc: {
        checkDetailed: async () => ({
          errors: [
            { errorType: 'Clearance', primitiveId: 'td_orphan_drc' },
          ],
        }),
      },
      pcb_PrimitiveRegion: {
        getAll: async () => [...regions.values()],
        delete: async (ids) => {
          const list = Array.isArray(ids) ? ids : [ids];
          for (const id of list) regions.delete(id);
          return true;
        },
        create: async (net, layer, poly, ruleType, regionName) => {
          const snap = { net, layer, poly, ruleType, regionName };
          recreated.push(snap);
          return { getState_PrimitiveId: () => `recreated_${recreated.length}` };
        },
      },
    });

    return { eda, regions, recreated };
  }

  it('lists teardrops with separate orphanByGeometry and orphanByDrc signals and deletes orphanOnly', async () => {
    const { eda, regions } = makeTeardropEda();

    const listRes = await handlePcbBatchApply(eda, {
      ops: [{ op: 'list_teardrops' }],
    });
    expect(listRes.ok).toBe(true);
    const listed = (listRes.results[0].data as { teardrops: Array<Record<string, unknown>> }).teardrops;
    expect(listed).toHaveLength(3);

    const valid = listed.find((t) => t.id === 'td_valid');
    const geo = listed.find((t) => t.id === 'td_orphan_geo');
    const drc = listed.find((t) => t.id === 'td_orphan_drc');
    expect(valid?.orphanByGeometry).toBe(false);
    expect(valid?.orphanByDrc).toBe(false);
    expect(geo?.orphanByGeometry).toBe(true);
    expect(geo?.orphanByDrc).toBe(false);
    expect(drc?.orphanByGeometry).toBe(false);
    expect(drc?.orphanByDrc).toBe(true);

    const delRes = await handlePcbBatchApply(eda, {
      ops: [{ op: 'delete_teardrops', orphanOnly: true }],
    });
    expect(delRes.ok).toBe(true);
    expect(regions.has('td_valid')).toBe(true);
    expect(regions.has('reg_normal')).toBe(true);
    expect(regions.has('td_orphan_geo')).toBe(false);
    expect(regions.has('td_orphan_drc')).toBe(false);
  });

  it('rolls back deleted teardrop regions if a subsequent op fails', async () => {
    const { eda, recreated } = makeTeardropEda();

    const res = await handlePcbBatchApply(eda, {
      ops: [
        { op: 'delete_teardrops', ids: ['td_orphan_geo'] },
        { op: 'move_component', ref: 'MISSING_REF', x: 10, y: 10 },
      ],
    });

    expect(res.ok).toBe(false);
    expect(res.rolledBackCount).toBe(1);
    expect(res.results[0].status).toBe('rolled_back');
    expect(recreated).toHaveLength(1);
  });
});
