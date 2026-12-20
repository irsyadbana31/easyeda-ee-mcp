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

describe('Phase 13.1.1 — EasyEDA Pro Y-UP R-rect outline & coordinate_frame_mismatch regressions', () => {
  it('1. Board B fixture: R rectangle top-left (0, 58 mm) decodes to y=0..58 mm with 0/4 pads outside', async () => {
    const eda: EdaRuntime = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb-b-rect' }) },
      pcb_PrimitivePolyline: {
        getAll: async () => [
          {
            getState_Layer: () => 11,
            // EasyEDA Pro IPCB_Polygon instance with getSource() method: ['R', x, y(top-left), w, h, rot, cornerRadius]
            getState_Polygon: () => ({
              getSource: () => ['R', 0, 58 * MM, 88 * MM, 58 * MM, 0, 0],
            }),
          },
        ],
      },
      pcb_PrimitiveComponent: {
        getAll: async () => [
          { getState_PrimitiveId: () => 'c1', getState_Designator: () => 'U4', getState_Layer: () => 1 },
        ],
      },
      pcb_PrimitivePad: {
        getAll: async () => [
          { getState_PrimitiveId: () => 'p1', getState_ComponentPrimitiveId: () => 'c1', getState_PadNumber: () => '1', getState_Layer: () => 1, getState_X: () => 10 * MM, getState_Y: () => 3.5 * MM, getState_Pad: () => ['RECT', 40, 40] },
          { getState_PrimitiveId: () => 'p2', getState_ComponentPrimitiveId: () => 'c1', getState_PadNumber: () => '2', getState_Layer: () => 1, getState_X: () => 80 * MM, getState_Y: () => 55 * MM, getState_Pad: () => ['RECT', 40, 40] },
          { getState_PrimitiveId: () => 'p3', getState_ComponentPrimitiveId: () => 'c1', getState_PadNumber: () => '3', getState_Layer: () => 1, getState_X: () => 44 * MM, getState_Y: () => 29 * MM, getState_Pad: () => ['RECT', 40, 40] },
          { getState_PrimitiveId: () => 'p4', getState_ComponentPrimitiveId: () => 'c1', getState_PadNumber: () => '4', getState_Layer: () => 1, getState_X: () => 70 * MM, getState_Y: () => 12 * MM, getState_Pad: () => ['RECT', 40, 40] },
        ],
      },
      pcb_PrimitiveString: { getAll: async () => [] },
      pcb_PrimitiveLine: { getAll: async () => [] },
      pcb_PrimitivePour: { getAll: async () => [] },
      pcb_PrimitiveFill: {
        getAll: async () => [
          {
            getState_PrimitiveId: () => 'f1',
            getState_Layer: () => 1,
            getState_Polygon: () => ({ getSource: () => ['R', 5 * MM, 50 * MM, 10 * MM, 10 * MM, 0, 0] }),
          },
        ],
      },
    };

    const geom = (await handleBridgeRequest(eda, 'pcb.read_geometry')) as PcbLiveGeometrySnapshot;
    const report = auditLivePcb(geom);

    expect(report.outline.status).toBe('ok');
    expect(report.outline.bboxMm?.minX).toBeCloseTo(0, 2);
    expect(report.outline.bboxMm?.maxX).toBeCloseTo(88, 2);
    expect(report.outline.bboxMm?.minY).toBeCloseTo(0, 2);
    expect(report.outline.bboxMm?.maxY).toBeCloseTo(58, 2);
    expect(report.outline.padsOutsideOutline).toHaveLength(0);
    expect(report.summary.padsOutsideOutlineCount).toBe(0);
    expect(report.rawDiagnostics.frameDiagnostics?.outlineRawRectsExpanded).toBe(1);
    expect(report.rawDiagnostics.frameDiagnostics?.outlineSourceKinds?.polyline_R).toBe(1);
    // Verify fill R-rect also decoded in Y-UP: y=40..50 mm
    const fillYs = geom.fills![0].polygon.map((p) => p.yMil / MM);
    expect(Math.min(...fillYs)).toBeCloseTo(40, 2);
    expect(Math.max(...fillYs)).toBeCloseTo(50, 2);
  });

  it('2. Board B rounded R-rectangle decodes to y=0..58 mm with 4 arcs and 0 false notches', async () => {
    const eda: EdaRuntime = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb-b-rr' }) },
      pcb_PrimitivePolyline: {
        getAll: async () => [
          {
            getState_Layer: () => 11,
            getState_Source: () => ['R', 0, 58 * MM, 88 * MM, 58 * MM, 0, 2 * MM],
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
    expect(report.outline.notchCount).toBe(0);
    expect(report.outline.bboxMm?.minY).toBeCloseTo(0, 2);
    expect(report.outline.bboxMm?.maxY).toBeCloseTo(58, 2);
  });

  it('3. Board A control fixture: 58x38 mm with concave notch (x=4.711..18.911, y=31.762..38)', async () => {
    const lines = [
      [0, 0, 58, 0],
      [58, 0, 58, 38],
      [58, 38, 18.911, 38],
      [18.911, 38, 18.911, 31.762],
      [18.911, 31.762, 4.711, 31.762],
      [4.711, 31.762, 4.711, 38],
      [4.711, 38, 0, 38],
      [0, 38, 0, 0],
    ].map(([x1, y1, x2, y2]) => ({
      getState_Layer: () => 11,
      getState_StartX: () => x1 * MM,
      getState_StartY: () => y1 * MM,
      getState_EndX: () => x2 * MM,
      getState_EndY: () => y2 * MM,
    }));

    const eda: EdaRuntime = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb-a' }) },
      pcb_PrimitiveLine: { getAll: async () => lines },
      pcb_PrimitivePad: {
        getAll: async () => [
          { getState_PrimitiveId: () => 'p1', getState_Designator: () => 'U1', getState_PadNumber: () => '1', getState_Layer: () => 1, getState_X: () => 30 * MM, getState_Y: () => 20 * MM, getState_Pad: () => ['RECT', 40, 40] },
          { getState_PrimitiveId: () => 'p2', getState_Designator: () => 'R1', getState_PadNumber: () => '1', getState_Layer: () => 1, getState_X: () => 10 * MM, getState_Y: () => 10 * MM, getState_Pad: () => ['RECT', 40, 40] },
        ],
      },
      pcb_PrimitiveString: { getAll: async () => [] },
      pcb_PrimitivePour: { getAll: async () => [] },
    };

    const geom = (await handleBridgeRequest(eda, 'pcb.read_geometry')) as PcbLiveGeometrySnapshot;
    const report = auditLivePcb(geom);

    expect(report.outline.status).toBe('ok');
    expect(report.outline.bboxMm?.minX).toBeCloseTo(0, 2);
    expect(report.outline.bboxMm?.minY).toBeCloseTo(0, 2);
    expect(report.outline.widthMm).toBeCloseTo(58, 2);
    expect(report.outline.heightMm).toBeCloseTo(38, 2);
    expect(report.outline.notchCount).toBe(1);
    expect(report.outline.notches[0].bboxMm.minX).toBeCloseTo(4.711, 2);
    expect(report.outline.notches[0].bboxMm.maxX).toBeCloseTo(18.911, 2);
    expect(report.outline.notches[0].bboxMm.minY).toBeCloseTo(31.762, 2);
    expect(report.outline.padsOutsideOutline).toHaveLength(0);
  });

  it('4. genuine single pad outside outline still emits exactly 1 PCB_PAD_OUTSIDE_OUTLINE', () => {
    const snap: PcbLiveGeometrySnapshot = {
      pads: [
        { componentRef: 'U1', padNumber: '1', layer: 'top', xMil: 10 * MM, yMil: 10 * MM, widthMil: 40, heightMil: 40, rotationDeg: 0, shape: 'rect' },
        { componentRef: 'BAD', padNumber: '1', layer: 'top', xMil: 65 * MM, yMil: 10 * MM, widthMil: 40, heightMil: 40, rotationDeg: 0, shape: 'rect' },
      ],
      silkTexts: [],
      outlineSegments: [
        { kind: 'line', layer: 11, x1Mil: 0, y1Mil: 0, x2Mil: 50 * MM, y2Mil: 0 },
        { kind: 'line', layer: 11, x1Mil: 50 * MM, y1Mil: 0, x2Mil: 50 * MM, y2Mil: 30 * MM },
        { kind: 'line', layer: 11, x1Mil: 50 * MM, y1Mil: 30 * MM, x2Mil: 0, y2Mil: 30 * MM },
        { kind: 'line', layer: 11, x1Mil: 0, y1Mil: 30 * MM, x2Mil: 0, y2Mil: 0 },
      ],
      counts: { components: 2, pads: 2, silkTexts: 0, freeSilkTexts: 0, designatorSilkTexts: 0 },
      warnings: [],
    };
    const report = auditLivePcb(snap);
    expect(report.outline.status).toBe('ok');
    expect(report.summary.padsOutsideOutlineCount).toBe(1);
    expect(report.outline.padsOutsideOutline[0].componentRef).toBe('BAD');
    expect(report.diagnostics.some((d) => d.code === 'PCB_PAD_OUTSIDE_OUTLINE')).toBe(true);
    expect(report.diagnostics.some((d) => d.code === 'PCB_COORDINATE_FRAME_MISMATCH')).toBe(false);
  });

  it('5. pad inside inner cutout loop is reported as outside', () => {
    const snap: PcbLiveGeometrySnapshot = {
      pads: [
        { componentRef: 'U1', padNumber: '1', layer: 'top', xMil: 5 * MM, yMil: 5 * MM, widthMil: 30, heightMil: 30, rotationDeg: 0, shape: 'rect' },
        { componentRef: 'HOLEPAD', padNumber: '1', layer: 'top', xMil: 25 * MM, yMil: 15 * MM, widthMil: 30, heightMil: 30, rotationDeg: 0, shape: 'rect' },
      ],
      silkTexts: [],
      outlineSegments: [
        // Outer 50x30 mm
        { kind: 'line', layer: 11, x1Mil: 0, y1Mil: 0, x2Mil: 50 * MM, y2Mil: 0 },
        { kind: 'line', layer: 11, x1Mil: 50 * MM, y1Mil: 0, x2Mil: 50 * MM, y2Mil: 30 * MM },
        { kind: 'line', layer: 11, x1Mil: 50 * MM, y1Mil: 30 * MM, x2Mil: 0, y2Mil: 30 * MM },
        { kind: 'line', layer: 11, x1Mil: 0, y1Mil: 30 * MM, x2Mil: 0, y2Mil: 0 },
        // Inner cutout 20..30 x 10..20 mm
        { kind: 'line', layer: 11, x1Mil: 20 * MM, y1Mil: 10 * MM, x2Mil: 30 * MM, y2Mil: 10 * MM },
        { kind: 'line', layer: 11, x1Mil: 30 * MM, y1Mil: 10 * MM, x2Mil: 30 * MM, y2Mil: 20 * MM },
        { kind: 'line', layer: 11, x1Mil: 30 * MM, y1Mil: 20 * MM, x2Mil: 20 * MM, y2Mil: 20 * MM },
        { kind: 'line', layer: 11, x1Mil: 20 * MM, y1Mil: 20 * MM, x2Mil: 20 * MM, y2Mil: 10 * MM },
      ],
      counts: { components: 2, pads: 2, silkTexts: 0, freeSilkTexts: 0, designatorSilkTexts: 0 },
      warnings: [],
    };
    const report = auditLivePcb(snap);
    expect(report.outline.notchCount).toBe(1);
    expect(report.outline.notches[0].source).toBe('inner_cutout');
    expect(report.outline.padsOutsideOutline.map((p) => p.componentRef)).toEqual(['HOLEPAD']);
  });

  it('6. disjoint total frame mismatch emits single PCB_COORDINATE_FRAME_MISMATCH instead of false pad flood', () => {
    const snap: PcbLiveGeometrySnapshot = {
      pads: [
        { componentRef: 'U1', padNumber: '1', layer: 'top', xMil: 10 * MM, yMil: 3.5 * MM, widthMil: 40, heightMil: 40, rotationDeg: 0, shape: 'rect' },
        { componentRef: 'U1', padNumber: '2', layer: 'top', xMil: 30 * MM, yMil: 20 * MM, widthMil: 40, heightMil: 40, rotationDeg: 0, shape: 'rect' },
        { componentRef: 'U2', padNumber: '1', layer: 'top', xMil: 60 * MM, yMil: 40 * MM, widthMil: 40, heightMil: 40, rotationDeg: 0, shape: 'rect' },
        { componentRef: 'U2', padNumber: '2', layer: 'top', xMil: 80 * MM, yMil: 55 * MM, widthMil: 40, heightMil: 40, rotationDeg: 0, shape: 'rect' },
      ],
      silkTexts: [],
      // Shifted +58 mm in Y: y=58..116 mm vs pads y=3.5..55 mm
      outlineSegments: [
        { kind: 'line', layer: 11, x1Mil: 0, y1Mil: 58 * MM, x2Mil: 88 * MM, y2Mil: 58 * MM },
        { kind: 'line', layer: 11, x1Mil: 88 * MM, y1Mil: 58 * MM, x2Mil: 88 * MM, y2Mil: 116 * MM },
        { kind: 'line', layer: 11, x1Mil: 88 * MM, y1Mil: 116 * MM, x2Mil: 0, y2Mil: 116 * MM },
        { kind: 'line', layer: 11, x1Mil: 0, y1Mil: 116 * MM, x2Mil: 0, y2Mil: 58 * MM },
      ],
      counts: { components: 2, pads: 4, silkTexts: 0, freeSilkTexts: 0, designatorSilkTexts: 0 },
      warnings: [],
    };
    const report = auditLivePcb(snap);
    expect(report.ok).toBe(false);
    expect(report.outline.status).toBe('coordinate_frame_mismatch');
    expect(report.outline.rawPadsOutsideCount).toBe(4);
    expect(report.summary.padsOutsideOutlineCount).toBe(0);
    expect(report.diagnostics.some((d) => d.code === 'PCB_COORDINATE_FRAME_MISMATCH')).toBe(true);
    expect(report.diagnostics.some((d) => d.code === 'PCB_PAD_OUTSIDE_OUTLINE')).toBe(false);
  });

  it('7. resolves PCB pad designators via getState_ParentComponentPrimitiveId and upgrades FREE_PAD_* via comp APIs', async () => {
    const padDirect = {
      getState_PrimitiveId: () => 'pad-u1-1',
      getState_ParentComponentPrimitiveId: () => 'comp-u1',
      getState_PadNumber: () => '1',
      getState_Net: () => '+3V3',
      getState_Layer: () => 1,
      getState_X: () => 100,
      getState_Y: () => 100,
      getState_Pad: () => ['RECT', 20, 20],
    };
    const padWithoutParent = {
      getState_PrimitiveId: () => 'pad-c1-1',
      getState_PadNumber: () => '1',
      getState_Net: () => '+3V3',
      getState_Layer: () => 1,
      getState_X: () => 200,
      getState_Y: () => 100,
      getState_Pad: () => ['RECT', 20, 20],
    };
    const padForGetAllPins = {
      getState_PrimitiveId: () => 'pad-r1-2',
      getState_PadNumber: () => '2',
      getState_Net: () => 'GND',
      getState_Layer: () => 2,
      getState_X: () => 300,
      getState_Y: () => 100,
      getState_Pad: () => ['RECT', 20, 20],
    };

    const eda: EdaRuntime = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb-refs' }) },
      pcb_PrimitiveComponent: {
        getAll: async () => [
          { getState_PrimitiveId: () => 'comp-u1', getState_Designator: () => 'U1', getState_Layer: () => 1 },
          { getState_PrimitiveId: () => 'comp-c1', getState_Designator: () => 'C1', getState_Layer: () => 1 },
          {
            getState_PrimitiveId: () => 'comp-r1',
            getState_Designator: () => 'R1',
            getState_Layer: () => 2,
            getAllPins: async () => [padForGetAllPins],
          },
        ],
        getAllPadsByPrimitiveId: async (cid: string) => {
          if (cid === 'comp-c1') return [padWithoutParent];
          return [];
        },
      },
      pcb_PrimitivePad: { getAll: async () => [padDirect, padWithoutParent, padForGetAllPins] },
      pcb_PrimitiveString: { getAll: async () => [] },
      pcb_PrimitiveLine: { getAll: async () => [] },
      pcb_PrimitivePour: { getAll: async () => [] },
    };

    const geom = (await handleBridgeRequest(eda, 'pcb.read_geometry')) as PcbLiveGeometrySnapshot;
    expect(geom.pads).toHaveLength(3); // upgraded in place, NOT duplicated
    expect(geom.pads.map((p) => `${p.componentRef}.${p.padNumber}`).sort()).toEqual([
      'C1.1',
      'R1.2',
      'U1.1',
    ]);
    expect(geom.rawDiagnostics?.notes.some((n) => n.includes('unresolved=0'))).toBe(true);
  });
});
