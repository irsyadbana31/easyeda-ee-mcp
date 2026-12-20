import type { BridgeMethod } from '@easyeda-ee-mcp/shared';
import type { EdaRuntime } from './edaTypes.js';
import {
  ensureActivePcbDocument,
  ensureActiveSchematicPage,
  getEditorStatus,
  normalizeComponent,
  serializeExportFile,
  summarizeCheckResult,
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
