import { inferComponentRole, parseEasyEdaCsvMaps } from './bomLcscAuditor.js';
import type {
  BoardSnapshot,
  PcbComponentSnapshot,
  PcbPadShape,
  PcbPadSnapshot,
  PcbSilkTextSnapshot,
} from './snapshotTypes.js';

interface RawContextBounds {
  min_x?: number;
  min_y?: number;
  max_x?: number;
  max_y?: number;
}

interface RawContextPad {
  id?: string;
  primitive_id?: string;
  pad_number?: string;
  number?: string;
  net?: string | null;
  layer?: string | number;
  side?: 'top' | 'bottom' | 'multi';
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rotation?: number;
  shape?: string;
  through_hole?: boolean;
  is_thermal_pad?: boolean;
  paste_expansion?: number;
  has_paste?: boolean;
}

interface RawContextSilkText {
  id?: string;
  primitive_id?: string;
  text?: string;
  content?: string;
  kind?: 'free_text' | 'designator';
  component_ref?: string;
  designator?: string;
  layer?: string | number;
  side?: 'top' | 'bottom';
  x?: number;
  y?: number;
  rotation?: number;
  mirror?: boolean;
  font_size?: number;
  stroke_width?: number;
  bounds?: RawContextBounds;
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

  const pads: PcbPadSnapshot[] = [];
  const normalizePadShape = (raw?: string): PcbPadShape => {
    const s = (raw ?? '').trim().toLowerCase();
    if (s.includes('circle') || s === 'round') return 'circle';
    if (s.includes('oval') || s.includes('oblong')) return 'oval';
    if (s.includes('roundrect') || s.includes('rounded')) return 'roundrect';
    if (s.includes('poly')) return 'polygon';
    return 'rect';
  };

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

    const compLayer: 'top' | 'bottom' = c.side === 'bottom' ? 'bottom' : 'top';

    if (Array.isArray(c.pads)) {
      c.pads.forEach((p, pIdx) => {
        if (
          typeof p.x === 'number' &&
          typeof p.y === 'number' &&
          typeof p.width === 'number' &&
          p.width > 0 &&
          typeof p.height === 'number' &&
          p.height > 0
        ) {
          const padLayer: 'top' | 'bottom' | 'multi' =
            p.through_hole || p.side === 'multi'
              ? 'multi'
              : p.side === 'bottom' || String(p.layer ?? '').toLowerCase().includes('bot')
                ? 'bottom'
                : p.side === 'top'
                  ? 'top'
                  : compLayer;
          pads.push({
            id: p.primitive_id ?? p.id,
            componentRef: ref,
            padNumber: String(p.pad_number ?? p.number ?? pIdx + 1),
            net: typeof p.net === 'string' && p.net.trim() ? p.net.trim() : undefined,
            layer: padLayer,
            xMil: p.x,
            yMil: p.y,
            widthMil: p.width,
            heightMil: p.height,
            rotationDeg: typeof p.rotation === 'number' ? p.rotation : (typeof c.rotation === 'number' ? c.rotation : 0),
            shape: normalizePadShape(p.shape),
            throughHole: p.through_hole,
            isThermalPad: p.is_thermal_pad,
            pasteExpansionMil:
              typeof p.paste_expansion === 'number' ? p.paste_expansion : undefined,
            hasPaste: typeof p.has_paste === 'boolean' ? p.has_paste : undefined,
          });
        }
      });
    }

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
      layer: compLayer,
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

  const rawSilk = Array.isArray(ctx.silk_texts)
    ? (ctx.silk_texts as RawContextSilkText[])
    : Array.isArray(ctx.texts)
      ? (ctx.texts as RawContextSilkText[])
      : [];
  const silkTexts: PcbSilkTextSnapshot[] = [];
  for (const s of rawSilk) {
    const text = (s.text ?? s.content ?? '').trim();
    if (!text || typeof s.x !== 'number' || typeof s.y !== 'number') continue;
    const rawLayer = String(s.side ?? s.layer ?? 'top').toLowerCase();
    const layer: 'top' | 'bottom' =
      rawLayer.includes('bot') || rawLayer === 'gbo' || rawLayer === '4'
        ? 'bottom'
        : 'top';
    const b = s.bounds;
    const hasB =
      b &&
      typeof b.min_x === 'number' &&
      typeof b.min_y === 'number' &&
      typeof b.max_x === 'number' &&
      typeof b.max_y === 'number';
    silkTexts.push({
      id: s.primitive_id ?? s.id,
      text,
      kind: s.kind === 'designator' ? 'designator' : 'free_text',
      componentRef: s.component_ref ?? s.designator,
      layer,
      xMil: s.x,
      yMil: s.y,
      rotationDeg: typeof s.rotation === 'number' ? s.rotation : 0,
      mirror: typeof s.mirror === 'boolean' ? s.mirror : false,
      fontSizeMil: typeof s.font_size === 'number' && s.font_size > 0 ? s.font_size : undefined,
      strokeWidthMil:
        typeof s.stroke_width === 'number' && s.stroke_width > 0 ? s.stroke_width : undefined,
      boundsMil: hasB
        ? { minX: b.min_x!, minY: b.min_y!, maxX: b.max_x!, maxY: b.max_y! }
        : undefined,
    });
  }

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
    ...(pads.length > 0 ? { pads } : {}),
    ...(silkTexts.length > 0 ? { silkTexts } : {}),
    ...(csvMaps?.bomMeta ? { bomParseMeta: csvMaps.bomMeta } : {}),
  };
}
