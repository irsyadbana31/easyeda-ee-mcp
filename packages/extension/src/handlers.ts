import {
  GRID_UNIT,
  snapToGrid,
  type BridgeMethod,
  type IndexedPcbBatchOp,
  type LayoutResult,
  type LiveNetFlag,
  type LiveNetPort,
  type LiveSchematicSnapshot,
  type LiveText,
  type LiveWire,
  type MeasuredSymbolGeometry,
  type PcbBatchApplyResult,
  type PcbBatchOp,
  type PcbBatchOpResult,
  type PlacedComponent,
  type PlacedPin,
  type SchematicBlueprint,
  type SymbolGeometryMap,
  type SymbolPinOffset,
} from '@easyeda-ee-mcp/shared';
import {
  layoutFromValidatedBlueprint,
  routeNets,
} from '@easyeda-ee-mcp/ee-layout';
import { runLayoutLint } from '@easyeda-ee-mcp/ee-verifier';
import type { EdaPinInfo, EdaRuntime } from './edaTypes.js';

function mapDocumentType(code?: number): 'schematic' | 'pcb' | 'none' {
  if (code === 1) return 'schematic';
  if (code === 3) return 'pcb';
  return 'none';
}

function safeReadState(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  const rec = obj as Record<string, unknown>;
  const lower = key.length > 0 ? key.charAt(0).toLowerCase() + key.slice(1) : key;

  const getter = rec[`getState_${key}`];
  if (typeof getter === 'function') {
    try {
      const val = (getter as () => unknown).call(obj);
      if (val !== undefined) return val;
    } catch {
      // ignore
    }
  }

  if (typeof rec.getState === 'function') {
    try {
      const st = (rec.getState as () => unknown).call(obj);
      if (st && typeof st === 'object') {
        const sRec = st as Record<string, unknown>;
        if (key in sRec && sRec[key] !== undefined) return sRec[key];
        if (lower in sRec && sRec[lower] !== undefined) return sRec[lower];
      }
    } catch {
      // ignore
    }
  }

  if (rec.state && typeof rec.state === 'object') {
    const sRec = rec.state as Record<string, unknown>;
    if (key in sRec && sRec[key] !== undefined) return sRec[key];
    if (lower in sRec && sRec[lower] !== undefined) return sRec[lower];
  }

  if (lower in rec && rec[lower] !== undefined) return rec[lower];
  if (key in rec && rec[key] !== undefined) return rec[key];
  return undefined;
}

function extractPrimitiveId(obj: unknown): string | undefined {
  const direct = safeReadState(obj, 'PrimitiveId') ?? safeReadState(obj, 'Uuid');
  return typeof direct === 'string' && direct.length > 0 ? direct : undefined;
}

function normalizePin(raw: unknown): EdaPinInfo & { rotation?: number; isNative: boolean } {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const isNative =
    typeof rec.getState_PinNumber === 'function' ||
    typeof rec.getState === 'function' ||
    (rec.state !== undefined && typeof rec.state === 'object');

  const primitiveId = extractPrimitiveId(raw) ?? '';
  const pinNumber = String(safeReadState(raw, 'PinNumber') ?? '');
  const pinName = String(safeReadState(raw, 'PinName') ?? pinNumber);
  const rawX = safeReadState(raw, 'X');
  const rawY = safeReadState(raw, 'Y');
  const rawRot = safeReadState(raw, 'Rotation');

  return {
    primitiveId,
    pinNumber,
    pinName,
    x: typeof rawX === 'number' ? rawX : 0,
    y: typeof rawY === 'number' ? rawY : 0,
    rotation: typeof rawRot === 'number' ? rawRot : undefined,
    isNative,
  };
}

function normalizeComponent(raw: unknown) {
  const primitiveId = extractPrimitiveId(raw) ?? '';
  const designator = safeReadState(raw, 'Designator');
  const name = safeReadState(raw, 'Name');
  const x = safeReadState(raw, 'X');
  const y = safeReadState(raw, 'Y');
  const rotation = safeReadState(raw, 'Rotation');
  const supplierId = safeReadState(raw, 'SupplierId');
  const manufacturerId = safeReadState(raw, 'ManufacturerId');
  const compType = safeReadState(raw, 'ComponentType');
  return {
    primitiveId,
    designator: typeof designator === 'string' ? designator : undefined,
    name: typeof name === 'string' ? name : undefined,
    x: typeof x === 'number' ? x : 0,
    y: typeof y === 'number' ? y : 0,
    rotation: typeof rotation === 'number' ? rotation : undefined,
    supplierId: typeof supplierId === 'string' ? supplierId : undefined,
    manufacturerId: typeof manufacturerId === 'string' ? manufacturerId : undefined,
    componentType: typeof compType === 'string' ? compType : undefined,
  };
}

function inferPinSide(
  pin: { x: number; y: number; rotation?: number; isNative: boolean },
  center: { x: number; y: number },
  fallbackSide: PlacedPin['side'],
): PlacedPin['side'] {
  if (pin.isNative && typeof pin.rotation === 'number') {
    const norm = ((Math.round(pin.rotation / 90) * 90) % 360 + 360) % 360;
    if (norm === 0) return 'right';
    if (norm === 180) return 'left';
    if (norm === 90) return 'top';
    if (norm === 270) return 'bottom';
  }
  const dx = pin.x - center.x;
  const dy = pin.y - center.y;
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return fallbackSide;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx < 0 ? 'left' : 'right';
  }
  if (pin.isNative) {
    return dy >= 0 ? 'top' : 'bottom';
  }
  return dy <= 0 ? 'top' : 'bottom';
}

function splitWireAtJunctions(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  junctions: Array<{ x: number; y: number }>,
): number[][] {
  if (x1 === x2) {
    const minY = Math.min(y1, y2);
    const maxY = Math.max(y1, y2);
    const splits = junctions
      .filter((j) => j.x === x1 && j.y > minY && j.y < maxY)
      .map((j) => j.y)
      .sort((a, b) => a - b);
    if (splits.length === 0) return [[x1, y1, x2, y2]];
    const pts = [minY, ...Array.from(new Set(splits)), maxY];
    const out: number[][] = [];
    for (let i = 0; i < pts.length - 1; i++) {
      out.push([x1, pts[i], x1, pts[i + 1]]);
    }
    return out;
  }
  if (y1 === y2) {
    const minX = Math.min(x1, x2);
    const maxX = Math.max(x1, x2);
    const splits = junctions
      .filter((j) => j.y === y1 && j.x > minX && j.x < maxX)
      .map((j) => j.x)
      .sort((a, b) => a - b);
    if (splits.length === 0) return [[x1, y1, x2, y2]];
    const pts = [minX, ...Array.from(new Set(splits)), maxX];
    const out: number[][] = [];
    for (let i = 0; i < pts.length - 1; i++) {
      out.push([pts[i], y1, pts[i + 1], y1]);
    }
    return out;
  }
  return [[x1, y1, x2, y2]];
}

function summarizeCheckResult(result: unknown): {
  ok: boolean;
  violationCount: number;
} {
  if (result === false) return { ok: false, violationCount: 1 };
  if (Array.isArray(result)) {
    return { ok: result.length === 0, violationCount: result.length };
  }
  if (result && typeof result === 'object') {
    const obj = result as Record<string, unknown>;
    if (obj.passed === false) {
      const count = typeof obj.errorCount === 'number' ? obj.errorCount : 1;
      return { ok: false, violationCount: count };
    }
    if (typeof obj.errorCount === 'number' && obj.errorCount > 0) {
      return { ok: false, violationCount: obj.errorCount };
    }
    if (Array.isArray(obj.errors) && obj.errors.length > 0) {
      return { ok: false, violationCount: obj.errors.length };
    }
  }
  return { ok: true, violationCount: 0 };
}

async function serializeExportFile(
  raw: unknown,
  format: string,
): Promise<Record<string, unknown>> {
  if (raw && typeof raw === 'object') {
    const blobLike = raw as {
      name?: string;
      size?: number;
      type?: string;
      text?: () => Promise<string>;
      arrayBuffer?: () => Promise<ArrayBuffer>;
    };
    if (typeof blobLike.arrayBuffer === 'function' || typeof blobLike.text === 'function') {
      const fileName = blobLike.name ?? `export.${format}`;
      const sizeBytes = typeof blobLike.size === 'number' ? blobLike.size : 0;
      if ((format === 'bom' || format === 'netlist') && typeof blobLike.text === 'function') {
        const text = await blobLike.text();
        return { fileName, sizeBytes: sizeBytes || text.length, mimeType: blobLike.type, text };
      }
      if (typeof blobLike.arrayBuffer === 'function') {
        const buf = Buffer.from(await blobLike.arrayBuffer());
        return {
          fileName,
          sizeBytes: sizeBytes || buf.length,
          mimeType: blobLike.type,
          base64: buf.toString('base64'),
        };
      }
    }
  }
  return { raw };
}

function extractPageUuid(raw: unknown): string | undefined {
  if (!raw) return undefined;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const id = extractPageUuid(item);
      if (id) return id;
    }
    return undefined;
  }
  const direct =
    safeReadState(raw, 'Uuid') ??
    safeReadState(raw, 'DocumentUuid') ??
    safeReadState(raw, 'PageUuid');
  return typeof direct === 'string' && direct.length > 0 ? direct : undefined;
}

async function readCurrentDocInfo(eda: EdaRuntime) {
  const fromSelect = eda.dmt_SelectControl?.getCurrentDocumentInfo
    ? await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => null)
    : null;
  if (fromSelect && (fromSelect.uuid || fromSelect.documentType)) return fromSelect;
  const fromEditor = eda.dmt_EditorControl?.getCurrentDocumentInfo
    ? await eda.dmt_EditorControl.getCurrentDocumentInfo().catch(() => null)
    : null;
  return fromEditor ?? fromSelect;
}

async function ensureActiveSchematicPage(
  eda: EdaRuntime,
): Promise<{ activated: boolean; pageUuid?: string }> {
  const docInfo = await readCurrentDocInfo(eda);
  if (docInfo?.documentType === 1 && docInfo.uuid) {
    return { activated: false, pageUuid: docInfo.uuid };
  }

  let pageUuid: string | undefined;
  if (eda.dmt_Schematic?.getCurrentSchematicPageInfo) {
    const cur = await eda.dmt_Schematic.getCurrentSchematicPageInfo().catch(() => null);
    pageUuid = extractPageUuid(cur);
  }
  if (!pageUuid && eda.dmt_Schematic?.getAllSchematicPagesInfo) {
    const all = await eda.dmt_Schematic.getAllSchematicPagesInfo().catch(() => null);
    pageUuid = extractPageUuid(all);
  }

  if (pageUuid && eda.dmt_EditorControl?.openDocument) {
    await eda.dmt_EditorControl.openDocument(pageUuid);
    return { activated: true, pageUuid };
  }
  return { activated: false, pageUuid };
}

async function ensureActivePcbDocument(
  eda: EdaRuntime,
): Promise<{ activated: boolean; pcbUuid?: string }> {
  const docInfo = await readCurrentDocInfo(eda);
  if (docInfo?.documentType === 3 && docInfo.uuid) {
    return { activated: false, pcbUuid: docInfo.uuid };
  }

  let pcbUuid: string | undefined;
  if (eda.dmt_Pcb?.getCurrentPcbInfo) {
    const cur = await eda.dmt_Pcb.getCurrentPcbInfo().catch(() => null);
    pcbUuid = extractPageUuid(cur);
  }
  if (!pcbUuid && eda.dmt_Pcb?.getAllPcbsInfo) {
    const all = await eda.dmt_Pcb.getAllPcbsInfo().catch(() => null);
    pcbUuid = extractPageUuid(all);
  }

  if (pcbUuid && eda.dmt_EditorControl?.openDocument) {
    await eda.dmt_EditorControl.openDocument(pcbUuid);
    return { activated: true, pcbUuid };
  }
  return { activated: false, pcbUuid };
}

export async function getEditorStatus(eda: EdaRuntime) {
  const version = eda.sys_Environment?.getEditorCurrentVersion
    ? await eda.sys_Environment.getEditorCurrentVersion()
    : undefined;
  const docInfo = await readCurrentDocInfo(eda);
  let projectName = docInfo?.projectName;
  if (!projectName && eda.dmt_Project?.getCurrentProjectInfo) {
    const proj = await eda.dmt_Project.getCurrentProjectInfo().catch(() => null);
    projectName = proj?.name;
  }

  const documentType = mapDocumentType(docInfo?.documentType);
  let availableSchematicPages: number | undefined;
  if (documentType === 'none' && eda.dmt_Schematic?.getAllSchematicPagesInfo) {
    const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo().catch(() => null);
    if (Array.isArray(pages)) availableSchematicPages = pages.length;
  }

  return {
    easyedaVersion: version,
    projectName,
    documentType,
    documentUuid: docInfo?.uuid,
    ...(availableSchematicPages !== undefined ? { availableSchematicPages } : {}),
  };
}

export async function handleBridgeRequest(
  eda: EdaRuntime,
  method: BridgeMethod,
  params?: Record<string, unknown>,
): Promise<unknown> {
  switch (method) {
    case 'status.get': {
      return getEditorStatus(eda);
    }

    case 'schematic.read_snapshot': {
      await ensureActiveSchematicPage(eda);
      const rawComps = eda.sch_PrimitiveComponent?.getAll
        ? await eda.sch_PrimitiveComponent.getAll()
        : [];
      const rawWires = eda.sch_PrimitiveWire?.getAll
        ? await eda.sch_PrimitiveWire.getAll()
        : [];

      const hasNetFlags = typeof eda.sch_PrimitiveNetFlag?.getAll === 'function';
      const hasNetPorts = typeof eda.sch_PrimitiveNetPort?.getAll === 'function';
      const hasTexts = typeof eda.sch_PrimitiveText?.getAll === 'function';

      const rawFlags = hasNetFlags ? await eda.sch_PrimitiveNetFlag!.getAll!() : [];
      const rawPorts = hasNetPorts ? await eda.sch_PrimitiveNetPort!.getAll!() : [];
      const rawTexts = hasTexts ? await eda.sch_PrimitiveText!.getAll!() : [];
      const rawJunctions = eda.sch_PrimitiveJunction?.getAll
        ? await eda.sch_PrimitiveJunction.getAll()
        : [];
      const rawNoConnects = eda.sch_PrimitiveNoConnect?.getAll
        ? await eda.sch_PrimitiveNoConnect.getAll()
        : [];

      const detailedComponents = [];
      for (const rawComp of rawComps) {
        const comp = normalizeComponent(rawComp);
        const rawPins =
          eda.sch_PrimitiveComponent?.getAllPinsByPrimitiveId && comp.primitiveId
            ? await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(comp.primitiveId)
            : [];
        const pins = rawPins.map(normalizePin);
        const xs = pins.map((p) => p.x);
        const ys = pins.map((p) => p.y);
        const bbox =
          pins.length > 0
            ? {
                x: Math.min(...xs),
                y: Math.min(...ys),
                width: Math.max(10, Math.max(...xs) - Math.min(...xs)),
                height: Math.max(10, Math.max(...ys) - Math.min(...ys)),
              }
            : { x: comp.x - 10, y: comp.y - 10, width: 20, height: 20 };

        detailedComponents.push({
          ...comp,
          ref: comp.designator ?? comp.name ?? comp.primitiveId,
          value: comp.name ?? '',
          lcsc: comp.supplierId,
          bbox,
          pins: pins.map((p) => ({
            number: p.pinNumber,
            name: p.pinName,
            x: p.x,
            y: p.y,
            rotation: p.rotation,
          })),
        });
      }

      const wires: LiveWire[] = rawWires.map((rw) => {
        const line = safeReadState(rw, 'Line') ?? safeReadState(rw, 'Points') ?? [];
        const net = safeReadState(rw, 'Net');
        return {
          points: Array.isArray(line) ? (line.filter((n) => typeof n === 'number') as number[]) : [],
          net: typeof net === 'string' ? net : undefined,
        };
      });

      const netFlags: LiveNetFlag[] = rawFlags.map((rf) => {
        const id = String(safeReadState(rf, 'Identification') ?? safeReadState(rf, 'Kind') ?? 'Power');
        const net = String(safeReadState(rf, 'Net') ?? '');
        const x = Number(safeReadState(rf, 'X') ?? 0);
        const y = Number(safeReadState(rf, 'Y') ?? 0);
        const rotation = safeReadState(rf, 'Rotation');
        return {
          kind: /ground|gnd/i.test(id) ? 'gnd' : 'power',
          net,
          x,
          y,
          rotation: typeof rotation === 'number' ? rotation : undefined,
        };
      });

      const netPorts: LiveNetPort[] = rawPorts.map((rp) => {
        const net = String(safeReadState(rp, 'Net') ?? '');
        const x = Number(safeReadState(rp, 'X') ?? 0);
        const y = Number(safeReadState(rp, 'Y') ?? 0);
        const rotation = safeReadState(rp, 'Rotation');
        return {
          net,
          x,
          y,
          rotation: typeof rotation === 'number' ? rotation : undefined,
          direction: rotation === 180 ? 'left' : 'right',
        };
      });

      const texts: LiveText[] = rawTexts.map((rt) => ({
        text: String(safeReadState(rt, 'Content') ?? safeReadState(rt, 'Text') ?? ''),
        x: Number(safeReadState(rt, 'X') ?? 0),
        y: Number(safeReadState(rt, 'Y') ?? 0),
      }));

      const snapshot: LiveSchematicSnapshot & { componentCount: number; wireCount: number } = {
        componentCount: detailedComponents.length,
        wireCount: wires.length,
        capabilities: {
          hasNetFlags,
          hasNetPorts,
          hasTexts,
          hasSheetInfo: false,
        },
        components: detailedComponents,
        wires,
        netFlags,
        netPorts,
        texts,
        junctions: rawJunctions.map((rj) => ({
          x: Number(safeReadState(rj, 'X') ?? 0),
          y: Number(safeReadState(rj, 'Y') ?? 0),
        })),
        noConnects: rawNoConnects.map((rn) => ({
          x: Number(safeReadState(rn, 'X') ?? 0),
          y: Number(safeReadState(rn, 'Y') ?? 0),
        })),
      };

      return snapshot;
    }

    case 'schematic.apply_layout': {
      const layout = params?.layout as LayoutResult | undefined;
      const blueprint = params?.blueprint as SchematicBlueprint | undefined;
      const clearExisting = Boolean(params?.clearExisting);
      if (!layout) {
        throw new Error('Missing layout payload for schematic.apply_layout');
      }

      const libSearch = eda.lib_Device?.search;
      const schComp = eda.sch_PrimitiveComponent;
      if (!libSearch || !schComp?.create) {
        throw new Error('EasyEDA schematic component or library API unavailable');
      }

      await ensureActiveSchematicPage(eda);

      if (clearExisting) {
        const delAll = async (
          api: { getAll?(): Promise<unknown[]>; delete?(ids: string[]): Promise<unknown> } | undefined,
        ) => {
          if (!api?.getAll || !api?.delete) return;
          const all = await api.getAll().catch(() => []);
          const ids = all.map(extractPrimitiveId).filter((id): id is string => Boolean(id));
          if (ids.length > 0) await api.delete(ids).catch(() => {});
        };
        await delAll(eda.sch_PrimitiveWire);
        await delAll(eda.sch_PrimitiveNetFlag);
        await delAll(eda.sch_PrimitiveNetPort);
        await delAll(eda.sch_PrimitiveText);
        await delAll(eda.sch_PrimitiveJunction);
        await delAll(eda.sch_PrimitiveNoConnect);
        await delAll(schComp);
      }

      const createdCompIds: string[] = [];
      const createdWireIds: string[] = [];
      const createdTextIds: string[] = [];
      const createdLineIds: string[] = [];
      const unresolvedComponents: string[] = [];

      const rollback = async () => {
        if (createdWireIds.length > 0 && eda.sch_PrimitiveWire?.delete) {
          await eda.sch_PrimitiveWire.delete(createdWireIds).catch(() => {});
        }
        if (createdTextIds.length > 0 && eda.sch_PrimitiveText?.delete) {
          await eda.sch_PrimitiveText.delete(createdTextIds).catch(() => {});
        }
        if (createdLineIds.length > 0 && eda.sch_PrimitiveLine?.delete) {
          await eda.sch_PrimitiveLine.delete(createdLineIds).catch(() => {});
        }
        if (createdCompIds.length > 0 && schComp.delete) {
          await schComp.delete(createdCompIds).catch(() => {});
        }
      };

      const libCache = new Map<string, Awaited<ReturnType<typeof libSearch>>>();
      const resolveDevice = async (comp: PlacedComponent) => {
        const query = comp.lcsc ?? comp.value;
        let results = libCache.get(query);
        if (!results) {
          results = await libSearch(query, undefined, undefined, undefined, 10);
          if (results) libCache.set(query, results);
        }
        if (!results || results.length === 0) return null;
        return comp.lcsc
          ? results.find(
              (r) =>
                r.supplierId?.trim().toUpperCase() === comp.lcsc!.trim().toUpperCase() ||
                r.name?.trim().toUpperCase() === comp.lcsc!.trim().toUpperCase(),
            ) ?? null
          : results[0];
      };

      const applyDesignatorAndValue = async (pid: string, comp: PlacedComponent) => {
        if (!schComp.modify) return;
        let baseProps: Record<string, unknown> = {};
        if (schComp.get) {
          const current = await schComp.get(pid).catch(() => null);
          if (current) {
            baseProps = {
              x: safeReadState(current, 'X'),
              y: safeReadState(current, 'Y'),
              rotation: safeReadState(current, 'Rotation'),
              mirror: safeReadState(current, 'Mirror'),
              addIntoBom: safeReadState(current, 'AddIntoBom'),
              addIntoPcb: safeReadState(current, 'AddIntoPcb'),
              uniqueId: safeReadState(current, 'UniqueId'),
              manufacturer: safeReadState(current, 'Manufacturer'),
              manufacturerId: safeReadState(current, 'ManufacturerId'),
              supplier: safeReadState(current, 'Supplier'),
              supplierId: safeReadState(current, 'SupplierId'),
              otherProperty: safeReadState(current, 'OtherProperty') ?? {},
            };
          }
        }
        await schComp.modify(pid, {
          ...baseProps,
          designator: comp.ref,
          name: comp.value,
        });
      };

      try {
        let placedComponents = 0;
        let readbackPinsCount = 0;
        let anyNativePin = false;
        let hasSizeMismatch = false;
        const actualComponents: PlacedComponent[] = [];
        const symbolGeometries: SymbolGeometryMap = {};
        const resolvedDevices = new Map<string, { libraryUuid: string; uuid: string }>();

        // Pass 1: Place/probe components & measure true EasyEDA symbol pin geometry
        for (const comp of layout.components) {
          const device = await resolveDevice(comp);
          if (!device) {
            unresolvedComponents.push(comp.ref);
            continue;
          }
          resolvedDevices.set(comp.ref, { libraryUuid: device.libraryUuid, uuid: device.uuid });

          const rotation = comp.orientation === 'vertical' ? 90 : 0;
          const created = await schComp.create(
            { libraryUuid: device.libraryUuid, uuid: device.uuid },
            comp.body.x,
            comp.body.y,
            undefined,
            rotation,
          );
          const createdPid = extractPrimitiveId(created);
          if (!created || !createdPid) {
            unresolvedComponents.push(comp.ref);
            continue;
          }

          createdCompIds.push(createdPid);
          placedComponents++;
          await applyDesignatorAndValue(createdPid, comp);

          let updatedPins = comp.pins;
          let updatedBody = comp.body;

          if (schComp.getAllPinsByPrimitiveId) {
            const rawPins = await schComp.getAllPinsByPrimitiveId(createdPid);
            let actualPins = rawPins.map(normalizePin);
            readbackPinsCount += actualPins.length;

            if (actualPins.length > 0) {
              const nativeComp = actualPins.some((ap) => ap.isNative);
              anyNativePin = anyNativePin || nativeComp;

              // For vertical 2-pin native passives, verify top (+Y) is power/anode & bottom (-Y) is gnd/cathode
              let finalRot = rotation;
              if (nativeComp && comp.orientation === 'vertical' && actualPins.length === 2) {
                const topExpected = comp.pins.find((p) => p.side === 'top');
                const botExpected = comp.pins.find((p) => p.side === 'bottom');
                const apTop = actualPins.find((ap) => ap.pinNumber === topExpected?.number);
                const apBot = actualPins.find((ap) => ap.pinNumber === botExpected?.number);
                if (apTop && apBot && apTop.y < apBot.y) {
                  finalRot = 270;
                  if (schComp.delete) {
                    await schComp.delete([createdPid]).catch(() => {});
                    createdCompIds.pop();
                    const flipped = await schComp.create(
                      { libraryUuid: device.libraryUuid, uuid: device.uuid },
                      comp.body.x,
                      comp.body.y,
                      undefined,
                      finalRot,
                    );
                    const flippedPid = extractPrimitiveId(flipped);
                    if (flippedPid) {
                      createdCompIds.push(flippedPid);
                      await applyDesignatorAndValue(flippedPid, comp);
                      actualPins = (await schComp.getAllPinsByPrimitiveId(flippedPid)).map(normalizePin);
                    }
                  }
                }
              }

              const xs = actualPins.map((ap) => ap.x);
              const ys = actualPins.map((ap) => ap.y);
              const minX = Math.min(...xs);
              const maxX = Math.max(...xs);
              const minY = Math.min(...ys);
              const maxY = Math.max(...ys);
              const center = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };

              const measuredW = Math.max(20, snapToGrid(maxX - minX, GRID_UNIT));
              const measuredH = Math.max(20, snapToGrid(maxY - minY, GRID_UNIT));
              if (
                Math.abs(measuredW - comp.body.width) > 20 ||
                Math.abs(measuredH - comp.body.height) > 20
              ) {
                hasSizeMismatch = true;
              }

              const usedIndices = new Set<number>();
              const symPinOffsets: SymbolPinOffset[] = [];

              updatedPins = comp.pins.map((plannedPin, idx) => {
                let matchIdx = actualPins.findIndex(
                  (ap, i) => !usedIndices.has(i) && ap.pinNumber === plannedPin.number,
                );
                if (matchIdx < 0) {
                  matchIdx = actualPins.findIndex(
                    (ap, i) =>
                      !usedIndices.has(i) &&
                      ap.pinName.toLowerCase() === plannedPin.name.toLowerCase(),
                  );
                }
                if (matchIdx < 0 && idx < actualPins.length && !usedIndices.has(idx)) {
                  matchIdx = idx;
                }
                if (matchIdx < 0) return plannedPin;

                usedIndices.add(matchIdx);
                const ap = actualPins[matchIdx];
                const side = inferPinSide(ap, center, plannedPin.side);
                symPinOffsets.push({
                  number: plannedPin.number,
                  name: plannedPin.name,
                  side,
                  dx: ap.x - comp.body.x,
                  dy: ap.y - comp.body.y,
                });
                return {
                  ...plannedPin,
                  tipPoint: { x: ap.x, y: ap.y },
                  side,
                };
              });

              const insetX = maxX - minX > 12 ? 4 : 0;
              const insetY = maxY - minY > 12 ? 4 : 0;
              const bodyMinX = minX + insetX;
              const bodyMinY = minY + insetY;
              updatedBody = {
                x: bodyMinX,
                y: bodyMinY,
                width: Math.max(4, maxX - minX - 2 * insetX),
                height: Math.max(4, maxY - minY - 2 * insetY),
              };

              const relMinX = minX - comp.body.x;
              const relMinY = minY - comp.body.y;
              const measGeom: MeasuredSymbolGeometry = {
                width: Math.max(20, maxX - minX),
                height: Math.max(20, maxY - minY),
                originOffsetX: -relMinX,
                originOffsetY: -relMinY,
                rotationOverride: finalRot,
                pins: symPinOffsets.map((sp) => ({
                  ...sp,
                  dx: sp.dx - relMinX + (comp.body.x - comp.body.x),
                  dy: sp.dy - relMinY,
                })),
              };
              // Normalize originOffset so body.x + originOffsetX places symbol's minX at body.x
              measGeom.pins = symPinOffsets.map((sp) => ({
                ...sp,
                dx: sp.dx,
                dy: sp.dy,
              }));
              symbolGeometries[comp.ref] = measGeom;
            }
          }

          actualComponents.push({
            ...comp,
            body: updatedBody,
            pins: updatedPins,
          });
        }

        // Pass 2: True-geometry Y-up re-layout when native symbols or size mismatches exist
        let finalLayout: LayoutResult = layout;
        let usedTwoPassRelayout = false;

        const needsTrueRelayout = Boolean(
          blueprint &&
            readbackPinsCount > 0 &&
            actualComponents.length === layout.components.length &&
            (anyNativePin || hasSizeMismatch) &&
            schComp.delete,
        );

        if (needsTrueRelayout && blueprint) {
          const yAxis = anyNativePin ? 'up' : 'down';
          const pass2Layout = layoutFromValidatedBlueprint(blueprint, {
            symbolGeometries,
            yAxis,
          });
          const lintDiags = runLayoutLint(pass2Layout);
          if (
            pass2Layout.metrics.componentOverlaps > 0 ||
            (blueprint.paper && blueprint.paper !== 'auto' && pass2Layout.metrics.sheetOverflows > 0)
          ) {
            throw new Error(
              `Pass-2 layout lint failed: ${lintDiags.map((d) => d.code).join(', ')}`,
            );
          }

          // Replace Pass-1 probe components with final Pass-2 placements
          if (createdCompIds.length > 0 && schComp.delete) {
            await schComp.delete([...createdCompIds]);
            createdCompIds.length = 0;
          }
          placedComponents = 0;

          for (const comp of pass2Layout.components) {
            const dev = resolvedDevices.get(comp.ref);
            const geom = symbolGeometries[comp.ref];
            if (!dev) continue;
            const createX = comp.body.x + (geom?.originOffsetX ?? 0);
            const createY = comp.body.y + (geom?.originOffsetY ?? 0);
            const rot = geom?.rotationOverride ?? (comp.orientation === 'vertical' ? 90 : 0);
            const created = await schComp.create(dev, createX, createY, undefined, rot);
            const pid = extractPrimitiveId(created);
            if (pid) {
              createdCompIds.push(pid);
              placedComponents++;
              await applyDesignatorAndValue(pid, comp);
            }
          }
          finalLayout = pass2Layout;
          usedTwoPassRelayout = true;
        } else if (
          blueprint &&
          readbackPinsCount > 0 &&
          actualComponents.length === layout.components.length
        ) {
          const rerouted = routeNets(blueprint, actualComponents, {
            yAxis: anyNativePin ? 'up' : 'down',
            blocks: layout.blocks,
            titleBlock: layout.titleBlock,
          });
          finalLayout = {
            ...layout,
            wires: rerouted.wires,
            junctions: rerouted.junctions,
            powerSymbols: rerouted.powerSymbols,
            netLabels: rerouted.netLabels,
            noConnects: rerouted.noConnects,
          };
        }

        // Pass 3: Commit Power/GND flags, outer NetPorts, T-split orthogonal wires, Junctions, NoConnects & Frames
        let placedPowerFlags = 0;
        let placedNetLabels = 0;
        let placedWires = 0;
        let netLabelMode: 'net_port' | 'text_fallback' = 'net_port';
        const namedNets = new Set<string>();

        if (eda.sch_PrimitiveNetFlag?.create) {
          for (const ps of finalLayout.powerSymbols) {
            const flagCreated = await eda.sch_PrimitiveNetFlag.create(
              ps.kind === 'gnd' ? 'Ground' : 'Power',
              ps.net,
              ps.x,
              ps.y,
              0,
            );
            const flagId = extractPrimitiveId(flagCreated);
            if (flagId) createdCompIds.push(flagId);
            namedNets.add(ps.net);
            placedPowerFlags++;
          }
        }

        if (eda.sch_PrimitiveNetPort?.create) {
          for (const nl of finalLayout.netLabels) {
            const dir = nl.direction === 'left' ? 180 : 0;
            const portCreated = await eda.sch_PrimitiveNetPort.create(
              'BI',
              nl.net,
              nl.x,
              nl.y,
              dir,
            );
            const portId = extractPrimitiveId(portCreated);
            if (portId) createdCompIds.push(portId);
            namedNets.add(nl.net);
            placedNetLabels++;
          }
        } else if (eda.sch_PrimitiveText?.create) {
          netLabelMode = 'text_fallback';
          for (const nl of finalLayout.netLabels) {
            const txtCreated = await eda.sch_PrimitiveText.create(nl.x, nl.y - 4, nl.net, 0);
            const txtId = extractPrimitiveId(txtCreated);
            if (txtId) createdTextIds.push(txtId);
            placedNetLabels++;
          }
        }

        if (eda.sch_PrimitiveWire?.create) {
          for (const w of finalLayout.wires) {
            if (w.x1 === w.x2 && w.y1 === w.y2) continue;
            const subSegments =
              w.x1 !== w.x2 && w.y1 !== w.y2
                ? [[w.x1, w.y1, w.x2, w.y1, w.x2, w.y2]]
                : splitWireAtJunctions(w.x1, w.y1, w.x2, w.y2, finalLayout.junctions);

            for (const pts of subSegments) {
              const wireNet = anyNativePin && namedNets.has(w.net) ? undefined : w.net;
              let wireRes: unknown;
              try {
                wireRes = await eda.sch_PrimitiveWire.create(pts, wireNet);
              } catch (wireErr) {
                if (wireNet !== undefined) {
                  wireRes = await eda.sch_PrimitiveWire.create(pts, undefined);
                } else {
                  throw new Error(
                    `Wire create failed for net "${w.net}" [${pts.join(', ')}]: ${wireErr instanceof Error ? wireErr.message : String(wireErr)}`,
                  );
                }
              }
              const wireId = extractPrimitiveId(wireRes);
              if (wireId) createdWireIds.push(wireId);
              namedNets.add(w.net);
              placedWires++;
            }
          }
        }

        if (eda.sch_PrimitiveJunction?.create) {
          for (const j of finalLayout.junctions) {
            await eda.sch_PrimitiveJunction.create(j.x, j.y).catch(() => {});
          }
        }

        if (eda.sch_PrimitiveNoConnect?.create) {
          for (const nc of finalLayout.noConnects) {
            await eda.sch_PrimitiveNoConnect.create(nc.x, nc.y).catch(() => {});
          }
        }

        if (eda.sch_PrimitiveLine?.create) {
          for (const b of finalLayout.blocks) {
            const { x, y, width: w, height: h } = b.rect;
            const border = await eda.sch_PrimitiveLine
              .create([x, y, x + w, y, x + w, y + h, x, y + h, x, y])
              .catch(() => null);
            const bid = extractPrimitiveId(border);
            if (bid) createdLineIds.push(bid);
          }
        }

        if (eda.sch_PrimitiveText?.create) {
          for (const block of finalLayout.blocks) {
            const headerY = anyNativePin
              ? block.rect.y + block.rect.height - 24
              : block.rect.y + 18;
            const txtCreated = await eda.sch_PrimitiveText.create(
              block.rect.x + 10,
              headerY,
              block.title.toUpperCase(),
              0,
            );
            const txtId = extractPrimitiveId(txtCreated);
            if (txtId) createdTextIds.push(txtId);
          }
        }

        return {
          title: blueprint?.title ?? finalLayout.title,
          paper: finalLayout.paper,
          placedComponents,
          readbackPinsCount,
          placedWires,
          placedPowerFlags,
          placedNetLabels,
          placedNoConnects: finalLayout.noConnects.length,
          netLabelMode,
          usedTwoPassRelayout,
          reroutedFromReadback: Boolean(blueprint && readbackPinsCount > 0),
          yAxis: anyNativePin ? 'up' : 'down',
          unresolvedComponents,
        };
      } catch (err) {
        await rollback();
        throw err;
      }
    }

    case 'pcb.batch_apply': {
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
      const batchResult: PcbBatchApplyResult = {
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
      return batchResult;
    }

    case 'library.search': {
      const query = String(params?.query ?? '');
      const limit = typeof params?.limit === 'number' ? params.limit : 10;
      if (!eda.lib_Device?.search) {
        throw new Error('EasyEDA lib_Device.search API unavailable');
      }
      const items = await eda.lib_Device.search(query, undefined, undefined, undefined, limit);
      return { query, count: items.length, items };
    }

    case 'erc.run': {
      await ensureActiveSchematicPage(eda);
      const status = await getEditorStatus(eda);
      if (status.documentType === 'pcb') {
        return {
          ok: false,
          violationCount: 0,
          code: 'WRONG_DOCUMENT_TYPE',
          documentType: 'pcb',
          message: 'Focus a schematic tab before running ERC (use action="drc" on PCBs).',
        };
      }
      if (!eda.sch_Drc?.check) {
        throw new Error('EasyEDA sch_Drc.check API unavailable');
      }
      const result = await eda.sch_Drc.check(false, false);
      return { ...summarizeCheckResult(result), result };
    }

    case 'drc.run': {
      let status = await getEditorStatus(eda);
      if (status.documentType === 'none') {
        await ensureActivePcbDocument(eda);
        status = await getEditorStatus(eda);
      }
      if (status.documentType === 'schematic') {
        return {
          ok: false,
          violationCount: 0,
          code: 'WRONG_DOCUMENT_TYPE',
          documentType: 'schematic',
          message: 'Focus a PCB tab before running DRC (use action="erc" on schematics).',
        };
      }
      if (!eda.pcb_Drc?.check) {
        throw new Error('EasyEDA pcb_Drc.check API unavailable');
      }
      const result = await eda.pcb_Drc.check(false, false);
      return { ...summarizeCheckResult(result), result };
    }

    case 'document.save': {
      const status = await getEditorStatus(eda);
      if (status.documentType === 'pcb' && eda.dmt_Pcb?.save) {
        const saved = await eda.dmt_Pcb.save();
        return { saved, documentType: 'pcb' };
      }
      if (status.documentType === 'schematic' && eda.dmt_Schematic?.save) {
        const saved = await eda.dmt_Schematic.save();
        return { saved, documentType: 'schematic' };
      }
      if (eda.dmt_Schematic?.save) {
        const saved = await eda.dmt_Schematic.save();
        return { saved, documentType: 'schematic' };
      }
      if (eda.dmt_Pcb?.save) {
        const saved = await eda.dmt_Pcb.save();
        return { saved, documentType: 'pcb' };
      }
      throw new Error('EasyEDA document save API unavailable');
    }

    case 'export.fab': {
      const format = String(params?.format ?? 'gerber');
      if (format === 'bom' || format === 'netlist' || format === 'pdf') {
        await ensureActiveSchematicPage(eda);
      } else if (format === 'gerber') {
        await ensureActivePcbDocument(eda);
      }
      if (format === 'bom') {
        if (eda.sch_ManufactureData?.getBomFile) {
          try {
            const raw = await eda.sch_ManufactureData.getBomFile();
            const serialized = await serializeExportFile(raw, 'bom');
            if (
              (typeof serialized.text === 'string' && serialized.text.trim().length > 0) ||
              (typeof serialized.sizeBytes === 'number' && serialized.sizeBytes > 0)
            ) {
              return { format, ...serialized };
            }
          } catch {
            // Fall through to schematic component table fallback
          }
        }
        if (eda.sch_PrimitiveComponent?.getAll) {
          const rawComps = await eda.sch_PrimitiveComponent.getAll();
          const comps = rawComps.map(normalizeComponent).filter((c) => c.designator || c.name);
          const csvRows = [
            'reference,value,lcsc,mpn',
            ...comps.map(
              (c) =>
                `"${(c.designator ?? '').replace(/"/g, '""')}","${(c.name ?? '').replace(/"/g, '""')}","${(c.supplierId ?? '').replace(/"/g, '""')}","${(c.manufacturerId ?? '').replace(/"/g, '""')}"`,
            ),
          ];
          return {
            format,
            source: 'schematic_components_fallback',
            rowCount: comps.length,
            csv: csvRows.join('\n'),
          };
        }
        throw new Error('Export format "bom" API unavailable');
      }
      if (format === 'netlist' && eda.sch_ManufactureData?.getNetlistFile) {
        return {
          format,
          ...(await serializeExportFile(await eda.sch_ManufactureData.getNetlistFile(), 'netlist')),
        };
      }
      if (format === 'pdf' && eda.sch_ManufactureData?.getPdfFile) {
        return {
          format,
          ...(await serializeExportFile(await eda.sch_ManufactureData.getPdfFile(), 'pdf')),
        };
      }
      if (format === 'gerber' && eda.pcb_ManufactureData?.getGerberFile) {
        return {
          format,
          ...(await serializeExportFile(await eda.pcb_ManufactureData.getGerberFile(), 'gerber')),
        };
      }
      throw new Error(`Export format "${format}" API unavailable`);
    }
  }
}
