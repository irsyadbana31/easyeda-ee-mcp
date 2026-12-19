import { describe, expect, it } from 'vitest';
import {
  dedupCanonicalWireSegments,
  type LiveSchematicSnapshot,
  type LiveWire,
} from '@easyeda-ee-mcp/shared';
import { auditLiveSchematic } from '../src/index.js';
import { computeConnectivityFingerprint } from '../../extension/src/edaHelpers.js';
import { handleReadSchematicSnapshot } from '../../extension/src/schematicHandlers.js';
import type { EdaGlobal } from '../../extension/src/edaTypes.js';

function makeSnap(wires: LiveWire[], extra: Partial<LiveSchematicSnapshot> = {}): LiveSchematicSnapshot {
  return {
    components: [],
    wires,
    netFlags: [],
    netPorts: [],
    texts: [],
    ...extra,
  };
}

describe('Phase 12.2 — Canonical wire segment dedup & audit accuracy', () => {
  it('1. removes exact duplicate and reverse segments without inflating junction degree', () => {
    const snap = makeSnap([
      {
        net: 'NET1',
        points: [],
        segments: [
          [0, 100, 100, 100],
          [0, 100, 100, 100], // exact duplicate
          [100, 100, 0, 100], // reverse duplicate
          [100, 100, 100, 200],
          [100, 200, 100, 100], // reverse duplicate
        ],
      },
    ]);

    const report = auditLiveSchematic(snap);
    expect(report.metrics.rawSegments).toBe(5);
    expect(report.metrics.duplicateSegmentsRemoved).toBe(3);
    expect(report.metrics.dedupedSegments).toBe(2);
    expect(report.metrics.fourWayJunctions).toBe(0);
    expect(report.metrics.collinearWireOverlaps).toBe(0);
  });

  it('2. collapses EasyEDA merged polyline A-B, B-A, A-C into single union A-C with 0 false junctions', () => {
    const res = dedupCanonicalWireSegments([
      { x1: 0, y1: 100, x2: 50, y2: 100, net: 'SIG' },   // A-B
      { x1: 50, y1: 100, x2: 0, y2: 100, net: 'SIG' },   // B-A (reverse)
      { x1: 0, y1: 100, x2: 120, y2: 100, net: 'SIG' },  // A-C (swallows A-B)
    ]);

    expect(res.stats.rawSegments).toBe(3);
    expect(res.stats.duplicateSegmentsRemoved).toBe(1);
    expect(res.stats.collinearMergedSegments).toBe(1);
    expect(res.stats.dedupedSegments).toBe(1);
    expect(res.mergedSegments).toEqual([{ x1: 0, y1: 100, x2: 120, y2: 100, net: 'SIG' }]);

    const report = auditLiveSchematic(
      makeSnap([
        {
          net: 'SIG',
          points: [],
          segments: [
            [0, 100, 50, 100],
            [50, 100, 0, 100],
            [0, 100, 120, 100],
          ],
        },
      ]),
    );
    expect(report.metrics.fourWayJunctions).toBe(0);
    expect(report.metrics.duplicateSegmentsRemoved).toBe(1);
    expect(report.metrics.collinearMergedSegments).toBe(1);
  });

  it('3. unions partial collinear overlap A-C + B-D into A-D with no interior junction', () => {
    const res = dedupCanonicalWireSegments([
      { x1: 0, y1: 200, x2: 80, y2: 200, net: 'BUS' },   // A-C
      { x1: 40, y1: 200, x2: 120, y2: 200, net: 'BUS' }, // B-D
    ]);

    expect(res.stats.rawSegments).toBe(2);
    expect(res.stats.collinearMergedSegments).toBe(1);
    expect(res.stats.dedupedSegments).toBe(1);
    expect(res.mergedSegments).toEqual([{ x1: 0, y1: 200, x2: 120, y2: 200, net: 'BUS' }]);

    const report = auditLiveSchematic(
      makeSnap([
        { net: 'BUS', points: [0, 200, 80, 200] },
        { net: 'BUS', points: [40, 200, 120, 200] },
      ]),
    );
    expect(report.metrics.fourWayJunctions).toBe(0);
  });

  it('4. splits genuine T-junction to degree 3 (not counted as 4-way)', () => {
    const res = dedupCanonicalWireSegments([
      { x1: 0, y1: 100, x2: 200, y2: 100, net: 'N1' },
      { x1: 100, y1: 100, x2: 100, y2: 200, net: 'N1' },
    ]);

    // Horizontal segment split into [0..100] and [100..200], plus vertical [100..200]
    expect(res.segments).toHaveLength(3);

    const report = auditLiveSchematic(
      makeSnap([
        { net: 'N1', points: [0, 100, 200, 100] },
        { net: 'N1', points: [100, 100, 100, 200] },
      ]),
    );
    expect(report.metrics.fourWayJunctions).toBe(0);
  });

  it('5. detects genuine ortho cross (+) as degree 4 (1 fourWayJunction) while allowing foreign-net crossovers', () => {
    // Same-net cross (+)
    const sameNetReport = auditLiveSchematic(
      makeSnap([
        { net: 'VCC', points: [0, 100, 200, 100] },
        { net: 'VCC', points: [100, 0, 100, 200] },
      ]),
    );
    expect(sameNetReport.metrics.fourWayJunctions).toBe(1);

    // Different-net crossover (+) should NOT be flagged as a 4-way junction
    const diffNetReport = auditLiveSchematic(
      makeSnap([
        { net: 'SIG_A', points: [0, 100, 200, 100] },
        { net: 'SIG_B', points: [100, 0, 100, 200] },
      ]),
    );
    expect(diffNetReport.metrics.fourWayJunctions).toBe(0);
  });

  it('6. removes zero-length segments and reports them in diagnostics', () => {
    const report = auditLiveSchematic(
      makeSnap([
        {
          net: 'N1',
          points: [],
          segments: [
            [100, 100, 100, 100],
            [200, 200, 200, 200],
            [100, 100, 200, 100],
          ],
        },
      ]),
    );
    expect(report.metrics.rawSegments).toBe(3);
    expect(report.metrics.zeroLengthSegmentsRemoved).toBe(2);
    expect(report.metrics.dedupedSegments).toBe(1);
    expect(report.metrics.fourWayJunctions).toBe(0);
  });

  it('7. preserves genuine diagonal, off-grid ortho (grid-5), and foreign-net collinear overlap findings', () => {
    const report = auditLiveSchematic(
      makeSnap([
        // Genuine diagonal (plus its reverse duplicate -> still flagged once)
        {
          net: 'DIAG_NET',
          points: [],
          segments: [
            [0, 0, 50, 50],
            [50, 50, 0, 0],
          ],
        },
        // Off-10-grid ortho segment (grid-5, e.g. Board A x=1035)
        { net: 'OFFGRID', points: [1035, 245, 1035, 255] },
        // Foreign-net partial collinear overlap
        { net: 'NET_A', points: [0, 300, 80, 300] },
        { net: 'NET_B', points: [40, 300, 120, 300] },
      ]),
    );

    expect(report.metrics.duplicateSegmentsRemoved).toBe(1);
    expect(report.metrics.diagonalOrOffGridWires).toBe(2); // 1 diagonal + 1 off-grid ortho
    expect(report.metrics.collinearWireOverlaps).toBe(1);
    expect(report.diagnostics.some((d) => d.code === 'SCH_DIAGONAL_OR_OFF_GRID_WIRE')).toBe(true);
    expect(report.diagnostics.some((d) => d.code === 'SCH_COLLINEAR_WIRE_OVERLAP')).toBe(true);
  });

  it('8. dummy-scale fixture (18 raw segments, 4 dup/rev, 2 genuine crosses) reports 2 fourWayJunctions instead of 6', () => {
    const report = auditLiveSchematic(
      makeSnap([
        // Cross 1 at (100, 100): 2 segs + 2 dup/rev = 4 raw segs
        {
          net: 'GND',
          points: [],
          segments: [
            [0, 100, 200, 100],
            [100, 0, 100, 200],
            [200, 100, 0, 100], // reverse dup #1
            [100, 0, 100, 200], // exact dup #2
          ],
        },
        // Cross 2 at (400, 100): 2 segs + 1 dup = 3 raw segs
        {
          net: 'VCC',
          points: [],
          segments: [
            [300, 100, 500, 100],
            [400, 0, 400, 200],
            [500, 100, 300, 100], // reverse dup #3
          ],
        },
        // T-junction at (100, 300): 2 segs + 1 dup = 3 raw segs
        {
          net: 'SIG1',
          points: [],
          segments: [
            [0, 300, 200, 300],
            [100, 300, 100, 400],
            [200, 300, 0, 300], // reverse dup #4
          ],
        },
        // Clean orthogonal L-runs: 8 raw segs (total = 4 + 3 + 3 + 8 = 18)
        {
          net: 'SIG2',
          points: [],
          segments: [
            [0, 500, 100, 500],
            [100, 500, 100, 600],
            [100, 600, 200, 600],
            [200, 600, 200, 700],
          ],
        },
        {
          net: 'SIG3',
          points: [],
          segments: [
            [300, 500, 400, 500],
            [400, 500, 400, 600],
            [400, 600, 500, 600],
            [500, 600, 500, 700],
          ],
        },
      ]),
    );

    expect(report.metrics.rawSegments).toBe(18);
    expect(report.metrics.duplicateSegmentsRemoved).toBe(4);
    expect(report.metrics.dedupedSegments).toBe(14);
    expect(report.metrics.fourWayJunctions).toBe(2);
    expect(report.metrics.diagonalOrOffGridWires).toBe(0);
  });

  it('9. preserves identical connectivityFingerprint before and after dedup', () => {
    const components = [
      {
        ref: 'R1',
        value: '10k',
        x: 100,
        y: 100,
        pins: [
          { number: '1', name: '1', x: 80, y: 100 },
          { number: '2', name: '2', x: 120, y: 100 },
        ],
      },
      {
        ref: 'R2',
        value: '10k',
        x: 200,
        y: 100,
        pins: [
          { number: '1', name: '1', x: 180, y: 100 },
          { number: '2', name: '2', x: 220, y: 100 },
        ],
      },
    ];
    const netFlags = [
      { kind: 'power' as const, net: '+3V3', x: 80, y: 100 },
      { kind: 'gnd' as const, net: 'GND', x: 220, y: 100 },
    ];

    const rawWires: LiveWire[] = [
      {
        net: 'MID',
        points: [],
        segments: [
          [120, 100, 180, 100],
          [180, 100, 120, 100], // reverse dup
          [120, 100, 150, 100], // collinear sub-segment
        ],
      },
    ];

    const deduped = dedupCanonicalWireSegments(
      rawWires.flatMap((w) =>
        (w.segments ?? []).map(([x1, y1, x2, y2]) => ({ x1, y1, x2, y2, net: w.net })),
      ),
    );
    const dedupedWires: LiveWire[] = deduped.mergedSegments.map((s) => ({
      net: s.net,
      points: [s.x1, s.y1, s.x2, s.y2],
      segments: [[s.x1, s.y1, s.x2, s.y2]],
    }));

    const fpBefore = computeConnectivityFingerprint({
      components,
      wires: rawWires,
      netFlags,
      netPorts: [],
    });
    const fpAfter = computeConnectivityFingerprint({
      components,
      wires: dedupedWires,
      netFlags,
      netPorts: [],
    });

    expect(fpAfter).toBe(fpBefore);
  });

  it('10. (P12.2.3) does not emit SCH_SNAPSHOT_PARTIAL when netFlags/netPorts are covered by sch_PrimitiveComponent and junctions/noConnects are unavailable', async () => {
    const mockEda: EdaGlobal = {
      sch_PrimitiveComponent: {
        getAll: async () => [
          {
            primitiveId: 'c1',
            componentType: 'part',
            designator: 'R1',
            name: '10k',
            x: 100,
            y: 100,
          },
          {
            primitiveId: 'nf1',
            componentType: 'netflag',
            identification: 'GND',
            net: 'GND',
            x: 100,
            y: 120,
          },
        ],
        getAllPinsByPrimitiveId: async () => [
          { primitiveId: 'p1', pinNumber: '1', pinName: '1', x: 100, y: 80 },
          { primitiveId: 'p2', pinNumber: '2', pinName: '2', x: 100, y: 120 },
        ],
      },
      sch_PrimitiveWire: {
        getAll: async () => [],
      },
      sch_PrimitiveText: {
        getAll: async () => [],
      },
      // EasyEDA Pro 4.1.128: no separate getAll on netflag/netport/junction/noconnect
    };

    const snap = await handleReadSchematicSnapshot(mockEda);
    expect(snap.capabilities?.hasNetFlags).toBe(true);
    expect(snap.capabilities?.hasNetPorts).toBe(true);
    expect(snap.missingKinds).toContain('junctions');
    expect(snap.missingKinds).toContain('noConnects');
    expect(snap.missingKinds).not.toContain('netFlags');
    expect(snap.missingKinds).not.toContain('netPorts');

    const report = auditLiveSchematic(snap);
    expect(report.diagnostics.some((d) => d.code === 'SCH_SNAPSHOT_PARTIAL')).toBe(false);
  });
});
