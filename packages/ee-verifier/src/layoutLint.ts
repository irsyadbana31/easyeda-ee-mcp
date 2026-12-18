import type {
  LayoutResult,
  VerificationDiagnostic,
} from '@easyeda-ee-mcp/shared';

export function runLayoutLint(layout: LayoutResult): VerificationDiagnostic[] {
  const diagnostics: VerificationDiagnostic[] = [];
  const { metrics } = layout;

  if (!metrics.allGridSnapped) {
    diagnostics.push({
      code: 'LAYOUT_OFF_GRID',
      severity: 'error',
      category: 'layout',
      message: `One or more schematic elements are not snapped to the ${metrics.gridUnit}-unit grid.`,
    });
  }

  if (metrics.componentOverlaps > 0) {
    diagnostics.push({
      code: 'LAYOUT_COMPONENT_OVERLAP',
      severity: 'error',
      category: 'layout',
      message: `Detected ${metrics.componentOverlaps} overlapping component body pair(s).`,
    });
  }

  if (metrics.visualOverlaps > 0) {
    diagnostics.push({
      code: 'LAYOUT_VISUAL_OVERLAP',
      severity: 'error',
      category: 'layout',
      message: `Detected ${metrics.visualOverlaps} visual overlap(s) among labels, power symbols, net labels, or block headers.`,
    });
  }

  if (metrics.interBlockSpaghettiWires > 0) {
    diagnostics.push({
      code: 'LAYOUT_SPAGHETTI_WIRE',
      severity: 'warning',
      category: 'layout',
      message: `Detected ${metrics.interBlockSpaghettiWires} inter-block spaghetti wire(s); prefer net labels across blocks.`,
    });
  }

  if (metrics.wireBodyCollisions > 0) {
    diagnostics.push({
      code: 'LAYOUT_WIRE_THROUGH_BODY',
      severity: 'error',
      category: 'layout',
      message: `Detected ${metrics.wireBodyCollisions} wire segment(s) passing through component bodies.`,
    });
  }

  if (metrics.fourWayJunctions > 0) {
    diagnostics.push({
      code: 'LAYOUT_FOUR_WAY_JUNCTION',
      severity: 'error',
      category: 'layout',
      message: `Detected ${metrics.fourWayJunctions} ambiguous 4-way (+) wire junction(s); stagger into 3-way T-junctions.`,
    });
  }

  if (metrics.sheetOverflows > 0) {
    diagnostics.push({
      code: 'LAYOUT_SHEET_OVERFLOW',
      severity: 'error',
      category: 'layout',
      message: `Detected ${metrics.sheetOverflows} block(s) overflowing sheet margins or title-block keepout.`,
    });
  }

  if (metrics.isolatedPassiveIslands >= 3) {
    diagnostics.push({
      code: 'LAYOUT_PIN_STUB_SOUP',
      severity: 'error',
      category: 'layout',
      message: `Detected ${metrics.isolatedPassiveIslands} isolated 2-pin passive island(s) with net-label stubs on both pins.`,
    });
  }

  return diagnostics;
}
