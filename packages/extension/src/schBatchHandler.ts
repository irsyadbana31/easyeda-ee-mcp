import {
  extractLiveWireSegments,
  type IndexedSchBatchOp,
  type LiveSchematicSnapshot,
  type SchBatchApplyResult,
  type SchBatchDeferredOp,
  type SchBatchHookResult,
  type SchBatchOp,
  type SchBatchOpResult,
  type SchPostBatchHook,
  type SchPrimitiveKind,
  type SchReadbackDeltaCheck,
  type LiveWireSegment,
} from '@easyeda-ee-mcp/shared';
import type { EdaRuntime } from './edaTypes.js';
import {
  computeConnectivityFingerprint,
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

function isCompOfKind(raw: unknown, kind: 'netflag' | 'netport'): boolean {
  const norm = normalizeComponent(raw);
  const ct = (norm.componentType ?? '').toLowerCase();
  if (kind === 'netflag') {
    return ct === 'netflag' || ct === 'net_flag' || ct === 'power' || ct === 'gnd';
  }
  return ct === 'netport' || ct === 'net_port';
}

/**
 * Read all primitives for a given kind, falling back to sch_PrimitiveComponent.getAll()
 * for netflag/netport on EasyEDA Pro 4.1.128 where SCH_PrimitiveNetFlag/NetPort lack getAll().
 */
async function readAllForKind(
  eda: EdaRuntime,
  kind: SchPrimitiveKind,
): Promise<unknown[] | null> {
  const api = getPrimitiveApi(eda, kind);
  if (typeof api?.getAll === 'function') {
    try {
      const list = await api.getAll();
      if (Array.isArray(list)) {
        if ((kind === 'netflag' || kind === 'netport') && list.length === 0 && typeof eda.sch_PrimitiveComponent?.getAll === 'function') {
          const allComps = await eda.sch_PrimitiveComponent.getAll().catch(() => []);
          const derived = allComps.filter((c) => isCompOfKind(c, kind));
          if (derived.length > 0) return derived;
        }
        return list;
      }
    } catch {
      // fall through
    }
  }
  if ((kind === 'netflag' || kind === 'netport') && typeof eda.sch_PrimitiveComponent?.getAll === 'function') {
    try {
      const allComps = await eda.sch_PrimitiveComponent.getAll();
      return Array.isArray(allComps) ? allComps.filter((c) => isCompOfKind(c, kind)) : [];
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Invoke native EasyEDA delete preserving `this = api` receiver binding (critical on 4.1.128
 * where detached `delFn(ids)` breaks `SCH_PrimitiveRectangle.delete`) with multi-form fallback:
 * 1) api.delete(ids[])
 * 2) per-item api.delete(id)
 * 3) per-item api.delete(rawObject)
 * 4) api.delete(rawObjects[])
 * 5) per-item rawObject.delete()
 */
async function invokePrimitiveDelete(
  api: { delete?(ids: string | string[]): Promise<unknown> },
  ids: string[],
  capturedById: Map<string, unknown>,
): Promise<{ ok: boolean; lastError?: string }> {
  if (typeof api.delete !== 'function') {
    return { ok: false, lastError: 'delete method unavailable' };
  }
  let lastError: string | undefined;
  try {
    const batchRes = await api.delete(ids);
    if (batchRes !== false) return { ok: true };
    lastError = 'delete(ids[]) returned false';
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
  }

  // Fallback 2 & 3: per-item single string id, then raw primitive object, then rawObj.delete()
  let allSingleOk = true;
  for (const id of ids) {
    let itemOk = false;
    try {
      const singleRes = await api.delete(id);
      if (singleRes !== false) itemOk = true;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    const rawObj = capturedById.get(id);
    if (!itemOk && rawObj !== undefined) {
      try {
        const rawRes = await api.delete(rawObj as unknown as string);
        if (rawRes !== false) itemOk = true;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    if (!itemOk && rawObj && typeof (rawObj as { delete?: () => Promise<unknown> }).delete === 'function') {
      try {
        const instRes = await (rawObj as { delete: () => Promise<unknown> }).delete();
        if (instRes !== false) itemOk = true;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    if (!itemOk) {
      allSingleOk = false;
      break;
    }
  }
  if (allSingleOk) return { ok: true };

  // Fallback 4: array of raw primitive objects
  const rawList = ids
    .map((id) => capturedById.get(id))
    .filter((obj): obj is NonNullable<typeof obj> => obj !== undefined);
  if (rawList.length === ids.length && rawList.length > 0) {
    try {
      const arrRawRes = await api.delete(rawList as unknown as string[]);
      if (arrRawRes !== false) return { ok: true };
      lastError = 'delete(rawObjects[]) returned false';
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return { ok: false, lastError };
}

async function readKindCounts(eda: EdaRuntime): Promise<Record<string, number>> {
  const kinds: SchPrimitiveKind[] = [
    'wire',
    'netflag',
    'netport',
    'rectangle',
    'text',
    'junction',
    'noconnect',
  ];
  const out: Record<string, number> = {};
  for (const kind of kinds) {
    const list = await readAllForKind(eda, kind);
    out[kind] = list ? list.length : -1;
  }
  return out;
}

function wireKey(w: { points: number[]; net?: string }): string {
  return `${w.net ?? ''}|${w.points.map((n) => Math.round(n)).join(',')}`;
}

function flagKey(f: { kind: string; net: string; x: number; y: number; rotation?: number }): string {
  return `${f.kind}|${f.net}|${Math.round(f.x)},${Math.round(f.y)}|${f.rotation ?? 0}`;
}

function portKey(p: { net: string; x: number; y: number; rotation?: number }): string {
  return `${p.net}|${Math.round(p.x)},${Math.round(p.y)}|${p.rotation ?? 0}`;
}

function rectKey(r: { x: number; y: number; width: number; height: number }): string {
  return `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}`;
}

function buildRevertOps(
  baseline: LiveSchematicSnapshot,
  live: LiveSchematicSnapshot,
): IndexedSchBatchOp[] {
  const ops: SchBatchOp[] = [];

  // 1. Delete extra wires in live not present in baseline
  const baseWireCounts = new Map<string, number>();
  for (const w of baseline.wires) {
    const k = wireKey(w);
    baseWireCounts.set(k, (baseWireCounts.get(k) ?? 0) + 1);
  }
  const extraWireIds: string[] = [];
  const remainingWireCounts = new Map(baseWireCounts);
  for (const w of live.wires) {
    const k = wireKey(w);
    const left = remainingWireCounts.get(k) ?? 0;
    if (left > 0) {
      remainingWireCounts.set(k, left - 1);
    } else if (w.primitiveId) {
      extraWireIds.push(w.primitiveId);
    }
  }
  if (extraWireIds.length > 0) {
    ops.push({ op: 'delete_primitives', kind: 'wire', ids: extraWireIds });
  }

  // 2. Delete extra netFlags in live
  const baseFlagCounts = new Map<string, number>();
  for (const f of baseline.netFlags) {
    const k = flagKey(f);
    baseFlagCounts.set(k, (baseFlagCounts.get(k) ?? 0) + 1);
  }
  const extraFlagIds: string[] = [];
  const remFlagCounts = new Map(baseFlagCounts);
  for (const f of live.netFlags) {
    const k = flagKey(f);
    const left = remFlagCounts.get(k) ?? 0;
    if (left > 0) {
      remFlagCounts.set(k, left - 1);
    } else if (f.primitiveId) {
      extraFlagIds.push(f.primitiveId);
    }
  }
  if (extraFlagIds.length > 0) {
    ops.push({ op: 'delete_primitives', kind: 'netflag', ids: extraFlagIds });
  }

  // 3. Delete extra netPorts in live
  const basePortCounts = new Map<string, number>();
  for (const p of baseline.netPorts) {
    const k = portKey(p);
    basePortCounts.set(k, (basePortCounts.get(k) ?? 0) + 1);
  }
  const extraPortIds: string[] = [];
  const remPortCounts = new Map(basePortCounts);
  for (const p of live.netPorts) {
    const k = portKey(p);
    const left = remPortCounts.get(k) ?? 0;
    if (left > 0) {
      remPortCounts.set(k, left - 1);
    } else if (p.primitiveId) {
      extraPortIds.push(p.primitiveId);
    }
  }
  if (extraPortIds.length > 0) {
    ops.push({ op: 'delete_primitives', kind: 'netport', ids: extraPortIds });
  }

  // 4. Delete extra rectangles in live
  const baseRectCounts = new Map<string, number>();
  for (const r of baseline.rectangles ?? []) {
    const k = rectKey(r);
    baseRectCounts.set(k, (baseRectCounts.get(k) ?? 0) + 1);
  }
  const extraRectIds: string[] = [];
  const remRectCounts = new Map(baseRectCounts);
  for (const r of live.rectangles ?? []) {
    const k = rectKey(r);
    const left = remRectCounts.get(k) ?? 0;
    if (left > 0) {
      remRectCounts.set(k, left - 1);
    } else if (r.primitiveId) {
      extraRectIds.push(r.primitiveId);
    }
  }
  if (extraRectIds.length > 0) {
    ops.push({ op: 'delete_primitives', kind: 'rectangle', ids: extraRectIds });
  }

  // 5. Move components whose x/y/rotation/mirror drifted
  const liveCompByRef = new Map(live.components.map((c) => [c.ref, c]));
  for (const bc of baseline.components) {
    const lc = liveCompByRef.get(bc.ref);
    if (!lc) continue;
    const posChanged = Math.abs(lc.x - bc.x) > 1e-3 || Math.abs(lc.y - bc.y) > 1e-3;
    const rotChanged = (lc.rotation ?? 0) !== (bc.rotation ?? 0);
    const mirChanged = Boolean(lc.mirror) !== Boolean(bc.mirror);
    if (posChanged || rotChanged || mirChanged) {
      ops.push({
        op: 'move_component',
        id: lc.primitiveId ?? bc.primitiveId,
        ref: bc.ref,
        x: bc.x,
        y: bc.y,
        ...(bc.rotation !== undefined ? { rotation: bc.rotation } : {}),
        ...(bc.mirror !== undefined ? { mirror: bc.mirror } : {}),
      });
    }
  }

  // 6. Re-create missing wires from baseline
  for (const w of baseline.wires) {
    const k = wireKey(w);
    const missing = remainingWireCounts.get(k) ?? 0;
    if (missing > 0) {
      remainingWireCounts.set(k, missing - 1);
      ops.push({ op: 'add_wire', points: w.points, net: w.net, enforceOrthogonal: false });
    }
  }

  // 7. Re-create missing netFlags
  for (const f of baseline.netFlags) {
    const k = flagKey(f);
    const missing = remFlagCounts.get(k) ?? 0;
    if (missing > 0) {
      remFlagCounts.set(k, missing - 1);
      ops.push({
        op: 'add_netflag',
        kind: f.kind,
        net: f.net,
        x: f.x,
        y: f.y,
        rotation: f.rotation,
      });
    }
  }

  // 8. Re-create missing netPorts
  for (const p of baseline.netPorts) {
    const k = portKey(p);
    const missing = remPortCounts.get(k) ?? 0;
    if (missing > 0) {
      remPortCounts.set(k, missing - 1);
      ops.push({
        op: 'add_netport',
        net: p.net,
        x: p.x,
        y: p.y,
        direction: p.direction,
        rotation: p.rotation,
      });
    }
  }

  // 9. Re-create missing rectangles
  for (const r of baseline.rectangles ?? []) {
    const k = rectKey(r);
    const missing = remRectCounts.get(k) ?? 0;
    if (missing > 0) {
      remRectCounts.set(k, missing - 1);
      ops.push({
        op: 'add_rectangle',
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
        strokeWidth: r.strokeWidth,
      });
    }
  }

  return ops.map((op, index) => ({ index, op }));
}

async function runSchematicSaveHook(eda: EdaRuntime): Promise<SchBatchHookResult> {
  const t0 = Date.now();
  const candidates: Array<{ name: string; fn?: () => Promise<boolean> }> = [
    { name: 'sch_Document.save', fn: eda.sch_Document?.save?.bind(eda.sch_Document) },
    { name: 'dmt_Schematic.save', fn: eda.dmt_Schematic?.save?.bind(eda.dmt_Schematic) },
    {
      name: 'dmt_EditorControl.saveDocument',
      fn: eda.dmt_EditorControl?.saveDocument?.bind(eda.dmt_EditorControl),
    },
    { name: 'dmt_Project.save', fn: eda.dmt_Project?.save?.bind(eda.dmt_Project) },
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
  const dryRun = params?.dryRun === true;
  const verifyReadbackDelta = params?.verifyReadbackDelta !== false;
  const rawSettleMs = params?.settleMs;
  const settleMs =
    typeof rawSettleMs === 'number' && Number.isFinite(rawSettleMs) && rawSettleMs >= 0
      ? Math.min(10_000, rawSettleMs)
      : 2000;
  const neutralizeTextOnFailure = params?.neutralizeTextOnFailure === true;
  const stopOnError = params?.stopOnError !== false;
  const rollbackOnError = params?.rollbackOnError !== false;
  const requestedHooks: SchPostBatchHook[] = Array.isArray(params?.onSuccess)
    ? (params!.onSuccess as SchPostBatchHook[])
    : [];
  const revertBaseline = params?.revertToSnapshot as LiveSchematicSnapshot | undefined;

  await ensureActiveSchematicPage(eda);

  const startedAt = Date.now();
  let rawOps: IndexedSchBatchOp[] = Array.isArray(params?.ops)
    ? (params!.ops as IndexedSchBatchOp[])
    : [];

  let baselineFingerprint: string | undefined;
  if (revertBaseline) {
    const liveBeforeRevert = await handleReadSchematicSnapshot(eda);
    baselineFingerprint =
      revertBaseline.connectivityFingerprint ?? computeConnectivityFingerprint(revertBaseline);
    rawOps = buildRevertOps(revertBaseline, liveBeforeRevert);
  }

  // Dry-run mode: validate every op against current live snapshot with zero writes
  if (dryRun) {
    const snap = await handleReadSchematicSnapshot(eda);
    const idByKind: Record<string, Set<string>> = {
      component: new Set(snap.components.map((c) => c.primitiveId).filter(Boolean) as string[]),
      wire: new Set(snap.wires.map((w) => w.primitiveId).filter(Boolean) as string[]),
      netflag: new Set(snap.netFlags.map((f) => f.primitiveId).filter(Boolean) as string[]),
      netport: new Set(snap.netPorts.map((p) => p.primitiveId).filter(Boolean) as string[]),
      rectangle: new Set((snap.rectangles ?? []).map((r) => r.primitiveId).filter(Boolean) as string[]),
      text: new Set(snap.texts.map((t) => t.primitiveId).filter(Boolean) as string[]),
      junction: new Set((snap.junctions ?? []).map((j) => j.primitiveId).filter(Boolean) as string[]),
      noconnect: new Set((snap.noConnects ?? []).map((n) => n.primitiveId).filter(Boolean) as string[]),
    };
    const compRefs = new Set(snap.components.map((c) => c.ref));
    const dryResults: SchBatchOpResult[] = [];
    let failedAtIndex: number | undefined;
    let failedOp: string | undefined;

    for (const item of rawOps) {
      const op = item.op;
      const t0 = Date.now();
      let err: string | undefined;

      if (op.op === 'delete_primitives') {
        const known = idByKind[op.kind];
        if (known) {
          const missing = op.ids.filter((id) => !known.has(id));
          if (missing.length > 0) {
            err = `Dry-run: ${op.kind} id(s) not found: ${missing.join(', ')}`;
          }
        }
      } else if (op.op === 'move_component') {
        if (op.id && !idByKind.component.has(op.id)) {
          err = `Dry-run: component id "${op.id}" not found`;
        } else if (!op.id && op.ref && !compRefs.has(op.ref)) {
          err = `Dry-run: component ref "${op.ref}" not found`;
        } else if (!op.id && !op.ref) {
          err = 'Dry-run: move_component requires id or ref';
        }
      } else if (op.op === 'modify_text') {
        if (!idByKind.text.has(op.id)) {
          err = `Dry-run: text id "${op.id}" not found`;
        }
      } else if (op.op === 'add_wire') {
        if (op.enforceOrthogonal !== false && !isOrthogonalPolyline(op.points)) {
          err = `Dry-run: non-orthogonal wire rejected: ${JSON.stringify(op.points)}`;
        }
      }

      if (err) {
        dryResults.push({
          index: item.index,
          op: op.op,
          status: 'failed',
          error: err,
          durationMs: Date.now() - t0,
        });
        if (failedAtIndex === undefined) {
          failedAtIndex = item.index;
          failedOp = op.op;
        }
        if (stopOnError) break;
      } else {
        dryResults.push({
          index: item.index,
          op: op.op,
          status: 'dry_run_ok',
          detail: 'validated (no write performed)',
          durationMs: Date.now() - t0,
        });
      }
    }

    const failedCount = dryResults.filter((r) => r.status === 'failed').length;
    return {
      ok: failedCount === 0,
      status: 'dry_run',
      applied: false,
      dryRun: true,
      totalOps: rawOps.length,
      executedCount: dryResults.length,
      okCount: dryResults.filter((r) => r.status === 'dry_run_ok').length,
      skippedCount: 0,
      failedCount,
      ...(failedAtIndex !== undefined ? { failedAtIndex, failedOp } : {}),
      rolledBackCount: 0,
      rollbackErrors: [],
      totalDurationMs: Date.now() - startedAt,
      results: dryResults,
    };
  }

  const wireGeometrySig = (rawList: unknown[] | null): string => {
    if (!rawList) return 'null';
    return rawList
      .map((rw) => {
        const line = safeReadState(rw, 'Line') ?? safeReadState(rw, 'Points') ?? [];
        const segs = extractLiveWireSegments(line).segments;
        return `${extractPrimitiveId(rw) ?? ''}:${segs.map((s) => s.map(Math.round).join(',')).join(';')}`;
      })
      .sort()
      .join('|');
  };

  const beforeWireList = verifyReadbackDelta ? await readAllForKind(eda, 'wire') : null;
  const beforeWireGeoSig = verifyReadbackDelta ? wireGeometrySig(beforeWireList) : '';
  const beforeCounts = verifyReadbackDelta ? await readKindCounts(eda) : null;
  if (beforeCounts && beforeWireList) {
    beforeCounts.wire = beforeWireList.length;
  }
  const expectedDelta: Record<string, number> = {
    wire: 0,
    netflag: 0,
    netport: 0,
    rectangle: 0,
    text: 0,
    junction: 0,
    noconnect: 0,
  };

  const results: SchBatchOpResult[] = [];
  const rollbackStack: Array<{
    opIndex: number;
    label: string;
    targetIds?: string[];
    undo: () => Promise<void>;
  }> = [];
  const mutatingOpLabels = new Map<number, string>();
  const createdIdsByKind: Record<string, string[]> = {};
  const deletedIdsByKind: Record<string, string[]> = {};
  const addedLiveWireSegments: LiveWireSegment[] = [];
  let hadMoveComponent = false;

  const trackCreated = (kind: string, id?: string) => {
    if (!id) return;
    if (!createdIdsByKind[kind]) createdIdsByKind[kind] = [];
    createdIdsByKind[kind].push(id);
  };
  const trackDeleted = (kind: string, ids: string[]) => {
    if (ids.length === 0) return;
    if (!deletedIdsByKind[kind]) deletedIdsByKind[kind] = [];
    deletedIdsByKind[kind].push(...ids);
  };

  const rollbackIdMap: Record<string, string> = {};
  const rollbackIncomplete: string[] = [];
  const textNeutralized: string[] = [];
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
          if (typeof api?.delete !== 'function') {
            throw new Error(`EasyEDA sch delete API unavailable for kind "${op.kind}"`);
          }

          const capturedItems: Array<{ oldId: string; raw: unknown }> = [];
          const capturedById = new Map<string, unknown>();
          const allBefore = await readAllForKind(eda, op.kind);
          if (allBefore) {
            const idSet = new Set(op.ids);
            for (const entry of allBefore) {
              const eid = extractPrimitiveId(entry);
              if (eid && idSet.has(eid)) {
                capturedItems.push({ oldId: eid, raw: entry });
                capturedById.set(eid, entry);
              }
            }
            const missingIds = op.ids.filter((id) => !capturedById.has(id));
            if (missingIds.length === op.ids.length) {
              throw Object.assign(
                new Error(
                  `Schematic ${op.kind} primitive(s) not found on current sheet: ${missingIds.join(', ')}`,
                ),
                { errorCode: 'PRIMITIVE_NOT_FOUND' },
              );
            }
          }

          const delOutcome = await invokePrimitiveDelete(api, op.ids, capturedById);
          let actuallyDeletedCount = capturedItems.length > 0 ? capturedItems.length : op.ids.length;
          let neutralizedThisOp = false;

          if (op.kind === 'text' && typeof eda.sch_PrimitiveText?.getAll === 'function') {
            const afterTexts = await eda.sch_PrimitiveText.getAll().catch(() => []);
            const idSet = new Set(op.ids);
            const remaining = afterTexts
              .filter((t) => {
                const tid = extractPrimitiveId(t);
                return tid !== undefined && idSet.has(tid);
              })
              .map((t) => ({
                primitiveId: extractPrimitiveId(t)!,
                text: String(safeReadState(t, 'Content') ?? safeReadState(t, 'Text') ?? ''),
                x: Number(safeReadState(t, 'X') ?? 0),
                y: Number(safeReadState(t, 'Y') ?? 0),
              }));

            if (remaining.length > 0 || !delOutcome.ok) {
              if (neutralizeTextOnFailure && typeof eda.sch_PrimitiveText?.modify === 'function') {
                const stillStuck: typeof remaining = [];
                for (const rem of remaining) {
                  const modRes = await eda.sch_PrimitiveText
                    .modify(rem.primitiveId, {
                      content: '',
                      text: '',
                      x: -5000,
                      y: -5000,
                    })
                    .catch(() => false);
                  if (modRes === false) {
                    stillStuck.push(rem);
                  } else {
                    textNeutralized.push(rem.primitiveId);
                  }
                }
                if (stillStuck.length === 0) {
                  neutralizedThisOp = true;
                  actuallyDeletedCount = op.ids.length - remaining.length;
                } else {
                  const err = Object.assign(
                    new Error(
                      `sch_PrimitiveText.delete & neutralize failed for ${stillStuck.length} text primitive(s); manual GUI deletion required`,
                    ),
                    { errorCode: 'TEXT_DELETE_UNSUPPORTED_RUNTIME', remaining: stillStuck },
                  );
                  throw err;
                }
              } else {
                const err = Object.assign(
                  new Error(
                    `sch_PrimitiveText.delete did not remove ${remaining.length}/${op.ids.length} text primitive(s) on this runtime; manual GUI deletion required`,
                  ),
                  { errorCode: 'TEXT_DELETE_UNSUPPORTED_RUNTIME', remaining },
                );
                throw err;
              }
            }
          } else if (!delOutcome.ok) {
            throw new Error(
              `sch delete(${op.kind}) failed for ids=${op.ids.join(',')}: ${delOutcome.lastError ?? 'returned false'}`,
            );
          }

          if (op.kind in expectedDelta) {
            expectedDelta[op.kind] -= actuallyDeletedCount;
          }
          if (!neutralizedThisOp) {
            trackDeleted(op.kind, op.ids);
          }

          mutatingOpLabels.set(item.index, `delete_primitives(${op.kind}:${op.ids.join(',')})`);

          if (capturedItems.length > 0 && !neutralizedThisOp) {
            rollbackStack.push({
              opIndex: item.index,
              label: `restore ${op.kind} (${capturedItems.length})`,
              targetIds: capturedItems.map((c) => c.oldId),
              undo: async () => {
                for (const { oldId, raw: itemRaw } of capturedItems) {
                  let recreated: unknown;
                  if (op.kind === 'wire' && eda.sch_PrimitiveWire?.create) {
                    const line = safeReadState(itemRaw, 'Line') ?? safeReadState(itemRaw, 'Points');
                    const net = safeReadState(itemRaw, 'Net');
                    if (Array.isArray(line)) {
                      recreated = await eda.sch_PrimitiveWire.create(
                        line.filter((n): n is number => typeof n === 'number'),
                        typeof net === 'string' ? net : undefined,
                      );
                    }
                  } else if (op.kind === 'netflag' && eda.sch_PrimitiveNetFlag?.create) {
                    const idStr = String(
                      safeReadState(itemRaw, 'Identification') ??
                        safeReadState(itemRaw, 'Name') ??
                        'Power',
                    );
                    const net = String(
                      safeReadState(itemRaw, 'Net') ?? safeReadState(itemRaw, 'Name') ?? '',
                    );
                    const x = Number(safeReadState(itemRaw, 'X') ?? 0);
                    const y = Number(safeReadState(itemRaw, 'Y') ?? 0);
                    const rot = safeReadState(itemRaw, 'Rotation');
                    recreated = await eda.sch_PrimitiveNetFlag.create(
                      /gnd|ground/i.test(idStr) || /gnd/i.test(net) ? 'Ground' : 'Power',
                      net,
                      x,
                      y,
                      typeof rot === 'number' ? rot : 0,
                    );
                  } else if (op.kind === 'netport' && eda.sch_PrimitiveNetPort?.create) {
                    const pType = String(safeReadState(itemRaw, 'Type') ?? 'BI');
                    const net = String(
                      safeReadState(itemRaw, 'Net') ?? safeReadState(itemRaw, 'Name') ?? '',
                    );
                    const x = Number(safeReadState(itemRaw, 'X') ?? 0);
                    const y = Number(safeReadState(itemRaw, 'Y') ?? 0);
                    const rot = safeReadState(itemRaw, 'Rotation');
                    recreated = await eda.sch_PrimitiveNetPort.create(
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
                    recreated = await eda.sch_PrimitiveRectangle.create(x, y, w, h);
                  } else if (op.kind === 'line' && eda.sch_PrimitiveLine?.create) {
                    const line = safeReadState(itemRaw, 'Line') ?? safeReadState(itemRaw, 'Points');
                    if (Array.isArray(line)) {
                      recreated = await eda.sch_PrimitiveLine.create(
                        line.filter((n): n is number => typeof n === 'number'),
                      );
                    }
                  } else if (op.kind === 'junction' && eda.sch_PrimitiveJunction?.create) {
                    recreated = await eda.sch_PrimitiveJunction.create(
                      Number(safeReadState(itemRaw, 'X') ?? 0),
                      Number(safeReadState(itemRaw, 'Y') ?? 0),
                    );
                  } else if (op.kind === 'noconnect' && eda.sch_PrimitiveNoConnect?.create) {
                    recreated = await eda.sch_PrimitiveNoConnect.create(
                      Number(safeReadState(itemRaw, 'X') ?? 0),
                      Number(safeReadState(itemRaw, 'Y') ?? 0),
                    );
                  } else if (op.kind === 'text' && eda.sch_PrimitiveText?.create) {
                    const content = String(safeReadState(itemRaw, 'Content') ?? safeReadState(itemRaw, 'Text') ?? '');
                    const x = Number(safeReadState(itemRaw, 'X') ?? 0);
                    const y = Number(safeReadState(itemRaw, 'Y') ?? 0);
                    const rot = safeReadState(itemRaw, 'Rotation');
                    recreated = await eda.sch_PrimitiveText.create(
                      x,
                      y,
                      content,
                      typeof rot === 'number' ? rot : 0,
                    );
                  }
                  const newId = extractPrimitiveId(recreated);
                  if (newId) rollbackIdMap[oldId] = newId;
                }
              },
            });
          }

          if (op.kind === 'component') compCache = null;

          results.push({
            index: item.index,
            op: op.op,
            status: neutralizedThisOp ? 'neutralized' : 'ok',
            detail: neutralizedThisOp
              ? `textNeutralized ${op.ids.length} text primitive(s) (moved off-sheet + emptied)`
              : `deleted ${op.ids.length} ${op.kind}(s)`,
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
          hadMoveComponent = true;
          mutatingOpLabels.set(item.index, `move_component(${op.ref ?? targetId})`);

          if (Object.keys(prevProps).length > 0) {
            const savedId = targetId;
            rollbackStack.push({
              opIndex: item.index,
              label: `revert move_component ${savedId}`,
              targetIds: [savedId],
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
            throw new Error(`Non-orthogonal wire rejected: points=${JSON.stringify(op.points)}`);
          }
          const created = await wireApi.create(op.points, op.net);
          if (!created) {
            throw new Error(`sch_PrimitiveWire.create returned empty for net=${op.net ?? ''}`);
          }
          expectedDelta.wire += 1;
          const createdId = extractPrimitiveId(created);
          trackCreated('wire', createdId);
          addedLiveWireSegments.push(...extractLiveWireSegments(op.points).segments);
          mutatingOpLabels.set(item.index, `add_wire(${createdId ?? op.net ?? 'unnamed'})`);
          if (createdId && wireApi.delete) {
            rollbackStack.push({
              opIndex: item.index,
              label: `delete created wire ${createdId}`,
              targetIds: [createdId],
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
          expectedDelta.netflag += 1;
          const createdId = extractPrimitiveId(created);
          trackCreated('netflag', createdId);
          mutatingOpLabels.set(item.index, `add_netflag(${createdId ?? op.net})`);
          const delOwner =
            typeof flagApi.delete === 'function' ? flagApi : eda.sch_PrimitiveComponent;
          if (createdId && typeof delOwner?.delete === 'function') {
            rollbackStack.push({
              opIndex: item.index,
              label: `delete created netflag ${createdId}`,
              targetIds: [createdId],
              undo: async () => {
                await delOwner.delete!(createdId);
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
          expectedDelta.netport += 1;
          const createdId = extractPrimitiveId(created);
          trackCreated('netport', createdId);
          mutatingOpLabels.set(item.index, `add_netport(${createdId ?? op.net})`);
          const delOwner =
            typeof portApi.delete === 'function' ? portApi : eda.sch_PrimitiveComponent;
          if (createdId && typeof delOwner?.delete === 'function') {
            rollbackStack.push({
              opIndex: item.index,
              label: `delete created netport ${createdId}`,
              targetIds: [createdId],
              undo: async () => {
                await delOwner.delete!(createdId);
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
          expectedDelta.rectangle += 1;
          const createdId = extractPrimitiveId(created);
          trackCreated('rectangle', createdId);
          mutatingOpLabels.set(item.index, `add_rectangle(${createdId ?? 'rect'})`);
          if (createdId && rectApi.delete) {
            rollbackStack.push({
              opIndex: item.index,
              label: `delete created rectangle ${createdId}`,
              targetIds: [createdId],
              undo: async () => {
                await invokePrimitiveDelete(rectApi, [createdId], new Map());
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
          expectedDelta.text += 1;
          const createdId = extractPrimitiveId(created);
          trackCreated('text', createdId);
          mutatingOpLabels.set(item.index, `add_text(${createdId ?? op.text})`);
          if (createdId && textApi.delete) {
            rollbackStack.push({
              opIndex: item.index,
              label: `delete created text ${createdId}`,
              targetIds: [createdId],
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

        case 'modify_text': {
          const textApi = eda.sch_PrimitiveText;
          if (!textApi?.modify) {
            throw new Error('EasyEDA sch_PrimitiveText.modify API unavailable');
          }
          let prevRaw: unknown;
          if (typeof textApi.getAll === 'function') {
            const allTexts = await textApi.getAll().catch(() => null);
            if (Array.isArray(allTexts)) {
              prevRaw = allTexts.find((t) => extractPrimitiveId(t) === op.id);
              if (!prevRaw) {
                throw Object.assign(
                  new Error(`Schematic text primitive "${op.id}" not found on current sheet`),
                  { errorCode: 'PRIMITIVE_NOT_FOUND' },
                );
              }
            }
          }
          const prevProps: Record<string, unknown> = {};
          if (prevRaw) {
            const pc = safeReadState(prevRaw, 'Content') ?? safeReadState(prevRaw, 'Text');
            const px = safeReadState(prevRaw, 'X');
            const py = safeReadState(prevRaw, 'Y');
            const prot = safeReadState(prevRaw, 'Rotation');
            if (typeof pc === 'string') {
              prevProps.content = pc;
              prevProps.text = pc;
            }
            if (typeof px === 'number') prevProps.x = px;
            if (typeof py === 'number') prevProps.y = py;
            if (typeof prot === 'number') prevProps.rotation = prot;
          }

          const nextProps: Record<string, unknown> = {};
          if (op.text !== undefined) {
            nextProps.content = op.text;
            nextProps.text = op.text;
          }
          if (op.x !== undefined) nextProps.x = op.x;
          if (op.y !== undefined) nextProps.y = op.y;
          if (op.rotation !== undefined) nextProps.rotation = op.rotation;

          const modRes = await textApi.modify(op.id, nextProps);
          if (modRes === false) {
            throw new Error(`sch_PrimitiveText.modify returned false for ${op.id}`);
          }
          mutatingOpLabels.set(item.index, `modify_text(${op.id})`);
          if (Object.keys(prevProps).length > 0) {
            const savedId = op.id;
            rollbackStack.push({
              opIndex: item.index,
              label: `revert modify_text ${savedId}`,
              targetIds: [savedId],
              undo: async () => {
                await textApi.modify!(savedId, prevProps);
              },
            });
          }
          results.push({
            index: item.index,
            op: op.op,
            status: 'ok',
            primitiveId: op.id,
            detail: `modified text ${op.id}`,
            durationMs: Date.now() - opStart,
          });
          break;
        }

        case 'add_junction': {
          const jApi = eda.sch_PrimitiveJunction;
          if (!jApi?.create) {
            throw Object.assign(
              new Error(
                'EasyEDA sch_PrimitiveJunction.create API unavailable (EasyEDA Pro 4.1.140 does not expose eda.sch_PrimitiveJunction; wire intersections auto-connect or place junctions in GUI)',
              ),
              { errorCode: 'API_UNAVAILABLE_ON_RUNTIME' },
            );
          }
          const created = await jApi.create(op.x, op.y);
          expectedDelta.junction += 1;
          const createdId = extractPrimitiveId(created);
          trackCreated('junction', createdId);
          mutatingOpLabels.set(item.index, `add_junction(${createdId ?? 'j'})`);
          if (createdId && jApi.delete) {
            rollbackStack.push({
              opIndex: item.index,
              label: `delete created junction ${createdId}`,
              targetIds: [createdId],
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
            throw Object.assign(
              new Error(
                'EasyEDA sch_PrimitiveNoConnect.create API unavailable (EasyEDA Pro 4.1.140 does not expose eda.sch_PrimitiveNoConnect; place no-connect markers in GUI or update ERC pin rules)',
              ),
              { errorCode: 'API_UNAVAILABLE_ON_RUNTIME' },
            );
          }
          const created = await ncApi.create(op.x, op.y);
          expectedDelta.noconnect += 1;
          const createdId = extractPrimitiveId(created);
          trackCreated('noconnect', createdId);
          mutatingOpLabels.set(item.index, `add_noconnect(${createdId ?? 'nc'})`);
          if (createdId && ncApi.delete) {
            rollbackStack.push({
              opIndex: item.index,
              label: `delete created noconnect ${createdId}`,
              targetIds: [createdId],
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
  const rolledBackOpIndices = new Set<number>();
  if (failedAtIndex !== undefined && rollbackOnError) {
    for (let i = rollbackStack.length - 1; i >= 0; i--) {
      const entry = rollbackStack[i];
      try {
        await entry.undo();
        rolledBackCount++;
        rolledBackOpIndices.add(entry.opIndex);
      } catch (err) {
        rollbackErrors.push(
          `${entry.label}: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (entry.targetIds && entry.targetIds.length > 0) {
          rollbackIncomplete.push(...entry.targetIds);
        } else {
          rollbackIncomplete.push(entry.label);
        }
      }
    }
    for (const r of results) {
      if (r.status === 'ok' || r.status === 'neutralized') {
        if (rolledBackOpIndices.has(r.index)) {
          r.status = 'rolled_back';
        } else if (mutatingOpLabels.has(r.index)) {
          const label = mutatingOpLabels.get(r.index)!;
          if (!rollbackIncomplete.includes(label)) {
            rollbackIncomplete.push(label);
          }
        }
      }
    }
  }

  const okCount = results.filter((r) => r.status === 'ok' || r.status === 'neutralized').length;
  const failedCount = results.filter((r) => r.status === 'failed').length;
  let batchOk = failedCount === 0;

  // Built-in ID-level + delta readback verification (catches silent native no-ops while tolerating EasyEDA move_component stub wire cleanup)
  let readbackDelta: SchReadbackDeltaCheck | undefined;
  if (batchOk && beforeCounts) {
    const afterCounts: Record<string, number> = {};
    const actualDelta: Record<string, number> = {};
    const mismatches: SchReadbackDeltaCheck['mismatches'] = [];
    const missingCreatedIds: string[] = [];
    const lingeringDeletedIds: string[] = [];
    const warnings: string[] = [];

    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const pointOnSeg = (px: number, py: number, seg: LiveWireSegment): boolean => {
      const rx = Math.round(px);
      const ry = Math.round(py);
      const x1 = Math.round(seg[0]);
      const y1 = Math.round(seg[1]);
      const x2 = Math.round(seg[2]);
      const y2 = Math.round(seg[3]);
      if (x1 === x2 && rx === x1 && ry >= Math.min(y1, y2) && ry <= Math.max(y1, y2)) return true;
      if (y1 === y2 && ry === y1 && rx >= Math.min(x1, x2) && rx <= Math.max(x1, x2)) return true;
      return (rx === x1 && ry === y1) || (rx === x2 && ry === y2);
    };
    const allAddedEndpointsPresent = (liveWires: unknown[]): boolean => {
      if (addedLiveWireSegments.length === 0 || liveWires.length === 0) return false;
      const liveSegs: LiveWireSegment[] = [];
      for (const rw of liveWires) {
        const line = safeReadState(rw, 'Line') ?? safeReadState(rw, 'Points') ?? [];
        liveSegs.push(...extractLiveWireSegments(line).segments);
      }
      if (liveSegs.length === 0) return false;
      return addedLiveWireSegments.every(
        ([x1, y1, x2, y2]) =>
          liveSegs.some((s) => pointOnSeg(x1, y1, s)) &&
          liveSegs.some((s) => pointOnSeg(x2, y2, s)),
      );
    };

    for (const kind of Object.keys(expectedDelta) as SchPrimitiveKind[]) {
      let list = await readAllForKind(eda, kind);

      // Phase 12: EasyEDA Pro 4.1.128 indexes/merges sch_PrimitiveWire asynchronously.
      // Poll briefly with backoff ONLY when wire readback doesn't immediately match expectedDelta.
      if (
        kind === 'wire' &&
        settleMs > 0 &&
        (addedLiveWireSegments.length > 0 || (deletedIdsByKind.wire?.length ?? 0) > 0)
      ) {
        const checkImmediateMatch = (cur: unknown[] | null): boolean => {
          if (!cur || beforeCounts.wire < 0) return true;
          const liveIds = new Set(cur.map(extractPrimitiveId).filter(Boolean) as string[]);
          const hasMissing = (createdIdsByKind.wire ?? []).some((cid) => !liveIds.has(cid));
          const hasLingering = (deletedIdsByKind.wire ?? []).some((did) => liveIds.has(did));
          return cur.length - beforeCounts.wire === expectedDelta.wire && !hasMissing && !hasLingering;
        };

        if (!checkImmediateMatch(list)) {
          const deadline = Date.now() + settleMs;
          let prevSig = wireGeometrySig(list);
          let delay = Math.min(120, settleMs);
          while (Date.now() < deadline) {
            await sleep(delay);
            list = await readAllForKind(eda, kind);
            if (checkImmediateMatch(list)) break;
            const curSig = wireGeometrySig(list);
            const geoChanged = curSig !== beforeWireGeoSig;
            if (addedLiveWireSegments.length > 0) {
              // Phase 12.1: Never exit early on stale pre-existing wires (list.length > 0).
              // Only exit early once geometry actually changed AND all added endpoints are present.
              if (geoChanged && list !== null && allAddedEndpointsPresent(list)) {
                break;
              }
            } else if (curSig === prevSig && geoChanged) {
              // Delete-only wire batch: geometry changed and stabilized
              break;
            }
            prevSig = curSig;
            delay = Math.min(200, Math.max(50, deadline - Date.now()));
          }
        }
      }

      afterCounts[kind] = list ? list.length : -1;

      const kindMissingCreatedIds: string[] = [];
      const kindLingeringDeletedIds: string[] = [];
      if (list) {
        const liveIds = new Set(list.map(extractPrimitiveId).filter(Boolean) as string[]);
        for (const cid of createdIdsByKind[kind] ?? []) {
          if (!liveIds.has(cid)) kindMissingCreatedIds.push(`${kind}:${cid}`);
        }
        for (const did of deletedIdsByKind[kind] ?? []) {
          if (liveIds.has(did)) kindLingeringDeletedIds.push(`${kind}:${did}`);
        }
      }
      lingeringDeletedIds.push(...kindLingeringDeletedIds);

      const hasDelta = beforeCounts[kind] >= 0 && afterCounts[kind] >= 0;
      const actual = hasDelta ? afterCounts[kind] - beforeCounts[kind] : 0;
      if (hasDelta) actualDelta[kind] = actual;

      // Preserve move_component zero-length stub wire cleanup check before auto-merge check
      const isMoveStubCleanup =
        kind === 'wire' &&
        hasDelta &&
        actual !== expectedDelta[kind] &&
        hadMoveComponent &&
        actual < expectedDelta[kind] &&
        kindMissingCreatedIds.length === 0 &&
        kindLingeringDeletedIds.length === 0;

      if (isMoveStubCleanup) {
        warnings.push(
          `wire net delta=${actual} vs expected=${expectedDelta[kind]} after move_component (EasyEDA auto-cleaned ${expectedDelta[kind] - actual} zero-length stub wire(s); all created/deleted IDs verified)`,
        );
        continue;
      }

      // Phase 12: Tolerate EasyEDA wire auto-merge ONLY when live wire geometry actually changed
      // (rules out silent no-ops) and all added wire endpoints are verified in live geometry.
      const wireGeometryChanged = kind === 'wire' && wireGeometrySig(list) !== beforeWireGeoSig;
      const isWireAutoMerge =
        kind === 'wire' &&
        addedLiveWireSegments.length > 0 &&
        kindLingeringDeletedIds.length === 0 &&
        list !== null &&
        wireGeometryChanged &&
        allAddedEndpointsPresent(list) &&
        ((hasDelta && actual !== expectedDelta[kind]) || kindMissingCreatedIds.length > 0);

      if (isWireAutoMerge) {
        warnings.push(
          `wire auto-merged by EasyEDA (added ${addedLiveWireSegments.length} segment(s), net primitive delta=${actual} vs expected=${expectedDelta[kind]}; all added endpoints verified in ${list!.length} live wire(s))`,
        );
        continue;
      }

      missingCreatedIds.push(...kindMissingCreatedIds);

      if (!hasDelta) continue;
      if (actual !== expectedDelta[kind]) {
        mismatches.push({ kind, expected: expectedDelta[kind], actual });
      }
    }

    const deltaOk =
      mismatches.length === 0 &&
      missingCreatedIds.length === 0 &&
      lingeringDeletedIds.length === 0;

    readbackDelta = {
      ok: deltaOk,
      before: beforeCounts,
      after: afterCounts,
      expectedDelta,
      actualDelta,
      mismatches,
      ...(missingCreatedIds.length > 0 ? { missingCreatedIds } : {}),
      ...(lingeringDeletedIds.length > 0 ? { lingeringDeletedIds } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
    if (!readbackDelta.ok) {
      batchOk = false;
    }
  }

  let revertSummary: SchBatchApplyResult['revertSummary'];
  if (revertBaseline && batchOk) {
    const afterSnap = await handleReadSchematicSnapshot(eda);
    const afterFingerprint = afterSnap.connectivityFingerprint;
    revertSummary = {
      baselineFingerprint,
      afterFingerprint,
      fingerprintMatched: Boolean(baselineFingerprint && afterFingerprint === baselineFingerprint),
      generatedOps: rawOps.length,
    };
  }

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

  const pendingHooks = hookResults
    .filter((hr) => !hr.ok)
    .map((hr) => `${hr.hook}:${hr.status}`);
  const status =
    !batchOk
      ? rolledBackCount > 0
        ? 'rolled_back'
        : 'failed'
      : pendingHooks.length > 0
        ? 'partial'
        : 'ok';

  return {
    ok: batchOk,
    status,
    ...(pendingHooks.length > 0 ? { pendingHooks } : {}),
    applied: batchOk || rolledBackCount === 0,
    totalOps: rawOps.length,
    executedCount: results.length,
    okCount,
    skippedCount: 0,
    failedCount,
    ...(failedAtIndex !== undefined ? { failedAtIndex, failedOp } : {}),
    rolledBackCount,
    rollbackErrors,
    ...(Object.keys(rollbackIdMap).length > 0 ? { rollbackIdMap } : {}),
    ...(rollbackIncomplete.length > 0 ? { rollbackIncomplete } : {}),
    ...(textNeutralized.length > 0 ? { textNeutralized } : {}),
    ...(readbackDelta ? { readbackDelta } : {}),
    ...(revertSummary ? { revertSummary } : {}),
    totalDurationMs: Date.now() - startedAt,
    ...(deferredOps.length > 0 ? { deferredOps } : {}),
    ...(hookResults.length > 0 ? { hookResults } : {}),
    ...(sheetSaved !== undefined ? { sheetSaved } : {}),
    results,
  };
}
