import {
  type BridgeMethod,
  type LayoutResult,
  type PlacedComponent,
  type PlacedPin,
  type SchematicBlueprint,
} from '@easyeda-ee-mcp/shared';
import { routeNets } from '@easyeda-ee-mcp/ee-layout';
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
  return {
    primitiveId,
    designator: typeof designator === 'string' ? designator : undefined,
    name: typeof name === 'string' ? name : undefined,
    x: typeof x === 'number' ? x : undefined,
    y: typeof y === 'number' ? y : undefined,
    rotation: typeof rotation === 'number' ? rotation : undefined,
    supplierId: typeof supplierId === 'string' ? supplierId : undefined,
    manufacturerId: typeof manufacturerId === 'string' ? manufacturerId : undefined,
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

export async function getEditorStatus(eda: EdaRuntime) {
  const version = eda.sys_Environment?.getEditorCurrentVersion
    ? await eda.sys_Environment.getEditorCurrentVersion()
    : undefined;
  const docInfo = eda.dmt_SelectControl?.getCurrentDocumentInfo
    ? await eda.dmt_SelectControl.getCurrentDocumentInfo()
    : null;

  return {
    easyedaVersion: version,
    projectName: docInfo?.projectName,
    documentType: mapDocumentType(docInfo?.documentType),
    documentUuid: docInfo?.uuid,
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
      const rawComps = eda.sch_PrimitiveComponent?.getAll
        ? await eda.sch_PrimitiveComponent.getAll()
        : [];
      const wires = eda.sch_PrimitiveWire?.getAll
        ? await eda.sch_PrimitiveWire.getAll()
        : [];

      const detailedComponents = [];
      for (const rawComp of rawComps) {
        const comp = normalizeComponent(rawComp);
        const rawPins =
          eda.sch_PrimitiveComponent?.getAllPinsByPrimitiveId && comp.primitiveId
            ? await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(comp.primitiveId)
            : [];
        const pins = rawPins.map(normalizePin);
        detailedComponents.push({ ...comp, pins });
      }

      return {
        componentCount: detailedComponents.length,
        wireCount: wires.length,
        components: detailedComponents,
        wires,
      };
    }

    case 'schematic.apply_layout': {
      const layout = params?.layout as LayoutResult | undefined;
      const blueprint = params?.blueprint as SchematicBlueprint | undefined;
      if (!layout) {
        throw new Error('Missing layout payload for schematic.apply_layout');
      }

      const libSearch = eda.lib_Device?.search;
      const schComp = eda.sch_PrimitiveComponent;
      if (!libSearch || !schComp?.create) {
        throw new Error('EasyEDA schematic component or library API unavailable');
      }

      let placedComponents = 0;
      let readbackPinsCount = 0;
      let placedWires = 0;
      let placedPowerFlags = 0;
      let placedNetLabels = 0;
      let netLabelMode: 'net_port' | 'text_fallback' = 'net_port';
      let anyNativePin = false;
      const unresolvedComponents: string[] = [];

      const createdCompIds: string[] = [];
      const createdWireIds: string[] = [];
      const createdTextIds: string[] = [];

      const actualComponents: PlacedComponent[] = [];

      const rollback = async () => {
        if (createdWireIds.length > 0 && eda.sch_PrimitiveWire?.delete) {
          await eda.sch_PrimitiveWire.delete(createdWireIds).catch(() => {});
        }
        if (createdTextIds.length > 0 && eda.sch_PrimitiveText?.delete) {
          await eda.sch_PrimitiveText.delete(createdTextIds).catch(() => {});
        }
        if (createdCompIds.length > 0 && schComp.delete) {
          await schComp.delete(createdCompIds).catch(() => {});
        }
      };

      try {
        // Pass 1: Place components & read back true EasyEDA symbol pin geometry
        for (const comp of layout.components) {
          const query = comp.lcsc ?? comp.value;
          const results = await libSearch(query, undefined, undefined, undefined, 10);
          if (!results || results.length === 0) {
            unresolvedComponents.push(comp.ref);
            continue;
          }

          const device = comp.lcsc
            ? results.find(
                (r) =>
                  r.supplierId?.trim().toUpperCase() === comp.lcsc!.trim().toUpperCase() ||
                  r.name?.trim().toUpperCase() === comp.lcsc!.trim().toUpperCase(),
              )
            : results[0];

          if (!device) {
            unresolvedComponents.push(comp.ref);
            continue;
          }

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

          if (schComp.modify) {
            let baseProps: Record<string, unknown> = {};
            if (schComp.get) {
              const current = await schComp.get(createdPid).catch(() => null);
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
            await schComp.modify(createdPid, {
              ...baseProps,
              designator: comp.ref,
              name: comp.value,
            });
          }

          let updatedPins = comp.pins;
          let updatedBody = comp.body;

          if (schComp.getAllPinsByPrimitiveId) {
            const rawPins = await schComp.getAllPinsByPrimitiveId(createdPid);
            const actualPins = rawPins.map(normalizePin);
            readbackPinsCount += actualPins.length;

            if (actualPins.length > 0) {
              const nativeComp = actualPins.some((ap) => ap.isNative);
              anyNativePin = anyNativePin || nativeComp;

              const xs = actualPins.map((ap) => ap.x);
              const ys = actualPins.map((ap) => ap.y);
              const minX = Math.min(...xs);
              const maxX = Math.max(...xs);
              const minY = Math.min(...ys);
              const maxY = Math.max(...ys);
              const center = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };

              const usedIndices = new Set<number>();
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
                return {
                  ...plannedPin,
                  tipPoint: { x: ap.x, y: ap.y },
                  side: inferPinSide(ap, center, plannedPin.side),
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
            }
          }

          actualComponents.push({
            ...comp,
            body: updatedBody,
            pins: updatedPins,
          });
        }

        // Pass 2: Re-route orthogonally against actual readback pin coordinates
        const routed =
          blueprint && readbackPinsCount > 0 && actualComponents.length === layout.components.length
            ? routeNets(blueprint, actualComponents, {
                yAxis: anyNativePin ? 'up' : 'down',
              })
            : {
                wires: layout.wires,
                powerSymbols: layout.powerSymbols,
                netLabels: layout.netLabels,
              };

        const namedNets = new Set<string>();

        // Pass 3a: Place Power & Ground net flags first so connected wires inherit nets cleanly
        if (eda.sch_PrimitiveNetFlag?.create) {
          for (const ps of routed.powerSymbols) {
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

        // Pass 3b: Place Net Labels (prefer electrical sch_PrimitiveNetPort over passive text)
        if (eda.sch_PrimitiveNetPort?.create) {
          for (const nl of routed.netLabels) {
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
          for (const nl of routed.netLabels) {
            const txtCreated = await eda.sch_PrimitiveText.create(nl.x, nl.y - 4, nl.net, 0);
            const txtId = extractPrimitiveId(txtCreated);
            if (txtId) createdTextIds.push(txtId);
            placedNetLabels++;
          }
        }

        // Pass 3c: Place strictly orthogonal wires
        if (eda.sch_PrimitiveWire?.create) {
          for (const w of routed.wires) {
            if (w.x1 === w.x2 && w.y1 === w.y2) continue;
            const pts =
              w.x1 !== w.x2 && w.y1 !== w.y2
                ? [w.x1, w.y1, w.x2, w.y1, w.x2, w.y2]
                : [w.x1, w.y1, w.x2, w.y2];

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

        // Pass 3d: Place block titles as schematic text headers
        if (eda.sch_PrimitiveText?.create) {
          for (const block of layout.blocks) {
            const txtCreated = await eda.sch_PrimitiveText.create(
              block.rect.x + 10,
              block.rect.y + 18,
              block.title.toUpperCase(),
              0,
            );
            const txtId = extractPrimitiveId(txtCreated);
            if (txtId) createdTextIds.push(txtId);
          }
        }

        return {
          title: blueprint?.title ?? layout.title,
          placedComponents,
          readbackPinsCount,
          placedWires,
          placedPowerFlags,
          placedNetLabels,
          netLabelMode,
          reroutedFromReadback: Boolean(blueprint && readbackPinsCount > 0),
          yAxis: anyNativePin ? 'up' : 'down',
          unresolvedComponents,
        };
      } catch (err) {
        await rollback();
        throw err;
      }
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
      const status = await getEditorStatus(eda);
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
