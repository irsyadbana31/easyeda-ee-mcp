import { describe, expect, it } from 'vitest';
import { handleBridgeRequest } from '../src/handlers.js';
import type { EdaRuntime } from '../src/edaTypes.js';

function createMockPcbEda(opts?: {
  withSave?: boolean;
  withDirty?: boolean;
  failOnSecondMove?: boolean;
}) {
  const comps = new Map<string, Record<string, unknown>>([
    [
      'c1',
      {
        primitiveId: 'c1',
        designator: 'D1',
        x: 100,
        y: 200,
        rotation: 0,
        layer: 1,
        supplierId: 'C268450',
        manufacturerId: 'OLD-MPN',
        manufacturer: 'OldMfr',
        name: 'LED',
        value: 'RED',
      },
    ],
    [
      'u9',
      {
        primitiveId: 'u9',
        designator: 'U9',
        x: 500,
        y: 600,
        rotation: 90,
        layer: 1,
        supplierId: 'C5290152',
      },
    ],
  ]);

  const pads = new Map<string, Record<string, unknown>>([
    ['d1_p1', { primitiveId: 'd1_p1', parentId: 'c1', padNumber: '1', net: 'VCC', x: 100, y: 200, width: 20, height: 20, layer: 1 }],
    ['d1_p2', { primitiveId: 'd1_p2', parentId: 'c1', padNumber: '2', net: 'LED_K', x: 150, y: 200, width: 20, height: 20, layer: 1 }],
    ['u9_p1', { primitiveId: 'u9_p1', parentId: 'u9', padNumber: '1', net: '3V3', x: 500, y: 600, width: 20, height: 20, layer: 1 }],
    ['u9_p2', { primitiveId: 'u9_p2', parentId: 'u9', padNumber: '2', net: 'GND', x: 540, y: 600, width: 20, height: 20, layer: 1 }],
  ]);

  const strings = new Map<string, Record<string, unknown>>([
    ['s1', { primitiveId: 's1', text: 'D1', x: 100, y: 260, rotation: 0, layer: 3, fontSize: 32, lineWidth: 5, visible: true }],
    ['s2', { primitiveId: 's2', text: 'U9', x: 500, y: 660, rotation: 0, layer: 3, fontSize: 32, lineWidth: 5, visible: true }],
  ]);

  let nextId = 1;
  let createCalls = 0;
  let modifyCalls = 0;
  let deleteCalls = 0;

  const eda: EdaRuntime = {
    sys_Environment: {
      getEditorCurrentVersion: async () => '4.1.128',
    },
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({
        documentType: 3,
        uuid: 'pcb-uuid-1',
        projectName: 'LapTimer',
      }),
    },
    dmt_Pcb: {
      ...(opts?.withSave ? { save: async () => true } : {}),
      ...(opts?.withDirty ? { isModified: async () => true } : {}),
    },
    pcb_PrimitiveComponent: {
      getAll: async () => Array.from(comps.values()),
      get: async (id) => comps.get(id) ?? null,
      getAllPadsByPrimitiveId: async (id) =>
        Array.from(pads.values()).filter((p) => p.parentId === id),
      create: async (device, layer, x, y, rotation) => {
        createCalls++;
        const id = `new_${nextId++}`;
        const obj = { primitiveId: id, device, layer, x, y, rotation: rotation ?? 0 };
        comps.set(id, obj);
        pads.set(`${id}_pA`, { primitiveId: `${id}_pA`, parentId: id, padNumber: 'A', net: '', x, y, width: 20, height: 20, layer });
        pads.set(`${id}_pB`, { primitiveId: `${id}_pB`, parentId: id, padNumber: 'B', net: '', x: x + 40, y, width: 20, height: 20, layer });
        return obj;
      },
      modify: async (id, prop) => {
        modifyCalls++;
        if (opts?.failOnSecondMove && modifyCalls >= 2) {
          return false;
        }
        const cur = comps.get(id);
        if (!cur) return false;
        Object.assign(cur, prop);
        return true;
      },
      delete: async (ids) => {
        deleteCalls++;
        const arr = Array.isArray(ids) ? ids : [ids];
        for (const id of arr) comps.delete(id);
        return true;
      },
    },
    pcb_PrimitivePad: {
      getAll: async () => Array.from(pads.values()),
      modify: async (id, prop) => {
        const cur = pads.get(id);
        if (!cur) return false;
        Object.assign(cur, prop);
        return true;
      },
    },
    pcb_PrimitiveString: {
      getAll: async () => Array.from(strings.values()),
      get: async (id) => strings.get(id) ?? null,
      modify: async (id, prop) => {
        const cur = strings.get(id);
        if (!cur) return false;
        Object.assign(cur, prop);
        return true;
      },
    },
  };

  return {
    eda,
    comps,
    pads,
    strings,
    counters: () => ({ createCalls, modifyCalls, deleteCalls }),
  };
}

describe('Phase 13.2 + 13.3 PCB batch ops & save capabilities', () => {
  it('swap_bom_code checks expectedPadCount, supports dryRun, mutates live, and rolls back', async () => {
    const mock = createMockPcbEda();

    // dryRun does not mutate
    const dry = (await handleBridgeRequest(mock.eda, 'pcb.batch_apply', {
      dryRun: true,
      ops: [
        {
          op: 'swap_bom_code',
          ref: 'D1',
          lcsc: 'C84256',
          mpn: 'NEW-LED',
          expectedPadCount: 2,
        },
      ],
    })) as Record<string, unknown>;
    expect(dry.ok).toBe(true);
    expect(dry.status).toBe('dry_run');
    expect(dry.applied).toBe(false);
    expect(mock.counters().modifyCalls).toBe(0);
    expect(mock.comps.get('c1')?.supplierId).toBe('C268450');

    // pad count mismatch fails closed
    const badCount = (await handleBridgeRequest(mock.eda, 'pcb.batch_apply', {
      ops: [
        { op: 'swap_bom_code', ref: 'D1', lcsc: 'C84256', expectedPadCount: 4 },
      ],
    })) as Record<string, unknown>;
    expect(badCount.ok).toBe(false);
    expect((badCount.results as Array<{ error?: string }>)[0].error).toContain('PAD_COUNT_MISMATCH');

    // live swap succeeds
    const live = (await handleBridgeRequest(mock.eda, 'pcb.batch_apply', {
      ops: [
        { op: 'swap_bom_code', ref: 'D1', lcsc: 'C84256', mpn: 'NEW-LED', value: 'GREEN', expectedPadCount: 2 },
      ],
    })) as Record<string, unknown>;
    expect(live.ok).toBe(true);
    expect(mock.comps.get('c1')?.supplierId).toBe('C84256');
    expect(mock.comps.get('c1')?.manufacturerId).toBe('NEW-LED');

    // rollback restores previous supplierId when a subsequent op fails
    const rb = (await handleBridgeRequest(mock.eda, 'pcb.batch_apply', {
      ops: [
        { op: 'swap_bom_code', ref: 'D1', lcsc: 'C99999' },
        { op: 'move_component', ref: 'NONEXISTENT', x: 0, y: 0 },
      ],
    })) as Record<string, unknown>;
    expect(rb.ok).toBe(false);
    expect(rb.status).toBe('rolled_back');
    expect(mock.comps.get('c1')?.supplierId).toBe('C84256');
  });

  it('replace_footprint fails closed on unmapped connected pins and remaps nets live', async () => {
    const mock = createMockPcbEda();

    const unmapped = (await handleBridgeRequest(mock.eda, 'pcb.batch_apply', {
      dryRun: true,
      ops: [
        {
          op: 'replace_footprint',
          ref: 'U9',
          device: { libraryUuid: 'lib1', uuid: 'wroom02' },
          pinRemap: { '1': 'A' },
        },
      ],
    })) as Record<string, unknown>;
    expect(unmapped.ok).toBe(false);
    expect((unmapped.results as Array<{ error?: string }>)[0].error).toContain('UNMAPPED_CONNECTED_PINS');

    const okDry = (await handleBridgeRequest(mock.eda, 'pcb.batch_apply', {
      dryRun: true,
      ops: [
        {
          op: 'replace_footprint',
          ref: 'U9',
          device: { libraryUuid: 'lib1', uuid: 'wroom02' },
          pinRemap: { '1': 'A', '2': 'B' },
        },
      ],
    })) as Record<string, unknown>;
    expect(okDry.ok).toBe(true);
    expect(okDry.status).toBe('dry_run');
    expect(mock.counters().createCalls).toBe(0);

    const live = (await handleBridgeRequest(mock.eda, 'pcb.batch_apply', {
      ops: [
        {
          op: 'replace_footprint',
          ref: 'U9',
          device: { libraryUuid: 'lib1', uuid: 'wroom02' },
          pinRemap: { '1': 'A', '2': 'B' },
        },
      ],
    })) as Record<string, unknown>;
    expect(live.ok).toBe(true);
    expect(mock.comps.has('u9')).toBe(false);
    expect(mock.comps.has('new_1')).toBe(true);
    expect(mock.comps.get('new_1')?.designator).toBe('U9');
    expect(mock.pads.get('new_1_pA')?.net).toBe('3V3');
    expect(mock.pads.get('new_1_pB')?.net).toBe('GND');
  });

  it('cleanup_silk aborts on pad clearance violation and rolls back on failure', async () => {
    const mock = createMockPcbEda();

    const viol = (await handleBridgeRequest(mock.eda, 'pcb.batch_apply', {
      dryRun: true,
      ops: [
        {
          op: 'cleanup_silk',
          minPadClearanceMil: 10,
          moves: [{ ref: 'D1', x: 105, y: 205 }],
        },
      ],
    })) as Record<string, unknown>;
    expect(viol.ok).toBe(false);
    expect((viol.results as Array<{ error?: string }>)[0].error).toContain(
      'SILK_PAD_CLEARANCE_VIOLATION',
    );

    const ok = (await handleBridgeRequest(mock.eda, 'pcb.batch_apply', {
      ops: [
        {
          op: 'cleanup_silk',
          minPadClearanceMil: 10,
          moves: [
            { ref: 'D1', x: 100, y: 300, rotation: 90 },
            { ref: 'U9', x: 500, y: 700 },
          ],
        },
      ],
    })) as Record<string, unknown>;
    expect(ok.ok).toBe(true);
    expect(mock.strings.get('s1')?.y).toBe(300);
    expect(mock.strings.get('s1')?.rotation).toBe(90);
    expect(mock.strings.get('s2')?.y).toBe(700);
  });

  it('reports honest saveCapabilities in status.get and unifies document.save', async () => {
    const noSaveMock = createMockPcbEda({ withSave: false, withDirty: false });
    const status = (await handleBridgeRequest(noSaveMock.eda, 'status.get')) as {
      saveCapabilities: {
        dmtPcbSave: boolean;
        dirtyStateApiAvailable: boolean;
        dirty: boolean | null;
      };
    };
    expect(status.saveCapabilities.dmtPcbSave).toBe(false);
    expect(status.saveCapabilities.dirtyStateApiAvailable).toBe(false);
    expect(status.saveCapabilities.dirty).toBeNull();

    const saveNoApi = (await handleBridgeRequest(noSaveMock.eda, 'document.save')) as {
      saved: boolean;
      status: string;
    };
    expect(saveNoApi.saved).toBe(false);
    expect(saveNoApi.status).toBe('gui-required');

    const withSaveMock = createMockPcbEda({ withSave: true, withDirty: true });
    const status2 = (await handleBridgeRequest(withSaveMock.eda, 'status.get')) as {
      saveCapabilities: {
        dmtPcbSave: boolean;
        dirtyStateApiAvailable: boolean;
        dirty: boolean | null;
      };
    };
    expect(status2.saveCapabilities.dmtPcbSave).toBe(true);
    expect(status2.saveCapabilities.dirtyStateApiAvailable).toBe(true);
    expect(status2.saveCapabilities.dirty).toBe(true);

    const saveOk = (await handleBridgeRequest(withSaveMock.eda, 'document.save')) as {
      saved: boolean;
      status: string;
      succeededCandidate: string;
    };
    expect(saveOk.saved).toBe(true);
    expect(saveOk.status).toBe('ok');
    expect(saveOk.succeededCandidate).toBe('dmt_Pcb.save');
  });

  it('returns structured pdf diagnosis when getPdfFile is missing', async () => {
    const mock = createMockPcbEda();
    const res = (await handleBridgeRequest(mock.eda, 'export.fab', { format: 'pdf' })) as {
      format: string;
      exported: boolean;
      apiPresent: { getPdfFile: boolean };
    };
    expect(res.format).toBe('pdf');
    expect(res.exported).toBe(false);
    expect(res.apiPresent.getPdfFile).toBe(false);
  });

  it('BUG-2: falls back to pcb_PrimitivePad.getAll when getAllPadsByPrimitiveId is absent', async () => {
    const mock = createMockPcbEda();
    // Simulate EasyEDA Pro 4.1.128 where getAllPadsByPrimitiveId is undefined
    delete mock.eda.pcb_PrimitiveComponent!.getAllPadsByPrimitiveId;
    // Remap parentId -> parentComponentPrimitiveId on pads
    for (const p of mock.pads.values()) {
      p.parentComponentPrimitiveId = p.parentId;
    }

    const okCount = (await handleBridgeRequest(mock.eda, 'pcb.batch_apply', {
      dryRun: true,
      ops: [{ op: 'swap_bom_code', ref: 'D1', lcsc: 'C84256', expectedPadCount: 2 }],
    })) as Record<string, unknown>;
    expect(okCount.ok).toBe(true);

    const badCount = (await handleBridgeRequest(mock.eda, 'pcb.batch_apply', {
      dryRun: true,
      ops: [{ op: 'swap_bom_code', ref: 'D1', lcsc: 'C84256', expectedPadCount: 4 }],
    })) as Record<string, unknown>;
    expect(badCount.ok).toBe(false);
    expect((badCount.results as Array<{ error?: string }>)[0].error).toContain('PAD_COUNT_MISMATCH');

    const replaced = (await handleBridgeRequest(mock.eda, 'pcb.batch_apply', {
      ops: [
        {
          op: 'replace_footprint',
          ref: 'U9',
          device: { libraryUuid: 'lib1', uuid: 'wroom02' },
          pinRemap: { '1': 'A', '2': 'B' },
        },
      ],
    })) as Record<string, unknown>;
    expect(replaced.ok).toBe(true);
    const data = (replaced.results as Array<{ data?: { remappedPads?: string[] } }>)[0].data;
    expect(data?.remappedPads).toHaveLength(2);
    expect(mock.pads.get('new_1_pA')?.net).toBe('3V3');
    expect(mock.pads.get('new_1_pB')?.net).toBe('GND');

    // Fail closed when NO pad API exists at all
    delete mock.eda.pcb_PrimitivePad!.getAll;
    const noApi = (await handleBridgeRequest(mock.eda, 'pcb.batch_apply', {
      dryRun: true,
      ops: [
        {
          op: 'replace_footprint',
          ref: 'D1',
          device: { libraryUuid: 'lib1', uuid: 'dfn' },
          pinRemap: { '1': 'A', '2': 'B' },
        },
      ],
    })) as Record<string, unknown>;
    expect(noApi.ok).toBe(false);
    expect((noApi.results as Array<{ error?: string }>)[0].error).toContain('PAD_API_UNAVAILABLE');
  });

  it('BUG-3: cleanup_silk moves NameX/NameY designators or throws FOOTPRINT_DESIGNATOR_UNSUPPORTED_RUNTIME', async () => {
    const mock = createMockPcbEda();
    // Clear standalone strings so D1/U9 are footprint-bound only
    mock.strings.clear();
    // Give D1 NameX/NameY, leave U9 without designator coords
    mock.comps.get('c1')!.nameX = 100;
    mock.comps.get('c1')!.nameY = 260;

    const moveOk = (await handleBridgeRequest(mock.eda, 'pcb.batch_apply', {
      ops: [
        {
          op: 'cleanup_silk',
          minPadClearanceMil: 6,
          moves: [{ ref: 'D1', x: 100, y: 310, rotation: 90 }],
        },
      ],
    })) as Record<string, unknown>;
    expect(moveOk.ok).toBe(true);
    expect(mock.comps.get('c1')?.nameY).toBe(310);
    expect(mock.comps.get('c1')?.nameRotation).toBe(90);

    const unsupported = (await handleBridgeRequest(mock.eda, 'pcb.batch_apply', {
      dryRun: true,
      ops: [
        {
          op: 'cleanup_silk',
          moves: [{ ref: 'U9', x: 500, y: 700 }],
        },
      ],
    })) as Record<string, unknown>;
    expect(unsupported.ok).toBe(false);
    expect((unsupported.results as Array<{ error?: string }>)[0].error).toContain(
      'FOOTPRINT_DESIGNATOR_UNSUPPORTED_RUNTIME',
    );
  });

  it('BUG-4: export.fab skips binary xlsx PnP for CSV fallback, falls back BOM to PCB, and encodes Gerber without Buffer', async () => {
    const mock = createMockPcbEda();
    const xlsxBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0xff, 0xfe]);
    mock.eda.pcb_ManufactureData = {
      getPickAndPlaceFile: async () => ({
        name: 'Pick_Place',
        size: xlsxBytes.length,
        arrayBuffer: async () => xlsxBytes.buffer.slice(0),
        text: async () => 'CORRUPT_SHOULD_NOT_BE_CALLED',
      }),
      getGerberFile: async () => ({
        name: 'gerber_out',
        size: xlsxBytes.length,
        arrayBuffer: async () => xlsxBytes.buffer.slice(0),
      }),
    };

    const pnpRes = (await handleBridgeRequest(mock.eda, 'export.fab', { format: 'pnp' })) as {
      format: string;
      source: string;
      nativeXlsxSkipped?: boolean;
      csv: string;
    };
    expect(pnpRes.format).toBe('pnp');
    expect(pnpRes.source).toBe('pcb_components_fallback');
    expect(pnpRes.nativeXlsxSkipped).toBe(true);
    expect(pnpRes.csv).toContain('Designator,Mid X,Mid Y,Layer,Rotation');
    expect(pnpRes.csv).toContain('"D1"');

    const bomRes = (await handleBridgeRequest(mock.eda, 'export.fab', { format: 'bom' })) as {
      format: string;
      source: string;
      csv: string;
    };
    expect(bomRes.format).toBe('bom');
    expect(bomRes.source).toBe('pcb_components_fallback');
    expect(bomRes.csv).toContain('reference,value,footprint,lcsc,mpn');
    expect(bomRes.csv).toContain('C268450');

    const gerberRes = (await handleBridgeRequest(mock.eda, 'export.fab', { format: 'gerber' })) as {
      format: string;
      exported: boolean;
      fileName: string;
      base64: string;
    };
    expect(gerberRes.exported).toBe(true);
    expect(gerberRes.fileName).toBe('gerber_out.zip');
    expect(Buffer.from(gerberRes.base64, 'base64')).toEqual(Buffer.from(xlsxBytes));
  });
});
