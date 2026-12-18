import {
  GRID_UNIT,
  type LayoutMetrics,
  type LayoutResult,
  type LiveSchematicSnapshot,
  type SchematicBlueprint,
  type SymbolGeometryMap,
} from '@easyeda-ee-mcp/shared';
import { placeBlocks } from './blockPlacer.js';
import { computeVisualOverlaps, netLabelBBox, placeLabels, rectsOverlap } from './labelPlacer.js';
import { routeNets } from './router.js';
import { buildNetLookup } from './symbolGeometry.js';

export interface LayoutOptions {
  symbolGeometries?: SymbolGeometryMap;
  yAxis?: 'down' | 'up';
  sheetOrigin?: { x: number; y: number };
}

function isOnGrid(val: number, grid: number): boolean {
  return Math.abs(val % grid) < 1e-6;
}

/** Pure-TS layout entry point (zero Zod dependency so .eext bundles cleanly). */
export function layoutFromValidatedBlueprint(
  bp: SchematicBlueprint,
  options: LayoutOptions = {},
): LayoutResult {
  const grid = bp.gridUnit ?? GRID_UNIT;
  const yAxis = options.yAxis ?? 'down';
  const netLookup = buildNetLookup(bp.nets);

  const { paper, sheet, titleBlock, blocks, components, sheetOverflows } = placeBlocks(
    bp,
    netLookup,
    {
      symbolGeometries: options.symbolGeometries,
      yAxis,
      sheetOrigin: options.sheetOrigin,
    },
  );
  const {
    wires,
    junctions,
    powerSymbols,
    netLabels,
    noConnects,
    interBlockSpaghettiWires,
    directWireNetRatio,
    isolatedPassiveIslands,
    wireCrossings,
    fourWayJunctions,
    wireBodyCollisions,
  } = routeNets(bp, components, { yAxis, blocks, titleBlock });

  const { labelCollisions } = placeLabels(
    components,
    powerSymbols,
    netLabels,
    blocks,
    wires,
    yAxis,
  );
  const visualOverlaps = computeVisualOverlaps(
    components,
    powerSymbols,
    netLabels,
    blocks,
    yAxis,
  );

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
    directWireNetRatio,
    isolatedPassiveIslands,
    wireCrossings,
    fourWayJunctions,
    wireBodyCollisions,
    sheetOverflows,
  };

  return {
    title: bp.title,
    revision: bp.revision,
    author: bp.author ?? 'easyeda-ee-mcp',
    paper,
    sheet,
    titleBlock,
    blocks,
    components,
    wires,
    junctions,
    powerSymbols,
    netLabels,
    noConnects,
    metrics,
  };
}

/** Convert a deterministic LayoutResult into a normalized LiveSchematicSnapshot for auditing. */
export function layoutToLiveSnapshot(
  layout: LayoutResult,
  yAxis: 'down' | 'up' = 'down',
): LiveSchematicSnapshot {
  return {
    sheet: {
      paper: layout.paper,
      width: layout.sheet.width,
      height: layout.sheet.height,
      originX: layout.sheet.x,
      originY: layout.sheet.y,
      yAxis,
    },
    capabilities: {
      hasNetFlags: true,
      hasNetPorts: true,
      hasTexts: true,
      hasSheetInfo: true,
    },
    components: layout.components.map((c) => ({
      ref: c.ref,
      value: c.value,
      lcsc: c.lcsc,
      x: c.body.x,
      y: c.body.y,
      rotation: c.orientation === 'vertical' ? 90 : 0,
      bbox: c.body,
      refBBox: c.refLabel.bbox,
      valueBBox: c.valueLabel.bbox,
      pins: c.pins.map((p) => ({
        number: p.number,
        name: p.name,
        x: p.tipPoint.x,
        y: p.tipPoint.y,
        side: p.side,
        noConnect: p.electricalType === 'nc',
      })),
    })),
    wires: layout.wires.map((w) => ({
      points: [w.x1, w.y1, w.x2, w.y2],
      net: w.net,
    })),
    netFlags: layout.powerSymbols.map((ps) => ({
      kind: ps.kind === 'gnd' ? 'gnd' : 'power',
      net: ps.net,
      x: ps.x,
      y: ps.y,
      rotation: 0,
    })),
    netPorts: layout.netLabels.map((nl) => ({
      net: nl.net,
      x: nl.x,
      y: nl.y,
      direction: nl.direction,
      bbox: netLabelBBox(nl),
    })),
    texts: layout.blocks.map((b) => ({
      text: b.title.toUpperCase(),
      x: b.rect.x + b.rect.width / 2,
      y: yAxis === 'up' ? b.rect.y + b.rect.height - 26 : b.rect.y + 26,
      bbox: {
        x: b.rect.x + 10,
        y: yAxis === 'up' ? b.rect.y + b.rect.height - 34 : b.rect.y + 10,
        width: b.title.length * 9,
        height: 18,
      },
    })),
    junctions: layout.junctions.map((j) => ({ x: j.x, y: j.y })),
    noConnects: layout.noConnects.map((n) => ({ x: n.x, y: n.y })),
  };
}
