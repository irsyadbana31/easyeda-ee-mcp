import { describe, expect, it } from 'vitest';
import type { PcbBatchApplyResult, SchBatchApplyResult } from '@easyeda-ee-mcp/shared';
import type { EdaRuntime } from '../src/edaTypes.js';
import { handleBridgeRequest } from '../src/handlers.js';

describe('Phase 13.1.2 — Batch partial status & pendingHooks', () => {
  it('marks pcb.batch_apply status=partial with pendingHooks when ops succeed but rebuild/save hooks are unavailable', async () => {
    const eda: EdaRuntime = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb-1' }) },
      pcb_PrimitiveLine: {
        create: async () => ({ getState_PrimitiveId: () => 'ln-1' }),
        delete: async () => true,
      },
    };

    const res = (await handleBridgeRequest(eda, 'pcb.batch_apply', {
      ops: [
        { op: 'add_track', net: 'GND', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 },
        { op: 'rebuild_pours' },
        { op: 'save' },
      ],
    })) as PcbBatchApplyResult;

    expect(res.ok).toBe(true);
    expect(res.status).toBe('partial');
    expect(res.pendingHooks).toEqual(['rebuild_pours:bridge-required', 'save:gui-required']);
    expect(res.boardSaved).toBe(false);
  });

  it('marks pcb.batch_apply status=rolled_back when a later op fails and triggers rollback', async () => {
    const eda: EdaRuntime = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb-1' }) },
      pcb_PrimitiveLine: {
        create: async (_n, _l, x1) => {
          if (x1 > 0) throw new Error('boom');
          return { getState_PrimitiveId: () => 'ln-1' };
        },
        delete: async () => true,
      },
    };

    const res = (await handleBridgeRequest(eda, 'pcb.batch_apply', {
      ops: [
        { op: 'add_track', net: 'GND', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 },
        { op: 'add_track', net: 'GND', layer: 1, x1: 100, y1: 0, x2: 200, y2: 0, width: 10 },
      ],
    })) as PcbBatchApplyResult;

    expect(res.ok).toBe(false);
    expect(res.status).toBe('rolled_back');
    expect(res.rolledBackCount).toBe(1);
  });

  it('marks schematic.batch_apply dryRun=dry_run, unavailable save=partial, and failed rollback=rolled_back', async () => {
    const eda: EdaRuntime = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 1, uuid: 'sch-1' }) },
      sch_PrimitiveWire: {
        getAll: async () => [],
        create: async (pts) => {
          if (pts[0] === 999) throw new Error('wire boom');
          return { getState_PrimitiveId: () => 'w-1' };
        },
        delete: async () => true,
      },
    };

    const dry = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      dryRun: true,
      ops: [{ index: 0, op: { op: 'add_wire', points: [0, 0, 100, 0], net: 'N1' } }],
    })) as SchBatchApplyResult;
    expect(dry.ok).toBe(true);
    expect(dry.okCount).toBe(1);
    expect(dry.status).toBe('dry_run');

    const partial = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      verifyReadbackDelta: false,
      onSuccess: ['save'],
      ops: [{ index: 0, op: { op: 'add_wire', points: [0, 0, 100, 0], net: 'N1' } }],
    })) as SchBatchApplyResult;
    expect(partial.ok).toBe(true);
    expect(partial.okCount).toBe(1);
    expect(partial.status).toBe('partial');
    expect(partial.pendingHooks).toEqual(['save:gui-required']);

    const rb = (await handleBridgeRequest(eda, 'schematic.batch_apply', {
      verifyReadbackDelta: false,
      ops: [
        { index: 0, op: { op: 'add_wire', points: [0, 0, 100, 0], net: 'N1' } },
        { index: 1, op: { op: 'add_wire', points: [999, 0, 1099, 0], net: 'N2' } },
      ],
    })) as SchBatchApplyResult;
    expect(rb.ok).toBe(false);
    expect(rb.rolledBackCount).toBe(1);
    expect(rb.status).toBe('rolled_back');
  });
});
