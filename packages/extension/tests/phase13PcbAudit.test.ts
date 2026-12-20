import { describe, expect, it } from 'vitest';
import type { PcbLiveGeometrySnapshot } from '@easyeda-ee-mcp/shared';
import { auditLivePcb } from '../../sidecar/src/index.js';
import type { EdaRuntime } from '../src/edaTypes.js';
import { handleBridgeRequest } from '../src/handlers.js';

const MM = 1 / 0.0254;

function makePhase13PcbEda(opts: { withPourIslands?: boolean; projectUuid?: string } = {}): EdaRuntime {
  // 50 mm x 30 mm board with a 10 mm x 6 mm antenna notch on the right edge (y=12..18)
  // AND a rounded corner? No — test rounded corner separately in another case.
  const notchLines = [
    { getState_Layer: () => 11, getState_StartX: () => 0, getState_StartY: () => 0, getState_EndX: () => 50 * MM, getState_EndY: () => 0 },
    { getState_Layer: () => 11, getState_StartX: () => 50 * MM, getState_StartY: () => 0, getState_EndX: () => 50 * MM, getState_EndY: () => 12 * MM },
    // Antenna notch inward to x=40 mm
    { getState_Layer: () => 11, getState_StartX: () => 50 * MM, getState_StartY: () => 12 * MM, getState_EndX: () => 40 * MM, getState_EndY: () => 12 * MM },
    { getState_Layer: () => 11, getState_StartX: () => 40 * MM, getState_StartY: () => 12 * MM, getState_EndX: () => 40 * MM, getState_EndY: () => 18 * MM },
    { getState_Layer: () => 11, getState_StartX: () => 40 * MM, getState_StartY: () => 18 * MM, getState_EndX: () => 50 * MM, getState_EndY: () => 18 * MM },
    { getState_Layer: () => 11, getState_StartX: () => 50 * MM, getState_StartY: () => 18 * MM, getState_EndX: () => 50 * MM, getState_EndY: () => 30 * MM },
    { getState_Layer: () => 11, getState_StartX: () => 50 * MM, getState_StartY: () => 30 * MM, getState_EndX: () => 0, getState_EndY: () => 30 * MM },
    { getState_Layer: () => 11, getState_StartX: () => 0, getState_StartY: () => 30 * MM, getState_EndX: () => 0, getState_EndY: () => 0 },
    // Copper tracks: USB_DP straight 10 mm + 90 deg arc (r = 2 mm -> pi mm ~ 3.1416 mm)
    { getState_PrimitiveId: () => 't-dp-1', getState_Net: () => 'USB_DP', getState_Layer: () => 1, getState_LineWidth: () => 8, getState_StartX: () => 10 * MM, getState_StartY: () => 10 * MM, getState_EndX: () => 20 * MM, getState_EndY: () => 10 * MM },
    // USB_DM straight 10 mm + chorded straight 2 mm (total 12 mm vs USB_DP ~13.1416 mm)
    { getState_PrimitiveId: () => 't-dm-1', getState_Net: () => 'USB_DM', getState_Layer: () => 1, getState_LineWidth: () => 8, getState_StartX: () => 10 * MM, getState_StartY: () => 11 * MM, getState_EndX: () => 22 * MM, getState_EndY: () => 11 * MM },
    // DW_OD near USB_DP
    { getState_PrimitiveId: () => 't-dw-1', getState_Net: () => 'DW_OD', getState_Layer: () => 1, getState_LineWidth: () => 10, getState_StartX: () => 10 * MM, getState_StartY: () => 9.2 * MM, getState_EndX: () => 20 * MM, getState_EndY: () => 9.2 * MM },
    // Doc layer line (must be skipped in rawVsClean)
    { getState_Layer: () => 13, getState_StartX: () => 0, getState_StartY: () => 0, getState_EndX: () => 100, getState_EndY: () => 100 },
  ];

  // 90 deg arc on USB_DP: center (20, 12), r=2 mm, start (20, 10) -> end (22, 12), CCW +90 deg
  const arcs = [
    {
      getState_PrimitiveId: () => 'a-dp-1',
      getState_Net: () => 'USB_DP',
      getState_Layer: () => 1,
      getState_StartX: () => 20 * MM,
      getState_StartY: () => 10 * MM,
      getState_EndX: () => 22 * MM,
      getState_EndY: () => 12 * MM,
      getState_CenterX: () => 20 * MM,
      getState_CenterY: () => 12 * MM,
      getState_Radius: () => 2 * MM,
      getState_ArcAngle: () => 90,
      getState_LineWidth: () => 8,
    },
  ];

  const comps = [
    { getState_PrimitiveId: () => 'c-u1', getState_Designator: () => 'U1', getState_Layer: () => 1 },
    { getState_PrimitiveId: () => 'c-tp', getState_Designator: () => 'TP1', getState_Layer: () => 1 },
  ];

  const pads = [
    // Normal pad inside outline
    {
      getState_PrimitiveId: () => 'p-u1-1',
      getState_ComponentPrimitiveId: () => 'c-u1',
      getState_PadNumber: () => '1',
      getState_Net: () => 'GND',
      getState_Layer: () => 1,
      getState_X: () => 5 * MM,
      getState_Y: () => 5 * MM,
      getState_Pad: () => ['RECT', 40, 40],
    },
    // Pad sitting inside the antenna notch (x=45, y=15) -> outside PCB!
    {
      getState_PrimitiveId: () => 'p-tp-1',
      getState_ComponentPrimitiveId: () => 'c-tp',
      getState_PadNumber: () => '1',
      getState_Net: () => 'TP',
      getState_Layer: () => 1,
      getState_X: () => 45 * MM,
      getState_Y: () => 15 * MM,
      getState_Pad: () => ['CIRCLE', 40, 40],
    },
  ];

  const strings = [
    // Designator U1 overlapping pad U1.1
    {
      getState_PrimitiveId: () => 's-u1',
      getState_Layer: () => 3,
      getState_ComponentPrimitiveId: () => 'c-u1',
      getState_Text: () => 'U1',
      getState_IsDesignator: () => true,
      getState_X: () => 5 * MM,
      getState_Y: () => 5 * MM,
      getState_Bounds: () => ({
        minX: 4.5 * MM,
        minY: 4.5 * MM,
        maxX: 5.8 * MM,
        maxY: 5.5 * MM,
      }),
    },
    // Copper string (skipped)
    { getState_Layer: () => 1, getState_Text: () => 'CU', getState_X: () => 100, getState_Y: () => 100 },
  ];

  const vias = [
    { getState_PrimitiveId: () => 'v-1', getState_Net: () => 'GND', getState_X: () => 5 * MM, getState_Y: () => 5 * MM, getState_HoleDiameter: () => 12, getState_Diameter: () => 24 },
    { getState_PrimitiveId: () => 'v-2', getState_Net: () => 'GND', getState_X: () => 8 * MM, getState_Y: () => 5 * MM, getState_HoleDiameter: () => 12, getState_Diameter: () => 24 },
  ];

  const pours = [
    {
      getState_PrimitiveId: () => 'pour-1',
      getState_Net: () => 'GND',
      getState_Layer: () => 1,
      getState_PourName: () => 'GND_TOP',
      getState_ComplexPolygon: () => [
        0, 0,
        50 * MM, 0,
        50 * MM, 30 * MM,
        0, 30 * MM,
      ],
      ...(opts.withPourIslands
        ? {
            getState_FillData: () => [
              // Actual poured copper covers x=40..45, y=12..18 (50% of notch zone 40..50 x 12..18!)
              [40 * MM, 12 * MM, 45 * MM, 12 * MM, 45 * MM, 18 * MM, 40 * MM, 18 * MM],
            ],
          }
        : {}),
    },
  ];

  const regions = [
    // Teardrop region must NOT be treated as keepout
    {
      getState_PrimitiveId: () => 'reg-td',
      getState_Layer: () => 1,
      getState_RegionName: () => 'teardrop',
      getState_RuleType: () => 2,
      getState_Polygon: () => [0, 0, 10, 0, 10, 10],
    },
    // Antenna keepout region
    {
      getState_PrimitiveId: () => 'reg-ko',
      getState_Layer: () => 1,
      getState_RegionName: () => 'ANT_KEEPOUT',
      getState_RuleType: () => 'NO_POUR',
      getState_Polygon: () => [40 * MM, 12 * MM, 50 * MM, 12 * MM, 50 * MM, 18 * MM, 40 * MM, 18 * MM],
    },
  ];

  return {
    dmt_Project: {
      getCurrentProjectInfo: async () => ({ uuid: opts.projectUuid ?? 'proj-b', name: 'BoardB' }),
    },
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb-b' }),
    },
    pcb_PrimitiveComponent: { getAll: async () => comps },
    pcb_PrimitivePad: { getAll: async () => pads },
    pcb_PrimitiveString: { getAll: async () => strings },
    pcb_PrimitiveLine: { getAll: async () => notchLines },
    pcb_PrimitiveArc: { getAll: async () => arcs },
    pcb_PrimitivePolyline: { getAll: async () => [] },
    pcb_PrimitiveVia: { getAll: async () => vias },
    pcb_PrimitivePour: { getAll: async () => pours },
    pcb_PrimitiveFill: { getAll: async () => [] },
    pcb_PrimitiveRegion: { getAll: async () => regions },
  };
}

describe('Phase 13.1 — Arc-aware live PCB geometry & ee_audit_live_pcb', () => {
  it('reads arcs, tracks, vias, pours, regions, and fails closed on expectedProjectUuid mismatch', async () => {
    const eda = makePhase13PcbEda({ withPourIslands: false, projectUuid: 'proj-b' });
    await expect(
      handleBridgeRequest(eda, 'pcb.read_geometry', { expectedProjectUuid: 'wrong-uuid' }),
    ).rejects.toThrow(/PROJECT_IDENTITY_MISMATCH/);

    const geom = (await handleBridgeRequest(eda, 'pcb.read_geometry', {
      expectedProjectUuid: 'proj-b',
    })) as PcbLiveGeometrySnapshot;

    expect(geom.capabilities?.hasArcs).toBe(true);
    expect(geom.capabilities?.hasPours).toBe(true);
    expect(geom.capabilities?.hasPourIslands).toBe(false);
    expect(geom.counts.tracks).toBe(3);
    expect(geom.counts.arcs).toBe(1);
    expect(geom.counts.vias).toBe(2);
    expect(geom.counts.regions).toBe(2);
    expect(geom.regions?.[0].isKeepout).toBe(false); // teardrop excluded
    expect(geom.regions?.[1].isKeepout).toBe(true);  // ANT_KEEPOUT
    expect(geom.pours?.[0].islandSource).toBe('unavailable');
    expect(geom.rawDiagnostics?.rawVsClean.lines.skipped).toBe(1);
    expect(geom.rawDiagnostics?.rawVsClean.silkTexts.skipped).toBe(1);
  });

  it('audits exact arc diff-pair length, notch, outside pad, silk overlap, clearance, via-in-pad, and honest pour_island_unavailable', async () => {
    const eda = makePhase13PcbEda({ withPourIslands: false });
    const geom = (await handleBridgeRequest(eda, 'pcb.read_geometry')) as PcbLiveGeometrySnapshot;
    const report = auditLivePcb(geom, {
      clearancePairs: [{ netA: 'DW_OD', netB: 'USB_DP', minClearanceMm: 0.2 }],
      diffPairs: [{ name: 'USB', netP: 'USB_DP', netN: 'USB_DM', maxSkewMm: 0.5 }],
    });

    // Silk-to-pad overlap
    expect(report.silkToPad.overlapCount).toBe(1);
    expect(report.silkToPad.overlappingDesignators).toEqual(['U1']);

    // Outline bbox + concave antenna notch + pad inside notch flagged outside
    expect(report.outline.status).toBe('ok');
    expect(report.outline.widthMm).toBeCloseTo(50, 2);
    expect(report.outline.heightMm).toBeCloseTo(30, 2);
    expect(report.outline.notchCount).toBe(1);
    expect(report.outline.notches[0].widthMm).toBeCloseTo(10, 1);
    expect(report.outline.notches[0].heightMm).toBeCloseTo(6, 1);
    expect(report.outline.padsOutsideOutline.map((p) => `${p.componentRef}.${p.padNumber}`)).toEqual(['TP1.1']);

    // Keepout zone auto-discovered from ANT_KEEPOUT region -> honestly reports pour_island_unavailable
    expect(report.keepoutCopper.status).toBe('pour_island_unavailable');
    expect(report.keepoutCopper.zones[0].name).toBe('ANT_KEEPOUT');
    expect(report.keepoutCopper.zones[0].byLayer[0].copperPercent).toBeNull();
    expect(report.keepoutCopper.zones[0].byLayer[0].source).toBe('pour_island_unavailable');

    // Named net-pair clearance: center dist = 0.8 mm, half widths = 4 mil + 5 mil = 9 mil = 0.2286 mm -> ~0.5714 mm
    expect(report.netClearances[0].measuredClearanceMm).toBeCloseTo(0.5714, 2);
    expect(report.netClearances[0].passed).toBe(true);

    // Diff pair: USB_DP = 10 + pi*2/2 = 13.1416 mm (exact arc length!), USB_DM = 12 mm -> skew 1.1416 mm
    expect(report.diffPairs[0].lengthPMm).toBeCloseTo(10 + Math.PI, 3);
    expect(report.diffPairs[0].lengthNMm).toBeCloseTo(12, 3);
    expect(report.diffPairs[0].skewMm).toBeCloseTo(Math.PI - 2, 3);
    expect(report.diffPairs[0].arcSegmentCountP).toBe(1);
    expect(report.diffPairs[0].passed).toBe(false);

    // Via count + via-in-pad (v-1 sits on U1.1)
    expect(report.vias.totalCount).toBe(2);
    expect(report.vias.byNet.GND).toBe(2);
    expect(report.vias.viaInPadCount).toBe(1);
    expect(report.vias.viaInPadRefs).toEqual(['U1.1']);
  });

  it('measures exact keepout copper % when live pour islands are exposed', async () => {
    const eda = makePhase13PcbEda({ withPourIslands: true });
    const geom = (await handleBridgeRequest(eda, 'pcb.read_geometry')) as PcbLiveGeometrySnapshot;
    const report = auditLivePcb(geom);

    expect(report.keepoutCopper.status).toBe('ok');
    expect(report.keepoutCopper.zones[0].byLayer[0].source).toBe('track_arc_pad_fill_pour_island');
    expect(report.keepoutCopper.zones[0].byLayer[0].pourIslandCount).toBe(1);
    // 50% pour island + TP1.1 pad sitting in right half => > 50%
    expect(report.keepoutCopper.zones[0].byLayer[0].copperPercent!).toBeGreaterThan(49);
    expect(report.keepoutCopper.zones[0].byLayer[0].copperPercent!).toBeLessThan(65);
  });

  it('does NOT falsely report rounded board corners (polyline arcs) as concave notches', async () => {
    const eda: EdaRuntime = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb-round' }) },
      pcb_PrimitivePolyline: {
        getAll: async () => [
          {
            getState_Layer: () => 11,
            getState_Source: () => [
              // 20 x 10 mm rectangle with 2 mm rounded corners using ARC commands
              2 * MM, 0,
              'L', 18 * MM, 0,
              'ARC', 90, 20 * MM, 2 * MM,
              'L', 20 * MM, 8 * MM,
              'ARC', 90, 18 * MM, 10 * MM,
              'L', 2 * MM, 10 * MM,
              'ARC', 90, 0, 8 * MM,
              'L', 0, 2 * MM,
              'ARC', 90, 2 * MM, 0,
            ],
          },
        ],
      },
      pcb_PrimitivePad: { getAll: async () => [] },
      pcb_PrimitiveString: { getAll: async () => [] },
      pcb_PrimitiveLine: { getAll: async () => [] },
      pcb_PrimitivePour: { getAll: async () => [] },
    };

    const geom = (await handleBridgeRequest(eda, 'pcb.read_geometry')) as PcbLiveGeometrySnapshot;
    const report = auditLivePcb(geom);
    expect(report.outline.status).toBe('ok');
    expect(report.outline.arcSegmentCount).toBe(4);
    expect(report.outline.widthMm).toBeCloseTo(20, 2);
    expect(report.outline.heightMm).toBeCloseTo(10, 2);
    expect(report.outline.notchCount).toBe(0);
  });
});
