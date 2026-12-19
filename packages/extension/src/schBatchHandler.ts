import type {
  IndexedSchBatchOp,
  SchBatchApplyResult,
  SchBatchDeferredOp,
  SchBatchHookResult,
  SchBatchOp,
  SchBatchOpResult,
  SchPostBatchHook,
  SchPrimitiveKind,
} from '@easyeda-ee-mcp/shared';
import type { EdaRuntime } from './edaTypes.js';
import {
  ensureActiveSchematicPage,
  extractPrimitiveId,
  normalizeComponent,
  safeReadState,
  summarizeCheckResult,
} from './edaHelpers.js';
import { handleReadSchematicSnapshot } from './schematicHandlers.js';

function isOrthogonalPolyline(points: number[]): boolean {
  if (points.length < 4 || points.length % 2 !== 0) return false;
  for (let i = 0; i + 3 < points.length; i += 2) {
    const x1 = points[i];
    const y1 = points[i + 1];
    const x2 = points[i + 2];
    const y2 = points[i + 3];
    const dx = Math.abs(x2 - x1);
    const dy = Math.abs(y2 - y1);
    if (dx > 1e-6 && dy > 1e-6) return false;
  }
  return true;
}

function getPrimitiveApi(eda: EdaRuntime, kind: SchPrimitiveKind) {
  switch (kind) {
    case 'wire':
      return eda.sch_PrimitiveWire;
    case 'component':
      return eda.sch_PrimitiveComponent;
    case 'netflag':
      return eda.sch_PrimitiveNetFlag ?? eda.sch_PrimitiveComponent;
    case 'netport':
      return eda.sch_PrimitiveNetPort ?? eda.sch_PrimitiveComponent;
    case 'rectangle':
      return eda.sch_PrimitiveRectangle;
    case 'line':
      return eda.sch_PrimitiveLine;
    case 'junction':
      return eda.sch_PrimitiveJunction;
    case 'noconnect':
      return eda.sch_PrimitiveNoConnect;
    case 'text':
      return eda.sch_PrimitiveText;
  }
}

async function runSchematicSaveHook(eda: EdaRuntime): Promise<SchBatchHookResult> {
  const t0 = Date.now();
  const candidates: Array<{ name: string; fn?: () => Promise<boolean> }> = [
    { name: 'dmt_Schematic.save', fn: eda.dmt_Schematic?.save },
    { name: 'dmt_EditorControl.saveDocument', fn: eda.dmt_EditorControl?.saveDocument },
    { name: 'dmt_Project.save', fn: eda.dmt_Project?.save },
  ];
  for (const cand of candidates) {
    if (typeof cand.fn === 'function') {
      try {
        const res = await cand.fn();
        if (res === false) {
          return {
            hook: 'save',
            ok: false,
            status: 'gui-required',
            detail: `${cand.name} returned false; press Ctrl+S in JLCEDA Pro editor window to persist`,
            durationMs: Date.now() - t0,
          };
        }
        return {
          hook: 'save',
          ok: true,
          status: 'ok',
          detail: `saved via ${cand.name}`,
          durationMs: Date.now() - t0,
        };
      } catch (err) {
        return {
          hook: 'save',
          ok: false,
          status: 'gui-required',
          detail: `${cand.name} threw: ${err instanceof Error ? err.message : String(err)}; press Ctrl+S in JLCEDA Pro editor`,
          durationMs: Date.now() - t0,
        };
      }
    }
  }
  return {
    hook: 'save',
    ok: false,
    status: 'gui-required',
    detail: 'No schematic save API on EasyEDA runtime; press Ctrl+S in JLCEDA Pro editor window',
    durationMs: Date.now() - t0,
  };
}

export async function handleSchBatchApply(
  eda: EdaRuntime,
  params?: Record<string, unknown>,
): Promise<SchBatchApplyResult> {
  const rawOps = Array.isArray(params?.ops) ? (params!.ops as IndexedSchBatchOp[]) : [];
  const stopOnError = params?.stopOnError !== false;
  const rollbackOnError = params?.rollbackOnError !== false;
  const requestedHooks: SchPostBatchHook[] = Array.isArray(params?.onSuccess)
    ? (params!.onSuccess as SchPostBatchHook[])
    : [];

  await ensureActiveSchematicPage(eda);

  const startedAt = Date.now();
  const results: SchBatchOpResult[] = [];
  const rollbackStack: Array<{ label: string; undo: () => Promise<void> }> = [];
  const deferredOps: SchBatchDeferredOp[] = [];
  const hooksToRun = new Set<SchPostBatchHook>(requestedHooks);

  let failedAtIndex: number | undefined;
  let failedOp: string | undefined;
  let compCache: Array<{ id: string; ref?: string; raw: unknown }> | null = null;

  const loadComponents = async () => {
    if (compCache) return compCache;
    const raw = eda.sch_PrimitiveComponent?.getAll
      ? await eda.sch_PrimitiveComponent.getAll()
      : [];
    compCache = raw
      .map((r) => {
        const norm = normalizeComponent(r);
        return { id: norm.primitiveId, ref: norm.designator, raw: r };
      })
      .filter((c) => c.id.length > 0);
    return compCache;
  };

  for (const item of rawOps) {
    const op = item.op as SchBatchOp;
    const opStart = Date.now();

    if (op.op === 'save') {
      deferredOps.push({ index: item.index, op: 'save' });
      hooksToRun.add('save');
      results.push({
        index: item.index,
        op: op.op,
        status: 'deferred_to_hook',
        detail: 'auto-lifted save op to post-batch hook (outside rollback scope)',
        durationMs: Date.now() - opStart,
      });
      continue;
    }

    try {
      switch (op.op) {
        case 'delete_primitives': {
          const api = getPrimitiveApi(eda, op.kind);
          const delFn = api?.delete;
          if (typeof delFn !== 'function') {
            throw new Error(`EasyEDA sch delete API unavailable for kind "${op.kind}"`);
          }

          // Capture pre-delete state for LIFO rollback where supported
          const capturedItems: unknown[] = [];
          if (typeof api?.getAll === 'function') {
            const allBefore = await api.getAll().catch(() => []);
            const idSet = new Set(op.ids);
            for (const entry of allBefore) {
              const eid = extractPrimitiveId(entry);
              if (eid && idSet.has(eid)) capturedItems.push(entry);
            }
          }

          const delRes = await delFn(op.ids);

          // Special runtime probe for sch_PrimitiveText.delete on EasyEDA 4.1.128
          if (op.kind === 'text' && typeof eda.sch_PrimitiveText?.getAll === 'function') {
            const afterTexts = await eda.sch_PrimitiveText.getAll().catch(() => []);
            const idSet = new Set(op.ids);
            const remaining = afterTexts
              .filter((t) => {
                const tid = extractPrimitiveId(t);
                return tid !== undefined && idSet.has(tid);
              })
              .map((t) => ({
                primitiveId: extractPrimitiveId(t),
                text: String(safeReadState(t, 'Content') ?? safeReadState(t, 'Text') ?? ''),
                x: Number(safeReadState(t, 'X') ?? 0),
                y: Number(safeReadState(t, 'Y') ?? 0),
              }));

            if (remaining.length > 0 || delRes === false) {
              const err = Object.assign(
                new Error(
                  `sch_PrimitiveText.delete did not remove ${remaining.length}/${op.ids.length} text primitive(s) on this runtime; manual GUI deletion required`,
                ),
                {
                  errorCode: 'TEXT_DELETE_UNSUPPORTED_RUNTIME',
                  remaining,
                },
              );
              throw err;
            }
          } else if (delRes === false) {
            throw new Error(`sch delete(${op.kind}) returned false for ids=${op.ids.join(',')}`);
          }

          // Register LIFO rollback reconstruction for supported primitive kinds
          if (capturedItems.length > 0) {
            rollbackStack.push({
              label: `restore ${op.kind} (${capturedItems.length})`,
              undo: async () => {
                for (const itemRaw of capturedItems) {
                  if (op.kind === 'wire' && eda.sch_PrimitiveWire?.create) {
                    const line = safeReadState(itemRaw, 'Line') ?? safeReadState(itemRaw, 'Points');
                    const net = safeReadState(itemRaw, 'Net');
                    if (Array.isArray(line)) {
                      await eda.sch_PrimitiveWire.create(
                        line.filter((n): n is number => typeof n === 'number'),
                        typeof net === 'string' ? net : undefined,
                      );
                    }
                  } else if (op.kind === 'netflag' && eda.sch_PrimitiveNetFlag?.create) {
                    const idStr = String(safeReadState(itemRaw, 'Identification') ?? 'Power');
                    const net = String(safeReadState(itemRaw, 'Net') ?? '');
                    const x = Number(safeReadState(itemRaw, 'X') ?? 0);
                    const y = Number(safeReadState(itemRaw, 'Y') ?? 0);
                    const rot = safeReadState(itemRaw, 'Rotation');
                    await eda.sch_PrimitiveNetFlag.create(
                      /gnd|ground/i.test(idStr) ? 'Ground' : 'Power',
                      net,
                      x,
                      y,
                      typeof rot === 'number' ? rot : 0,
                    );
                  } else if (op.kind === 'netport' && eda.sch_PrimitiveNetPort?.create) {
                    const pType = String(safeReadState(itemRaw, 'Type') ?? 'BI');
                    const net = String(safeReadState(itemRaw, 'Net') ?? '');
                    const x = Number(safeReadState(itemRaw, 'X') ?? 0);
                    const y = Number(safeReadState(itemRaw, 'Y') ?? 0);
                    const rot = safeReadState(itemRaw, 'Rotation');
                    await eda.sch_PrimitiveNetPort.create(
                      pType,
                      net,
                      x,
                      y,
                      typeof rot === 'number' ? rot : 0,
                    );
                  } else if (op.kind === 'rectangle' && eda.sch_PrimitiveRectangle?.create) {
                    const x = Number(safeReadState(itemRaw, 'TopLeftX') ?? safeReadState(itemRaw, 'X') ?? 0);
                    const y = Number(safeReadState(itemRaw, 'TopLeftY') ?? safeReadState(itemRaw, 'Y') ?? 0);
                    const w = Number(safeReadState(itemRaw, 'Width') ?? 100);
                    const h = Number(safeReadState(itemRaw, 'Height') ?? 100);
                    await eda.sch_PrimitiveRectangle.create(x, y, w, h);
                  } else if (op.kind === 'line' && eda.sch_PrimitiveLine?.create) {
                    const line = safeReadState(itemRaw, 'Line') ?? safeReadState(itemRaw, 'Points');
                    if (Array.isArray(line)) {
                      await eda.sch_PrimitiveLine.create(
                        line.filter((n): n is number => typeof n === 'number'),
                      );
                    }
                  } else if (op.kind === 'junction' && eda.sch_PrimitiveJunction?.create) {
                    await eda.sch_PrimitiveJunction.create(
                      Number(safeReadState(itemRaw, 'X') ?? 0),
                      Number(safeReadState(itemRaw, 'Y') ?? 0),
                    );
                  } else if (op.kind === 'noconnect' && eda.sch_PrimitiveNoConnect?.create) {
                    await eda.sch_PrimitiveNoConnect.create(
                      Number(safeReadState(itemRaw, 'X') ?? 0),
                      Number(safeReadState(itemRaw, 'Y') ?? 0),
                    );
                  } else if (op.kind === 'text' && eda.sch_PrimitiveText?.create) {
                    const content = String(safeReadState(itemRaw, 'Content') ?? safeReadState(itemRaw, 'Text') ?? '');
                    const x = Number(safeReadState(itemRaw, 'X') ?? 0);
                    const y = Number(safeReadState(itemRaw, 'Y') ?? 0);
                    const rot = safeReadState(itemRaw, 'Rotation');
                    await eda.sch_PrimitiveText.create(
                      x,
                      y,
                      content,
                      typeof rot === 'number' ? rot : 0,
                    );
                  }
                }
              },
            });
          }

          if (op.kind === 'component') compCache = null;

          results.push({
            index: item.index,
            op: op.op,
            status: 'ok',
            detail: `deleted ${op.ids.length} ${op.kind}(s)`,
            durationMs: Date.now() - opStart,
          });
          break;
        }

        case 'move_component': {
          const compApi = eda.sch_PrimitiveComponent;
          if (!compApi?.modify) {
            throw new Error('EasyEDA sch_PrimitiveComponent.modify API unavailable');
          }
          let targetId = op.id;
          let prevRaw: unknown;
          if (!targetId && op.ref) {
            const comps = await loadComponents();
            const found = comps.find((c) => c.ref === op.ref);
            if (!found) throw new Error(`Schematic component ref "${op.ref}" not found`);
            targetId = found.id;
            prevRaw = found.raw;
          } else if (targetId) {
            if (compApi.get) {
              prevRaw = await compApi.get(targetId).catch(() => undefined);
            }
            if (!prevRaw) {
              const comps = await loadComponents();
              prevRaw = comps.find((c) => c.id === targetId)?.raw;
            }
          }
          if (!targetId) {
            throw new Error('move_component requires either id or ref');
          }

          const prevProps: Record<string, unknown> = {};
          if (prevRaw) {
            const px = safeReadState(prevRaw, 'X');
            const py = safeReadState(prevRaw, 'Y');
            const prot = safeReadState(prevRaw, 'Rotation');
            const pmir = safeReadState(prevRaw, 'Mirror');
            const pdes = safeReadState(prevRaw, 'Designator');
            const pval = safeReadState(prevRaw, 'Name');
            if (typeof px === 'number') prevProps.x = px;
            if (typeof py === 'number') prevProps.y = py;
            if (typeof prot === 'number') prevProps.rotation = prot;
            if (typeof pmir === 'boolean') prevProps.mirror = pmir;
            if (typeof pdes === 'string') prevProps.designator = pdes;
            if (typeof pval === 'string') prevProps.name = pval;
          }

          const nextProps: Record<string, unknown> = { x: op.x, y: op.y };
          if (op.rotation !== undefined) nextProps.rotation = op.rotation;
          if (op.mirror !== undefined) nextProps.mirror = op.mirror;
          if (op.designator !== undefined) nextProps.designator = op.designator;
          if (op.value !== undefined) nextProps.name = op.value;

          const modRes = await compApi.modify(targetId, nextProps);
          if (modRes === false) {
            throw new Error(`sch_PrimitiveComponent.modify returned false for ${targetId}`);
          }

          if (Object.keys(prevProps).length > 0) {
            const savedId = targetId;
            rollbackStack.push({
              label: `revert move_component ${savedId}`,
              undo: async () => {
                await compApi.modify!(savedId, prevProps);
              },
            });
          }

          results.push({
            index: item.index,
            op: op.op,
            status: 'ok',
            primitiveId: targetId,
            detail: `moved ${op.ref ?? targetId} to (${op.x}, ${op.y})${op.rotation !== undefined ? ` rot=${op.rotation}` : ''}`,
            durationMs: Date.now() - opStart,
          });
          break;
        }

        case 'add_wire': {
          const wireApi = eda.sch_PrimitiveWire;
          if (!wireApi?.create) {
            throw new Error('EasyEDA sch_PrimitiveWire.create API unavailable');
          }
          const enforceOrtho = op.enforceOrthogonal !== false;
          if (enforceOrtho && !isOrthogonalPolyline(op.points)) {
            throw new Error(
              `Non-orthogonal wire rejected: points=${JSON.stringify(op.points)}`,
            );
          }
          const created = await wireApi.create(op.points, op.net);
          if (!created) {
            throw new Error(`sch_PrimitiveWire.create returned empty for net=${op.net ?? ''}`);
          }
          const createdId = extractPrimitiveId(created);
          if (createdId && wireApi.delete) {
            rollbackStack.push({
              label: `delete created wire ${createdId}`,
              undo: async () => {
                await wireApi.delete!(createdId);
              },
            });
          }
          results.push({
            index: item.index,
            op: op.op,
            status: 'ok',
            primitiveId: createdId,
            detail: `wire ${op.net ? `net=${op.net}` : 'unnamed'} (${op.points.length / 2} pts)`,
            durationMs: Date.now() - opStart,
          });
          break;
        }

        case 'add_netflag': {
          const flagApi = eda.sch_PrimitiveNetFlag;
          if (!flagApi?.create) {
            throw new Error('EasyEDA sch_PrimitiveNetFlag.create API unavailable');
          }
          const created = await flagApi.create(
            op.kind === 'gnd' ? 'Ground' : 'Power',
            op.net,
            op.x,
            op.y,
            op.rotation ?? 0,
          );
          if (!created) {
            throw new Error(`sch_PrimitiveNetFlag.create returned empty for ${op.net}`);
          }
          const createdId = extractPrimitiveId(created);
          const delFn = flagApi.delete ?? eda.sch_PrimitiveComponent?.delete;
          if (createdId && delFn) {
            rollbackStack.push({
              label: `delete created netflag ${createdId}`,
              undo: async () => {
                await delFn(createdId);
              },
            });
          }
          results.push({
            index: item.index,
            op: op.op,
            status: 'ok',
            primitiveId: createdId,
            detail: `netflag ${op.kind}:${op.net} at (${op.x}, ${op.y})`,
            durationMs: Date.now() - opStart,
          });
          break;
        }

        case 'add_netport': {
          const portApi = eda.sch_PrimitiveNetPort;
          if (!portApi?.create) {
            throw new Error('EasyEDA sch_PrimitiveNetPort.create API unavailable');
          }
          const rot = op.rotation ?? (op.direction === 'left' ? 180 : 0);
          const created = await portApi.create(op.portType ?? 'BI', op.net, op.x, op.y, rot);
          if (!created) {
            throw new Error(`sch_PrimitiveNetPort.create returned empty for ${op.net}`);
          }
          const createdId = extractPrimitiveId(created);
          const delFn = portApi.delete ?? eda.sch_PrimitiveComponent?.delete;
          if (createdId && delFn) {
            rollbackStack.push({
              label: `delete created netport ${createdId}`,
              undo: async () => {
                await delFn(createdId);
              },
            });
          }
          results.push({
            index: item.index,
            op: op.op,
            status: 'ok',
            primitiveId: createdId,
            detail: `netport ${op.net} at (${op.x}, ${op.y})`,
            durationMs: Date.now() - opStart,
          });
          break;
        }

        case 'add_rectangle': {
          const rectApi = eda.sch_PrimitiveRectangle;
          if (!rectApi?.create) {
            throw new Error('EasyEDA sch_PrimitiveRectangle.create API unavailable');
          }
          const created = await rectApi.create(
            op.x,
            op.y,
            op.width,
            op.height,
            0,
            op.strokeWidth,
            op.strokeStyle,
            op.color,
          );
          if (!created) {
            throw new Error(`sch_PrimitiveRectangle.create returned empty`);
          }
          const createdId = extractPrimitiveId(created);
          if (createdId && rectApi.delete) {
            rollbackStack.push({
              label: `delete created rectangle ${createdId}`,
              undo: async () => {
                await rectApi.delete!(createdId);
              },
            });
          }
          results.push({
            index: item.index,
            op: op.op,
            status: 'ok',
            primitiveId: createdId,
            detail: `rectangle (${op.x}, ${op.y}) ${op.width}x${op.height}`,
            durationMs: Date.now() - opStart,
          });
          break;
        }

        case 'add_text': {
          const textApi = eda.sch_PrimitiveText;
          if (!textApi?.create) {
            throw new Error('EasyEDA sch_PrimitiveText.create API unavailable');
          }
          const created = await textApi.create(op.x, op.y, op.text, op.rotation ?? 0);
          if (!created) {
            throw new Error(`sch_PrimitiveText.create returned empty`);
          }
          const createdId = extractPrimitiveId(created);
          if (createdId && textApi.delete) {
            rollbackStack.push({
              label: `delete created text ${createdId}`,
              undo: async () => {
                await textApi.delete!(createdId);
              },
            });
          }
          results.push({
            index: item.index,
            op: op.op,
            status: 'ok',
            primitiveId: createdId,
            detail: `text "${op.text}" at (${op.x}, ${op.y})`,
            durationMs: Date.now() - opStart,
          });
          break;
        }

        case 'add_junction': {
          const jApi = eda.sch_PrimitiveJunction;
          if (!jApi?.create) {
            throw new Error('EasyEDA sch_PrimitiveJunction.create API unavailable');
          }
          const created = await jApi.create(op.x, op.y);
          const createdId = extractPrimitiveId(created);
          if (createdId && jApi.delete) {
            rollbackStack.push({
              label: `delete created junction ${createdId}`,
              undo: async () => {
                await jApi.delete!(createdId);
              },
            });
          }
          results.push({
            index: item.index,
            op: op.op,
            status: 'ok',
            primitiveId: createdId,
            detail: `junction at (${op.x}, ${op.y})`,
            durationMs: Date.now() - opStart,
          });
          break;
        }

        case 'add_noconnect': {
          const ncApi = eda.sch_PrimitiveNoConnect;
          if (!ncApi?.create) {
            throw new Error('EasyEDA sch_PrimitiveNoConnect.create API unavailable');
          }
          const created = await ncApi.create(op.x, op.y);
          const createdId = extractPrimitiveId(created);
          if (createdId && ncApi.delete) {
            rollbackStack.push({
              label: `delete created noconnect ${createdId}`,
              undo: async () => {
                await ncApi.delete!(createdId);
              },
            });
          }
          results.push({
            index: item.index,
            op: op.op,
            status: 'ok',
            primitiveId: createdId,
            detail: `noconnect at (${op.x}, ${op.y})`,
            durationMs: Date.now() - opStart,
          });
          break;
        }

        case 'erc': {
          if (!eda.sch_Drc?.check) {
            throw new Error('EasyEDA sch_Drc.check API unavailable');
          }
          const rawErc = await eda.sch_Drc.check(op.strict ?? false, false);
          const summary = summarizeCheckResult(rawErc);
          if (op.failOnViolations && !summary.ok) {
            throw new Error(`ERC failed with ${summary.violationCount} violation(s)`);
          }
          results.push({
            index: item.index,
            op: op.op,
            status: 'ok',
            detail: `erc violationCount=${summary.violationCount}`,
            data: summary,
            durationMs: Date.now() - opStart,
          });
          break;
        }
      }
    } catch (err) {
      const errObj = err as Error & { errorCode?: string; remaining?: unknown };
      const message = err instanceof Error ? err.message : String(err);
      results.push({
        index: item.index,
        op: op.op,
        status: 'failed',
        error: message,
        ...(errObj.errorCode ? { errorCode: errObj.errorCode } : {}),
        ...(errObj.remaining ? { data: { remaining: errObj.remaining } } : {}),
        durationMs: Date.now() - opStart,
      });
      if (failedAtIndex === undefined) {
        failedAtIndex = item.index;
        failedOp = op.op;
      }
      if (stopOnError) break;
    }
  }

  let rolledBackCount = 0;
  const rollbackErrors: string[] = [];
  if (failedAtIndex !== undefined && rollbackOnError && rollbackStack.length > 0) {
    for (let i = rollbackStack.length - 1; i >= 0; i--) {
      const entry = rollbackStack[i];
      try {
        await entry.undo();
        rolledBackCount++;
      } catch (err) {
        rollbackErrors.push(
          `${entry.label}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    for (const r of results) {
      if (r.status === 'ok') r.status = 'rolled_back';
    }
  }

  const okCount = results.filter((r) => r.status === 'ok').length;
  const failedCount = results.filter((r) => r.status === 'failed').length;
  const batchOk = failedCount === 0;

  const hookResults: SchBatchHookResult[] = [];
  let sheetSaved: boolean | undefined;

  if (batchOk && hooksToRun.size > 0) {
    const orderedHooks: SchPostBatchHook[] = ['erc', 'audit', 'save'].filter((h) =>
      hooksToRun.has(h as SchPostBatchHook),
    ) as SchPostBatchHook[];

    for (const hook of orderedHooks) {
      const hStart = Date.now();
      if (hook === 'erc') {
        if (!eda.sch_Drc?.check) {
          hookResults.push({
            hook: 'erc',
            ok: false,
            status: 'failed',
            error: 'EasyEDA sch_Drc.check API unavailable',
            durationMs: Date.now() - hStart,
          });
        } else {
          try {
            const rawErc = await eda.sch_Drc.check(false, false);
            const summary = summarizeCheckResult(rawErc);
            hookResults.push({
              hook: 'erc',
              ok: summary.ok,
              status: summary.ok ? 'ok' : 'failed',
              detail: `erc violationCount=${summary.violationCount}`,
              data: summary,
              durationMs: Date.now() - hStart,
            });
          } catch (err) {
            hookResults.push({
              hook: 'erc',
              ok: false,
              status: 'failed',
              error: err instanceof Error ? err.message : String(err),
              durationMs: Date.now() - hStart,
            });
          }
        }
      } else if (hook === 'audit') {
        try {
          const snapshot = await handleReadSchematicSnapshot(eda);
          hookResults.push({
            hook: 'audit',
            ok: true,
            status: 'ok',
            detail: `snapshot captured (${snapshot.components.length} components, ${snapshot.wires.length} wires)`,
            data: { snapshot },
            durationMs: Date.now() - hStart,
          });
        } catch (err) {
          hookResults.push({
            hook: 'audit',
            ok: false,
            status: 'failed',
            error: err instanceof Error ? err.message : String(err),
            durationMs: Date.now() - hStart,
          });
        }
      } else if (hook === 'save') {
        const saveRes = await runSchematicSaveHook(eda);
        hookResults.push(saveRes);
        sheetSaved = saveRes.ok;
      }
    }
  }

  return {
    ok: batchOk,
    applied: batchOk || rolledBackCount === 0,
    totalOps: rawOps.length,
    executedCount: results.length,
    okCount,
    skippedCount: 0,
    failedCount,
    ...(failedAtIndex !== undefined ? { failedAtIndex, failedOp } : {}),
    rolledBackCount,
    rollbackErrors,
    totalDurationMs: Date.now() - startedAt,
    ...(deferredOps.length > 0 ? { deferredOps } : {}),
    ...(hookResults.length > 0 ? { hookResults } : {}),
    ...(sheetSaved !== undefined ? { sheetSaved } : {}),
    results,
  };
}
