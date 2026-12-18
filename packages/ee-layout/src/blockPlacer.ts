import {
  GRID_UNIT,
  PAPER_DIMENSIONS,
  snapToGrid,
  type BlockDef,
  type BlockFrame,
  type BlockRole,
  type ComponentDef,
  type PaperSize,
  type PlacedComponent,
  type PlacedPin,
  type Rect,
  type SchematicBlueprint,
  type SymbolGeometryMap,
} from '@easyeda-ee-mcp/shared';
import {
  computeMainStageRanks,
  detectDividerPairs,
  detectFeedbackBridges,
  detectIndicatorPairs,
  getCompSignalNets,
} from './subcircuitIdioms.js';
import {
  computeLocalSymbolGeometry,
  findPinNet,
  isTwoPinPassive,
  type LocalSymbolGeometry,
  type NetLookup,
} from './symbolGeometry.js';

const ROLE_TO_COLUMN: Record<BlockRole, number> = {
  input: 0,
  power: 0,
  processing: 1,
  support: 1,
  interface: 2,
  output: 2,
};

interface DraftPlacedComp {
  comp: ComponentDef;
  geom: LocalSymbolGeometry;
  x: number;
  y: number;
}

interface DraftBlock {
  block: BlockDef;
  column: number;
  width: number;
  height: number;
  items: DraftPlacedComp[];
}

function rectsOverlap(a: Rect, b: Rect, pad: number = 0): boolean {
  return !(
    a.x + a.width + pad <= b.x ||
    b.x + b.width + pad <= a.x ||
    a.y + a.height + pad <= b.y ||
    b.y + b.height + pad <= a.y
  );
}

function classifyPassiveSide(
  comp: ComponentDef,
  mains: ComponentDef[],
  netLookup: NetLookup,
): 'left' | 'right' | 'rail' {
  if (comp.roleHint === 'decoupling') return 'rail';

  const compNets = getCompSignalNets(comp, netLookup);
  let touchesPower = false;
  let touchesGnd = false;

  for (const pin of comp.pins) {
    const net = findPinNet(netLookup, comp.ref, pin);
    if (!net) continue;
    if (net.kind === 'power') touchesPower = true;
    else if (net.kind === 'gnd') touchesGnd = true;
  }

  if (touchesPower && touchesGnd && compNets.size === 0) {
    return 'rail';
  }

  let onLeft = false;
  let onRight = false;
  for (const main of mains) {
    for (const pin of main.pins) {
      const net = findPinNet(netLookup, main.ref, pin);
      if (!net || !compNets.has(net.name)) continue;
      if (pin.side === 'left') onLeft = true;
      if (pin.side === 'right') onRight = true;
    }
  }

  if (onLeft && !onRight) return 'left';
  if (onRight && !onLeft) return 'right';
  if (comp.roleHint === 'pulldown' || comp.roleHint === 'series' || comp.roleHint === 'pullup') {
    return 'left';
  }
  return 'right';
}

function findConnectedMainPinY(
  passive: ComponentDef,
  placedMains: Map<string, DraftPlacedComp>,
  netLookup: NetLookup,
): number | undefined {
  const sigNets = getCompSignalNets(passive, netLookup);
  for (const m of placedMains.values()) {
    for (const p of m.geom.pins) {
      if (p.net && sigNets.has(p.net)) {
        return m.y + p.tipPoint.y;
      }
    }
  }
  return undefined;
}

function layoutBlockInternal(
  block: BlockDef,
  netLookup: NetLookup,
  grid: number,
  yAxis: 'down' | 'up',
  symbolGeometries?: SymbolGeometryMap,
): DraftBlock {
  const column = block.column ?? ROLE_TO_COLUMN[block.role] ?? 1;

  const mains = block.components.filter(
    (c) => !isTwoPinPassive(c) || c.roleHint === 'main',
  );
  const passives = block.components.filter(
    (c) => isTwoPinPassive(c) && c.roleHint !== 'main',
  );

  const geoms = new Map<string, LocalSymbolGeometry>();
  for (const c of block.components) {
    geoms.set(
      c.ref,
      computeLocalSymbolGeometry(c, netLookup, grid, { yAxis, symbolGeometries }),
    );
  }

  // Detect EE subcircuit idioms
  const { pairs: dividerPairs, consumedRefs: divConsumed } = detectDividerPairs(
    passives,
    mains,
    netLookup,
  );
  const { bridges: feedbackBridges, consumed: fbConsumed } = detectFeedbackBridges(
    passives,
    mains,
    netLookup,
    divConsumed,
  );
  const { indicators, consumed: allIdiomConsumed } = detectIndicatorPairs(
    passives,
    netLookup,
    fbConsumed,
  );

  const leftPassives: ComponentDef[] = [];
  const rightPassives: ComponentDef[] = [];
  const railPassives: ComponentDef[] = [];
  for (const p of passives) {
    if (allIdiomConsumed.has(p.ref)) continue;
    const side = classifyPassiveSide(p, mains, netLookup);
    if (side === 'left') leftPassives.push(p);
    else if (side === 'right') rightPassives.push(p);
    else railPassives.push(p);
  }

  const PAD_X = 80;
  const HEADER_H = 44;
  const TOP_PAD = feedbackBridges.length > 0 ? 110 : 80;
  const COMP_GAP_X = 100;
  const MAIN_GAP_Y = 120;
  const PASSIVE_GAP_Y = 70;

  // Group main components by stageRank (Left->Right multi-stage flow)
  const stageRanks = computeMainStageRanks(mains, netLookup);
  const byStage = new Map<number, ComponentDef[]>();
  for (const m of mains) {
    const r = stageRanks.get(m.ref) ?? 0;
    const arr = byStage.get(r) ?? [];
    arr.push(m);
    byStage.set(r, arr);
  }
  const sortedStages = Array.from(byStage.keys()).sort((a, b) => a - b);

  const leftColW =
    leftPassives.length > 0 || dividerPairs.length > 0
      ? Math.max(
          40,
          ...leftPassives.map((c) => geoms.get(c.ref)!.body.width),
          ...dividerPairs.map((d) => geoms.get(d.top.ref)!.body.width),
        )
      : 0;

  let curX = PAD_X;
  const leftX = curX;
  if (leftPassives.length > 0 || dividerPairs.length > 0) {
    curX += leftColW + COMP_GAP_X;
  }

  const items: DraftPlacedComp[] = [];
  const placedMains = new Map<string, DraftPlacedComp>();
  const startY = HEADER_H + TOP_PAD;

  // Place multi-stage mains Left->Right
  let maxMainBottom = startY;
  for (const st of sortedStages) {
    const stageComps = byStage.get(st)!;
    const stageW = Math.max(...stageComps.map((c) => geoms.get(c.ref)!.body.width));
    let stageY = startY;
    for (const c of stageComps) {
      const geom = geoms.get(c.ref)!;
      const placed: DraftPlacedComp = {
        comp: c,
        geom,
        x: snapToGrid(curX, grid),
        y: snapToGrid(stageY, grid),
      };
      items.push(placed);
      placedMains.set(c.ref, placed);
      stageY += geom.body.height + MAIN_GAP_Y;
      maxMainBottom = Math.max(maxMainBottom, stageY);
    }
    curX += stageW + COMP_GAP_X;
  }

  const rightX = curX;

  // Place feedback bridges horizontally directly above their parent main IC
  const fbOffsetByMain = new Map<string, number>();
  for (const fb of feedbackBridges) {
    const parent = placedMains.get(fb.parentMainRef);
    const geom = geoms.get(fb.comp.ref)!;
    if (!parent) {
      rightPassives.push(fb.comp);
      continue;
    }
    const idx = fbOffsetByMain.get(fb.parentMainRef) ?? 0;
    fbOffsetByMain.set(fb.parentMainRef, idx + 1);
    const bx = snapToGrid(
      parent.x + parent.geom.body.width / 2 - geom.body.width / 2,
      grid,
    );
    const by = snapToGrid(parent.y - 60 - idx * 50, grid);
    items.push({ comp: fb.comp, geom, x: bx, y: Math.max(HEADER_H + 20, by) });
  }

  // Place vertical voltage dividers aligned to target IC pin Y
  let leftY = startY;
  for (const div of dividerPairs) {
    const topGeom = geoms.get(div.top.ref)!;
    const botGeom = geoms.get(div.bottom.ref)!;
    let tapY = leftY + topGeom.body.height + 20;
    if (div.targetMainRef) {
      const targetMain = placedMains.get(div.targetMainRef);
      const pin = targetMain?.geom.pins.find((p) => p.number === div.targetPinYHint);
      if (targetMain && pin) {
        tapY = targetMain.y + pin.tipPoint.y;
      }
    }
    const topY = snapToGrid(Math.max(leftY, tapY - topGeom.body.height - 20), grid);
    const botY = snapToGrid(topY + topGeom.body.height + 40, grid);
    const dx = snapToGrid(leftX, grid);
    items.push({ comp: div.top, geom: topGeom, x: dx, y: topY });
    items.push({ comp: div.bottom, geom: botGeom, x: dx, y: botY });
    if (div.bypassCap) {
      const cGeom = geoms.get(div.bypassCap.ref)!;
      items.push({
        comp: div.bypassCap,
        geom: cGeom,
        x: snapToGrid(dx + 60, grid),
        y: botY,
      });
    }
    leftY = botY + botGeom.body.height + PASSIVE_GAP_Y;
  }

  // Place left passives aligned near connected IC pin Y
  const leftWithTarget = leftPassives.map((c, idx) => ({
    c,
    targetY: findConnectedMainPinY(c, placedMains, netLookup) ?? startY + idx * 80,
  }));
  leftWithTarget.sort((a, b) => a.targetY - b.targetY);
  for (const { c, targetY } of leftWithTarget) {
    const geom = geoms.get(c.ref)!;
    const cy = snapToGrid(Math.max(leftY, targetY - geom.body.height / 2), grid);
    items.push({ comp: c, geom, x: snapToGrid(leftX, grid), y: cy });
    leftY = cy + geom.body.height + PASSIVE_GAP_Y;
  }

  // Place right indicators (R stacked above LED) & pin-Y-aligned right passives
  let rightY = startY;
  for (const ind of indicators) {
    const rGeom = geoms.get(ind.resistor.ref)!;
    const lGeom = geoms.get(ind.led.ref)!;
    const rx = snapToGrid(rightX, grid);
    const ry = snapToGrid(rightY, grid);
    const ly = snapToGrid(ry + rGeom.body.height + 40, grid);
    items.push({ comp: ind.resistor, geom: rGeom, x: rx, y: ry });
    items.push({ comp: ind.led, geom: lGeom, x: rx, y: ly });
    rightY = ly + lGeom.body.height + PASSIVE_GAP_Y;
  }

  const rightWithTarget = rightPassives.map((c, idx) => ({
    c,
    targetY: findConnectedMainPinY(c, placedMains, netLookup) ?? rightY + idx * 80,
  }));
  rightWithTarget.sort((a, b) => a.targetY - b.targetY);
  for (const { c, targetY } of rightWithTarget) {
    const geom = geoms.get(c.ref)!;
    const cy = snapToGrid(Math.max(rightY, targetY - geom.body.height / 2), grid);
    items.push({ comp: c, geom, x: snapToGrid(rightX, grid), y: cy });
    rightY = cy + geom.body.height + PASSIVE_GAP_Y;
  }

  // Place ganged decoupling capacitor banks (max 4 per row) cleanly below main circuitry
  const maxBodyBottom = Math.max(startY, leftY, maxMainBottom, rightY);
  let railY = snapToGrid(maxBodyBottom + 30, grid);
  let railX = PAD_X;
  const RAIL_PITCH_X = 70;
  let bankCount = 0;
  for (const c of railPassives) {
    if (bankCount > 0 && bankCount % 4 === 0) {
      railX = PAD_X;
      railY = snapToGrid(railY + 110, grid);
    }
    const geom = geoms.get(c.ref)!;
    items.push({ comp: c, geom, x: snapToGrid(railX, grid), y: railY });
    railX += Math.max(geom.body.width + 50, RAIL_PITCH_X);
    bankCount++;
  }

  // If Y-up, invert local component Y inside block so stage flow top->bottom matches visual reading
  let maxX = PAD_X + 140;
  let maxY = startY + 80;
  for (const it of items) {
    maxX = Math.max(maxX, it.x + it.geom.body.width + PAD_X);
    maxY = Math.max(maxY, it.y + it.geom.body.height + 80);
  }
  const blockH = snapToGrid(maxY, grid);
  if (yAxis === 'up') {
    for (const it of items) {
      it.y = snapToGrid(blockH - it.y - it.geom.body.height, grid);
    }
  }

  return {
    block,
    column,
    width: snapToGrid(maxX, grid),
    height: blockH,
    items,
  };
}

export interface BlockPlacementOptions {
  symbolGeometries?: SymbolGeometryMap;
  yAxis?: 'down' | 'up';
  sheetOrigin?: { x: number; y: number };
}

export interface BlockPlacementOutput {
  paper: PaperSize;
  sheet: Rect;
  titleBlock: Rect;
  blocks: BlockFrame[];
  components: PlacedComponent[];
  sheetOverflows: number;
}

function packDraftsOntoPaper(
  sortedCols: number[],
  byCol: Map<number, DraftBlock[]>,
  paper: PaperSize,
  grid: number,
  yAxis: 'down' | 'up',
  origin: { x: number; y: number },
): {
  sheet: Rect;
  titleBlock: Rect;
  blockRects: Map<string, Rect>;
  overflows: number;
} {
  const spec = PAPER_DIMENSIONS[paper];
  const M = spec.margin;
  const COL_GAP = 40;
  const ROW_GAP = 40;
  const sheet: Rect = { x: origin.x, y: origin.y, width: spec.width, height: spec.height };
  const titleBlock: Rect =
    yAxis === 'up'
      ? {
          x: origin.x + spec.width - M - spec.titleBlockWidth,
          y: origin.y + M,
          width: spec.titleBlockWidth,
          height: spec.titleBlockHeight,
        }
      : {
          x: origin.x + spec.width - M - spec.titleBlockWidth,
          y: origin.y + spec.height - M - spec.titleBlockHeight,
          width: spec.titleBlockWidth,
          height: spec.titleBlockHeight,
        };

  const blockRects = new Map<string, Rect>();
  let cursorX = origin.x + M;
  let overflows = 0;

  for (const colIdx of sortedCols) {
    const colBlocks = byCol.get(colIdx)!;
    const colWidth = Math.max(...colBlocks.map((b) => b.width));
    let cursorY = yAxis === 'up' ? origin.y + spec.height - M : origin.y + M;

    for (const db of colBlocks) {
      const rx = snapToGrid(cursorX, grid);
      const rw = snapToGrid(colWidth, grid);
      const rh = snapToGrid(db.height, grid);
      const ry = yAxis === 'up' ? snapToGrid(cursorY - rh, grid) : snapToGrid(cursorY, grid);
      const rect: Rect = { x: rx, y: ry, width: rw, height: rh };

      if (
        rect.x < origin.x + M ||
        rect.x + rect.width > origin.x + spec.width - M ||
        rect.y < origin.y + M ||
        rect.y + rect.height > origin.y + spec.height - M ||
        rectsOverlap(rect, titleBlock, 0)
      ) {
        overflows++;
      }

      blockRects.set(db.block.id, rect);
      cursorY = yAxis === 'up' ? ry - ROW_GAP : ry + rh + ROW_GAP;
    }

    cursorX += colWidth + COL_GAP;
  }

  return { sheet, titleBlock, blockRects, overflows };
}

export function placeBlocks(
  bp: SchematicBlueprint,
  netLookup: NetLookup,
  options: BlockPlacementOptions = {},
): BlockPlacementOutput {
  const grid = bp.gridUnit ?? GRID_UNIT;
  const yAxis = options.yAxis ?? 'down';
  const origin = options.sheetOrigin ?? { x: 0, y: 0 };

  const drafts = bp.blocks.map((b) =>
    layoutBlockInternal(b, netLookup, grid, yAxis, options.symbolGeometries),
  );

  const byCol = new Map<number, DraftBlock[]>();
  for (const d of drafts) {
    const list = byCol.get(d.column) ?? [];
    list.push(d);
    byCol.set(d.column, list);
  }
  const sortedCols = Array.from(byCol.keys()).sort((a, b) => a - b);

  let chosenPaper: PaperSize = 'A4';
  let packed: ReturnType<typeof packDraftsOntoPaper>;

  if (bp.paper && bp.paper !== 'auto') {
    chosenPaper = bp.paper;
    packed = packDraftsOntoPaper(sortedCols, byCol, chosenPaper, grid, yAxis, origin);
  } else {
    const order: PaperSize[] = ['A4', 'A3', 'A2'];
    packed = packDraftsOntoPaper(sortedCols, byCol, 'A2', grid, yAxis, origin);
    chosenPaper = 'A2';
    for (const candidate of order) {
      const attempt = packDraftsOntoPaper(sortedCols, byCol, candidate, grid, yAxis, origin);
      if (attempt.overflows === 0) {
        chosenPaper = candidate;
        packed = attempt;
        break;
      }
    }
  }

  const blocks: BlockFrame[] = [];
  const components: PlacedComponent[] = [];

  for (const db of drafts) {
    const rect = packed.blockRects.get(db.block.id)!;
    blocks.push({
      id: db.block.id,
      title: db.block.title,
      role: db.block.role,
      column: db.column,
      rect,
    });

    for (const it of db.items) {
      const bx = rect.x + it.x;
      const by = rect.y + it.y;
      const body: Rect = {
        x: bx,
        y: by,
        width: it.geom.body.width,
        height: it.geom.body.height,
      };

      const pins: PlacedPin[] = it.geom.pins.map((p) => ({
        ...p,
        bodyPoint: { x: bx + p.bodyPoint.x, y: by + p.bodyPoint.y },
        tipPoint: { x: bx + p.tipPoint.x, y: by + p.tipPoint.y },
      }));

      const emptyText = (text: string) => ({
        text,
        x: bx,
        y: by,
        anchor: 'start' as const,
        bbox: { x: bx, y: by, width: text.length * 7, height: 12 },
      });

      components.push({
        ref: it.comp.ref,
        kind: it.comp.kind,
        value: it.comp.value,
        partName: it.comp.partName,
        lcsc: it.comp.lcsc,
        blockId: db.block.id,
        orientation: it.geom.orientation,
        body,
        pins,
        refLabel: emptyText(it.comp.ref),
        valueLabel: emptyText(it.comp.value),
      });
    }
  }

  return {
    paper: chosenPaper,
    sheet: packed.sheet,
    titleBlock: packed.titleBlock,
    blocks,
    components,
    sheetOverflows: packed.overflows,
  };
}
