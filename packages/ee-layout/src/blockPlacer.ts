import {
  GRID_UNIT,
  snapToGrid,
  type BlockDef,
  type BlockFrame,
  type BlockRole,
  type ComponentDef,
  type PlacedComponent,
  type PlacedPin,
  type Rect,
  type SchematicBlueprint,
} from '@easyeda-ee-mcp/shared';
import {
  computeLocalSymbolGeometry,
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

function getCompSignalNets(comp: ComponentDef, netLookup: NetLookup): Set<string> {
  const nets = new Set<string>();
  for (const pin of comp.pins) {
    const net =
      netLookup.get(`${comp.ref}::${pin.number}`) ??
      netLookup.get(`${comp.ref}::${pin.name}`);
    if (net && net.kind !== 'power' && net.kind !== 'gnd') {
      nets.add(net.name);
    }
  }
  return nets;
}

function classifyPassive(
  comp: ComponentDef,
  mainComps: ComponentDef[],
  netLookup: NetLookup,
): 'left' | 'right' | 'rail' {
  if (comp.roleHint === 'decoupling') return 'rail';

  const compNets = getCompSignalNets(comp, netLookup);
  let touchesPower = false;
  let touchesGnd = false;

  for (const pin of comp.pins) {
    const net =
      netLookup.get(`${comp.ref}::${pin.number}`) ??
      netLookup.get(`${comp.ref}::${pin.name}`);
    if (!net) continue;
    if (net.kind === 'power') touchesPower = true;
    else if (net.kind === 'gnd') touchesGnd = true;
  }

  if (touchesPower && touchesGnd && compNets.size === 0) {
    return 'rail';
  }

  let onLeft = false;
  let onRight = false;
  for (const main of mainComps) {
    for (const pin of main.pins) {
      const net =
        netLookup.get(`${main.ref}::${pin.number}`) ??
        netLookup.get(`${main.ref}::${pin.name}`);
      if (!net || !compNets.has(net.name)) continue;
      if (pin.side === 'left') onLeft = true;
      if (pin.side === 'right') onRight = true;
    }
  }

  if (onLeft && !onRight) return 'left';
  if (onRight && !onLeft) return 'right';
  if (comp.roleHint === 'pulldown' || comp.roleHint === 'series') return 'left';
  return 'right';
}

function layoutBlockInternal(
  block: BlockDef,
  netLookup: NetLookup,
  grid: number,
): DraftBlock {
  const column = block.column ?? ROLE_TO_COLUMN[block.role] ?? 1;

  const mains = block.components.filter(
    (c) => !isTwoPinPassive(c) || c.roleHint === 'main',
  );
  const passives = block.components.filter(
    (c) => isTwoPinPassive(c) && c.roleHint !== 'main',
  );

  const leftPassives: ComponentDef[] = [];
  const rightPassives: ComponentDef[] = [];
  const railPassives: ComponentDef[] = [];

  for (const p of passives) {
    const bucket = classifyPassive(p, mains, netLookup);
    if (bucket === 'left') leftPassives.push(p);
    else if (bucket === 'right') rightPassives.push(p);
    else railPassives.push(p);
  }

  const geoms = new Map<string, LocalSymbolGeometry>();
  for (const c of block.components) {
    geoms.set(c.ref, computeLocalSymbolGeometry(c, netLookup, grid));
  }

  const items: DraftPlacedComp[] = [];
  const PAD_X = 110;
  const HEADER_H = 44;
  const TOP_PAD = 60;
  const COMP_GAP_X = 150;
  const MAIN_GAP_Y = 120;
  const PASSIVE_GAP_Y = 90;

  const leftColW =
    leftPassives.length > 0
      ? Math.max(...leftPassives.map((c) => geoms.get(c.ref)!.body.width))
      : 0;
  const mainColW =
    mains.length > 0
      ? Math.max(...mains.map((c) => geoms.get(c.ref)!.body.width))
      : 0;

  let curX = PAD_X;
  const leftX = curX;
  if (leftPassives.length > 0) curX += leftColW + COMP_GAP_X;
  const mainX = curX;
  if (mains.length > 0) curX += mainColW + COMP_GAP_X;
  const rightX = curX;

  const startY = HEADER_H + TOP_PAD;

  let leftY = startY;
  for (const c of leftPassives) {
    const geom = geoms.get(c.ref)!;
    items.push({ comp: c, geom, x: snapToGrid(leftX, grid), y: snapToGrid(leftY, grid) });
    leftY += geom.body.height + PASSIVE_GAP_Y;
  }

  let mainY = startY;
  for (const c of mains) {
    const geom = geoms.get(c.ref)!;
    items.push({ comp: c, geom, x: snapToGrid(mainX, grid), y: snapToGrid(mainY, grid) });
    mainY += geom.body.height + MAIN_GAP_Y;
  }

  // Group indicator pairs (e.g. R3 + LED1) so resistor stacks directly above LED
  const placedRight = new Set<string>();
  let rightY = startY;
  for (let i = 0; i < rightPassives.length; i++) {
    const c = rightPassives[i];
    if (placedRight.has(c.ref)) continue;
    const geom = geoms.get(c.ref)!;

    if (c.roleHint === 'indicator') {
      const cNets = getCompSignalNets(c, netLookup);
      const partner = rightPassives.find(
        (other) =>
          other.ref !== c.ref &&
          !placedRight.has(other.ref) &&
          other.roleHint === 'indicator' &&
          [...getCompSignalNets(other, netLookup)].some((n) => cNets.has(n)),
      );
      if (partner) {
        const resistor = c.kind === 'resistor' ? c : partner;
        const led = c.kind === 'resistor' ? partner : c;
        const rGeom = geoms.get(resistor.ref)!;
        const lGeom = geoms.get(led.ref)!;
        const rx = snapToGrid(rightX, grid);
        const ry = snapToGrid(rightY, grid);
        const ly = snapToGrid(ry + rGeom.body.height + 40, grid);
        items.push({ comp: resistor, geom: rGeom, x: rx, y: ry });
        items.push({ comp: led, geom: lGeom, x: rx, y: ly });
        placedRight.add(resistor.ref);
        placedRight.add(led.ref);
        rightY = ly + lGeom.body.height + PASSIVE_GAP_Y;
        continue;
      }
    }

    items.push({ comp: c, geom, x: snapToGrid(rightX, grid), y: snapToGrid(rightY, grid) });
    placedRight.add(c.ref);
    rightY += geom.body.height + PASSIVE_GAP_Y;
  }

  // Place rail passives (decoupling caps) in a clean horizontal row below
  const maxBodyBottom = Math.max(startY, leftY, mainY, rightY);
  const railY = snapToGrid(maxBodyBottom + 20, grid);
  let railX = PAD_X;
  const RAIL_STEP_X = 100;
  for (const c of railPassives) {
    const geom = geoms.get(c.ref)!;
    items.push({ comp: c, geom, x: snapToGrid(railX, grid), y: railY });
    railX += geom.body.width + RAIL_STEP_X;
  }

  let maxX = PAD_X + 140;
  let maxY = startY + 80;
  for (const it of items) {
    maxX = Math.max(maxX, it.x + it.geom.body.width + PAD_X);
    maxY = Math.max(maxY, it.y + it.geom.body.height + 80);
  }

  return {
    block,
    column,
    width: snapToGrid(maxX, grid),
    height: snapToGrid(maxY, grid),
    items,
  };
}

export interface BlockPlacementOutput {
  sheet: Rect;
  blocks: BlockFrame[];
  components: PlacedComponent[];
}

export function placeBlocks(
  bp: SchematicBlueprint,
  netLookup: NetLookup,
): BlockPlacementOutput {
  const grid = bp.gridUnit ?? GRID_UNIT;
  const drafts = bp.blocks.map((b) => layoutBlockInternal(b, netLookup, grid));

  const byCol = new Map<number, DraftBlock[]>();
  for (const d of drafts) {
    const list = byCol.get(d.column) ?? [];
    list.push(d);
    byCol.set(d.column, list);
  }

  const sortedCols = Array.from(byCol.keys()).sort((a, b) => a - b);

  const MARGIN_X = 60;
  const MARGIN_Y = 60;
  const COL_GAP = 60;
  const ROW_GAP = 50;

  const blocks: BlockFrame[] = [];
  const components: PlacedComponent[] = [];

  let cursorX = MARGIN_X;
  let maxSheetX = 1360;
  let maxSheetY = 920;

  for (const colIdx of sortedCols) {
    const colBlocks = byCol.get(colIdx)!;
    const colWidth = Math.max(...colBlocks.map((b) => b.width));
    let cursorY = MARGIN_Y;

    for (const db of colBlocks) {
      const rect: Rect = {
        x: snapToGrid(cursorX, grid),
        y: snapToGrid(cursorY, grid),
        width: snapToGrid(colWidth, grid),
        height: snapToGrid(db.height, grid),
      };

      blocks.push({
        id: db.block.id,
        title: db.block.title,
        role: db.block.role,
        column: colIdx,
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

      cursorY += rect.height + ROW_GAP;
      maxSheetY = Math.max(maxSheetY, cursorY + 120);
    }

    cursorX += colWidth + COL_GAP;
    maxSheetX = Math.max(maxSheetX, cursorX + 40);
  }

  return {
    sheet: {
      x: 0,
      y: 0,
      width: snapToGrid(maxSheetX, grid),
      height: snapToGrid(maxSheetY, grid),
    },
    blocks,
    components,
  };
}
