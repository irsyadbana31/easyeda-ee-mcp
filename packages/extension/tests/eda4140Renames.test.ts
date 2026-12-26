import { describe, expect, it, vi } from 'vitest';
import { probeSaveCapabilities, trySaveDocument } from '../src/edaHelpers.js';
import { resolveEdaRuntime } from '../src/runtimeShim.js';
import { handlePcbBatchApply } from '../src/pcbBatchHandler.js';
import { handleBridgeRequest } from '../src/handlers.js';
import type { EdaRuntime } from '../src/edaTypes.js';

describe('EasyEDA Pro 4.1.140 API renames', () => {
  it('resolveEdaRuntime preserves class prototype save() methods on sch_Document and pcb_Document', async () => {
    class SchDoc {
      async save() {
        return true;
      }
    }
    class PcbDoc {
      async save() {
        return true;
      }
    }
    const raw = {
      dmt_Schematic: {},
      dmt_Pcb: {},
      sch_Document: new SchDoc(),
      pcb_Document: new PcbDoc(),
    } as unknown as EdaRuntime;

    const resolved = resolveEdaRuntime(raw);
    expect(typeof resolved.sch_Document?.save).toBe('function');
    expect(typeof resolved.pcb_Document?.save).toBe('function');
    expect(typeof resolved.dmt_Schematic?.save).toBe('function');
    expect(typeof resolved.dmt_Pcb?.save).toBe('function');
    expect(await resolved.sch_Document!.save!()).toBe(true);
    expect(await resolved.pcb_Document!.save!()).toBe(true);
  });

  it('probeSaveCapabilities and trySaveDocument prefer 4.1.140 APIs and keep 4.1.128 fallbacks', async () => {
    const pcbSave = vi.fn(async () => true);
    const rebuildAllCopperRegions = vi.fn(async () => [{ id: 'p1' }]);
    const eda140: EdaRuntime = {
      dmt_SelectControl: {
        getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb-1' }),
      },
      pcb_Document: { save: pcbSave },
      pcb_PrimitivePour: { rebuildAllCopperRegions },
    };

    const caps = await probeSaveCapabilities(eda140);
    expect(caps.pcbDocumentSave).toBe(true);
    expect(caps.schDocumentSave).toBe(false);
    expect(caps.pcbRebuildAllCopperRegions).toBe(true);
    expect(caps.pcbRebuildPours).toBe(true);

    const saveRes = await trySaveDocument(eda140);
    expect(saveRes.saved).toBe(true);
    expect(saveRes.succeededCandidate).toBe('pcb_Document.save');
    expect(pcbSave).toHaveBeenCalledTimes(1);

    const dmtSave = vi.fn(async () => true);
    const eda128: EdaRuntime = {
      dmt_SelectControl: {
        getCurrentDocumentInfo: async () => ({ documentType: 1, uuid: 'sch-1' }),
      },
      dmt_Schematic: { save: dmtSave },
    };
    const fallbackRes = await trySaveDocument(eda128);
    expect(fallbackRes.saved).toBe(true);
    expect(fallbackRes.succeededCandidate).toBe('dmt_Schematic.save');
    expect(dmtSave).toHaveBeenCalledTimes(1);
  });

  it('pcbBatchHandler rebuild_pours prefers rebuildAllCopperRegions() over rebuildAll()', async () => {
    const rebuildAllCopperRegions = vi.fn(async () => [{ id: 'r1' }]);
    const rebuildAll = vi.fn(async () => true);
    const eda: EdaRuntime = {
      dmt_SelectControl: {
        getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb-1' }),
      },
      pcb_PrimitivePour: {
        getAll: async () => [],
        rebuildAllCopperRegions,
        rebuildAll,
      },
      pcb_Document: {
        save: async () => true,
      },
    };
    const res = await handlePcbBatchApply(eda, {
      ops: [{ op: 'rebuild_pours' }],
      confirmWrite: true,
    });
    expect(res.ok).toBe(true);
    expect(rebuildAllCopperRegions).toHaveBeenCalledTimes(1);
    expect(rebuildAll).not.toHaveBeenCalled();
  });

  it('exports PDF via sch_ManufactureData.getExportDocumentFile on schematic and netlist via pcb_ManufactureData on PCB', async () => {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
    const pdfFile = new File([pdfBytes], 'schematic.pdf', { type: 'application/pdf' });
    const getExportDocumentFile = vi.fn(async () => pdfFile);
    const schEda: EdaRuntime = {
      dmt_SelectControl: {
        getCurrentDocumentInfo: async () => ({ documentType: 1, uuid: 'sch-1' }),
      },
      sch_ManufactureData: { getExportDocumentFile },
    };
    const pdfRes = (await handleBridgeRequest(schEda, 'export.fab', { format: 'pdf' })) as {
      exported: boolean;
      source?: string;
      base64?: string;
    };
    expect(pdfRes.exported).toBe(true);
    expect(pdfRes.source).toBe('sch_ManufactureData.getExportDocumentFile');
    expect(pdfRes.base64).toBeTruthy();
    expect(getExportDocumentFile).toHaveBeenCalledWith('schematic', 'PDF');

    const nlFile = new File(['*NET*\n*SIGNAL* GND\n*END*\n'], 'netlist.enet', {
      type: 'text/plain',
    });
    const pcbGetNetlist = vi.fn(async () => nlFile);
    const pcbEda: EdaRuntime = {
      dmt_SelectControl: {
        getCurrentDocumentInfo: async () => ({ documentType: 'pcb', uuid: 'pcb-1' }),
      },
      sch_ManufactureData: { getNetlistFile: async () => null },
      pcb_ManufactureData: { getNetlistFile: pcbGetNetlist },
    };
    const nlRes = (await handleBridgeRequest(pcbEda, 'export.fab', { format: 'netlist' })) as {
      source?: string;
      text?: string;
    };
    expect(nlRes.source).toBe('pcb_ManufactureData.getNetlistFile');
    expect(nlRes.text).toContain('*NET*');
    expect(pcbGetNetlist).toHaveBeenCalledTimes(1);
  });

  it('reports PRIMITIVE_NOT_FOUND on missing SCH/PCB IDs and API_UNAVAILABLE_ON_RUNTIME for junction/noconnect', async () => {
    const schModify = vi.fn(async () => true);
    const schDelete = vi.fn(async () => false);
    const schEda: EdaRuntime = {
      dmt_SelectControl: {
        getCurrentDocumentInfo: async () => ({ documentType: 1, uuid: 'sch-1' }),
      },
      sch_PrimitiveText: {
        getAll: async () => [{ getState_PrimitiveId: () => 't_real', getState_Content: () => 'hi' }],
        modify: schModify,
        delete: schDelete,
      },
    };

    const modRes = (await handleBridgeRequest(schEda, 'schematic.batch_apply', {
      ops: [{ index: 0, op: { op: 'modify_text', id: 't_missing', text: 'x' } }],
    })) as { ok: boolean; results: Array<{ errorCode?: string; error?: string }> };
    expect(modRes.ok).toBe(false);
    expect(modRes.results[0].errorCode).toBe('PRIMITIVE_NOT_FOUND');
    expect(schModify).not.toHaveBeenCalled();

    const delRes = (await handleBridgeRequest(schEda, 'schematic.batch_apply', {
      ops: [{ index: 0, op: { op: 'delete_primitives', kind: 'text', ids: ['t_missing'] } }],
    })) as { ok: boolean; results: Array<{ errorCode?: string; error?: string }> };
    expect(delRes.ok).toBe(false);
    expect(delRes.results[0].errorCode).toBe('PRIMITIVE_NOT_FOUND');
    expect(schDelete).not.toHaveBeenCalled();

    const jRes = (await handleBridgeRequest(schEda, 'schematic.batch_apply', {
      ops: [
        { index: 0, op: { op: 'add_junction', x: 10, y: 20 } },
        { index: 1, op: { op: 'add_noconnect', x: 30, y: 40 } },
      ],
      stopOnError: false,
    })) as { ok: boolean; results: Array<{ errorCode?: string; error?: string }> };
    expect(jRes.ok).toBe(false);
    expect(jRes.results[0].errorCode).toBe('API_UNAVAILABLE_ON_RUNTIME');
    expect(jRes.results[0].error).toContain('4.1.140');
    expect(jRes.results[1].errorCode).toBe('API_UNAVAILABLE_ON_RUNTIME');
    expect(jRes.results[1].error).toContain('4.1.140');

    const pcbDelete = vi.fn(async () => {
      throw new TypeError("Cannot read properties of undefined (reading 'length')");
    });
    const pcbModify = vi.fn(async () => true);
    const pcbEda: EdaRuntime = {
      dmt_SelectControl: {
        getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb-1' }),
      },
      pcb_PrimitiveString: {
        getAll: async () => [{ getState_PrimitiveId: () => 's_real', getState_Text: () => 'OK' }],
        get: async (id: string) =>
          id === 's_real' ? { getState_PrimitiveId: () => 's_real', getState_Text: () => 'OK' } : null,
        delete: pcbDelete,
        modify: pcbModify,
      },
    };
    const pcbDelRes = await handlePcbBatchApply(pcbEda, {
      ops: [{ op: 'delete_primitives', kind: 'string', ids: ['s_missing'] }],
      confirmWrite: true,
    });
    expect(pcbDelRes.ok).toBe(false);
    expect(pcbDelRes.results[0].error).toContain('PRIMITIVE_NOT_FOUND');
    expect(pcbDelete).not.toHaveBeenCalled();

    const pcbModRes = await handlePcbBatchApply(pcbEda, {
      ops: [{ op: 'modify_text', id: 's_missing', text: 'NOPE' }],
      confirmWrite: true,
    });
    expect(pcbModRes.ok).toBe(false);
    expect(pcbModRes.results[0].error).toContain('PRIMITIVE_NOT_FOUND');
    expect(pcbModify).not.toHaveBeenCalled();
  });
});
