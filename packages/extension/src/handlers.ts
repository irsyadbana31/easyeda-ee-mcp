import type { BridgeMethod } from '@easyeda-ee-mcp/shared';
import type { EdaRuntime } from './edaTypes.js';
import {
  ensureActivePcbDocument,
  ensureActiveSchematicPage,
  getEditorStatus,
  normalizeComponent,
  safeReadState,
  serializeExportFile,
  summarizeCheckResult,
  trySaveDocument,
} from './edaHelpers.js';
import { handlePcbBatchApply } from './pcbBatchHandler.js';
import { handleReadPcbGeometry } from './pcbGeometryHandler.js';
import { handleSchBatchApply } from './schBatchHandler.js';
import {
  handleApplySchematicLayout,
  handleReadSchematicSnapshot,
} from './schematicHandlers.js';

export { getEditorStatus };

export async function handleBridgeRequest(
  eda: EdaRuntime,
  method: BridgeMethod,
  params?: Record<string, unknown>,
): Promise<unknown> {
  switch (method) {
    case 'status.get':
      return getEditorStatus(eda);

    case 'schematic.read_snapshot':
      return handleReadSchematicSnapshot(eda, params);

    case 'schematic.apply_layout':
      return handleApplySchematicLayout(eda, params);

    case 'schematic.batch_apply':
      return handleSchBatchApply(eda, params);

    case 'pcb.batch_apply':
      return handlePcbBatchApply(eda, params);

    case 'pcb.read_geometry':
      return handleReadPcbGeometry(eda, params);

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

    case 'document.save':
      return trySaveDocument(eda);

    case 'export.fab': {
      const format = String(params?.format ?? 'gerber');
      if (format === 'bom' || format === 'netlist' || format === 'pdf') {
        await ensureActiveSchematicPage(eda);
      } else if (format === 'gerber' || format === 'pnp') {
        await ensureActivePcbDocument(eda);
      }
      if (format === 'bom') {
        if (eda.sch_ManufactureData?.getBomFile) {
          try {
            const raw = await eda.sch_ManufactureData.getBomFile();
            const serialized = await serializeExportFile(raw, 'bom');
            if (
              !serialized.isBinaryZip &&
              typeof serialized.text === 'string' &&
              serialized.text.trim().length > 0
            ) {
              return { format, ...serialized };
            }
          } catch {
            // Fall through to schematic/PCB component table fallback
          }
        }
        if (eda.sch_PrimitiveComponent?.getAll) {
          try {
            const rawComps = await eda.sch_PrimitiveComponent.getAll();
            const comps = rawComps.map(normalizeComponent).filter((c) => c.designator || c.name);
            if (comps.length > 0) {
              const csvRows = [
                'reference,value,footprint,lcsc,mpn',
                ...comps.map((c) => {
                  const rawMatch = rawComps.find((r) => String(safeReadState(r, 'Designator') ?? '') === c.designator);
                  const fp = String(
                    safeReadState(rawMatch, 'FootprintName') ??
                      safeReadState(rawMatch, 'Footprint') ??
                      '',
                  );
                  return `"${(c.designator ?? '').replace(/"/g, '""')}","${(c.name ?? '').replace(/"/g, '""')}","${fp.replace(/"/g, '""')}","${(c.supplierId ?? '').replace(/"/g, '""')}","${(c.manufacturerId ?? '').replace(/"/g, '""')}"`;
                }),
              ];
              return {
                format,
                source: 'schematic_components_fallback',
                rowCount: comps.length,
                csv: csvRows.join('\n'),
              };
            }
          } catch {
            // Fall through to PCB component fallback
          }
        }
        if (eda.pcb_PrimitiveComponent?.getAll) {
          const rawComps = await eda.pcb_PrimitiveComponent.getAll();
          const rows: string[] = [];
          for (const c of rawComps) {
            const des = safeReadState(c, 'Designator');
            if (typeof des !== 'string' || !des.trim()) continue;
            const val = String(safeReadState(c, 'Value') ?? safeReadState(c, 'Name') ?? '');
            const fp = String(safeReadState(c, 'FootprintName') ?? safeReadState(c, 'Footprint') ?? '');
            const lcsc = String(safeReadState(c, 'SupplierId') ?? '');
            const mpn = String(safeReadState(c, 'ManufacturerId') ?? '');
            rows.push(
              `"${des.trim().replace(/"/g, '""')}","${val.replace(/"/g, '""')}","${fp.replace(/"/g, '""')}","${lcsc.replace(/"/g, '""')}","${mpn.replace(/"/g, '""')}"`,
            );
          }
          if (rows.length > 0) {
            return {
              format,
              source: 'pcb_components_fallback',
              rowCount: rows.length,
              csv: ['reference,value,footprint,lcsc,mpn', ...rows].join('\n'),
            };
          }
        }
        throw new Error('Export format "bom" API unavailable');
      }
      if (format === 'pnp') {
        let nativeXlsxSkipped = false;
        const pnpFn =
          eda.pcb_ManufactureData?.getPickAndPlaceFile?.bind(eda.pcb_ManufactureData) ??
          eda.pcb_ManufactureData?.getCoordinateFile?.bind(eda.pcb_ManufactureData);
        if (pnpFn) {
          try {
            const raw = await pnpFn();
            const serialized = await serializeExportFile(raw, 'pnp');
            if (serialized.isBinaryZip === true) {
              nativeXlsxSkipped = true;
            } else if (typeof serialized.text === 'string' && serialized.text.trim().length > 0) {
              return { format, ...serialized };
            }
          } catch {
            // Fall through to pcb_PrimitiveComponent fallback
          }
        }
        if (eda.pcb_PrimitiveComponent?.getAll) {
          const rawComps = await eda.pcb_PrimitiveComponent.getAll();
          const rows: string[] = [];
          for (const c of rawComps) {
            const des = safeReadState(c, 'Designator');
            if (typeof des !== 'string' || !des.trim()) continue;
            const rawX = safeReadState(c, 'X');
            const rawY = safeReadState(c, 'Y');
            const rawRot = safeReadState(c, 'Rotation');
            const rawLayer = safeReadState(c, 'Layer');
            const xMm = (typeof rawX === 'number' ? rawX : 0) * 0.0254;
            const yMm = (typeof rawY === 'number' ? rawY : 0) * 0.0254;
            const rot = typeof rawRot === 'number' ? rawRot : 0;
            const layer = rawLayer === 2 || String(rawLayer).toLowerCase().includes('bot') ? 'Bottom' : 'Top';
            rows.push(
              `"${des.trim().replace(/"/g, '""')}",${xMm.toFixed(4)},${yMm.toFixed(4)},${layer},${rot.toFixed(2)}`,
            );
          }
          return {
            format,
            source: 'pcb_components_fallback',
            ...(nativeXlsxSkipped ? { nativeXlsxSkipped: true } : {}),
            rowCount: rows.length,
            csv: ['Designator,Mid X,Mid Y,Layer,Rotation', ...rows].join('\n'),
          };
        }
        throw new Error('Export format "pnp" API unavailable');
      }
      if (format === 'netlist' && eda.sch_ManufactureData?.getNetlistFile) {
        return {
          format,
          ...(await serializeExportFile(await eda.sch_ManufactureData.getNetlistFile(), 'netlist')),
        };
      }
      if (format === 'pdf') {
        const apiPresent = {
          sch_ManufactureData: Boolean(eda.sch_ManufactureData),
          getPdfFile: typeof eda.sch_ManufactureData?.getPdfFile === 'function',
        };
        if (!apiPresent.getPdfFile) {
          return {
            format: 'pdf',
            exported: false,
            apiPresent,
            error: 'sch_ManufactureData.getPdfFile is unavailable on this runtime',
            hint: 'Export PDF manually via EasyEDA Pro GUI (File -> Export -> PDF) if native getPdfFile fails on 4.1.128.',
          };
        }
        try {
          const serialized = await serializeExportFile(
            await eda.sch_ManufactureData!.getPdfFile!(),
            'pdf',
          );
          const hasData =
            (typeof serialized.base64 === 'string' && serialized.base64.length > 0) ||
            (typeof serialized.sizeBytes === 'number' && serialized.sizeBytes > 0) ||
            (typeof serialized.text === 'string' && serialized.text.trim().length > 0);
          if (!hasData) {
            return {
              format: 'pdf',
              exported: false,
              apiPresent,
              error: 'sch_ManufactureData.getPdfFile returned empty payload',
              hint: 'Export PDF manually via EasyEDA Pro GUI (File -> Export -> PDF) if native getPdfFile fails on 4.1.128.',
            };
          }
          return { format, exported: true, ...serialized };
        } catch (err) {
          return {
            format: 'pdf',
            exported: false,
            apiPresent,
            error: err instanceof Error ? err.message : String(err),
            hint: 'Export PDF manually via EasyEDA Pro GUI (File -> Export -> PDF) if native getPdfFile fails on 4.1.128.',
          };
        }
      }
      if (format === 'gerber' && eda.pcb_ManufactureData?.getGerberFile) {
        const serialized = await serializeExportFile(await eda.pcb_ManufactureData.getGerberFile(), 'gerber');
        const hasBase64 = typeof serialized.base64 === 'string' && serialized.base64.length > 0;
        if (!hasBase64) {
          return {
            format: 'gerber',
            exported: false,
            error: 'getGerberFile returned empty payload',
          };
        }
        return {
          format,
          exported: true,
          ...serialized,
        };
      }
      throw new Error(`Export format "${format}" API unavailable`);
    }
  }
}
