import { inferComponentRole, parseEasyEdaCsvMaps } from './bomLcscAuditor.js';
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
  opts: {
    layerCount?: 2 | 4;
    boardName?: string;
    bomCsv?: string;
    pickPlaceCsv?: string;
  } = {},
): BoardSnapshot {
  if (
    ctx.success === false ||
    (typeof ctx.status === 'string' && ctx.status !== 'ok')
  ) {
    throw new Error(
      `PLACEMENT_CONTEXT_UNVERIFIED: status=${String(ctx.status ?? 'failed')}`,
    );
  }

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
  const originXMil = ob && typeof ob.min_x === 'number' ? ob.min_x : undefined;
  const originYMil = ob && typeof ob.min_y === 'number' ? ob.min_y : undefined;

  const rawComps = Array.isArray(ctx.components)
    ? (ctx.components as RawContextComponent[])
    : [];

  if (rawComps.length === 0) {
    throw new Error(
      'PLACEMENT_CONTEXT_EMPTY: placement_context contains 0 components.',
    );
  }

  const csvMaps =
    opts.bomCsv || opts.pickPlaceCsv
      ? parseEasyEdaCsvMaps({
          bomCsv: opts.bomCsv,
          pickPlaceCsv: opts.pickPlaceCsv,
        })
      : null;

  const components: PcbComponentSnapshot[] = rawComps.map((c, idx) => {
    const ref = c.designator || `COMP_${idx + 1}`;
    const bounds = c.bounds;
    const hasBounds =
      bounds &&
      typeof bounds.min_x === 'number' &&
      typeof bounds.min_y === 'number' &&
      typeof bounds.max_x === 'number' &&
      typeof bounds.max_y === 'number';
    const w = hasBounds
      ? Math.max(20, bounds.max_x! - bounds.min_x!)
      : 80;
    const h = hasBounds
      ? Math.max(20, bounds.max_y! - bounds.min_y!)
      : 50;

    const isThroughHole = Array.isArray(c.pads)
      ? c.pads.some((p) => p.through_hole === true)
      : false;

    const bom = csvMaps?.bomByRef.get(ref);
    const pnp = csvMaps?.pnpByRef.get(ref);
    const footprint = c.footprint_name || bom?.footprint || pnp?.footprint || undefined;
    const value = bom?.value || pnp?.device || c.footprint_name || 'UNKNOWN';
    const role = inferComponentRole(ref, value, footprint);
    const dnp = bom
      ? bom.dnp
      : pnp
        ? pnp.dnp
        : opts.bomCsv
          ? true
          : undefined;

    return {
      ref,
      value,
      lcsc: bom?.lcsc,
      mpn: bom?.mpn,
      footprint,
      role,
      dnp,
      primitiveId: c.primitive_id,
      layer: c.side === 'bottom' ? 'bottom' : 'top',
      xMil: typeof c.x === 'number' ? c.x : 0,
      yMil: typeof c.y === 'number' ? c.y : 0,
      rotationDeg: typeof c.rotation === 'number' ? c.rotation : 0,
      widthMil: w,
      heightMil: h,
      boundsMil: hasBounds
        ? {
            minX: bounds.min_x!,
            minY: bounds.min_y!,
            maxX: bounds.max_x!,
            maxY: bounds.max_y!,
          }
        : undefined,
      isThroughHole,
    };
  });

  return {
    boardUuid: projectId,
    pcbUuid,
    boardName: opts.boardName ?? projectId,
    widthMil,
    heightMil,
    originXMil,
    originYMil,
    layerCount: opts.layerCount ?? 4,
    components,
    tracks: [],
    vias: [],
    keepouts: [],
  };
}
