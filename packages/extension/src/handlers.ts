import type { BridgeMethod } from '@easyeda-ee-mcp/shared';
import type { EdaRuntime } from './edaTypes.js';
import {
  ensureActivePcbDocument,
  ensureActiveSchematicPage,
  extractFootprintName,
  getEditorStatus,
  mapDocumentType,
  readCurrentDocInfo,
  resolveComponentField,
  resolveComponentValue,
  safeReadState,
  serializeExportFile,
  summarizeCheckResult,
  trySaveDocument,
} from './edaHelpers.js';

function csvCell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function buildBomCsvFromComponents(rawComps: unknown[]): { rowCount: number; csv: string } {
  const rows: string[] = [];
  for (const c of rawComps) {
    const des = safeReadState(c, 'Designator');
    const desStr = typeof des === 'string' ? des.trim() : '';
    const val = resolveComponentValue(c);
    if (!desStr && !val) continue;
    const fp = extractFootprintName(c);
    const lcsc = resolveComponentField(c, ['SupplierId'], ['supplier part', 'lcsc', 'lcsc part', 'lcsc part #']);
    const mpn = resolveComponentField(c, ['ManufacturerId'], ['manufacturer part', 'mpn']);
    rows.push([csvCell(desStr), csvCell(val), csvCell(fp), csvCell(lcsc), csvCell(mpn)].join(','));
  }
  return {
    rowCount: rows.length,
    csv: ['reference,value,footprint,lcsc,mpn', ...rows].join('\n'),
  };
}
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
            const bom = buildBomCsvFromComponents(rawComps);
            if (bom.rowCount > 0) {
              return {
                format,
                source: 'schematic_components_fallback',
                ...bom,
              };
            }
          } catch {
            // Fall through to PCB component fallback
          }
        }
        if (eda.pcb_PrimitiveComponent?.getAll) {
          const rawComps = await eda.pcb_PrimitiveComponent.getAll();
          const bom = buildBomCsvFromComponents(rawComps);
          if (bom.rowCount > 0) {
            return {
              format,
              source: 'pcb_components_fallback',
              ...bom,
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
      if (format === 'netlist') {
        const docInfo = await readCurrentDocInfo(eda).catch(() => null);
        const docType = mapDocumentType(docInfo?.documentType);
        const candidates: Array<{ name: string; fn?: () => Promise<unknown> }> =
          docType === 'pcb'
            ? [
                {
                  name: 'pcb_ManufactureData.getNetlistFile',
                  fn: eda.pcb_ManufactureData?.getNetlistFile
                    ? () => eda.pcb_ManufactureData!.getNetlistFile!('netlist')
                    : undefined,
                },
                {
                  name: 'sch_ManufactureData.getNetlistFile',
                  fn: eda.sch_ManufactureData?.getNetlistFile
                    ? () => eda.sch_ManufactureData!.getNetlistFile!('netlist')
                    : undefined,
                },
              ]
            : [
                {
                  name: 'sch_ManufactureData.getNetlistFile',
                  fn: eda.sch_ManufactureData?.getNetlistFile
                    ? () => eda.sch_ManufactureData!.getNetlistFile!('netlist')
                    : undefined,
                },
                {
                  name: 'pcb_ManufactureData.getNetlistFile',
                  fn: eda.pcb_ManufactureData?.getNetlistFile
                    ? () => eda.pcb_ManufactureData!.getNetlistFile!('netlist')
                    : undefined,
                },
              ];
        for (const cand of candidates) {
          if (!cand.fn) continue;
          try {
            const raw = await cand.fn();
            const serialized = await serializeExportFile(raw, 'netlist');
            const hasData =
              (typeof serialized.text === 'string' && serialized.text.trim().length > 0) ||
              (typeof serialized.base64 === 'string' && serialized.base64.length > 0) ||
              (typeof serialized.sizeBytes === 'number' && serialized.sizeBytes > 0);
            if (hasData) {
              return { format, source: cand.name, ...serialized };
            }
          } catch {
            // Try next candidate
          }
        }
        return { format, exported: false, error: 'Netlist export returned empty payload' };
      }
      if (format === 'pdf') {
        const docInfo = await readCurrentDocInfo(eda).catch(() => null);
        const docType = mapDocumentType(docInfo?.documentType);
        const apiPresent = {
          sch_ManufactureData: Boolean(eda.sch_ManufactureData),
          getExportDocumentFile:
            typeof eda.sch_ManufactureData?.getExportDocumentFile === 'function',
          getPdfFile: typeof eda.sch_ManufactureData?.getPdfFile === 'function',
          pcbGetPdfFile: typeof eda.pcb_ManufactureData?.getPdfFile === 'function',
        };
        const pdfCandidates: Array<{ name: string; fn?: () => Promise<unknown> }> =
          docType === 'pcb'
            ? [
                {
                  name: 'pcb_ManufactureData.getPdfFile',
                  fn: eda.pcb_ManufactureData?.getPdfFile
                    ? () => eda.pcb_ManufactureData!.getPdfFile!('pcb')
                    : undefined,
                },
                {
                  name: 'sch_ManufactureData.getPdfFile',
                  fn: eda.sch_ManufactureData?.getPdfFile
                    ? () => eda.sch_ManufactureData!.getPdfFile!()
                    : undefined,
                },
              ]
            : [
                {
                  name: 'sch_ManufactureData.getExportDocumentFile',
                  fn: eda.sch_ManufactureData?.getExportDocumentFile
                    ? () => eda.sch_ManufactureData!.getExportDocumentFile!('schematic', 'PDF')
                    : undefined,
                },
                {
                  name: 'sch_ManufactureData.getPdfFile',
                  fn: eda.sch_ManufactureData?.getPdfFile
                    ? () => eda.sch_ManufactureData!.getPdfFile!()
                    : undefined,
                },
                {
                  name: 'pcb_ManufactureData.getPdfFile',
                  fn: eda.pcb_ManufactureData?.getPdfFile
                    ? () => eda.pcb_ManufactureData!.getPdfFile!('pcb')
                    : undefined,
                },
              ];
        const available = pdfCandidates.filter((c) => typeof c.fn === 'function');
        if (available.length === 0) {
          return {
            format: 'pdf',
            exported: false,
            apiPresent,
            error:
              'sch_ManufactureData.getExportDocumentFile/getPdfFile is unavailable on this runtime',
            hint: 'Export PDF manually via EasyEDA Pro GUI (File -> Export -> PDF) if native PDF export fails.',
          };
        }
        let lastErr = '';
        for (const cand of available) {
          try {
            const serialized = await serializeExportFile(await cand.fn!(), 'pdf');
            const hasData =
              (typeof serialized.base64 === 'string' && serialized.base64.length > 0) ||
              (typeof serialized.sizeBytes === 'number' && serialized.sizeBytes > 0) ||
              (typeof serialized.text === 'string' && serialized.text.trim().length > 0);
            if (hasData) {
              return { format, exported: true, source: cand.name, ...serialized };
            }
            lastErr = `${cand.name} returned empty payload`;
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
          }
        }
        return {
          format: 'pdf',
          exported: false,
          apiPresent,
          error: lastErr || 'PDF export returned empty payload',
          hint: 'Export PDF manually via EasyEDA Pro GUI (File -> Export -> PDF) if native PDF export fails.',
        };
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
