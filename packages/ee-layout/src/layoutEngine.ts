import {
  GRID_UNIT,
  parseBlueprint,
  type LayoutMetrics,
  type LayoutResult,
  type SchematicBlueprint,
} from '@easyeda-ee-mcp/shared';
import { placeBlocks } from './blockPlacer.js';
import { computeVisualOverlaps, placeLabels, rectsOverlap } from './labelPlacer.js';
import { routeNets } from './router.js';
import { buildNetLookup } from './symbolGeometry.js';

function isOnGrid(val: number, grid: number): boolean {
  return Math.abs(val % grid) < 1e-6;
}

export function layoutSchematic(input: SchematicBlueprint): LayoutResult {
  const bp = parseBlueprint(input);
  const grid = bp.gridUnit ?? GRID_UNIT;
  const netLookup = buildNetLookup(bp.nets);

  const { sheet, blocks, components } = placeBlocks(bp, netLookup);
  const {
    wires,
    junctions,
    powerSymbols,
    netLabels,
    interBlockSpaghettiWires,
  } = routeNets(bp, components);
  const { labelCollisions } = placeLabels(components, powerSymbols, netLabels, blocks);
  const visualOverlaps = computeVisualOverlaps(components, powerSymbols, netLabels, blocks);

  let componentOverlaps = 0;
  for (let i = 0; i < components.length; i++) {
    for (let j = i + 1; j < components.length; j++) {
      if (rectsOverlap(components[i].body, components[j].body, 0)) {
        componentOverlaps++;
      }
    }
  }

  let allGridSnapped = true;
  for (const c of components) {
    if (
      !isOnGrid(c.body.x, grid) ||
      !isOnGrid(c.body.y, grid) ||
      !isOnGrid(c.body.width, grid) ||
      !isOnGrid(c.body.height, grid)
    ) {
      allGridSnapped = false;
    }
    for (const p of c.pins) {
      if (!isOnGrid(p.tipPoint.x, grid) || !isOnGrid(p.tipPoint.y, grid)) {
        allGridSnapped = false;
      }
    }
  }
  for (const w of wires) {
    if (
      !isOnGrid(w.x1, grid) ||
      !isOnGrid(w.y1, grid) ||
      !isOnGrid(w.x2, grid) ||
      !isOnGrid(w.y2, grid)
    ) {
      allGridSnapped = false;
    }
  }

  const metrics: LayoutMetrics = {
    gridUnit: grid,
    allGridSnapped,
    blockCount: blocks.length,
    componentCount: components.length,
    netCount: bp.nets.length,
    wireCount: wires.length,
    powerSymbolCount: powerSymbols.length,
    netLabelCount: netLabels.length,
    componentOverlaps,
    labelCollisions,
    visualOverlaps,
    interBlockSpaghettiWires,
  };

  return {
    title: bp.title,
    revision: bp.revision,
    author: bp.author ?? 'easyeda-ee-mcp',
    sheet,
    blocks,
    components,
    wires,
    junctions,
    powerSymbols,
    netLabels,
    metrics,
  };
}
