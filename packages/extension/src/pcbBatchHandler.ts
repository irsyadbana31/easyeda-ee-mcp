import type {
  IndexedPcbBatchOp,
  PcbBatchApplyResult,
  PcbBatchOp,
  PcbBatchOpResult,
} from '@easyeda-ee-mcp/shared';
import type { EdaRuntime } from './edaTypes.js';
import {
  ensureActivePcbDocument,
  extractPrimitiveId,
  safeReadState,
  summarizeCheckResult,
} from './edaHelpers.js';

export async function handlePcbBatchApply(
  eda: EdaRuntime,
  params?: Record<string, unknown>,
): Promise<PcbBatchApplyResult> {
  const tStart = Date.now();
  await ensureActivePcbDocument(eda);

  const rawOps = params?.ops as Array<IndexedPcbBatchOp | PcbBatchOp> | undefined;
  if (!Array.isArray(rawOps) || rawOps.length === 0) {
    throw new Error('Missing or empty ops array for pcb.batch_apply');
  }
  const ops: IndexedPcbBatchOp[] = rawOps.map((item, i) =>
    'op' in item && typeof (item as IndexedPcbBatchOp).index === 'number'
      ? (item as IndexedPcbBatchOp)
      : { index: i, op: item as PcbBatchOp },
  );

  const stopOnError = params?.stopOnError !== false;
  const rollbackOnError = params?.rollbackOnError !== false;

  const results: PcbBatchOpResult[] = [];
  const undoStack: Array<{ resultIdx: number; undo: () => Promise<void> }> = [];
  let refToId: Map<string, string> | null = null;

  const resolveCompId = async (id?: string, ref?: string): Promise<string> => {
    if (id) return id;
    if (!ref) throw new Error('move_component requires id or ref');
    if (!refToId) {
      refToId = new Map<string, string>();
      if (eda.pcb_PrimitiveComponent?.getAll) {
        const all = await eda.pcb_PrimitiveComponent.getAll();
        for (const c of all) {
          const pid = extractPrimitiveId(c);
          const des = safeReadState(c, 'Designator');
          if (pid && typeof des === 'string' && des.length > 0) {
            refToId.set(des.trim().toUpperCase(), pid);
          }
        }
      }
    }
    const found = refToId.get(ref.trim().toUpperCase());
    if (!found) throw new Error(`PCB component ref "${ref}" not found`);
    return found;
  };

  let failedAtIndex: number | undefined;
  let failedOp: string | undefined;

  for (const { index, op } of ops) {
    const opT0 = Date.now();
    try {
      switch (op.op) {
        case 'move_component': {
          const pcbComp = eda.pcb_PrimitiveComponent;
          if (!pcbComp?.modify) throw new Error('PCB_PrimitiveComponent.modify unavailable');
          const targetId = await resolveCompId(op.id, op.ref);
          let prevProps: Record<string, unknown> | null = null;
          if (pcbComp.get) {
            const cur = await pcbComp.get(targetId).catch(() => null);
            if (cur) {
              prevProps = {
                x: safeReadState(cur, 'X'),
                y: safeReadState(cur, 'Y'),
                rotation: safeReadState(cur, 'Rotation'),
                layer: safeReadState(cur, 'Layer'),
              };
            }
          }
          const nextProps: Record<string, unknown> = {
            ...(prevProps ?? {}),
            x: op.x,
            y: op.y,
            ...(op.rotation !== undefined ? { rotation: op.rotation } : {}),
            ...(op.layer !== undefined ? { layer: op.layer } : {}),
          };
          const res = await pcbComp.modify(targetId, nextProps);
          if (res === false) throw new Error(`modify(${targetId}) returned false`);
          const rIdx = results.length;
          results.push({
            index,
            op: op.op,
            status: 'ok',
            primitiveId: targetId,
            detail: `${op.ref ?? targetId} -> (${op.x}, ${op.y})`,
            durationMs: Date.now() - opT0,
          });
          if (prevProps) {
            undoStack.push({
              resultIdx: rIdx,
              undo: async () => {
                await pcbComp.modify!(targetId, prevProps!);
              },
            });
          }
          break;
        }

        case 'delete_primitives': {
          const apiMap = {
            component: eda.pcb_PrimitiveComponent,
            line: eda.pcb_PrimitiveLine,
            via: eda.pcb_PrimitiveVia,
            string: eda.pcb_PrimitiveString,
            pour: eda.pcb_PrimitivePour,
            region: eda.pcb_PrimitiveRegion,
          } as const;
          const api = apiMap[op.kind];
          if (!api?.delete) throw new Error(`PCB delete API unavailable for kind "${op.kind}"`);
          const res = await api.delete(op.ids);
          if (res === false) throw new Error(`delete(${op.kind}) returned false`);
          results.push({
            index,
            op: op.op,
            status: 'ok',
            detail: `deleted ${op.ids.length} ${op.kind}(s)`,
            durationMs: Date.now() - opT0,
          });
          break;
        }

        case 'add_track': {
          const pcbLine = eda.pcb_PrimitiveLine;
          if (!pcbLine?.create) throw new Error('PCB_PrimitiveLine.create unavailable');
          const created = await pcbLine.create(
            op.net,
            op.layer,
            op.x1,
            op.y1,
            op.x2,
            op.y2,
            op.width,
          );
          if (!created) throw new Error('PCB_PrimitiveLine.create returned null/false');
          const pid = extractPrimitiveId(created);
          const rIdx = results.length;
          results.push({
            index,
            op: op.op,
            status: 'ok',
            primitiveId: pid,
            durationMs: Date.now() - opT0,
          });
          if (pid && pcbLine.delete) {
            undoStack.push({
              resultIdx: rIdx,
              undo: async () => {
                await pcbLine.delete!([pid]);
              },
            });
          }
          break;
        }

        case 'add_via': {
          const pcbVia = eda.pcb_PrimitiveVia;
          if (!pcbVia?.create) throw new Error('PCB_PrimitiveVia.create unavailable');
          const created = await pcbVia.create(
            op.net,
            op.x,
            op.y,
            op.holeDiameter,
            op.diameter,
          );
          if (!created) throw new Error('PCB_PrimitiveVia.create returned null/false');
          const pid = extractPrimitiveId(created);
          const rIdx = results.length;
          results.push({
            index,
            op: op.op,
            status: 'ok',
            primitiveId: pid,
            durationMs: Date.now() - opT0,
          });
          if (pid && pcbVia.delete) {
            undoStack.push({
              resultIdx: rIdx,
              undo: async () => {
                await pcbVia.delete!([pid]);
              },
            });
          }
          break;
        }

        case 'add_text': {
          const pcbStr = eda.pcb_PrimitiveString;
          if (!pcbStr?.create) throw new Error('PCB_PrimitiveString.create unavailable');
          const created = await pcbStr.create(
            op.layer,
            op.x,
            op.y,
            op.text,
            undefined,
            op.fontSize,
            op.lineWidth,
            undefined,
            op.rotation ?? 0,
            op.mirror ?? false,
          );
          if (!created) throw new Error('PCB_PrimitiveString.create returned null/false');
          const pid = extractPrimitiveId(created);
          const rIdx = results.length;
          results.push({
            index,
            op: op.op,
            status: 'ok',
            primitiveId: pid,
            durationMs: Date.now() - opT0,
          });
          if (pid && pcbStr.delete) {
            undoStack.push({
              resultIdx: rIdx,
              undo: async () => {
                await pcbStr.delete!([pid]);
              },
            });
          }
          break;
        }

        case 'modify_text': {
          const pcbStr = eda.pcb_PrimitiveString;
          if (!pcbStr?.modify) throw new Error('PCB_PrimitiveString.modify unavailable');
          let prevProps: Record<string, unknown> | null = null;
          if (pcbStr.get) {
            const cur = await pcbStr.get(op.id).catch(() => null);
            if (cur) {
              prevProps = {
                text: safeReadState(cur, 'Text') ?? safeReadState(cur, 'Content'),
                x: safeReadState(cur, 'X'),
                y: safeReadState(cur, 'Y'),
                rotation: safeReadState(cur, 'Rotation'),
                mirror: safeReadState(cur, 'Mirror'),
                layer: safeReadState(cur, 'Layer'),
              };
            }
          }
          const nextProps: Record<string, unknown> = {
            ...(prevProps ?? {}),
            ...(op.text !== undefined ? { text: op.text } : {}),
            ...(op.x !== undefined ? { x: op.x } : {}),
            ...(op.y !== undefined ? { y: op.y } : {}),
            ...(op.rotation !== undefined ? { rotation: op.rotation } : {}),
            ...(op.mirror !== undefined ? { mirror: op.mirror } : {}),
            ...(op.layer !== undefined ? { layer: op.layer } : {}),
          };
          const res = await pcbStr.modify(op.id, nextProps);
          if (res === false) throw new Error(`PCB_PrimitiveString.modify(${op.id}) returned false`);
          const rIdx = results.length;
          results.push({
            index,
            op: op.op,
            status: 'ok',
            primitiveId: op.id,
            durationMs: Date.now() - opT0,
          });
          if (prevProps) {
            undoStack.push({
              resultIdx: rIdx,
              undo: async () => {
                await pcbStr.modify!(op.id, prevProps!);
              },
            });
          }
          break;
        }

        case 'rebuild_pours': {
          if (!eda.pcb_PrimitivePour?.rebuildAll) {
            throw new Error('PCB_PrimitivePour.rebuildAll unavailable');
          }
          const res = await eda.pcb_PrimitivePour.rebuildAll();
          if (res === false) throw new Error('PCB_PrimitivePour.rebuildAll returned false');
          results.push({
            index,
            op: op.op,
            status: 'ok',
            detail: 'pours rebuilt',
            durationMs: Date.now() - opT0,
          });
          break;
        }

        case 'drc': {
          if (!eda.pcb_Drc?.check) throw new Error('PCB_Drc.check unavailable');
          const rawDrc = await eda.pcb_Drc.check(op.strict ?? false, false);
          const summary = summarizeCheckResult(rawDrc);
          if (op.failOnViolations && !summary.ok) {
            throw new Error(`PCB DRC failed with ${summary.violationCount} violation(s)`);
          }
          results.push({
            index,
            op: op.op,
            status: 'ok',
            detail: `drc ok=${summary.ok}, violations=${summary.violationCount}`,
            durationMs: Date.now() - opT0,
          });
          break;
        }

        case 'save': {
          if (!eda.dmt_Pcb?.save) throw new Error('DMT_Pcb.save unavailable');
          const saved = await eda.dmt_Pcb.save();
          if (!saved) throw new Error('DMT_Pcb.save returned false');
          results.push({
            index,
            op: op.op,
            status: 'ok',
            detail: 'saved',
            durationMs: Date.now() - opT0,
          });
          break;
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      results.push({
        index,
        op: op.op,
        status: 'failed',
        error: message,
        durationMs: Date.now() - opT0,
      });
      if (failedAtIndex === undefined) {
        failedAtIndex = index;
        failedOp = op.op;
      }
      if (stopOnError) break;
    }
  }

  let rolledBackCount = 0;
  const rollbackErrors: string[] = [];
  if (failedAtIndex !== undefined && rollbackOnError) {
    for (let i = undoStack.length - 1; i >= 0; i--) {
      const entry = undoStack[i];
      try {
        await entry.undo();
        results[entry.resultIdx].status = 'rolled_back';
        rolledBackCount++;
      } catch (rbErr) {
        rollbackErrors.push(
          `op#${results[entry.resultIdx].index}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`,
        );
      }
    }
  }

  const okCount = results.filter((r) => r.status === 'ok').length;
  const failedCount = results.filter((r) => r.status === 'failed').length;
  return {
    ok: failedCount === 0,
    applied: failedCount === 0 || (!rollbackOnError && okCount > 0),
    totalOps: ops.length,
    executedCount: results.length,
    okCount,
    skippedCount: 0,
    failedCount,
    ...(failedAtIndex !== undefined ? { failedAtIndex, failedOp } : {}),
    rolledBackCount,
    rollbackErrors,
    totalDurationMs: Date.now() - tStart,
    results,
  };
}
