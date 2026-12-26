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
  trySaveDocument,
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
      const pourApi = eda.pcb_PrimitivePour;
      const rebuildFn = pourApi?.rebuildAllCopperRegions
        ? {
            name: 'PCB_PrimitivePour.rebuildAllCopperRegions',
            fn: pourApi.rebuildAllCopperRegions.bind(pourApi),
          }
        : pourApi?.rebuildAll
          ? { name: 'PCB_PrimitivePour.rebuildAll', fn: pourApi.rebuildAll.bind(pourApi) }
          : null;
      if (rebuildFn) {
        const res = await rebuildFn.fn();
        if (res !== false) {
          const suffix = Array.isArray(res) ? ` (rebuilt=${res.length})` : '';
          return {
            hook,
            ok: true,
            status: 'ok',
            detail: `pours rebuilt via ${rebuildFn.name}${suffix}`,
            durationMs: Date.now() - t0,
          };
        }
        return {
          hook,
          ok: false,
          status: 'failed',
          error: `${rebuildFn.name} returned false`,
          durationMs: Date.now() - t0,
        };
      }
      return {
        hook,
        ok: false,
        status: 'bridge-required',
        detail:
          'PCB_PrimitivePour.rebuildAllCopperRegions/rebuildAll unavailable on this runtime; invoke oaslananka easyeda_pcb_rebuild_copper({"confirmWrite": true})',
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

  // hook === 'save' — delegate to unified trySaveDocument(eda) (P13.3)
  const saveRes = await trySaveDocument(eda);
  return {
    hook,
    ok: saveRes.saved,
    status: saveRes.status,
    detail: saveRes.detail,
    durationMs: Date.now() - t0,
  };
}

async function getPadsForComponent(
  eda: EdaRuntime,
  componentId: string,
): Promise<{ pads: unknown[]; available: boolean; source?: string }> {
  const pcbComp = eda.pcb_PrimitiveComponent;
  if (pcbComp?.getAllPadsByPrimitiveId) {
    const pads = await pcbComp.getAllPadsByPrimitiveId(componentId);
    return { pads, available: true, source: 'pcb_PrimitiveComponent.getAllPadsByPrimitiveId' };
  }
  if (pcbComp?.get) {
    const comp = await pcbComp.get(componentId).catch(() => null);
    if (comp && typeof (comp as { getAllPins?: () => Promise<unknown[]> }).getAllPins === 'function') {
      const pads = await (comp as { getAllPins: () => Promise<unknown[]> }).getAllPins();
      return { pads, available: true, source: 'comp.getAllPins' };
    }
  }
  if (eda.pcb_PrimitivePad?.getAll) {
    const allPads = await eda.pcb_PrimitivePad.getAll();
    const matched = allPads.filter((p) => {
      const pid =
        safeReadState(p, 'ParentComponentPrimitiveId') ??
        safeReadState(p, 'ComponentPrimitiveId') ??
        safeReadState(p, 'ParentPrimitiveId') ??
        safeReadState(p, 'FootprintPrimitiveId') ??
        safeReadState(p, 'ParentId');
      return typeof pid === 'string' && pid === componentId;
    });
    return { pads: matched, available: true, source: 'pcb_PrimitivePad.getAll' };
  }
  return { pads: [], available: false };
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
  const dryRun = params?.dryRun === true;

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
          if (dryRun) {
            results.push({
              index,
              op: op.op,
              status: 'ok',
              primitiveId: targetId,
              detail: `dry_run: move_component ${op.ref ?? targetId} -> (${op.x}, ${op.y})`,
              durationMs: Date.now() - opT0,
            });
            break;
          }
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

        case 'swap_bom_code': {
          const pcbComp = eda.pcb_PrimitiveComponent;
          if (!pcbComp) throw new Error('PCB_PrimitiveComponent unavailable');
          if (!dryRun && !pcbComp.modify) throw new Error('PCB_PrimitiveComponent.modify unavailable');
          const targetId = await resolveCompId(op.id, op.ref);
          if (op.expectedPadCount !== undefined) {
            const padRes = await getPadsForComponent(eda, targetId);
            if (!padRes.available) {
              throw new Error(
                'PAD_API_UNAVAILABLE: cannot verify expectedPadCount (no getAllPadsByPrimitiveId, comp.getAllPins, or pcb_PrimitivePad.getAll)',
              );
            }
            if (padRes.pads.length !== op.expectedPadCount) {
              throw new Error(
                `PAD_COUNT_MISMATCH: ${op.ref ?? targetId} has ${padRes.pads.length} pad(s), expected ${op.expectedPadCount} (via ${padRes.source})`,
              );
            }
          }
          let prevProps: Record<string, unknown> | null = null;
          if (pcbComp.get) {
            const cur = await pcbComp.get(targetId).catch(() => null);
            if (cur) {
              prevProps = {
                supplierId: safeReadState(cur, 'SupplierId'),
                manufacturerId: safeReadState(cur, 'ManufacturerId'),
                manufacturer: safeReadState(cur, 'Manufacturer'),
                name: safeReadState(cur, 'Name'),
                value: safeReadState(cur, 'Value'),
              };
            }
          }
          if (dryRun) {
            results.push({
              index,
              op: op.op,
              status: 'ok',
              primitiveId: targetId,
              detail: `dry_run: swap_bom_code ${op.ref ?? targetId} -> ${op.lcsc}`,
              data: { lcsc: op.lcsc, mpn: op.mpn, value: op.value, prevProps },
              durationMs: Date.now() - opT0,
            });
            break;
          }
          const nextProps: Record<string, unknown> = {
            ...(prevProps ?? {}),
            supplierId: op.lcsc,
            ...(op.mpn !== undefined ? { manufacturerId: op.mpn } : {}),
            ...(op.manufacturer !== undefined ? { manufacturer: op.manufacturer } : {}),
            ...(op.value !== undefined ? { value: op.value, name: op.value } : {}),
          };
          const res = await pcbComp.modify!(targetId, nextProps);
          if (res === false) throw new Error(`swap_bom_code modify(${targetId}) returned false`);
          const rIdx = results.length;
          results.push({
            index,
            op: op.op,
            status: 'ok',
            primitiveId: targetId,
            detail: `swapped ${op.ref ?? targetId} -> ${op.lcsc}${op.mpn ? ` (${op.mpn})` : ''}`,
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

        case 'replace_footprint': {
          const pcbComp = eda.pcb_PrimitiveComponent;
          if (!pcbComp) throw new Error('PCB_PrimitiveComponent unavailable');
          const oldId = await resolveCompId(op.id, op.ref);
          const cur = pcbComp.get ? await pcbComp.get(oldId).catch(() => null) : null;
          const oldX = typeof safeReadState(cur, 'X') === 'number' ? (safeReadState(cur, 'X') as number) : 0;
          const oldY = typeof safeReadState(cur, 'Y') === 'number' ? (safeReadState(cur, 'Y') as number) : 0;
          const oldRot =
            typeof safeReadState(cur, 'Rotation') === 'number'
              ? (safeReadState(cur, 'Rotation') as number)
              : 0;
          const oldLayer =
            typeof safeReadState(cur, 'Layer') === 'number' ? (safeReadState(cur, 'Layer') as number) : 1;
          const oldRef =
            typeof safeReadState(cur, 'Designator') === 'string'
              ? (safeReadState(cur, 'Designator') as string)
              : op.ref;

          const targetX = op.x ?? oldX;
          const targetY = op.y ?? oldY;
          const targetRot = op.rotation ?? oldRot;
          const targetLayer = op.layer ?? oldLayer;

          const oldPadRes = await getPadsForComponent(eda, oldId);
          if (!oldPadRes.available) {
            throw new Error(
              'PAD_API_UNAVAILABLE: cannot read old component pads for pinRemap (refusing silent net loss)',
            );
          }
          const oldPads = oldPadRes.pads;
          const oldPadNets = new Map<string, string>();
          for (const p of oldPads) {
            const pNum = String(safeReadState(p, 'PadNumber') ?? '').trim();
            const pNet = safeReadState(p, 'Net');
            if (pNum && typeof pNet === 'string' && pNet.trim().length > 0) {
              oldPadNets.set(pNum, pNet.trim());
            }
          }

          const mappedNets: Record<string, string> = {};
          const unmappedPins: string[] = [];
          for (const [oldPin, net] of oldPadNets.entries()) {
            const newPin = op.pinRemap[oldPin];
            if (!newPin || newPin.trim().length === 0) {
              unmappedPins.push(`${oldPin}(${net})`);
            } else {
              mappedNets[newPin.trim()] = net;
            }
          }

          if (unmappedPins.length > 0 && !op.allowUnmappedOldPins) {
            throw new Error(`UNMAPPED_CONNECTED_PINS: ${unmappedPins.join(', ')}`);
          }

          if (dryRun) {
            results.push({
              index,
              op: op.op,
              status: 'ok',
              primitiveId: oldId,
              detail: `dry_run: replace_footprint ${oldRef ?? oldId} -> ${op.device.uuid}`,
              data: {
                oldId,
                ref: oldRef,
                targetPos: { x: targetX, y: targetY, rotation: targetRot, layer: targetLayer },
                mappedNets,
                unmappedPins,
              },
              durationMs: Date.now() - opT0,
            });
            break;
          }

          if (!pcbComp.create) throw new Error('PCB_PrimitiveComponent.create unavailable');
          if (!pcbComp.delete) throw new Error('PCB_PrimitiveComponent.delete unavailable');

          const created = await pcbComp.create(
            op.device,
            targetLayer,
            targetX,
            targetY,
            targetRot,
          );
          if (!created) throw new Error('PCB_PrimitiveComponent.create returned null/false');
          const newId = extractPrimitiveId(created);
          if (!newId) throw new Error('Newly created component missing primitiveId');

          let oldDeleted = false;
          const rIdx = results.length;
          undoStack.push({
            resultIdx: rIdx,
            undo: async () => {
              await pcbComp.delete!([newId]);
              if (oldDeleted) {
                throw new Error(
                  `rollback deleted new component ${newId}, but old component ${oldId} was already removed and must be restored manually/from save`,
                );
              }
            },
          });

          if (oldRef && pcbComp.modify) {
            await pcbComp.modify(newId, { designator: oldRef });
          }

          const remappedPads: string[] = [];
          const unremappedPads: string[] = [];
          const newPadRes = await getPadsForComponent(eda, newId);
          const newPads = newPadRes.pads;
          const newPadByNum = new Map<string, string>();
          for (const np of newPads) {
            const npNum = String(safeReadState(np, 'PadNumber') ?? '').trim();
            const npId = extractPrimitiveId(np);
            if (npNum && npId) newPadByNum.set(npNum, npId);
          }

          for (const [newPin, net] of Object.entries(mappedNets)) {
            const npId = newPadByNum.get(newPin);
            if (!npId || !eda.pcb_PrimitivePad?.modify) {
              unremappedPads.push(`${newPin}(${net})`);
              continue;
            }
            const modRes = await eda.pcb_PrimitivePad.modify(npId, { net });
            if (modRes === false) {
              unremappedPads.push(`${newPin}(${net})`);
            } else {
              remappedPads.push(`${newPin}->${net}`);
            }
          }

          const delRes = await pcbComp.delete([oldId]);
          if (delRes === false) throw new Error(`PCB_PrimitiveComponent.delete(${oldId}) returned false`);
          oldDeleted = true;

          results.push({
            index,
            op: op.op,
            status: 'ok',
            primitiveId: newId,
            detail: `replaced ${oldRef ?? oldId} -> ${newId} (remapped=${remappedPads.length}, unremapped=${unremappedPads.length})`,
            data: { oldId, newId, ref: oldRef, remappedPads, unremappedPads, unmappedPins },
            durationMs: Date.now() - opT0,
          });
          break;
        }

        case 'cleanup_silk': {
          const pcbStr = eda.pcb_PrimitiveString;
          if (!pcbStr) throw new Error('PCB_PrimitiveString unavailable');
          if (!dryRun && !pcbStr.modify) throw new Error('PCB_PrimitiveString.modify unavailable');

          const clearanceMil = op.minPadClearanceMil ?? 6;
          const abortOnViolation = op.abortOnClearanceViolation !== false;

          const padBoxes: Array<{ layerKey: 'top' | 'bottom' | 'both'; box: BBox; label: string }> = [];
          if (clearanceMil > 0 && eda.pcb_PrimitivePad?.getAll) {
            const rawPads = await eda.pcb_PrimitivePad.getAll();
            for (const p of rawPads) {
              const px = safeReadState(p, 'X');
              const py = safeReadState(p, 'Y');
              if (typeof px !== 'number' || typeof py !== 'number') continue;
              const pw = typeof safeReadState(p, 'Width') === 'number' ? (safeReadState(p, 'Width') as number) : 20;
              const ph = typeof safeReadState(p, 'Height') === 'number' ? (safeReadState(p, 'Height') as number) : 20;
              const pLayer = safeReadState(p, 'Layer');
              const layerKey: 'top' | 'bottom' | 'both' =
                pLayer === 1 ? 'top' : pLayer === 2 ? 'bottom' : 'both';
              const pNum = String(safeReadState(p, 'PadNumber') ?? '');
              padBoxes.push({
                layerKey,
                box: {
                  minX: px - pw / 2 - clearanceMil,
                  maxX: px + pw / 2 + clearanceMil,
                  minY: py - ph / 2 - clearanceMil,
                  maxY: py + ph / 2 + clearanceMil,
                },
                label: pNum || extractPrimitiveId(p) || 'pad',
              });
            }
          }

          let allStrings: unknown[] | null = null;
          let allCompsCache: unknown[] | null = null;
          const loadComps = async (): Promise<unknown[]> => {
            if (!allCompsCache) {
              allCompsCache = eda.pcb_PrimitiveComponent?.getAll
                ? await eda.pcb_PrimitiveComponent.getAll()
                : [];
            }
            return allCompsCache;
          };
          const findStringOrDesignatorByRef = async (
            ref: string,
          ): Promise<
            | { target: 'string'; id: string; raw: unknown }
            | { target: 'component_designator'; id: string; raw: unknown; xKey: string; yKey: string }
            | null
          > => {
            if (!allStrings) {
              allStrings = pcbStr.getAll ? await pcbStr.getAll() : [];
            }
            const refU = ref.trim().toUpperCase();
            const comps = await loadComps();
            let matchedComp: { id: string; raw: unknown } | null = null;
            for (const c of comps) {
              const des = String(safeReadState(c, 'Designator') ?? '').trim().toUpperCase();
              const cid = extractPrimitiveId(c);
              if (cid && des === refU) {
                matchedComp = { id: cid, raw: c };
                break;
              }
            }

            for (const s of allStrings) {
              const txt = String(safeReadState(s, 'Text') ?? safeReadState(s, 'Content') ?? '')
                .trim()
                .toUpperCase();
              const compDes = String(safeReadState(s, 'ComponentDesignator') ?? '')
                .trim()
                .toUpperCase();
              const parentIdRaw =
                safeReadState(s, 'ComponentPrimitiveId') ?? safeReadState(s, 'ParentPrimitiveId');
              const sid = extractPrimitiveId(s);
              if (
                sid &&
                (txt === refU ||
                  compDes === refU ||
                  (matchedComp && typeof parentIdRaw === 'string' && parentIdRaw === matchedComp.id))
              ) {
                return { target: 'string', id: sid, raw: s };
              }
            }

            if (matchedComp) {
              const hasNameXY =
                safeReadState(matchedComp.raw, 'NameX') !== undefined ||
                safeReadState(matchedComp.raw, 'NameY') !== undefined;
              const hasDesXY =
                safeReadState(matchedComp.raw, 'DesignatorX') !== undefined ||
                safeReadState(matchedComp.raw, 'DesignatorY') !== undefined;
              if (eda.pcb_PrimitiveComponent?.modify && (hasNameXY || hasDesXY)) {
                return {
                  target: 'component_designator',
                  id: matchedComp.id,
                  raw: matchedComp.raw,
                  xKey: hasNameXY ? 'nameX' : 'designatorX',
                  yKey: hasNameXY ? 'nameY' : 'designatorY',
                };
              }
              throw new Error(
                `FOOTPRINT_DESIGNATOR_UNSUPPORTED_RUNTIME: component "${ref}" exists, but EasyEDA runtime does not expose its footprint-bound designator as a movable PCB_PrimitiveString or NameX/NameY property`,
              );
            }
            return null;
          };

          const resolvedMoves: Array<{
            move: (typeof op.moves)[number];
            target: 'string' | 'component_designator';
            id: string;
            raw: unknown;
            xKey?: string;
            yKey?: string;
            effectiveLayer: number;
          }> = [];
          const violations: string[] = [];

          for (const move of op.moves) {
            let sid = move.id;
            let raw: unknown = null;
            let target: 'string' | 'component_designator' = 'string';
            let xKey: string | undefined;
            let yKey: string | undefined;
            if (!sid) {
              if (!move.ref) throw new Error('cleanup_silk move requires id or ref');
              const hit = await findStringOrDesignatorByRef(move.ref);
              if (!hit) throw new Error(`PCB silk string for ref "${move.ref}" not found`);
              target = hit.target;
              sid = hit.id;
              raw = hit.raw;
              if (hit.target === 'component_designator') {
                xKey = hit.xKey;
                yKey = hit.yKey;
              }
            } else if (pcbStr.get) {
              raw = await pcbStr.get(sid).catch(() => null);
            }
            const curLayer = safeReadState(raw, 'Layer');
            const effectiveLayer =
              move.layer ?? (typeof curLayer === 'number' ? curLayer : 3);
            const silkSide: 'top' | 'bottom' =
              effectiveLayer === 2 || effectiveLayer === 4 ? 'bottom' : 'top';

            for (const pb of padBoxes) {
              if (pb.layerKey !== 'both' && pb.layerKey !== silkSide) continue;
              if (
                move.x >= pb.box.minX &&
                move.x <= pb.box.maxX &&
                move.y >= pb.box.minY &&
                move.y <= pb.box.maxY
              ) {
                violations.push(
                  `${move.ref ?? sid}@(${move.x},${move.y}) violates ${clearanceMil}mil clearance to pad ${pb.label}`,
                );
                break;
              }
            }
            resolvedMoves.push({ move, target, id: sid, raw, xKey, yKey, effectiveLayer });
          }

          if (violations.length > 0 && abortOnViolation) {
            throw new Error(`SILK_PAD_CLEARANCE_VIOLATION: ${violations.join('; ')}`);
          }

          if (dryRun) {
            results.push({
              index,
              op: op.op,
              status: 'ok',
              detail: `dry_run: validated ${resolvedMoves.length} silk move(s), ${violations.length} clearance warning(s)`,
              data: { count: resolvedMoves.length, violations },
              durationMs: Date.now() - opT0,
            });
            break;
          }

          const movedUndo: Array<() => Promise<void>> = [];
          for (const item of resolvedMoves) {
            if (item.target === 'component_designator') {
              const xK = item.xKey!;
              const yK = item.yKey!;
              const rotKey = xK === 'nameX' ? 'nameRotation' : 'designatorRotation';
              const visKey = xK === 'nameX' ? 'nameVisible' : 'designatorVisible';
              const prevX = safeReadState(item.raw, xK.charAt(0).toUpperCase() + xK.slice(1));
              const prevY = safeReadState(item.raw, yK.charAt(0).toUpperCase() + yK.slice(1));
              const prevRot = safeReadState(item.raw, rotKey.charAt(0).toUpperCase() + rotKey.slice(1));
              const prevVis = safeReadState(item.raw, visKey.charAt(0).toUpperCase() + visKey.slice(1));
              const prevProps: Record<string, unknown> = {
                ...(prevX !== undefined ? { [xK]: prevX } : {}),
                ...(prevY !== undefined ? { [yK]: prevY } : {}),
                ...(prevRot !== undefined ? { [rotKey]: prevRot } : {}),
                ...(prevVis !== undefined ? { [visKey]: prevVis } : {}),
              };
              const nextProps: Record<string, unknown> = {
                [xK]: item.move.x,
                [yK]: item.move.y,
                ...(item.move.rotation !== undefined ? { [rotKey]: item.move.rotation } : {}),
                ...(item.move.visible !== undefined ? { [visKey]: item.move.visible } : {}),
              };
              const modRes = await eda.pcb_PrimitiveComponent!.modify!(item.id, nextProps);
              if (modRes === false) {
                throw new Error(`PCB_PrimitiveComponent.modify(${item.id}) designator move returned false`);
              }
              if (Object.keys(prevProps).length > 0) {
                movedUndo.push(async () => {
                  await eda.pcb_PrimitiveComponent!.modify!(item.id, prevProps);
                });
              }
              continue;
            }
            const prevProps = item.raw
              ? {
                  text: safeReadState(item.raw, 'Text') ?? safeReadState(item.raw, 'Content'),
                  x: safeReadState(item.raw, 'X'),
                  y: safeReadState(item.raw, 'Y'),
                  rotation: safeReadState(item.raw, 'Rotation'),
                  layer: safeReadState(item.raw, 'Layer'),
                  fontSize: safeReadState(item.raw, 'FontSize'),
                  lineWidth: safeReadState(item.raw, 'LineWidth'),
                  visible: safeReadState(item.raw, 'Visible'),
                }
              : null;
            const nextProps: Record<string, unknown> = {
              ...(prevProps ?? {}),
              x: item.move.x,
              y: item.move.y,
              ...(item.move.rotation !== undefined ? { rotation: item.move.rotation } : {}),
              ...(item.move.layer !== undefined ? { layer: item.move.layer } : {}),
              ...(item.move.fontSize !== undefined ? { fontSize: item.move.fontSize } : {}),
              ...(item.move.lineWidth !== undefined ? { lineWidth: item.move.lineWidth } : {}),
              ...(item.move.visible !== undefined ? { visible: item.move.visible } : {}),
            };
            const modRes = await pcbStr.modify!(item.id, nextProps);
            if (modRes === false) {
              throw new Error(`PCB_PrimitiveString.modify(${item.id}) returned false`);
            }
            if (prevProps) {
              movedUndo.push(async () => {
                await pcbStr.modify!(item.id, prevProps);
              });
            }
          }

          const rIdx = results.length;
          results.push({
            index,
            op: op.op,
            status: 'ok',
            detail: `moved ${resolvedMoves.length} silk item(s)${violations.length > 0 ? ` (${violations.length} clearance warning(s))` : ''}`,
            data: { count: resolvedMoves.length, violations },
            durationMs: Date.now() - opT0,
          });
          if (movedUndo.length > 0) {
            undoStack.push({
              resultIdx: rIdx,
              undo: async () => {
                for (let u = movedUndo.length - 1; u >= 0; u--) {
                  await movedUndo[u]();
                }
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
          if (dryRun) {
            results.push({
              index,
              op: op.op,
              status: 'ok',
              detail: `dry_run: delete ${op.ids.length} ${op.kind}(s)`,
              durationMs: Date.now() - opT0,
            });
            break;
          }
          const getAllFn = (api as { getAll?: () => Promise<unknown[]> }).getAll;
          if (typeof getAllFn === 'function') {
            const allBefore = await getAllFn.call(api).catch(() => null);
            if (Array.isArray(allBefore)) {
              const existingIds = new Set<string>();
              for (const entry of allBefore) {
                const eid = extractPrimitiveId(entry);
                if (eid) existingIds.add(eid);
              }
              const missingIds = op.ids.filter((id) => !existingIds.has(id));
              if (missingIds.length > 0) {
                throw new Error(
                  `PRIMITIVE_NOT_FOUND: PCB ${op.kind} primitive(s) not found: ${missingIds.join(', ')}`,
                );
              }
            }
          }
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
          if (dryRun) {
            results.push({
              index,
              op: op.op,
              status: 'ok',
              detail: `dry_run: add_track ${op.net} L${op.layer}`,
              durationMs: Date.now() - opT0,
            });
            break;
          }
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
          if (dryRun) {
            results.push({
              index,
              op: op.op,
              status: 'ok',
              detail: `dry_run: add_via ${op.net}`,
              durationMs: Date.now() - opT0,
            });
            break;
          }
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
          if (dryRun) {
            results.push({
              index,
              op: op.op,
              status: 'ok',
              detail: `dry_run: add_text "${op.text}"`,
              durationMs: Date.now() - opT0,
            });
            break;
          }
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
          if (dryRun) {
            results.push({
              index,
              op: op.op,
              status: 'ok',
              primitiveId: op.id,
              detail: `dry_run: modify_text ${op.id}`,
              durationMs: Date.now() - opT0,
            });
            break;
          }
          let prevProps: Record<string, unknown> | null = null;
          if (pcbStr.get) {
            const cur = await pcbStr.get(op.id).catch(() => null);
            if (!cur) {
              throw new Error(`PRIMITIVE_NOT_FOUND: PCB text primitive "${op.id}" not found`);
            }
            prevProps = {
              text: safeReadState(cur, 'Text') ?? safeReadState(cur, 'Content'),
              x: safeReadState(cur, 'X'),
              y: safeReadState(cur, 'Y'),
              rotation: safeReadState(cur, 'Rotation'),
              mirror: safeReadState(cur, 'Mirror'),
              layer: safeReadState(cur, 'Layer'),
            };
          } else if (typeof pcbStr.getAll === 'function') {
            const allStrings = await pcbStr.getAll().catch(() => null);
            if (Array.isArray(allStrings)) {
              const cur = allStrings.find((s) => extractPrimitiveId(s) === op.id);
              if (!cur) {
                throw new Error(`PRIMITIVE_NOT_FOUND: PCB text primitive "${op.id}" not found`);
              }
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

          if (dryRun) {
            results.push({
              index,
              op: op.op,
              status: 'ok',
              detail: `dry_run: delete ${targetIds.length} teardrop region(s)`,
              data: { candidateIds: targetIds, count: targetIds.length },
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
  const applied = !dryRun && (failedCount === 0 || (!rollbackOnError && okCount > 0));

  // Execute post-batch hooks ONLY when batch succeeded and not dryRun; hook failures NEVER trigger rollback.
  let hookResults: PcbBatchHookResult[] | undefined;
  let boardSaved = false;
  const pendingHooks: string[] = [];
  if (!dryRun && failedCount === 0 && requestedHooks.length > 0) {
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
  const status = dryRun
    ? batchOk
      ? 'dry_run'
      : 'failed'
    : !batchOk
      ? rolledBackCount > 0
        ? 'rolled_back'
        : 'failed'
      : pendingHooks.length > 0
        ? 'partial'
        : 'ok';

  return {
    ok: batchOk,
    status,
    ...(dryRun ? { dryRun: true } : {}),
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
