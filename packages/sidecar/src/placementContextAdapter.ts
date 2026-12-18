import type {
  BoardSnapshot,
  PcbComponentSnapshot,
} from './snapshotTypes.js';

interface RawContextBounds {
  min_x?: number;
  min_y?: number;
  max_x?: number;
  max_y?: number;
}

interface RawContextPad {
  through_hole?: boolean;
}

interface RawContextComponent {
  primitive_id?: string;
  designator?: string | null;
  footprint_name?: string | null;
  side?: 'top' | 'bottom' | 'unknown';
  x?: number;
  y?: number;
  rotation?: number;
  bounds?: RawContextBounds;
  pads?: RawContextPad[];
}

export function parsePlacementContextToSnapshot(
  ctx: Record<string, unknown>,
  opts: { layerCount?: 2 | 4; boardName?: string } = {},
): BoardSnapshot {
  const projectId =
    typeof ctx.project_id === 'string' && ctx.project_id
      ? ctx.project_id
      : 'unknown-project';
  const pcbUuid =
    typeof ctx.pcb_uuid === 'string' && ctx.pcb_uuid ? ctx.pcb_uuid : undefined;

  const outline = ctx.outline as { bounds?: RawContextBounds } | undefined;
  const ob = outline?.bounds;
  const widthMil =
    ob && typeof ob.max_x === 'number' && typeof ob.min_x === 'number'
      ? Math.max(100, ob.max_x - ob.min_x)
      : 3000;
  const heightMil =
    ob && typeof ob.max_y === 'number' && typeof ob.min_y === 'number'
      ? Math.max(100, ob.max_y - ob.min_y)
      : 2000;

  const rawComps = Array.isArray(ctx.components)
    ? (ctx.components as RawContextComponent[])
    : [];

  const components: PcbComponentSnapshot[] = rawComps.map((c, idx) => {
    const bounds = c.bounds;
    const w =
      bounds &&
      typeof bounds.max_x === 'number' &&
      typeof bounds.min_x === 'number'
        ? Math.max(20, bounds.max_x - bounds.min_x)
        : 80;
    const h =
      bounds &&
      typeof bounds.max_y === 'number' &&
      typeof bounds.min_y === 'number'
        ? Math.max(20, bounds.max_y - bounds.min_y)
        : 50;

    const isThroughHole = Array.isArray(c.pads)
      ? c.pads.some((p) => p.through_hole === true)
      : false;

    return {
      ref: c.designator || `COMP_${idx + 1}`,
      value: c.footprint_name || 'UNKNOWN',
      footprint: c.footprint_name || undefined,
      primitiveId: c.primitive_id,
      layer: c.side === 'bottom' ? 'bottom' : 'top',
      xMil: typeof c.x === 'number' ? c.x : 0,
      yMil: typeof c.y === 'number' ? c.y : 0,
      rotationDeg: typeof c.rotation === 'number' ? c.rotation : 0,
      widthMil: w,
      heightMil: h,
      isThroughHole,
    };
  });

  return {
    boardUuid: projectId,
    pcbUuid,
    boardName: opts.boardName ?? projectId,
    widthMil,
    heightMil,
    layerCount: opts.layerCount ?? 4,
    components,
    tracks: [],
    vias: [],
    keepouts: [],
  };
}
