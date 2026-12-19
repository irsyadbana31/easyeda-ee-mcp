import {
  GRID_UNIT,
  extractLiveWireSegments,
  snapToGrid,
  type LayoutResult,
  type LiveNetFlag,
  type LiveNetPort,
  type LiveRectangle,
  type LiveSchematicSnapshot,
  type LiveSheetFrame,
  type LiveText,
  type LiveWire,
  type MeasuredSymbolGeometry,
  type PlacedComponent,
  type SchematicBlueprint,
  type SymbolGeometryMap,
  type SymbolPinOffset,
} from '@easyeda-ee-mcp/shared';
import {
  layoutFromValidatedBlueprint,
  routeNets,
} from '@easyeda-ee-mcp/ee-layout';
import { runLayoutLint } from '@easyeda-ee-mcp/ee-verifier';
import type { EdaRuntime } from './edaTypes.js';
import {
  computeConnectivityFingerprint,
  ensureActiveSchematicPage,
  extractPrimitiveId,
  inferPinSide,
  normalizeComponent,
  normalizePin,
  safeReadState,
  splitWireAtJunctions,
} from './edaHelpers.js';

export async function handleReadSchematicSnapshot(
  eda: EdaRuntime,
  params?: Record<string, unknown>,
) {
  await ensureActiveSchematicPage(eda);

  const projectInfo = eda.dmt_Project?.getCurrentProjectInfo
    ? await eda.dmt_Project.getCurrentProjectInfo().catch(() => null)
    : null;
  const docInfo = eda.dmt_SelectControl?.getCurrentDocumentInfo
    ? await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => null)
    : null;

  const projectUuid = projectInfo?.uuid;
  const projectName = projectInfo?.name ?? docInfo?.projectName;
  const documentUuid = docInfo?.uuid;

  const expectedProjectUuid =
    typeof params?.expectedProjectUuid === 'string' && params.expectedProjectUuid.length > 0
      ? params.expectedProjectUuid
      : undefined;
  if (expectedProjectUuid && projectUuid !== expectedProjectUuid) {
    throw new Error(
      `PROJECT_IDENTITY_MISMATCH: expected projectUuid="${expectedProjectUuid}", active projectUuid="${projectUuid ?? 'unknown'}"`,
    );
  }

  const missingKinds: string[] = [];
  const safeGetAll = async (
    kind: string,
    api: { getAll?(): Promise<unknown[]> } | undefined,
  ): Promise<unknown[]> => {
    if (typeof api?.getAll !== 'function') {
      missingKinds.push(kind);
      return [];
    }
    try {
      const res = await api.getAll();
      return Array.isArray(res) ? res : [];
    } catch {
      missingKinds.push(kind);
      return [];
    }
  };

  const rawComps = await safeGetAll('components', eda.sch_PrimitiveComponent);
  const rawWires = await safeGetAll('wires', eda.sch_PrimitiveWire);

  const hasNetFlags = typeof eda.sch_PrimitiveNetFlag?.getAll === 'function';
  const hasNetPorts = typeof eda.sch_PrimitiveNetPort?.getAll === 'function';
  const hasTexts = typeof eda.sch_PrimitiveText?.getAll === 'function';
  const hasRectangles = typeof eda.sch_PrimitiveRectangle?.getAll === 'function';

  const rawFlags = await safeGetAll('netFlags', eda.sch_PrimitiveNetFlag);
  const rawPorts = await safeGetAll('netPorts', eda.sch_PrimitiveNetPort);
  const rawTexts = await safeGetAll('texts', eda.sch_PrimitiveText);
  const rawRects = await safeGetAll('rectangles', eda.sch_PrimitiveRectangle);
  const rawJunctions = await safeGetAll('junctions', eda.sch_PrimitiveJunction);
  const rawNoConnects = await safeGetAll('noConnects', eda.sch_PrimitiveNoConnect);

  const detailedComponents = [];
  const sheets: LiveSheetFrame[] = [];
  const compDerivedFlags: LiveNetFlag[] = [];
  const compDerivedPorts: LiveNetPort[] = [];

  for (const rawComp of rawComps) {
    const comp = normalizeComponent(rawComp);
    const kind = (comp.componentType ?? '').toLowerCase();

    if (kind === 'sheet' || kind === 'sheetframe' || kind === 'titleblock') {
      sheets.push({
        primitiveId: comp.primitiveId || undefined,
        name: comp.name ?? comp.designator,
        x: comp.x,
        y: comp.y,
        rotation: comp.rotation,
      });
      continue;
    }

    if (kind === 'netflag' || kind === 'net_flag' || kind === 'power' || kind === 'gnd') {
      const idStr = String(
        safeReadState(rawComp, 'Identification') ?? comp.name ?? comp.designator ?? 'Power',
      );
      const net = String(safeReadState(rawComp, 'Net') ?? comp.name ?? '');
      compDerivedFlags.push({
        primitiveId: comp.primitiveId || undefined,
        kind: /ground|gnd/i.test(idStr) || /gnd/i.test(net) ? 'gnd' : 'power',
        net,
        x: comp.x,
        y: comp.y,
        rotation: comp.rotation,
      });
      continue;
    }

    if (kind === 'netport' || kind === 'net_port') {
      const net = String(safeReadState(rawComp, 'Net') ?? comp.name ?? '');
      compDerivedPorts.push({
        primitiveId: comp.primitiveId || undefined,
        net,
        x: comp.x,
        y: comp.y,
        rotation: comp.rotation,
        direction: comp.rotation === 180 ? 'left' : 'right',
      });
      continue;
    }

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

    const rawMirror = safeReadState(rawComp, 'Mirror');

    detailedComponents.push({
      ...comp,
      ref: comp.designator ?? comp.name ?? comp.primitiveId,
      value: comp.name ?? '',
      lcsc: comp.supplierId,
      ...(typeof rawMirror === 'boolean' ? { mirror: rawMirror } : {}),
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
    const extracted = extractLiveWireSegments(line);
    return {
      primitiveId: extractPrimitiveId(rw),
      points: extracted.points,
      ...(extracted.segments.length > 0 ? { segments: extracted.segments } : {}),
      net: typeof net === 'string' ? net : undefined,
    };
  });

  const flagSeenIds = new Set<string>();
  const netFlags: LiveNetFlag[] = [];
  for (const rf of rawFlags) {
    const pid = extractPrimitiveId(rf);
    if (pid) flagSeenIds.add(pid);
    const id = String(safeReadState(rf, 'Identification') ?? safeReadState(rf, 'Kind') ?? 'Power');
    const net = String(safeReadState(rf, 'Net') ?? '');
    const x = Number(safeReadState(rf, 'X') ?? 0);
    const y = Number(safeReadState(rf, 'Y') ?? 0);
    const rotation = safeReadState(rf, 'Rotation');
    netFlags.push({
      primitiveId: pid,
      kind: /ground|gnd/i.test(id) ? 'gnd' : 'power',
      net,
      x,
      y,
      rotation: typeof rotation === 'number' ? rotation : undefined,
    });
  }
  for (const cf of compDerivedFlags) {
    if (!cf.primitiveId || !flagSeenIds.has(cf.primitiveId)) {
      netFlags.push(cf);
    }
  }

  const portSeenIds = new Set<string>();
  const netPorts: LiveNetPort[] = [];
  for (const rp of rawPorts) {
    const pid = extractPrimitiveId(rp);
    if (pid) portSeenIds.add(pid);
    const net = String(safeReadState(rp, 'Net') ?? '');
    const x = Number(safeReadState(rp, 'X') ?? 0);
    const y = Number(safeReadState(rp, 'Y') ?? 0);
    const rotation = safeReadState(rp, 'Rotation');
    netPorts.push({
      primitiveId: pid,
      net,
      x,
      y,
      rotation: typeof rotation === 'number' ? rotation : undefined,
      direction: rotation === 180 ? 'left' : 'right',
    });
  }
  for (const cp of compDerivedPorts) {
    if (!cp.primitiveId || !portSeenIds.has(cp.primitiveId)) {
      netPorts.push(cp);
    }
  }

  const texts: LiveText[] = rawTexts.map((rt) => {
    const rot = safeReadState(rt, 'Rotation');
    return {
      primitiveId: extractPrimitiveId(rt),
      text: String(safeReadState(rt, 'Content') ?? safeReadState(rt, 'Text') ?? ''),
      x: Number(safeReadState(rt, 'X') ?? 0),
      y: Number(safeReadState(rt, 'Y') ?? 0),
      ...(typeof rot === 'number' ? { rotation: rot } : {}),
    };
  });

  const rectangles: LiveRectangle[] = rawRects.map((rr) => {
    const sw = safeReadState(rr, 'LineWidth') ?? safeReadState(rr, 'StrokeWidth');
    return {
      primitiveId: extractPrimitiveId(rr),
      x: Number(safeReadState(rr, 'TopLeftX') ?? safeReadState(rr, 'X') ?? 0),
      y: Number(safeReadState(rr, 'TopLeftY') ?? safeReadState(rr, 'Y') ?? 0),
      width: Number(safeReadState(rr, 'Width') ?? 0),
      height: Number(safeReadState(rr, 'Height') ?? 0),
      ...(typeof sw === 'number' ? { strokeWidth: sw } : {}),
    };
  });

  const junctions = rawJunctions.map((rj) => ({
    primitiveId: extractPrimitiveId(rj),
    x: Number(safeReadState(rj, 'X') ?? 0),
    y: Number(safeReadState(rj, 'Y') ?? 0),
  }));
  const noConnects = rawNoConnects.map((rn) => ({
    primitiveId: extractPrimitiveId(rn),
    x: Number(safeReadState(rn, 'X') ?? 0),
    y: Number(safeReadState(rn, 'Y') ?? 0),
  }));

  const connectivityFingerprint = computeConnectivityFingerprint({
    components: detailedComponents,
    wires,
    netFlags,
    netPorts,
  });

  const hasComponentsApi = typeof eda.sch_PrimitiveComponent?.getAll === 'function';
  const filteredMissingKinds = missingKinds.filter((k) => {
    // On EasyEDA Pro 4.1.128, netFlags and netPorts live inside sch_PrimitiveComponent.getAll()
    if ((k === 'netFlags' || k === 'netPorts') && hasComponentsApi) return false;
    return true;
  });

  const snapshot: LiveSchematicSnapshot & { componentCount: number; wireCount: number } = {
    ...(projectUuid ? { projectUuid } : {}),
    ...(projectName ? { projectName } : {}),
    ...(documentUuid ? { documentUuid } : {}),
    connectivityFingerprint,
    counts: {
      components: detailedComponents.length,
      sheets: sheets.length,
      wires: wires.length,
      netFlags: netFlags.length,
      netPorts: netPorts.length,
      texts: texts.length,
      rectangles: rectangles.length,
      junctions: junctions.length,
      noConnects: noConnects.length,
    },
    ...(filteredMissingKinds.length > 0 ? { missingKinds: filteredMissingKinds } : {}),
    componentCount: detailedComponents.length,
    wireCount: wires.length,
    capabilities: {
      hasNetFlags: hasNetFlags || hasComponentsApi || compDerivedFlags.length > 0,
      hasNetPorts: hasNetPorts || hasComponentsApi || compDerivedPorts.length > 0,
      hasTexts,
      hasRectangles,
      hasSheetInfo: sheets.length > 0,
    },
    components: detailedComponents,
    ...(sheets.length > 0 ? { sheets } : {}),
    wires,
    netFlags,
    netPorts,
    texts,
    ...(rectangles.length > 0 ? { rectangles } : {}),
    junctions,
    noConnects,
  };

  return snapshot;
}

export async function handleApplySchematicLayout(
  eda: EdaRuntime,
  params?: Record<string, unknown>,
) {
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
          updatedBody = {
            x: minX + insetX,
            y: minY + insetY,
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
            pins: symPinOffsets,
          };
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
