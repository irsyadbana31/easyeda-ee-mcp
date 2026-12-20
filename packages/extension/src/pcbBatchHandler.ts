import type {
  IndexedPcbBatchOp,
  PcbBatchApplyResult,
  PcbBatchDeferredOp,
  PcbBatchHookResult,
  PcbBatchOp,
  PcbBatchOpResult,
  PcbPostBatchHook,
  PcbTeardropInfo,
} from '@easyeda-ee-mcp/shared';
import type { EdaRuntime } from './edaTypes.js';
import {
  ensureActivePcbDocument,
  extractPrimitiveId,
  safeReadState,
  summarizeCheckResult,
} from './edaHelpers.js';

interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function isTeardropRegion(region: unknown): boolean {
  const name = safeReadState(region, 'RegionName') ?? safeReadState(region, 'Name');
  if (typeof name === 'string' && name.trim().toLowerCase() === 'teardrop') {
    return true;
  }
  const ruleType = safeReadState(region, 'RuleType');
  if (ruleType === 2) return true;
  if (Array.isArray(ruleType) && ruleType.includes(2)) return true;
  return false;
}

function collectCoordsFromPolygon(raw: unknown, out: Array<{ x: number; y: number }>): void {
  if (!raw) return;
  if (Array.isArray(raw)) {
    if (
      raw.length >= 2 &&
      typeof raw[0] === 'number' &&
      typeof raw[1] === 'number'
    ) {
      // Flat [x1, y1, x2, y2, ...] or [x, y] pair
      for (let i = 0; i + 1 < raw.length; i += 2) {
        if (typeof raw[i] === 'number' && typeof raw[i + 1] === 'number') {
          out.push({ x: raw[i] as number, y: raw[i + 1] as number });
        }
      }
      return;
    }
    for (const item of raw) {
      if (
        item &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        typeof (item as Record<string, unknown>).x === 'number' &&
        typeof (item as Record<string, unknown>).y === 'number'
      ) {
        out.push({
          x: (item as Record<string, unknown>).x as number,
          y: (item as Record<string, unknown>).y as number,
        });
      } else {
        collectCoordsFromPolygon(item, out);
      }
    }
    return;
  }
  if (typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.x === 'number' && typeof rec.y === 'number') {
      out.push({ x: rec.x, y: rec.y });
      return;
    }
    for (const key of ['polygon', 'complexPolygon', 'points', 'source', 'path']) {
      if (rec[key] !== undefined) collectCoordsFromPolygon(rec[key], out);
    }
  }
}

function extractRegionBBox(region: unknown): BBox | undefined {
  const poly =
    safeReadState(region, 'ComplexPolygon') ??
    safeReadState(region, 'Polygon') ??
    safeReadState(region, 'Points');
  const pts: Array<{ x: number; y: number }> = [];
  collectCoordsFromPolygon(poly, pts);
  if (pts.length === 0) {
    const x = safeReadState(region, 'X');
    const y = safeReadState(region, 'Y');
    if (typeof x === 'number' && typeof y === 'number') {
      return { minX: x, minY: y, maxX: x, maxY: y };
    }
    return undefined;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

function boxesTouch(a: BBox, b: BBox, margin = 5): boolean {
  return !(
    a.maxX + margin < b.minX ||
    b.maxX + margin < a.minX ||
    a.maxY + margin < b.minY ||
    b.maxY + margin < a.minY
  );
}

function collectDrcIdsRecursive(node: unknown, out: Set<string>, inRelevantBranch: boolean): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectDrcIdsRecursive(item, out, inRelevantBranch);
    return;
  }
  const rec = node as Record<string, unknown>;
  const label = String(
    rec.errorType ?? rec.type ?? rec.rule ?? rec.name ?? rec.message ?? '',
  ).toLowerCase();
  const relevant =
    inRelevantBranch ||
    label.includes('clearance') ||
    label.includes('no-connection') ||
    label.includes('no connection') ||
    label.includes('unconnected') ||
    label.includes('teardrop');

  if (relevant) {
    for (const k of ['primitiveId', 'id', 'obj1', 'obj2', 'object1', 'object2']) {
      const v = rec[k];
      if (typeof v === 'string' && v.trim()) out.add(v.trim());
    }
    for (const k of ['primitiveIds', 'ids', 'objects']) {
      const arr = rec[k];
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (typeof item === 'string' && item.trim()) out.add(item.trim());
          else if (item && typeof item === 'object') {
            const pid = extractPrimitiveId(item);
            if (pid) out.add(pid);
          }
        }
      }
    }
  }

  for (const val of Object.values(rec)) {
    if (val && typeof val === 'object') {
      collectDrcIdsRecursive(val, out, relevant);
    }
  }
}

async function detectTeardrops(eda: EdaRuntime): Promise<{
  teardrops: PcbTeardropInfo[];
  rawById: Map<string, unknown>;
}> {
  const regionApi = eda.pcb_PrimitiveRegion;
  if (!regionApi?.getAll) {
    throw new Error('PCB_PrimitiveRegion.getAll unavailable');
  }
  const allRegions = (await regionApi.getAll()) ?? [];
  const rawById = new Map<string, unknown>();
  const tdRegions: Array<{
    id: string;
    net: string;
    layer: number;
    regionName?: string;
    ruleType?: unknown;
    bbox?: BBox;
    raw: unknown;
  }> = [];

  for (const r of allRegions) {
    if (!isTeardropRegion(r)) continue;
    const id = extractPrimitiveId(r);
    if (!id) continue;
    rawById.set(id, r);
    const netRaw = safeReadState(r, 'Net');
    const layerRaw = safeReadState(r, 'Layer');
    const regionName = safeReadState(r, 'RegionName') ?? safeReadState(r, 'Name');
    const ruleType = safeReadState(r, 'RuleType');
    tdRegions.push({
      id,
      net: typeof netRaw === 'string' ? netRaw : '',
      layer: typeof layerRaw === 'number' ? layerRaw : 1,
      regionName: typeof regionName === 'string' ? regionName : undefined,
      ruleType,
      bbox: extractRegionBBox(r),
      raw: r,
    });
  }

  // Signal 1: DRC detailed error IDs (no-connection / clearance)
  const drcErrorIds = new Set<string>();
  if (eda.pcb_Drc?.checkDetailed) {
    try {
      const detailed = await eda.pcb_Drc.checkDetailed(false);
      collectDrcIdsRecursive(detailed, drcErrorIds, false);
    } catch {
      // Non-fatal: keep DRC orphan signal empty if checkDetailed throws
    }
  }

  // Signal 2: Geometry contact against same-net lines, vias, pads
  const netBoxes = new Map<string, BBox[]>();
  let hasAnyOtherGeometry = false;

  const pushNetBox = (net: unknown, box: BBox) => {
    if (typeof net !== 'string' || !net.trim()) return;
    hasAnyOtherGeometry = true;
    let list = netBoxes.get(net);
    if (!list) {
      list = [];
      netBoxes.set(net, list);
    }
    list.push(box);
  };

  if (eda.pcb_PrimitiveLine?.getAll) {
    const lines = await eda.pcb_PrimitiveLine.getAll().catch(() => []);
    for (const ln of lines ?? []) {
      const x1 = safeReadState(ln, 'StartX') ?? safeReadState(ln, 'X1');
      const y1 = safeReadState(ln, 'StartY') ?? safeReadState(ln, 'Y1');
      const x2 = safeReadState(ln, 'EndX') ?? safeReadState(ln, 'X2');
      const y2 = safeReadState(ln, 'EndY') ?? safeReadState(ln, 'Y2');
      if (
        typeof x1 === 'number' &&
        typeof y1 === 'number' &&
        typeof x2 === 'number' &&
        typeof y2 === 'number'
      ) {
        pushNetBox(safeReadState(ln, 'Net'), {
          minX: Math.min(x1, x2),
          minY: Math.min(y1, y2),
          maxX: Math.max(x1, x2),
          maxY: Math.max(y1, y2),
        });
      }
    }
  }

  if (eda.pcb_PrimitiveVia?.getAll) {
    const vias = await eda.pcb_PrimitiveVia.getAll().catch(() => []);
    for (const v of vias ?? []) {
      const x = safeReadState(v, 'X');
      const y = safeReadState(v, 'Y');
      const d = safeReadState(v, 'Diameter');
      const r = typeof d === 'number' && d > 0 ? d / 2 : 12;
      if (typeof x === 'number' && typeof y === 'number') {
        pushNetBox(safeReadState(v, 'Net'), {
          minX: x - r,
          minY: y - r,
          maxX: x + r,
          maxY: y + r,
        });
      }
    }
  }

  if (eda.pcb_PrimitivePad?.getAll) {
    const pads = await eda.pcb_PrimitivePad.getAll().catch(() => []);
    for (const p of pads ?? []) {
      const x = safeReadState(p, 'X');
      const y = safeReadState(p, 'Y');
      const w = safeReadState(p, 'Width');
      const h = safeReadState(p, 'Height');
      const hw = typeof w === 'number' && w > 0 ? w / 2 : 15;
      const hh = typeof h === 'number' && h > 0 ? h / 2 : 15;
      if (typeof x === 'number' && typeof y === 'number') {
        pushNetBox(safeReadState(p, 'Net'), {
          minX: x - hw,
          minY: y - hh,
          maxX: x + hw,
          maxY: y + hh,
        });
      }
    }
  }

  const teardrops: PcbTeardropInfo[] = tdRegions.map((td) => {
    const orphanByDrc = drcErrorIds.has(td.id);
    let orphanByGeometry = false;
    if (td.bbox && hasAnyOtherGeometry) {
      const sameNet = td.net ? (netBoxes.get(td.net) ?? []) : [];
      const touchesAny = sameNet.some((b) => boxesTouch(td.bbox!, b, 5));
      orphanByGeometry = !touchesAny;
    }
    return {
      id: td.id,
      net: td.net,
      layer: td.layer,
      regionName: td.regionName,
      ruleType: td.ruleType,
      bbox: td.bbox,
      orphanByGeometry,
      orphanByDrc,
    };
  });

  return { teardrops, rawById };
}

async function runPostBatchHook(
  eda: EdaRuntime,
  hook: PcbPostBatchHook,
): Promise<PcbBatchHookResult> {
  const t0 = Date.now();
  if (hook === 'rebuild_pours') {
    try {
      if (eda.pcb_PrimitivePour?.rebuildAll) {
        const res = await eda.pcb_PrimitivePour.rebuildAll();
        if (res !== false) {
          return {
            hook,
            ok: true,
            status: 'ok',
            detail: 'pours rebuilt via PCB_PrimitivePour.rebuildAll',
            durationMs: Date.now() - t0,
          };
        }
        return {
          hook,
          ok: false,
          status: 'failed',
          error: 'PCB_PrimitivePour.rebuildAll returned false',
          durationMs: Date.now() - t0,
        };
      }
      return {
        hook,
        ok: false,
        status: 'bridge-required',
        detail:
          'PCB_PrimitivePour.rebuildAll unavailable on this runtime; invoke oaslananka easyeda_pcb_rebuild_copper({"confirmWrite": true})',
        durationMs: Date.now() - t0,
      };
    } catch (err) {
      return {
        hook,
        ok: false,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - t0,
      };
    }
  }

  // hook === 'save' — feature-detect across EasyEDA Pro save API candidates (P9.2 Lapis B)
  const candidates: Array<{ name: string; fn?: () => Promise<boolean> }> = [
    { name: 'dmt_Pcb.save', fn: eda.dmt_Pcb?.save?.bind(eda.dmt_Pcb) },
    {
      name: 'dmt_EditorControl.saveDocument',
      fn: eda.dmt_EditorControl?.saveDocument?.bind(eda.dmt_EditorControl),
    },
    { name: 'dmt_Project.save', fn: eda.dmt_Project?.save?.bind(eda.dmt_Project) },
  ];

  for (const cand of candidates) {
    if (typeof cand.fn !== 'function') continue;
    try {
      const saved = await cand.fn();
      if (saved) {
        return {
          hook,
          ok: true,
          status: 'ok',
          detail: `saved via ${cand.name}`,
          durationMs: Date.now() - t0,
        };
      }
    } catch {
      // Try next candidate
    }
  }

  return {
    hook,
    ok: false,
    status: 'gui-required',
    detail:
      'No native save API succeeded on this EasyEDA runtime; press Ctrl+S in EasyEDA Pro GUI',
    durationMs: Date.now() - t0,
  };
}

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
  const allOps: IndexedPcbBatchOp[] = rawOps.map((item, i) =>
    'op' in item && typeof (item as IndexedPcbBatchOp).index === 'number'
      ? (item as IndexedPcbBatchOp)
      : { index: i, op: item as PcbBatchOp },
  );

  const stopOnError = params?.stopOnError !== false;
  const rollbackOnError = params?.rollbackOnError !== false;

  // P9.2: lift any save / rebuild_pours inside ops[] into deferred post-batch hooks
  // so they NEVER trigger mid-batch rollback of committed edits.
  const deferredOps: PcbBatchDeferredOp[] = [];
  const requestedHooks: PcbPostBatchHook[] = [];
  const mainOps: IndexedPcbBatchOp[] = [];
  const results: PcbBatchOpResult[] = [];

  const enqueueHook = (h: PcbPostBatchHook) => {
    if (!requestedHooks.includes(h)) requestedHooks.push(h);
  };

  for (const item of allOps) {
    if (item.op.op === 'save' || item.op.op === 'rebuild_pours') {
      deferredOps.push({ index: item.index, op: item.op.op });
      enqueueHook(item.op.op);
      results.push({
        index: item.index,
        op: item.op.op,
        status: 'deferred_to_hook',
        detail: `lifted "${item.op.op}" to post-batch onSuccess hook (outside rollback scope)`,
        durationMs: 0,
      });
    } else {
      mainOps.push(item);
    }
  }

  const explicitOnSuccess = Array.isArray(params?.onSuccess)
    ? (params.onSuccess as PcbPostBatchHook[])
    : [];
  for (const h of explicitOnSuccess) {
    if (h === 'rebuild_pours' || h === 'save') enqueueHook(h);
  }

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

  for (const { index, op } of mainOps) {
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

        case 'list_teardrops': {
          const { teardrops } = await detectTeardrops(eda);
          results.push({
            index,
            op: op.op,
            status: 'ok',
            detail: `found ${teardrops.length} teardrop region(s)`,
            data: { teardrops },
            durationMs: Date.now() - opT0,
          });
          break;
        }

        case 'delete_teardrops': {
          const regionApi = eda.pcb_PrimitiveRegion;
          if (!regionApi?.delete) throw new Error('PCB_PrimitiveRegion.delete unavailable');
          if (!op.ids && !op.orphanOnly && !op.all) {
            throw new Error(
              'delete_teardrops requires one of: ids, orphanOnly: true, or all: true',
            );
          }

          const { teardrops, rawById } = await detectTeardrops(eda);
          let targetIds: string[];
          if (op.ids && op.ids.length > 0) {
            targetIds = op.ids;
          } else if (op.orphanOnly) {
            targetIds = teardrops
              .filter((t) => t.orphanByGeometry || t.orphanByDrc)
              .map((t) => t.id);
          } else {
            targetIds = teardrops.map((t) => t.id);
          }

          if (targetIds.length === 0) {
            results.push({
              index,
              op: op.op,
              status: 'ok',
              detail: '0 matching teardrop regions to delete',
              data: { deletedIds: [], count: 0 },
              durationMs: Date.now() - opT0,
            });
            break;
          }

          // Snapshot deleted regions for LIFO rollback
          const savedSnapshots: Array<{
            net: string;
            layer: number;
            complexPolygon: unknown;
            ruleType: unknown;
            regionName: string;
          }> = [];
          for (const tid of targetIds) {
            const raw = rawById.get(tid);
            if (!raw) continue;
            const poly =
              safeReadState(raw, 'ComplexPolygon') ??
              safeReadState(raw, 'Polygon') ??
              safeReadState(raw, 'Points');
            if (poly !== undefined) {
              const netVal = safeReadState(raw, 'Net');
              const layerVal = safeReadState(raw, 'Layer');
              const nameVal = safeReadState(raw, 'RegionName') ?? safeReadState(raw, 'Name');
              savedSnapshots.push({
                net: typeof netVal === 'string' ? netVal : '',
                layer: typeof layerVal === 'number' ? layerVal : 1,
                complexPolygon: poly,
                ruleType: safeReadState(raw, 'RuleType') ?? [2],
                regionName: typeof nameVal === 'string' ? nameVal : 'TearDrop',
              });
            }
          }

          const res = await regionApi.delete(targetIds);
          if (res === false) {
            throw new Error(`PCB_PrimitiveRegion.delete(${targetIds.join(',')}) returned false`);
          }
          const rIdx = results.length;
          results.push({
            index,
            op: op.op,
            status: 'ok',
            detail: `deleted ${targetIds.length} teardrop region(s)`,
            data: { deletedIds: targetIds, count: targetIds.length },
            durationMs: Date.now() - opT0,
          });
          if (savedSnapshots.length > 0 && regionApi.create) {
            undoStack.push({
              resultIdx: rIdx,
              undo: async () => {
                for (const snap of savedSnapshots) {
                  await regionApi.create!(
                    snap.net,
                    snap.layer,
                    snap.complexPolygon,
                    snap.ruleType,
                    snap.regionName,
                  );
                }
              },
            });
          }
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

  results.sort((a, b) => a.index - b.index);

  const okCount = results.filter((r) => r.status === 'ok').length;
  const failedCount = results.filter((r) => r.status === 'failed').length;
  const applied = failedCount === 0 || (!rollbackOnError && okCount > 0);

  // Execute post-batch hooks ONLY when batch succeeded; hook failures NEVER trigger rollback.
  let hookResults: PcbBatchHookResult[] | undefined;
  let boardSaved = false;
  const pendingHooks: string[] = [];
  if (failedCount === 0 && requestedHooks.length > 0) {
    hookResults = [];
    for (const hook of requestedHooks) {
      const hr = await runPostBatchHook(eda, hook);
      hookResults.push(hr);
      if (hook === 'save' && hr.ok) {
        boardSaved = true;
      } else if (!hr.ok) {
        pendingHooks.push(`${hr.hook}:${hr.status}`);
      }
    }
  }

  const batchOk = failedCount === 0;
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
    applied,
    totalOps: allOps.length,
    executedCount: results.length,
    okCount,
    skippedCount: 0,
    failedCount,
    ...(failedAtIndex !== undefined ? { failedAtIndex, failedOp } : {}),
    rolledBackCount,
    rollbackErrors,
    totalDurationMs: Date.now() - tStart,
    ...(deferredOps.length > 0 ? { deferredOps } : {}),
    ...(hookResults ? { hookResults } : {}),
    boardSaved,
    results,
  };
}
