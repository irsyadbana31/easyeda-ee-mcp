import type {
  BridgeMethod,
  LayoutResult,
  Point,
  SchematicBlueprint,
} from '@easyeda-ee-mcp/shared';
import type { EdaRuntime } from './edaTypes.js';

function mapDocumentType(code?: number): 'schematic' | 'pcb' | 'none' {
  if (code === 1) return 'schematic';
  if (code === 3) return 'pcb';
  return 'none';
}

function ptKey(x: number, y: number): string {
  return `${x},${y}`;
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
      const comps = eda.sch_PrimitiveComponent?.getAll
        ? await eda.sch_PrimitiveComponent.getAll()
        : [];
      const wires = eda.sch_PrimitiveWire?.getAll
        ? await eda.sch_PrimitiveWire.getAll()
        : [];

      const detailedComponents = [];
      for (const comp of comps) {
        const pins =
          eda.sch_PrimitiveComponent?.getAllPinsByPrimitiveId && comp.primitiveId
            ? await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(comp.primitiveId)
            : [];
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
      const unresolvedComponents: string[] = [];

      // Map planned tipPoint "x,y" -> actual readback pin coordinate
      const snappedPinMap = new Map<string, Point>();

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

        if (!created) {
          unresolvedComponents.push(comp.ref);
          continue;
        }

        placedComponents++;
        if (schComp.modify && created.primitiveId) {
          await schComp.modify(created.primitiveId, {
            designator: comp.ref,
            name: comp.value,
          });
        }

        // Pin-Exact Readback: query actual pin coordinates placed by EasyEDA
        if (schComp.getAllPinsByPrimitiveId && created.primitiveId) {
          const actualPins = await schComp.getAllPinsByPrimitiveId(created.primitiveId);
          readbackPinsCount += actualPins.length;

          for (const plannedPin of comp.pins) {
            const match = actualPins.find(
              (ap) =>
                ap.pinNumber === plannedPin.number ||
                ap.pinName === plannedPin.name,
            );
            if (match) {
              snappedPinMap.set(
                ptKey(plannedPin.tipPoint.x, plannedPin.tipPoint.y),
                { x: match.x, y: match.y },
              );
            }
          }
        }
      }

      const resolvePoint = (x: number, y: number): Point =>
        snappedPinMap.get(ptKey(x, y)) ?? { x, y };

      // Place block titles as schematic text headers
      if (eda.sch_PrimitiveText?.create) {
        for (const block of layout.blocks) {
          await eda.sch_PrimitiveText.create(
            block.rect.x + 10,
            block.rect.y + 18,
            block.title.toUpperCase(),
            0,
          );
        }
      }

      // Draw orthogonal wires using pin-exact readback coordinates
      if (eda.sch_PrimitiveWire?.create) {
        for (const w of layout.wires) {
          const p1 = resolvePoint(w.x1, w.y1);
          const p2 = resolvePoint(w.x2, w.y2);
          await eda.sch_PrimitiveWire.create([p1.x, p1.y, p2.x, p2.y], w.net);
          placedWires++;
        }
      }

      // Place Power and Ground net flags
      if (eda.sch_PrimitiveNetFlag?.create) {
        for (const ps of layout.powerSymbols) {
          const pt = resolvePoint(ps.x, ps.y);
          await eda.sch_PrimitiveNetFlag.create(
            ps.kind === 'gnd' ? 'Ground' : 'Power',
            ps.net,
            pt.x,
            pt.y,
            0,
          );
          placedPowerFlags++;
        }
      }

      // Place Net Labels (prefer electrical sch_PrimitiveNetPort over passive text)
      if (eda.sch_PrimitiveNetPort?.create) {
        for (const nl of layout.netLabels) {
          const pt = resolvePoint(nl.x, nl.y);
          await eda.sch_PrimitiveNetPort.create('BIDIRECTIONAL', nl.net, pt.x, pt.y, 0);
          placedNetLabels++;
        }
      } else if (eda.sch_PrimitiveText?.create) {
        netLabelMode = 'text_fallback';
        for (const nl of layout.netLabels) {
          const pt = resolvePoint(nl.x, nl.y);
          await eda.sch_PrimitiveText.create(pt.x, pt.y - 4, nl.net, 0);
          placedNetLabels++;
        }
      }

      return {
        title: (params?.blueprint as SchematicBlueprint | undefined)?.title ?? layout.title,
        placedComponents,
        readbackPinsCount,
        placedWires,
        placedPowerFlags,
        placedNetLabels,
        netLabelMode,
        unresolvedComponents,
      };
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
      if (!eda.sch_Drc?.check) {
        throw new Error('EasyEDA sch_Drc.check API unavailable');
      }
      const result = await eda.sch_Drc.check(false, false);
      return { ...summarizeCheckResult(result), result };
    }

    case 'drc.run': {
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
      if (eda.dmt_Schematic?.save) {
        const saved = await eda.dmt_Schematic.save();
        return { saved, documentType: 'schematic' };
      }
      throw new Error('EasyEDA document save API unavailable');
    }

    case 'export.fab': {
      const format = String(params?.format ?? 'gerber');
      if (format === 'bom' && eda.sch_ManufactureData?.getBomFile) {
        return { format, file: await eda.sch_ManufactureData.getBomFile() };
      }
      if (format === 'netlist' && eda.sch_ManufactureData?.getNetlistFile) {
        return { format, file: await eda.sch_ManufactureData.getNetlistFile() };
      }
      if (format === 'pdf' && eda.sch_ManufactureData?.getPdfFile) {
        return { format, file: await eda.sch_ManufactureData.getPdfFile() };
      }
      if (format === 'gerber' && eda.pcb_ManufactureData?.getGerberFile) {
        return { format, file: await eda.pcb_ManufactureData.getGerberFile() };
      }
      throw new Error(`Export format "${format}" API unavailable`);
    }
  }
}
