import { describe, expect, it } from 'vitest';
import type { LiveSchematicSnapshot } from '@easyeda-ee-mcp/shared';
import { auditLiveSchematic } from '../src/index.js';

describe('Phase 13.5 — Schematic score calibration & annotation text overlap', () => {
  it('separates off-grid orthogonal wires (cosmetic) from electricalDraftingScore so Board A is not frozen at F', () => {
    // 23 off-grid orthogonal segments (e.g. grid-5 coords like 1035), 0 electrical/drafting errors
    const wires = Array.from({ length: 23 }, (_, i) => ({
      net: `SIG_${i}`,
      points: [105 + i * 20, 105, 105 + i * 20, 205],
    }));
    const snap: LiveSchematicSnapshot = {
      components: [],
      wires,
      netFlags: [],
      netPorts: [],
      texts: [
        { text: 'ZONE A1: POWER', x: 100, y: 60 },
        { text: 'ZONE A2: SIGNAL', x: 300, y: 60 },
      ],
    };

    const report = auditLiveSchematic(snap);
    expect(report.metrics.diagonalWires).toBe(0);
    expect(report.metrics.offGridOrthoWires).toBe(23);
    expect(report.metrics.diagonalOrOffGridWires).toBe(23);
    expect(report.electricalDraftingScore).toBe(100);
    expect(report.electricalDraftingGrade).toBe('A');
    expect(report.gridCosmeticScore).toBe(70); // capped at -30
    expect(report.gridCosmeticGrade).toBe('C');
    expect(report.errorCount).toBe(0);
    expect(report.passed).toBe(true);
    expect(report.diagnostics.some((d) => d.code === 'SCH_OFF_GRID_ORTHO_WIRE')).toBe(true);
    expect(report.diagnostics.some((d) => d.code === 'SCH_DIAGONAL_OR_OFF_GRID_WIRE')).toBe(false);
  });

  it('still penalizes genuine diagonal wires in electricalDraftingScore as errors', () => {
    const report = auditLiveSchematic({
      components: [],
      wires: [{ net: 'DIAG', points: [100, 100, 150, 150] }],
      netFlags: [],
      netPorts: [],
      texts: [],
    });

    expect(report.metrics.diagonalWires).toBe(1);
    expect(report.metrics.offGridOrthoWires).toBe(0);
    expect(report.electricalDraftingScore).toBe(90);
    expect(report.gridCosmeticScore).toBe(100);
    expect(report.diagnostics.some((d) => d.code === 'SCH_DIAGONAL_OR_OFF_GRID_WIRE' && d.severity === 'error')).toBe(true);
  });

  it('detects annotation text-to-text and text-to-component-body overlaps (measured bbox and inferred)', () => {
    const report = auditLiveSchematic({
      components: [
        {
          ref: 'U1',
          value: 'OPAMP',
          x: 200,
          y: 200,
          bbox: { x: 180, y: 180, width: 60, height: 60 },
          pins: [],
        },
      ],
      wires: [],
      netFlags: [],
      netPorts: [],
      texts: [
        {
          text: 'ZONE A1',
          x: 100,
          y: 100,
          bbox: { x: 100, y: 90, width: 50, height: 12 },
        },
        {
          text: 'OVERLAP NOTE',
          x: 120,
          y: 100,
          bbox: { x: 120, y: 92, width: 60, height: 12 },
        },
        {
          text: 'ON TOP OF U1',
          x: 190,
          y: 210,
        },
      ],
    });

    expect(report.metrics.annotationTextOverlaps).toBe(1);
    expect(report.metrics.annotationBodyOverlaps).toBe(1);
    expect(report.metrics.textOverlaps).toBe(2);
    expect(report.metrics.textOverlapSource).toBe('mixed');
    expect(report.electricalDraftingScore).toBe(94);
    expect(report.diagnostics.some((d) => d.code === 'SCH_ANNOTATION_TEXT_OVERLAP')).toBe(true);
  });
});
