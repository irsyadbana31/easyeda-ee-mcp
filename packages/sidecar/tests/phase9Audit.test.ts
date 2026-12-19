import { describe, expect, it } from 'vitest';
import {
  auditBomAndStock,
  auditPadPairs,
  auditSilkBounds,
  parseEasyEdaCsvMaps,
  parseEasyEdaCsvToSnapshot,
  runPcbDfmLint,
  type BoardSnapshot,
} from '../src/index.js';

describe('Phase 9.4 — Tolerant BOM Importer & Fail-Closed Header Check', () => {
  const samplePnp = [
    'Designator,Footprint,Mid X,Mid Y,Layer,Rotation',
    'R1,R0603,10mm,10mm,T,0',
    'C1,C0603,15mm,10mm,T,0',
  ].join('\n');

  it('parses EasyEDA lowercase BOM headers (reference, lcsc) identically to standard JLCPCB headers', () => {
    const easyedaLowerBom = [
      'reference,value,footprint,lcsc,mpn,quantity',
      'R1,10k,R0603,C25804,0603WAF1002T5E,1',
      'C1,100nF,C0603,C14663,CC0603KRX7R9BB104,1',
    ].join('\n');

    const jlcpcbStdBom = [
      'Comment,Designator,Footprint,LCSC Part #,Manufacturer Part,Quantity',
      '10k,R1,R0603,C25804,0603WAF1002T5E,1',
      '100nF,C1,C0603,C14663,CC0603KRX7R9BB104,1',
    ].join('\n');

    const snapA = parseEasyEdaCsvToSnapshot({
      boardUuid: 'b1',
      boardName: 'BoardB-Lower',
      widthMil: 3465,
      heightMil: 2283,
      bomCsv: easyedaLowerBom,
      pickPlaceCsv: samplePnp,
    });
    const snapB = parseEasyEdaCsvToSnapshot({
      boardUuid: 'b1',
      boardName: 'BoardB-Std',
      widthMil: 3465,
      heightMil: 2283,
      bomCsv: jlcpcbStdBom,
      pickPlaceCsv: samplePnp,
    });

    expect(snapA.components.length).toBe(2);
    expect(snapB.components.length).toBe(2);
    expect(snapA.components.map((c) => c.lcsc).sort()).toEqual(['C14663', 'C25804']);
    expect(snapB.components.map((c) => c.lcsc).sort()).toEqual(['C14663', 'C25804']);
    expect(snapA.bomParseMeta?.parsedRows).toBe(2);
    expect(snapA.bomParseMeta?.mappedColumns.designator).toBe('reference');
    expect(snapA.bomParseMeta?.mappedColumns.lcsc).toBe('lcsc');
    expect(snapA.bomParseMeta?.unmappedColumns).toEqual([]);
  });

  it('sniffs semicolon delimiter cleanly', () => {
    const semiBom = [
      'refdes;comment;package;supplier_part;qty',
      'R1;10k;R0603;C25804;1',
      'C1;100nF;C0603;C14663;1',
    ].join('\n');

    const snap = parseEasyEdaCsvToSnapshot({
      boardUuid: 'b2',
      boardName: 'SemiBoard',
      widthMil: 2000,
      heightMil: 1500,
      bomCsv: semiBom,
      pickPlaceCsv: samplePnp,
    });

    expect(snap.bomParseMeta?.delimiter).toBe(';');
    expect(snap.bomParseMeta?.parsedRows).toBe(2);
    expect(snap.components.find((c) => c.ref === 'R1')?.lcsc).toBe('C25804');
  });

  it('fails closed with single BOM_HEADER_UNMAPPED error when LCSC column is missing', async () => {
    const badBom = [
      'PartID,Description,Notes',
      'R1,10k resistor,foo',
      'C1,100nF cap,bar',
    ].join('\n');

    expect(() =>
      parseEasyEdaCsvToSnapshot({
        boardUuid: 'b3',
        boardName: 'BadBom',
        widthMil: 2000,
        heightMil: 1500,
        bomCsv: badBom,
        pickPlaceCsv: samplePnp,
      }),
    ).toThrow(/BOM_HEADER_UNMAPPED/);

    // Also verify auditBomAndStock fails closed with 1 error (not N BOM_MISSING_LCSC)
    const maps = parseEasyEdaCsvMaps({ bomCsv: badBom });
    expect(maps.bomMeta?.missingRequired).toEqual(['designator', 'lcsc']);

    const snapWithMeta: BoardSnapshot = {
      boardUuid: 'b3',
      boardName: 'BadBom',
      widthMil: 2000,
      heightMil: 1500,
      layerCount: 4,
      components: [
        { ref: 'R1', value: '10k', layer: 'top', xMil: 100, yMil: 100, rotationDeg: 0, widthMil: 70, heightMil: 40 },
        { ref: 'C1', value: '100nF', layer: 'top', xMil: 300, yMil: 100, rotationDeg: 0, widthMil: 70, heightMil: 40 },
      ],
      tracks: [],
      vias: [],
      keepouts: [],
      bomParseMeta: maps.bomMeta,
    };

    const audit = await auditBomAndStock(snapWithMeta);
    expect(audit.diagnostics).toHaveLength(1);
    expect(audit.diagnostics[0].code).toBe('BOM_HEADER_UNMAPPED');
    expect(audit.diagnostics[0].severity).toBe('error');
  });
});

describe('Phase 9.1 — Pad-Pair Overlap + Paste Aperture Audit', () => {
  it('detects same-net pad overlap, tight gap warning, and ignores clean + intra-component pairs', () => {
    const snapshot: BoardSnapshot = {
      boardUuid: 'pad-dummy',
      boardName: 'PadDummy',
      widthMil: 2000,
      heightMil: 1500,
      layerCount: 4,
      components: [
        { ref: 'C19', value: '10uF', layer: 'top', xMil: 200, yMil: 200, rotationDeg: 0, widthMil: 80, heightMil: 60 },
        { ref: 'C23', value: '10uF', layer: 'top', xMil: 240, yMil: 200, rotationDeg: 0, widthMil: 80, heightMil: 60 },
        { ref: 'C9', value: '100nF', layer: 'top', xMil: 600, yMil: 200, rotationDeg: 0, widthMil: 70, heightMil: 40 },
        { ref: 'U3', value: 'IC', layer: 'top', xMil: 660, yMil: 200, rotationDeg: 0, widthMil: 120, heightMil: 120 },
      ],
      tracks: [],
      vias: [],
      keepouts: [],
      pads: [
        // 1. Same-net overlap: width=40, height=58.5; centers 28.5 mil apart -> overlap = 40 - 28.5 = 11.5 x 58.5 mil
        { componentRef: 'C19', padNumber: '1', net: '+12V_PWR', layer: 'top', xMil: 200, yMil: 200, widthMil: 40, heightMil: 58.5, rotationDeg: 0, shape: 'rect' },
        { componentRef: 'C23', padNumber: '1', net: '+12V_PWR', layer: 'top', xMil: 228.5, yMil: 200, widthMil: 40, heightMil: 58.5, rotationDeg: 0, shape: 'rect' },

        // 2. Different-net tight gap: width=40 each, centers 43 mil apart -> gap = 3.0 mil (< 6 mil)
        { componentRef: 'C9', padNumber: '2', net: 'GND', layer: 'top', xMil: 600, yMil: 200, widthMil: 40, heightMil: 40, rotationDeg: 0, shape: 'rect' },
        { componentRef: 'U3', padNumber: '1', net: 'VCC', layer: 'top', xMil: 643, yMil: 200, widthMil: 40, heightMil: 40, rotationDeg: 0, shape: 'rect' },

        // 3. Multi-pad intra-component close pads (U3.1 & U3.2, 2 mil apart on far side) -> MUST be excluded
        { componentRef: 'U3', padNumber: '2', net: 'SIG', layer: 'top', xMil: 685, yMil: 200, widthMil: 40, heightMil: 40, rotationDeg: 0, shape: 'rect' },

        // 4. Clean pair 20 mil apart -> MUST produce 0 findings
        { componentRef: 'C9', padNumber: '1', net: 'NET_A', layer: 'top', xMil: 1000, yMil: 500, widthMil: 40, heightMil: 40, rotationDeg: 0, shape: 'rect' },
        { componentRef: 'C19', padNumber: '2', net: 'NET_B', layer: 'top', xMil: 1060, yMil: 500, widthMil: 40, heightMil: 40, rotationDeg: 0, shape: 'rect' },
      ],
    };

    const res = auditPadPairs(snapshot, { padGapWarnMil: 6 });
    expect(res.padOverlapCount).toBe(1);
    expect(res.padGapTightCount).toBe(1);
    expect(res.minPadGapMil).toBe(0);
    expect(res.tightestPadPair?.padA).toBe('C19.1');
    expect(res.tightestPadPair?.padB).toBe('C23.1');
    expect(res.tightestPadPair?.pasteOverlapMil2).toBeCloseTo(11.5 * 58.5, 1);
    expect(res.tightestPadPair?.pasteAssumedFromPad).toBe(true);

    const overlapDiag = res.diagnostics.find((d) => d.code === 'PCB_PAD_OVERLAP');
    const tightDiag = res.diagnostics.find((d) => d.code === 'PCB_PAD_GAP_TIGHT');
    expect(overlapDiag?.severity).toBe('error');
    expect(overlapDiag?.message).toContain('+12V_PWR');
    expect(tightDiag?.severity).toBe('warning');
    expect(tightDiag?.message).toContain('3 mil');
  });
});

describe('Phase 9.5 — Silkscreen GTO/GBO Bounds vs Board Outline', () => {
  it('flags bottom mirror=false off-board text as error, top designator as warning, and respects allowlist', () => {
    // 50 x 30 mm board = 1968.5 x 1181.1 mil
    const snapshot: BoardSnapshot = {
      boardUuid: 'silk-dummy',
      boardName: 'SilkDummy',
      widthMil: 1968.5,
      heightMil: 1181.1,
      originXMil: 0,
      originYMil: 0,
      layerCount: 4,
      components: [],
      tracks: [],
      vias: [],
      keepouts: [],
      silkTexts: [
        // 1. Bottom-layer free text with mirror=false near left edge (exact Board B v5.4 bug)
        {
          text: 'GEGAZ LapTimer Board B - Rev v5.4 (2026-12)',
          kind: 'free_text',
          layer: 'bottom',
          xMil: 200,
          yMil: 190,
          rotationDeg: 0,
          mirror: false,
          fontSizeMil: 45,
          strokeWidthMil: 6,
        },
        // 2. Top-layer component designator crossing top edge (y > 1181.1)
        {
          text: 'U4',
          kind: 'designator',
          componentRef: 'U4',
          layer: 'top',
          xMil: 500,
          yMil: 1170,
          rotationDeg: 0,
          mirror: false,
          boundsMil: { minX: 480, minY: 1170, maxX: 540, maxY: 1218 },
        },
        // 3. Edge connector RF1 overhang -> allowed via silkOverhangAllow
        {
          text: 'RF1',
          kind: 'designator',
          componentRef: 'RF1',
          layer: 'top',
          xMil: 1950,
          yMil: 600,
          rotationDeg: 0,
          mirror: false,
          boundsMil: { minX: 1940, minY: 580, maxX: 1995, maxY: 620 },
        },
      ],
    };

    const res = auditSilkBounds(snapshot, { silkOverhangAllow: ['RF1'] });
    expect(res.silkOffBoardCount).toBe(2);
    expect(res.allowedOverhang).toHaveLength(1);
    expect(res.allowedOverhang[0].ref).toBe('RF1');
    expect(res.gtoBoundsMil).not.toBeNull();
    expect(res.gboBoundsMil).not.toBeNull();
    expect(res.gboBoundsMil!.minX).toBeLessThan(0);

    const gboErr = res.diagnostics.find(
      (d) => d.code === 'PCB_SILK_OFF_BOARD' && d.severity === 'error',
    );
    const gtoWarn = res.diagnostics.find(
      (d) => d.code === 'PCB_SILK_OFF_BOARD' && d.severity === 'warning',
    );
    expect(gboErr?.message).toContain('GBO');
    expect(gboErr?.suggestion).toContain('mirror=false');
    expect(gtoWarn?.message).toContain('U4');

    // Verify runPcbDfmLint also surfaces both P9.1 and P9.5 diagnostics
    const allLint = runPcbDfmLint(snapshot, { silkOverhangAllow: ['RF1'] });
    expect(allLint.filter((d) => d.code === 'PCB_SILK_OFF_BOARD')).toHaveLength(2);
  });
});
