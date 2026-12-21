import { describe, expect, it } from 'vitest';
import type { PcbLiveGeometrySnapshot } from '@easyeda-ee-mcp/shared';
import { diffPadsNetlistAgainstPcbPads } from '@easyeda-ee-mcp/ee-verifier';
import type { EdaRuntime } from '../src/edaTypes.js';
import { handleBridgeRequest } from '../src/handlers.js';

describe('Phase 13.4.2 — Live f90e35f residual bug regressions', () => {
  it('BUG-1: resolves <compId><padId> prefix and comp.pads fallback so USBC1 compound pads reach full parity', async () => {
    const usbcId = 'usbc1comp0001';
    const r1Id = 'r1comp0002';

    const eda: EdaRuntime = {
      dmt_SelectControl: {
        getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb-board-a' }),
      },
      pcb_PrimitiveComponent: {
        getAll: async () => [
          {
            getState_PrimitiveId: () => usbcId,
            getState_Designator: () => 'USBC1',
            getState_Layer: () => 1,
            // EasyEDA 4.1.128 exposes exact compound pad tokens via component.pads
            pads: [
              {
                primitiveId: `${usbcId}p1`,
                padNumber: 'A1B12',
                net: 'GND',
                layer: 1,
                x: 100,
                y: 100,
                pad: ['RECT', 20, 40],
              },
              {
                primitiveId: 'p2', // relative ID upgraded via `${compId}${rawId}`
                padNumber: 'B1A12',
                net: 'GND',
                layer: 1,
                x: 140,
                y: 100,
                pad: ['RECT', 20, 40],
              },
              {
                // Absent from pcb_PrimitivePad.getAll(), only present in comp.pads
                primitiveId: `${usbcId}p3`,
                padNumber: 'A4B9',
                net: '+5V_USB',
                layer: 1,
                x: 180,
                y: 100,
                pad: ['POLYGON', [0, 0, 20, 0, 20, 30, 0, 30]],
              },
              {
                primitiveId: `${usbcId}p4`,
                padNumber: 'B4A9',
                net: '+5V_USB',
                layer: 1,
                x: 220,
                y: 100,
                pad: ['RECT', 20, 40],
              },
            ],
          },
          {
            getState_PrimitiveId: () => r1Id,
            getState_Designator: () => 'R1',
            getState_Layer: () => 1,
          },
          {
            // Short 2-char ID must NOT falsely prefix-match unrelated pad IDs
            getState_PrimitiveId: () => 'e1',
            getState_Designator: () => 'SHORT1',
            getState_Layer: () => 1,
          },
        ],
      },
      pcb_PrimitivePad: {
        // Simulates EasyEDA Pro 4.1.128 omitting ParentComponentPrimitiveId
        getAll: async () => [
          {
            getState_PrimitiveId: () => `${usbcId}p1`,
            getState_PadNumber: () => 'A1B12',
            getState_Net: () => 'GND',
            getState_Layer: () => 1,
            getState_X: () => 100,
            getState_Y: () => 100,
            getState_Pad: () => ['RECT', 20, 40],
          },
          {
            // Missing net & padNumber in getAll(); upgraded from comp.pads relative ID 'p2'
            getState_PrimitiveId: () => `${usbcId}p2`,
            getState_Layer: () => 1,
            getState_X: () => 140,
            getState_Y: () => 100,
            getState_Pad: () => ['RECT', 20, 40],
          },
          {
            getState_PrimitiveId: () => `${r1Id}p1`,
            getState_PadNumber: () => '1',
            getState_Net: () => 'GND',
            getState_Layer: () => 1,
            getState_X: () => 400,
            getState_Y: () => 100,
            getState_Pad: () => ['RECT', 30, 30],
          },
          {
            getState_PrimitiveId: () => `${r1Id}p2`,
            getState_PadNumber: () => '2',
            getState_Net: () => '+5V_USB',
            getState_Layer: () => 1,
            getState_X: () => 460,
            getState_Y: () => 100,
            getState_Pad: () => ['RECT', 30, 30],
          },
          {
            // Starts with "e1", must remain unresolved rather than match SHORT1
            getState_PrimitiveId: () => 'e1999999',
            getState_PadNumber: () => '1',
            getState_Layer: () => 1,
            getState_X: () => 700,
            getState_Y: () => 100,
            getState_Pad: () => ['CIRCLE', 20, 20],
          },
        ],
      },
    };

    const snap = (await handleBridgeRequest(eda, 'pcb.read_geometry')) as PcbLiveGeometrySnapshot;
    const usbcPads = snap.pads.filter((p) => p.componentRef === 'USBC1');
    expect(usbcPads.map((p) => `${p.padNumber}:${p.net}`).sort()).toEqual([
      'A1B12:GND',
      'A4B9:+5V_USB',
      'B1A12:GND',
      'B4A9:+5V_USB',
    ]);
    expect(usbcPads.find((p) => p.padNumber === 'A4B9')?.shape).toBe('polygon');

    const shortMatched = snap.pads.filter((p) => p.componentRef === 'SHORT1');
    expect(shortMatched).toHaveLength(0);
    expect(snap.pads.filter((p) => p.componentRef.startsWith('FREE_PAD_'))).toHaveLength(1);

    const resNote = snap.rawDiagnostics?.notes.find((n) => n.startsWith('padRefResolution:'));
    expect(resNote).toContain('prefix=');
    expect(resNote).toContain('compPads=');
    expect(resNote).toContain('upgraded=1');
    expect(resNote).toContain('unresolved=1');

    // Verify exact Board A .asc parity with USBC1 compound tokens
    const asc = `
*NET*
*SIGNAL* GND
USBC1.A1B12 USBC1.B1A12 R1.1
*SIGNAL* +5V_USB
USBC1.A4B9 USBC1.B4A9 R1.2
*END*
`;
    const parityRes = diffPadsNetlistAgainstPcbPads(
      asc,
      snap.pads.filter((p) => !p.componentRef.startsWith('FREE_PAD_')),
    );
    expect(parityRes.parity.matched).toBe(true);
    expect(parityRes.parity.matchedNetCount).toBe(2);
    expect(parityRes.diagnostics).toHaveLength(0);
  });

  it('BUG-4: extracts footprint objects without [object Object] and resolves ={Value} templates in BOM fallback', async () => {
    const eda: EdaRuntime = {
      dmt_SelectControl: {
        getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb-dummy' }),
      },
      pcb_PrimitiveComponent: {
        getAll: async () => [
          {
            getState_Designator: () => 'R1',
            getState_Value: () => '10kΩ',
            getState_Footprint: () => ({ name: 'R0603', uuid: 'fp-uuid-r1' }),
            getState_SupplierId: () => 'C25804',
            getState_ManufacturerId: () => '0603WAF1002T5E',
          },
          {
            getState_Designator: () => 'R2',
            getState_Value: () => '={Value}',
            // Object has only libraryUuid/uuid -> must prefer OtherProperty.Footprint over uuid
            getState_Footprint: () => ({ libraryUuid: 'lib-1', uuid: 'fp-uuid-r2' }),
            getState_OtherProperty: () => ({
              Value: '100Ω',
              Footprint: 'R0603_L1.6-W0.8',
              'Supplier Part': 'C22775',
              'Manufacturer Part': '0603WAF1000T5E',
            }),
          },
          {
            getState_Designator: () => 'C1',
            getState_Name: () => '={Value}',
            // Empty object must never serialize as "[object Object]"
            getState_Footprint: () => ({}),
            getState_OtherProperty: () => ({
              Capacitance: '1uF',
              'Supplier Part': 'C15849',
            }),
          },
          {
            getState_Designator: () => 'U1',
            getState_Value: () => '={MissingKey}',
            getState_Footprint: () => ({ getName: () => 'QFN-24' }),
            getState_OtherProperty: () => ({
              'Device Name': 'MCU-XYZ',
              'Supplier Part': 'C99999',
            }),
          },
        ],
      },
    };

    const res = (await handleBridgeRequest(eda, 'export.fab', { format: 'bom' })) as {
      format: string;
      source: string;
      rowCount: number;
      csv: string;
    };

    expect(res.format).toBe('bom');
    expect(res.source).toBe('pcb_components_fallback');
    expect(res.rowCount).toBe(4);
    expect(res.csv).not.toContain('[object Object]');
    expect(res.csv).not.toContain('={Value}');
    expect(res.csv).not.toContain('={MissingKey}');
    expect(res.csv).toContain('"R1","10kΩ","R0603","C25804","0603WAF1002T5E"');
    expect(res.csv).toContain('"R2","100Ω","R0603_L1.6-W0.8","C22775","0603WAF1000T5E"');
    expect(res.csv).toContain('"C1","1uF","","C15849",""');
    expect(res.csv).toContain('"U1","MCU-XYZ","QFN-24","C99999",""');
  });
});
