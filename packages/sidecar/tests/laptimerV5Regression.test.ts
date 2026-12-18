import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  IdempotencyJournal,
  auditBomAndStock,
  decodePartOhmsFromMpn,
  executeBatchIdempotent,
  mergeAndSimulatePatches,
  parseEasyEdaCsvToSnapshot,
  parsePlacementContextToSnapshot,
  runPcbDfmLint,
  verifyEproSaveOnDisk,
  verifyJlcpcbExportDir,
  type BoardSnapshot,
  type LcscFetcher,
  type PatchPlan,
} from '../src/index.js';

function buildMinimalZip(entryNames: string[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const name of entryNames) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(`G04 ${name}*\n`, 'utf8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(data.length, 18);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entryNames.length, 8);
  eocd.writeUInt16LE(entryNames.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function makeBrokenLapTimerV5Snapshot(): BoardSnapshot {
  return {
    boardUuid: '78fc020dbcdd48929950eb8d2d92b632',
    pcbUuid: 'pcb-uuid-b',
    schematicPageUuid: 'sch-page-b',
    boardName: 'LapTimer v5 Board B SMD',
    widthMil: 3464.6,
    heightMil: 2283.5,
    layerCount: 4,
    components: [
      {
        ref: 'U4',
        value: 'ESP32-S3-MINI-1-N8',
        lcsc: 'C2913206',
        layer: 'top',
        xMil: 300,
        yMil: 1900,
        rotationDeg: 0,
        widthMil: 520,
        heightMil: 600,
        role: 'antenna_module',
      },
      {
        ref: 'U3',
        value: 'AMS1117-3.3',
        lcsc: 'C6186',
        layer: 'top',
        xMil: 700,
        yMil: 1950,
        rotationDeg: 0,
        widthMil: 260,
        heightMil: 220,
        role: 'ic',
        primitiveId: 'prim-U3',
      },
      {
        ref: 'C6',
        value: '100nF',
        lcsc: 'C14663',
        layer: 'top',
        xMil: 1700,
        yMil: 1500,
        rotationDeg: 0,
        widthMil: 80,
        heightMil: 50,
        role: 'decoupling',
        targetIcRef: 'U3',
        primitiveId: 'prim-C6',
      },
      {
        ref: 'R19',
        value: '3.3Ω',
        mpn: 'SQM10WS5RJB2',
        lcsc: 'C5200538',
        layer: 'top',
        xMil: 2200,
        yMil: 300,
        rotationDeg: 0,
        widthMil: 630,
        heightMil: 470,
        isThroughHole: true,
        role: 'passive',
        schematicPrimitiveId: 'sch-R19',
      },
      {
        ref: 'P2',
        value: 'WJ129V-5.0-02P',
        lcsc: 'C8463',
        layer: 'top',
        xMil: 2700,
        yMil: 300,
        rotationDeg: 0,
        widthMil: 400,
        heightMil: 350,
        isThroughHole: true,
        role: 'connector',
        primitiveId: 'prim-P2',
      },
      {
        ref: 'RF1',
        value: 'BNC-KYWE',
        lcsc: 'C41416668',
        layer: 'top',
        xMil: 3000,
        yMil: 300,
        rotationDeg: 0,
        widthMil: 560,
        heightMil: 560,
        isThroughHole: true,
        role: 'connector',
      },
      {
        ref: 'SW1',
        value: 'MST-12D18G2',
        lcsc: 'C49023765',
        layer: 'top',
        xMil: 1200,
        yMil: 500,
        rotationDeg: 0,
        widthMil: 260,
        heightMil: 160,
        role: 'passive',
      },
      {
        ref: 'C4',
        value: '100nF',
        lcsc: 'C14663',
        layer: 'top',
        xMil: 1240,
        yMil: 520,
        rotationDeg: 0,
        widthMil: 80,
        heightMil: 50,
        role: 'passive',
        primitiveId: 'prim-C4',
      },
    ],
    tracks: [
      {
        id: 'trk-loop-a',
        net: 'LOOP_A',
        netClass: 'power_high',
        layer: 'L1',
        widthMil: 50,
        points: [
          { xMil: 2200, yMil: 390 },
          { xMil: 2410, yMil: 390 },
          { xMil: 2410, yMil: 250 },
        ],
      },
      {
        id: 'trk-5v-moat',
        net: '+5V',
        netClass: 'power_mid',
        layer: 'L16',
        widthMil: 7.87,
        points: [
          { xMil: 1600, yMil: 600 },
          { xMil: 2000, yMil: 600 },
        ],
      },
    ],
    vias: [
      {
        xMil: 1200,
        yMil: 500,
        net: 'GND',
        drillMil: 12,
        padMil: 24,
      },
    ],
    keepouts: [],
  };
}

describe('Sidecar Guardrail, Parallel Patch Simulator, Journal & Disk Verifier', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('decodes industrial resistor MPNs including SQM10WS5RJB2 (5.0Ω) vs 3.3Ω', () => {
    expect(decodePartOhmsFromMpn('SQM10WS5RJB2')).toBe(5);
    expect(decodePartOhmsFromMpn('SQM10WS3R3JB2')).toBe(3.3);
    expect(decodePartOhmsFromMpn('RC0603FR-074K7L')).toBe(4700);
    expect(decodePartOhmsFromMpn('0603WAF3301T5E')).toBe(3300);
  });

  it('catches all LapTimer v5 defects (MPN mismatch, 0-stock, courtyard, 90° bend, 0.5oz underwidth, passive parade, via-in-pad, antenna keepout, DFM)', async () => {
    const snap = makeBrokenLapTimerV5Snapshot();
    const lint = runPcbDfmLint(snap);

    const mockFetcher: LcscFetcher = async (lcsc) => {
      if (lcsc === 'C5200538') {
        return { lcsc, mpn: 'SQM10WS5RJB2', description: '5Ω 10W', stock: 120, libraryType: 'Extended' };
      }
      if (lcsc === 'C49023765') {
        return { lcsc, mpn: 'MST-12D18G2', stock: 0, libraryType: 'Extended' };
      }
      return { lcsc, stock: 500, libraryType: 'Basic' };
    };

    const bom = await auditBomAndStock(snap, {
      checkLiveStock: true,
      minStock: 20,
      fetcher: mockFetcher,
    });

    const codes = new Set([...lint, ...bom.diagnostics].map((d) => d.code));
    expect(codes.has('BOM_VALUE_MPN_MISMATCH')).toBe(true);
    expect(codes.has('BOM_OUT_OF_STOCK')).toBe(true);
    expect(codes.has('PCB_COURTYARD_OVERLAP')).toBe(true);
    expect(codes.has('PCB_ACUTE_OR_90_TRACE')).toBe(true);
    expect(codes.has('PCB_TRACE_UNDERWIDTH')).toBe(true);
    expect(codes.has('PCB_PASSIVE_PARADE_DECOUPLING')).toBe(true);
    expect(codes.has('PCB_VIA_IN_PAD')).toBe(true);
    expect(codes.has('PCB_ANTENNA_LATERAL_KEEPOUT')).toBe(true);
    expect(codes.has('PCB_MISSING_DFM_FEATURES')).toBe(true);
  });

  it('detects inter-agent conflicts and reaches readyForReplay=true when 3 parallel plans resolve all errors', async () => {
    const snap = makeBrokenLapTimerV5Snapshot();
    // Move via outside pad for clean baseline
    snap.vias = [];

    const conflictingPlans: PatchPlan[] = [
      {
        agentRole: 'Agent_A',
        boardUuid: snap.boardUuid,
        operations: [{ op: 'move_component', ref: 'C4', xMil: 1450, yMil: 520, reason: 'clear SW1' }],
      },
      {
        agentRole: 'Agent_B',
        boardUuid: snap.boardUuid,
        operations: [{ op: 'move_component', ref: 'C4', xMil: 1600, yMil: 520, reason: 'different spot' }],
      },
    ];
    const conflictSim = await mergeAndSimulatePatches(snap, conflictingPlans);
    expect(conflictSim.conflicts).toHaveLength(1);
    expect(conflictSim.conflicts[0].code).toBe('CONFLICT_COMPONENT_MOVE');
    expect(conflictSim.readyForReplay).toBe(false);

    // Coordinated 3-agent parallel patch plans (BOM + Placement/Keepout + Routing)
    const cleanPlans: PatchPlan[] = [
      {
        agentRole: 'BOM_Agent',
        boardUuid: snap.boardUuid,
        operations: [
          {
            op: 'swap_bom_part',
            ref: 'R19',
            newValue: '3.3Ω',
            newLcsc: 'C999999',
            newMpn: 'SQM10WS3R3JB2',
            reason: 'Fix 5.0Ω vs 3.3Ω mismatch',
          },
        ],
      },
      {
        agentRole: 'RF_Placement_Agent',
        boardUuid: snap.boardUuid,
        operations: [
          { op: 'move_component', ref: 'U3', xMil: 1000, yMil: 1950, reason: 'Clear 250 mil lateral keepout from U4' },
          { op: 'move_component', ref: 'C6', xMil: 1050, yMil: 1800, reason: 'Place decoupling next to U3' },
          { op: 'move_component', ref: 'C4', xMil: 1500, yMil: 520, reason: 'Clear SW1 overlap' },
          { op: 'move_component', ref: 'P2', xMil: 2950, yMil: 900, reason: 'Clear RF1 & R19' },
          {
            op: 'add_keepout',
            keepout: { id: 'ant-ko', xMil: 0, yMil: 1850, widthMil: 660, heightMil: 430, layers: ['L1', 'L2', 'L15', 'L16'] },
            reason: '4-layer antenna keepout',
          },
        ],
      },
      {
        agentRole: 'Routing_Agent',
        boardUuid: snap.boardUuid,
        operations: [
          {
            op: 'replace_track',
            trackId: 'trk-loop-a',
            net: 'LOOP_A',
            netClass: 'power_high',
            layer: 'L1',
            widthMil: 65,
            points: [
              { xMil: 2200, yMil: 390 },
              { xMil: 2370, yMil: 390 },
              { xMil: 2410, yMil: 350 },
              { xMil: 2410, yMil: 250 },
            ],
            reason: 'Miter 90° bend to 2x45° and widen to 65 mil',
          },
          {
            op: 'replace_track',
            trackId: 'trk-5v-moat',
            net: '+5V',
            netClass: 'power_mid',
            layer: 'L16',
            widthMil: 70,
            points: [
              { xMil: 1600, yMil: 600 },
              { xMil: 2000, yMil: 600 },
            ],
            reason: 'Widen 0.5oz inner layer +5V moat bridge to 70 mil',
          },
        ],
      },
    ];

    const sim = await mergeAndSimulatePatches(snap, cleanPlans);
    expect(sim.conflicts).toHaveLength(0);
    expect(sim.afterSummary.errorCount).toBe(0);
    expect(sim.readyForReplay).toBe(true);
    // 4 moves batched into 1 easyeda_pcb_place_batch + 1 swap_bom + 1 keepout + 2*(delete+add_track) = 7 compiled calls
    expect(sim.compiledCalls).toHaveLength(7);
    expect(sim.compiledCalls[0].toolName).toBe('easyeda_pcb_place_batch');
    expect(sim.compiledCalls[0].args.mode).toBe('apply');
    expect(sim.compiledCalls[0].args).not.toHaveProperty('expectedPcbUuid');
    expect((sim.compiledCalls[0].args.placements as unknown[]).length).toBe(4);
    expect(sim.compiledCalls.some((c) => c.toolName === 'easyeda_schematic_modify_primitive')).toBe(true);
    expect(sim.compiledCalls.some((c) => c.toolName === 'easyeda_pcb_delete_component')).toBe(true);
    expect(sim.compiledCalls.some((c) => c.toolName === 'easyeda_pcb_add_region' && c.args.layer === 12)).toBe(true);
    expect(sim.compiledCalls.some((c) => c.toolName === 'easyeda_pcb_add_track' && c.args.layer === 16 && c.args.width === 70)).toBe(true);
  });

  it('imports raw easyeda_pcb_placement_context from oaslananka v1.30.2 into BoardSnapshot', () => {
    const snap = parsePlacementContextToSnapshot({
      project_id: 'proj-123',
      pcb_uuid: 'pcb-456',
      outline: {
        status: 'verified',
        bounds: { min_x: 0, min_y: 0, max_x: 2283.5, max_y: 1496.1 },
      },
      components: [
        {
          primitive_id: 'e10',
          designator: 'U9',
          footprint_name: 'ESP32-C3-MINI-1',
          side: 'top',
          x: 330,
          y: 1200,
          rotation: 0,
          bounds: { min_x: 70, min_y: 900, max_x: 590, max_y: 1500 },
          pads: [{ through_hole: false }],
        },
      ],
    });
    expect(snap.boardUuid).toBe('proj-123');
    expect(snap.pcbUuid).toBe('pcb-456');
    expect(snap.widthMil).toBeCloseTo(2283.5);
    expect(snap.components[0].primitiveId).toBe('e10');
    expect(snap.components[0].widthMil).toBe(520);
    expect(snap.components[0].heightMil).toBe(600);
  });

  it('resumes batch replay cleanly via IdempotencyJournal without duplicating committed steps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ee-journal-'));
    tempDirs.push(dir);
    const journalPath = join(dir, 'replay.jsonl');

    const calls = [1, 2, 3, 4, 5].map((n) => ({
      stepIndex: n - 1,
      stepKey: `step-${n}`,
      toolName: 'easyeda_pcb_move_component',
      args: { n },
      reason: `step ${n}`,
    }));

    const executedRun1: number[] = [];
    const j1 = new IdempotencyJournal(journalPath);
    const r1 = await executeBatchIdempotent('board-1', calls, j1, async (c) => {
      if (c.stepIndex === 3) throw new Error('BRIDGE_TIMEOUT');
      executedRun1.push(c.stepIndex);
    });
    expect(r1.completedCount).toBe(3);
    expect(r1.failedStep?.stepIndex).toBe(3);
    expect(executedRun1).toEqual([0, 1, 2]);

    // Second run reloads journal from disk and skips 0, 1, 2
    const executedRun2: number[] = [];
    const j2 = new IdempotencyJournal(journalPath);
    const r2 = await executeBatchIdempotent('board-1', calls, j2, async (c) => {
      executedRun2.push(c.stepIndex);
    });
    expect(r2.skippedCount).toBe(3);
    expect(r2.completedCount).toBe(2);
    expect(r2.failedStep).toBeUndefined();
    expect(executedRun2).toEqual([3, 4]);
  });

  it('verifies .epro save and 4-layer JLCPCB export directory on disk & parses EasyEDA CSVs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ee-disk-'));
    tempDirs.push(dir);

    const eproPath = join(dir, 'LapTimer_v5.epro');
    const validZip = buildMinimalZip([
      'Gerber_TopLayer.GTL',
      'Gerber_InnerLayer1.G1',
      'Gerber_InnerLayer2.G2',
      'Gerber_BottomLayer.GBL',
      'Gerber_TopSolderMaskLayer.GTS',
      'Gerber_BottomSolderMaskLayer.GBS',
      'Gerber_BoardOutlineLayer.GKO',
      'Drill_PTH_Through.DRL',
    ]);
    writeFileSync(eproPath, validZip);

    const eproOk = verifyEproSaveOnDisk(eproPath, { previousSha256: 'oldhash' });
    expect(eproOk.ok).toBe(true);
    expect(eproOk.sizeBytes).toBeGreaterThan(0);

    const exportDir = join(dir, 'fab');
    mkdirSync(exportDir);
    writeFileSync(join(exportDir, 'board_a_gerbers.zip'), validZip);
    writeFileSync(
      join(exportDir, 'board_a_bom.csv'),
      'Designator,Comment,LCSC Part Name,Manufacturer Part\nR1,10k,C25804,0603WAF1002T5E\n',
    );
    writeFileSync(
      join(exportDir, 'board_a_pick_place.csv'),
      'Designator,Mid X,Mid Y,Rotation,Layer\nR1,10mm,20mm,90,TopLayer\n',
    );

    const dirOk = verifyJlcpcbExportDir(exportDir, { layerCount: 4 });
    expect(dirOk.ok).toBe(true);
    expect(dirOk.bomRowCount).toBe(1);
    expect(dirOk.pnpRowCount).toBe(1);

    // Missing inner layer G1 should fail 4-layer check
    const twoLayerZip = buildMinimalZip([
      'Gerber_TopLayer.GTL',
      'Gerber_BottomLayer.GBL',
      'Gerber_TopSolderMaskLayer.GTS',
      'Gerber_BottomSolderMaskLayer.GBS',
      'Gerber_BoardOutlineLayer.GKO',
      'Drill_PTH_Through.DRL',
    ]);
    writeFileSync(join(exportDir, 'board_a_gerbers.zip'), twoLayerZip);
    const dirMissingG1 = verifyJlcpcbExportDir(exportDir, { layerCount: 4 });
    expect(dirMissingG1.ok).toBe(false);
    expect(dirMissingG1.errors.some((e) => e.includes('.G1'))).toBe(true);

    // CSV parser converts mm to mil
    const parsed = parseEasyEdaCsvToSnapshot({
      boardUuid: 'b1',
      boardName: 'Test',
      widthMil: 2283.5,
      heightMil: 1496.1,
      bomCsv: 'Designator,Comment,LCSC Part Name,Manufacturer Part\nR1,10k,C25804,0603WAF1002T5E\n',
      pickPlaceCsv: 'Designator,Mid X,Mid Y,Rotation,Layer\nR1,10mm,20mm,90,TopLayer\n',
    });
    expect(parsed.components).toHaveLength(1);
    expect(parsed.components[0].xMil).toBeCloseTo(393.7, 1);
    expect(parsed.components[0].rotationDeg).toBe(90);
  });
});
