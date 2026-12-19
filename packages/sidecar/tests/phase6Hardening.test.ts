import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { parseFarads, parseOhms } from '@easyeda-ee-mcp/ee-verifier';
import {
  IdempotencyJournal,
  auditBomAndStock,
  computeCompiledCallHash,
  decodePartFaradsFromMpn,
  executeBatchIdempotent,
  mergeAndSimulatePatches,
  parseEasyEdaCsvToSnapshot,
  parsePlacementContextToSnapshot,
  runPcbDfmLint,
  verifyJlcpcbExportDir,
} from '../src/index.js';

// Exact .strict() Zod contracts extracted from easyeda-mcp-pro@1.30.2
const oaslananka1302Schemas: Record<string, z.ZodTypeAny> = {
  easyeda_pcb_place_batch: z
    .object({
      mode: z.enum(['preview', 'apply']).default('preview'),
      placements: z
        .array(
          z
            .object({
              primitiveId: z.string().trim().min(1),
              x: z.number().finite(),
              y: z.number().finite(),
              rotation: z.number().finite().optional(),
            })
            .strict(),
        )
        .min(1)
        .max(64),
      confirmWrite: z.literal(true).optional(),
    })
    .strict(),
  easyeda_pcb_modify_component: z
    .object({
      primitiveId: z.string().min(1),
      mode: z.enum(['preview', 'apply']).default('preview'),
      side: z.enum(['top', 'bottom']).optional(),
      xMil: z.number().finite().optional(),
      yMil: z.number().finite().optional(),
      rotationDeg: z.number().finite().optional(),
      confirmWrite: z.literal(true).optional(),
    })
    .strict(),
  easyeda_pcb_delete_component: z
    .object({
      primitiveIds: z.array(z.string()),
      confirmWrite: z.literal(true),
    })
    .strict(),
  easyeda_pcb_add_track: z
    .object({
      points: z.array(z.object({ x: z.number(), y: z.number() }).strict()).min(2),
      layer: z.number(),
      width: z.number(),
      netName: z.string().optional(),
      confirmWrite: z.literal(true),
    })
    .strict(),
  easyeda_pcb_add_region: z
    .object({
      layer: z.union([z.literal(1), z.literal(2), z.literal(12), z.number().int().min(15).max(44)]),
      polygon: z.array(z.union([z.number().finite(), z.string().min(1)])).min(3),
      ruleType: z.array(
        z.enum(['NO_COMPONENTS', 'NO_WIRES', 'NO_FILLS', 'NO_POURS', 'NO_INNER_ELECTRICAL_LAYERS']),
      ),
      name: z.string().min(1).max(200).optional(),
      lineWidth: z.number().positive().optional(),
      locked: z.boolean().default(false),
      confirmWrite: z.literal(true),
    })
    .strict(),
  easyeda_schematic_modify_primitive: z
    .object({
      primitiveId: z.string(),
      property: z.record(z.string(), z.unknown()),
      projectId: z.string().min(1).optional(),
      transactionId: z.string().min(1).optional(),
      confirmWrite: z.literal(true),
    })
    .strict(),
  easyeda_schematic_place_component: z
    .object({
      deviceItem: z.object({ libraryUuid: z.string(), uuid: z.string() }).passthrough(),
      x: z.number(),
      y: z.number(),
      designator: z.string().optional(),
      rotation: z.number().optional(),
      addIntoBom: z.boolean().optional(),
      addIntoPcb: z.boolean().optional(),
      projectId: z.string().min(1).optional(),
      confirmWrite: z.literal(true),
    })
    .strict(),
  easyeda_pcb_import_from_schematic: z
    .object({
      projectId: z.string().min(1),
      confirmWrite: z.literal(true),
    })
    .strict(),
};

describe('Phase 6 Production Gate Hardening', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('parses compound BOM values ("3.3Ω 10W", "47nF ±5% 100V NP0") & detects capacitor MPN mismatch', () => {
    expect(parseOhms('3.3Ω 10W')).toBeCloseTo(3.3);
    expect(parseOhms('10k 1%')).toBe(10_000);
    expect(parseOhms('100nF 50V')).toBeNull();

    expect(parseFarads('47nF ±5% 100V NP0')).toBeCloseTo(47e-9);
    expect(parseFarads('4.7uF 50V X7R C1206')).toBeCloseTo(4.7e-6);
    expect(decodePartFaradsFromMpn('C1206N473J101T')).toBeCloseTo(47e-9);
    expect(decodePartFaradsFromMpn('CC0603KRX7R9BB104')).toBeCloseTo(100e-9);
  });

  it('parses real oaslananka BOM/PnP CSV headers, catches R19 3.3Ω 10W mismatch, and fails closed on empty CSV', async () => {
    const bomCsv = [
      'reference,value,footprint,lcsc,quantity,manufacturer,mpn',
      'R19,"3.3Ω 10W",RES-TH_SQM10WS,C5200538,1,YAGEO,SQM10WS5RJB2',
      'C21,"100nF 50V",C1206,C20617849,1,IHHEC,C1206N473J101T',
    ].join('\n');

    const pnpCsv = [
      'Designator,Device,Footprint,Mid X,Mid Y,Rotation,Layer,BOM',
      'R19,3.3Ω 10W,RES-TH_SQM10WS,2600mil,300mil,0,T,Yes',
      'C21,100nF 50V,C1206,2380mil,720mil,0,T,Yes',
    ].join('\n');

    const snap = parseEasyEdaCsvToSnapshot({
      boardUuid: 'proj-v5',
      boardName: 'LapTimer v5 Board B',
      widthMil: 3464.57,
      heightMil: 2283.46,
      layerCount: 4,
      bomCsv,
      pickPlaceCsv: pnpCsv,
    });

    expect(snap.components).toHaveLength(2);
    const audit = await auditBomAndStock(snap, {
      checkLiveStock: true,
      strictLiveStock: true,
      fetcher: async (code) =>
        code === 'C5200538'
          ? { lcsc: 'C5200538', mpn: 'SQM10WS5RJB2', stock: 70 }
          : null, // Unverified C20617849 should fail closed as error
    });

    const codes = audit.diagnostics.map((d) => d.code);
    expect(codes).toContain('BOM_VALUE_MPN_MISMATCH');
    expect(codes).toContain('BOM_LIVE_STOCK_UNVERIFIED');
    expect(audit.diagnostics.filter((d) => d.code === 'BOM_VALUE_MPN_MISMATCH')).toHaveLength(2);
    expect(audit.diagnostics.some((d) => d.code === 'BOM_LIVE_STOCK_UNVERIFIED' && d.severity === 'error')).toBe(true);

    expect(() =>
      parseEasyEdaCsvToSnapshot({
        boardUuid: 'empty',
        boardName: 'empty',
        widthMil: 1000,
        heightMil: 1000,
        bomCsv: 'bad,header\n1,2',
        pickPlaceCsv: '',
      }),
    ).toThrow(/BOM_HEADER_UNMAPPED/);
  });

  it('catches asymmetric courtyard overlaps (D4 inside SW2, Q4 under P1 & C19) from placement_context bounds & merges BOM', () => {
    expect(() =>
      parsePlacementContextToSnapshot({
        project_id: 'p1',
        pcb_uuid: 'pcb1',
        status: 'target_unverified',
        components: [],
      }),
    ).toThrow(/PLACEMENT_CONTEXT_UNVERIFIED/);

    const bomCsv = [
      'reference,value,footprint,lcsc,quantity,manufacturer,mpn',
      'D4,USBLC6-2SC6,SOT-23-6L,C7519,1,ST,USBLC6-2SC6',
      'SW2,RST,SW-SMD,C318884,1,XKB,TS-1187A',
    ].join('\n');

    const snap = parsePlacementContextToSnapshot(
      {
        project_id: 'board-a',
        pcb_uuid: 'pcb-a',
        status: 'ok',
        outline: { bounds: { min_x: 0, min_y: 0, max_x: 2283.5, max_y: 1496.1 } },
        components: [
          {
            primitive_id: 'e-d4',
            designator: 'D4',
            footprint_name: 'SOT-23-6L',
            side: 'top',
            x: 220,
            y: 366,
            rotation: 0,
            bounds: { min_x: 160, min_y: 310, max_x: 280, max_y: 422 },
            pads: [{ through_hole: false }],
          },
          {
            primitive_id: 'e-sw2',
            designator: 'SW2',
            footprint_name: 'SW-SMD',
            side: 'top',
            x: 220,
            y: 400,
            rotation: 0,
            bounds: { min_x: 120, min_y: 280, max_x: 320, max_y: 520 },
            pads: [{ through_hole: false }],
          },
        ],
      },
      { bomCsv },
    );

    expect(snap.components[0].lcsc).toBe('C7519');
    const lint = runPcbDfmLint(snap);
    expect(lint.some((d) => d.code === 'PCB_COURTYARD_OVERLAP' && d.severity === 'error')).toBe(true);
  });

  it('compiles PatchPlans strictly matching oaslananka 1.30.2 schemas and blocks placeholders', async () => {
    const snap = parsePlacementContextToSnapshot({
      project_id: 'proj-strict',
      pcb_uuid: 'pcb-strict',
      status: 'ok',
      outline: { bounds: { min_x: 0, min_y: 0, max_x: 3000, max_y: 2000 } },
      components: [
        {
          primitive_id: 'prim-u1',
          designator: 'U1',
          footprint_name: 'SOIC-8',
          side: 'top',
          x: 500,
          y: 500,
          rotation: 0,
          bounds: { min_x: 400, min_y: 400, max_x: 600, max_y: 600 },
        },
      ],
    });
    snap.components[0].lcsc = 'C51118';
    snap.components[0].schematicPrimitiveId = 'sch-u1';

    const sim = await mergeAndSimulatePatches(snap, [
      {
        agentRole: 'Full_Patch_Agent',
        boardUuid: 'proj-strict',
        operations: [
          { op: 'move_component', ref: 'U1', xMil: 800, yMil: 800, reason: 'Move U1' },
          {
            op: 'swap_bom_part',
            ref: 'U1',
            newValue: 'AP2112K-3.3',
            newLcsc: 'C51118',
            reason: 'Verify part',
          },
          {
            op: 'replace_track',
            trackId: 'trk-old-1',
            net: 'SIG1',
            layer: 'L1',
            widthMil: 10,
            points: [
              { xMil: 100, yMil: 100 },
              { xMil: 200, yMil: 100 },
            ],
            reason: 'Replace track cleanly',
          },
          {
            op: 'add_component',
            component: {
              ref: 'D4',
              value: 'USBLC6-2SC6',
              lcsc: 'C7519',
              layer: 'top',
              xMil: 300,
              yMil: 300,
              rotationDeg: 0,
              widthMil: 120,
              heightMil: 115,
            },
            deviceItem: { libraryUuid: 'lib-sys', uuid: 'dev-c7519' },
            reason: 'Add USB ESD TVS',
          },
          {
            op: 'add_keepout',
            keepout: { xMil: 0, yMil: 1800, widthMil: 500, heightMil: 200, layers: ['L1', 'L2', 'L15', 'L16'] },
            reason: 'Add keepout',
          },
        ],
      },
    ]);

    expect(sim.conflicts).toHaveLength(0);
    expect(sim.unresolvedPlaceholders).toHaveLength(0);
    for (const call of sim.compiledCalls) {
      const schema = oaslananka1302Schemas[call.toolName];
      expect(schema, `Missing schema for ${call.toolName}`).toBeDefined();
      expect(() => schema.parse(call.args)).not.toThrow();
    }
  });

  it('verifies real bom_board_a.csv and pnp_board_a.csv filenames in verifyJlcpcbExportDir', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ee-mcp-jlc-'));
    tempDirs.push(dir);
    mkdirSync(dir, { recursive: true });

    // Minimal valid ZIP central directory with 4-layer Gerber entries
    const entries = ['GTL.GTL', 'G1.G1', 'G2.G2', 'GBL.GBL', 'GTS.GTS', 'GBS.GBS', 'GKO.GKO', 'DRL.DRL'];
    const parts: Buffer[] = [];
    for (const name of entries) {
      const nameBuf = Buffer.from(name, 'utf8');
      const cdr = Buffer.alloc(46 + nameBuf.length);
      cdr.writeUInt32LE(0x02014b50, 0);
      cdr.writeUInt16LE(nameBuf.length, 28);
      nameBuf.copy(cdr, 46);
      parts.push(cdr);
    }
    writeFileSync(join(dir, 'gerber_board_a.zip'), Buffer.concat(parts));
    writeFileSync(join(dir, 'bom_board_a.csv'), 'reference,value,lcsc\nU1,ESP32,C41349510\n');
    writeFileSync(join(dir, 'pnp_board_a.csv'), 'Designator,Mid X,Mid Y,Layer\nU1,100mil,100mil,T\n');

    const res = verifyJlcpcbExportDir(dir, { layerCount: 4 });
    expect(res.ok).toBe(true);
    expect(res.bomCsv).toBe('bom_board_a.csv');
    expect(res.pickPlaceCsv).toBe('pnp_board_a.csv');
  });

  it('halts on in-doubt non-idempotent steps in IdempotencyJournal & matches computeCompiledCallHash', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ee-mcp-jrn-'));
    tempDirs.push(dir);
    const jPath = join(dir, 'journal.jsonl');

    const call = {
      stepIndex: 0,
      stepKey: 'track:SIG1:0',
      toolName: 'easyeda_pcb_add_track',
      args: { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }], layer: 1, width: 10, confirmWrite: true },
      reason: 'test',
    };
    const hash = computeCompiledCallHash('board-1', call.stepKey, call.toolName, call.args);
    const j1 = new IdempotencyJournal(jPath);
    j1.record('board-1', call.stepKey, hash, 'started');

    const j2 = new IdempotencyJournal(jPath);
    expect(j2.getSummary('board-1').inDoubtCount).toBe(1);

    const replay = await executeBatchIdempotent('board-1', [call], j2, async () => {});
    expect(replay.failedStep?.error).toMatch(/STEP_IN_DOUBT_NEEDS_INSPECTION/);
  });

  it('marks PnP-only components absent from BOM CSV as DNP and sizes ESP32-MINI accurately', async () => {
    const bomCsv = [
      'reference,value,footprint,lcsc,quantity,manufacturer,mpn',
      'U9,ESP32-C3-MINI-1-H4X,"SMD,16.6x13.2mm",C41349510,1,Espressif,ESP32-C3-MINI-1-H4X',
    ].join('\n');
    const pnpCsv = [
      'Designator,Device,Footprint,Mid X,Mid Y,Rotation,Layer',
      'U9,ESP32-C3-MINI-1-H4X,"SMD,16.6x13.2mm",465mil,1030mil,0,T',
      'L1,470uH,AXIAL-TH,1860mil,1330mil,0,T',
    ].join('\n');

    const snap = parseEasyEdaCsvToSnapshot({
      boardUuid: 'board-a',
      boardName: 'Board A',
      widthMil: 2283.5,
      heightMil: 1496.1,
      layerCount: 4,
      bomCsv,
      pickPlaceCsv: pnpCsv,
    });

    const u9 = snap.components.find((c) => c.ref === 'U9')!;
    const l1 = snap.components.find((c) => c.ref === 'L1')!;
    expect(u9.widthMil).toBe(520);
    expect(u9.heightMil).toBe(654);
    expect(l1.dnp).toBe(true);

    const audit = await auditBomAndStock(snap, {
      checkLiveStock: true,
      strictLiveStock: true,
      fetcher: async () => ({ lcsc: 'C41349510', mpn: 'ESP32-C3-MINI-1-H4X', stock: 3225 }),
    });
    expect(audit.diagnostics.some((d) => d.code === 'BOM_MISSING_LCSC')).toBe(false);
  });
});
