import type {
  PcbLiveGeometrySnapshot,
  PcbLivePadGeometry,
  PcbLiveSilkTextGeometry,
} from '@easyeda-ee-mcp/shared';
import type { EdaRuntime } from './edaTypes.js';
import {
  ensureActivePcbDocument,
  extractPrimitiveId,
  getEditorStatus,
  safeReadState,
} from './edaHelpers.js';

function normalizePadLayer(raw: unknown, throughHole: boolean): 'top' | 'bottom' | 'multi' {
  if (throughHole) return 'multi';
  if (raw === 12) return 'multi';
  if (raw === 2) return 'bottom';
  if (raw === 1) return 'top';
  const s = String(raw ?? '').trim().toLowerCase();
  if (s.includes('multi') || s === '12') return 'multi';
  if (s.includes('bot') || s === '2' || s === 'gbl') return 'bottom';
  return 'top';
}

function normalizeSilkLayer(raw: unknown): 'top' | 'bottom' | null {
  if (raw === 3) return 'top';
  if (raw === 4) return 'bottom';
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === '3' || s === 'gto' || s.includes('top_silk') || s.includes('topsilk') || s === 'top silkscreen') {
    return 'top';
  }
  if (s === '4' || s === 'gbo' || s.includes('bottom_silk') || s.includes('bottomsilk') || s === 'bottom silkscreen') {
    return 'bottom';
  }
  return null;
}

function normalizePadShape(raw: unknown): PcbLivePadGeometry['shape'] {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s.includes('circle') || s.includes('ellipse') || s === 'round') return 'circle';
  if (s.includes('oval') || s.includes('oblong') || s.includes('slot')) return 'oval';
  if (s.includes('round_rect') || s.includes('roundrect') || s.includes('rounded')) return 'roundrect';
  if (s.includes('poly')) return 'polygon';
  return 'rect';
}

function extractPadDimensions(pad: unknown): {
  widthMil: number;
  heightMil: number;
  shape: PcbLivePadGeometry['shape'];
} {
  // EasyEDA Pro 4.x getState_Pad() often returns [shape, width, height, ...]
  const padTuple = safeReadState(pad, 'Pad');
  if (Array.isArray(padTuple) && padTuple.length >= 2) {
    const shape = normalizePadShape(padTuple[0]);
    const w = typeof padTuple[1] === 'number' ? padTuple[1] : Number(padTuple[1]);
    const h =
      padTuple.length >= 3 && typeof padTuple[2] === 'number'
        ? padTuple[2]
        : Number.isFinite(w)
          ? w
          : 0;
    if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
      return { widthMil: w, heightMil: h, shape };
    }
  }

  const shape = normalizePadShape(
    safeReadState(pad, 'Shape') ?? safeReadState(pad, 'PadShape'),
  );
  const wRaw =
    safeReadState(pad, 'Width') ??
    safeReadState(pad, 'SizeX') ??
    safeReadState(pad, 'OuterDiameter') ??
    safeReadState(pad, 'Diameter');
  const hRaw =
    safeReadState(pad, 'Height') ??
    safeReadState(pad, 'SizeY') ??
    safeReadState(pad, 'OuterDiameter') ??
    safeReadState(pad, 'Diameter') ??
    wRaw;

  const widthMil = typeof wRaw === 'number' && wRaw > 0 ? wRaw : 0;
  const heightMil = typeof hRaw === 'number' && hRaw > 0 ? hRaw : widthMil;
  return { widthMil, heightMil, shape };
}

function extractThroughHole(pad: unknown, rawLayer: unknown): boolean {
  const th = safeReadState(pad, 'ThroughHole') ?? safeReadState(pad, 'IsThroughHole');
  if (typeof th === 'boolean') return th;
  if (rawLayer === 12) return true;
  const holeTuple = safeReadState(pad, 'Hole');
  if (Array.isArray(holeTuple) && holeTuple.length >= 2) {
    const d = Number(holeTuple[1]);
    if (Number.isFinite(d) && d > 0) return true;
  }
  const holeDia = safeReadState(pad, 'HoleDiameter') ?? safeReadState(pad, 'DrillDiameter');
  if (typeof holeDia === 'number' && holeDia > 0) return true;
  return false;
}

function extractBounds(obj: unknown): { minX: number; minY: number; maxX: number; maxY: number } | undefined {
  const b = safeReadState(obj, 'Bounds') ?? safeReadState(obj, 'BBox');
  if (!b || typeof b !== 'object') return undefined;
  const rec = b as Record<string, unknown>;
  const minX = Number(rec.minX ?? rec.min_x ?? rec.x1);
  const minY = Number(rec.minY ?? rec.min_y ?? rec.y1);
  const maxX = Number(rec.maxX ?? rec.max_x ?? rec.x2);
  const maxY = Number(rec.maxY ?? rec.max_y ?? rec.y2);
  if (
    Number.isFinite(minX) &&
    Number.isFinite(minY) &&
    Number.isFinite(maxX) &&
    Number.isFinite(maxY)
  ) {
    return { minX, minY, maxX, maxY };
  }
  return undefined;
}

export async function handleReadPcbGeometry(
  eda: EdaRuntime,
): Promise<PcbLiveGeometrySnapshot> {
  await ensureActivePcbDocument(eda);
  const status = await getEditorStatus(eda);
  const warnings: string[] = [];

  const compIdToRef = new Map<string, string>();
  const compIdToLayer = new Map<string, 'top' | 'bottom'>();
  const rawComps: unknown[] = [];

  if (eda.pcb_PrimitiveComponent?.getAll) {
    const comps = (await eda.pcb_PrimitiveComponent.getAll().catch(() => [])) ?? [];
    for (let i = 0; i < comps.length; i++) {
      const c = comps[i];
      rawComps.push(c);
      const cid = extractPrimitiveId(c);
      const desRaw = safeReadState(c, 'Designator') ?? safeReadState(c, 'Name');
      const ref = typeof desRaw === 'string' && desRaw.trim() ? desRaw.trim() : `COMP_${i + 1}`;
      const rawLayer = safeReadState(c, 'Layer') ?? safeReadState(c, 'Side');
      const layer: 'top' | 'bottom' =
        rawLayer === 2 || String(rawLayer ?? '').toLowerCase().includes('bot') ? 'bottom' : 'top';
      if (cid) {
        compIdToRef.set(cid, ref);
        compIdToLayer.set(cid, layer);
      }
    }
  } else {
    warnings.push('PCB_PrimitiveComponent.getAll unavailable');
  }

  // Collect pads from global PCB_PrimitivePad.getAll() + per-component fallback
  const pads: PcbLivePadGeometry[] = [];
  const seenPadIds = new Set<string>();

  const pushRawPad = (rawPad: unknown, fallbackCompRef?: string, fallbackCompLayer?: 'top' | 'bottom', idx = 0) => {
    const id = extractPrimitiveId(rawPad);
    if (id && seenPadIds.has(id)) return;

    const x = safeReadState(rawPad, 'X');
    const y = safeReadState(rawPad, 'Y');
    if (typeof x !== 'number' || typeof y !== 'number') return;

    const { widthMil, heightMil, shape } = extractPadDimensions(rawPad);
    if (widthMil <= 0 || heightMil <= 0) return;

    const parentIdRaw =
      safeReadState(rawPad, 'ComponentPrimitiveId') ??
      safeReadState(rawPad, 'ParentPrimitiveId') ??
      safeReadState(rawPad, 'FootprintPrimitiveId');
    const parentId = typeof parentIdRaw === 'string' ? parentIdRaw : undefined;
    const directRefRaw =
      safeReadState(rawPad, 'ComponentDesignator') ?? safeReadState(rawPad, 'Designator');
    const componentRef =
      (typeof directRefRaw === 'string' && directRefRaw.trim()) ||
      (parentId && compIdToRef.get(parentId)) ||
      fallbackCompRef ||
      `FREE_PAD_${id ?? idx + 1}`;

    const padNumRaw =
      safeReadState(rawPad, 'PadNumber') ??
      safeReadState(rawPad, 'Number') ??
      safeReadState(rawPad, 'PinNumber') ??
      safeReadState(rawPad, 'Name');
    const padNumber =
      padNumRaw !== undefined && String(padNumRaw).trim()
        ? String(padNumRaw).trim()
        : String(idx + 1);

    const netRaw = safeReadState(rawPad, 'Net');
    const rawLayer =
      safeReadState(rawPad, 'Layer') ??
      (parentId ? compIdToLayer.get(parentId) : undefined) ??
      fallbackCompLayer;
    const throughHole = extractThroughHole(rawPad, rawLayer);
    const layer = normalizePadLayer(rawLayer, throughHole);
    const rotRaw = safeReadState(rawPad, 'Rotation');
    const pasteExpRaw =
      safeReadState(rawPad, 'PasteMaskExpansion') ??
      safeReadState(rawPad, 'SolderPasteExpansion');
    const hasPasteRaw = safeReadState(rawPad, 'HasPaste');
    const isThermalRaw = safeReadState(rawPad, 'IsThermalPad');

    if (id) seenPadIds.add(id);
    pads.push({
      ...(id ? { id } : {}),
      componentRef,
      padNumber,
      ...(typeof netRaw === 'string' && netRaw.trim() ? { net: netRaw.trim() } : {}),
      layer,
      xMil: x,
      yMil: y,
      widthMil,
      heightMil,
      rotationDeg: typeof rotRaw === 'number' ? rotRaw : 0,
      shape,
      ...(throughHole ? { throughHole: true } : {}),
      ...(typeof isThermalRaw === 'boolean' ? { isThermalPad: isThermalRaw } : {}),
      ...(typeof pasteExpRaw === 'number' ? { pasteExpansionMil: pasteExpRaw } : {}),
      ...(typeof hasPasteRaw === 'boolean' ? { hasPaste: hasPasteRaw } : {}),
    });
  };

  if (eda.pcb_PrimitivePad?.getAll) {
    const rawPads = (await eda.pcb_PrimitivePad.getAll().catch(() => [])) ?? [];
    rawPads.forEach((p, i) => pushRawPad(p, undefined, undefined, i));
  } else {
    warnings.push('PCB_PrimitivePad.getAll unavailable');
  }

  // Per-component pad fallback if runtime keeps footprint pads scoped to components
  const getCompPads = eda.pcb_PrimitiveComponent?.getAllPadsByPrimitiveId;
  if (typeof getCompPads === 'function') {
    for (const c of rawComps) {
      const cid = extractPrimitiveId(c);
      if (!cid) continue;
      const compPads = (await getCompPads.call(eda.pcb_PrimitiveComponent, cid).catch(() => [])) ?? [];
      const ref = compIdToRef.get(cid);
      const layer = compIdToLayer.get(cid);
      compPads.forEach((p, i) => pushRawPad(p, ref, layer, i));
    }
  }

  // Collect silkscreen strings (GTO layer 3 / GBO layer 4)
  const silkTexts: PcbLiveSilkTextGeometry[] = [];
  const coveredDesignatorRefs = new Set<string>();

  if (eda.pcb_PrimitiveString?.getAll) {
    const rawStrings = (await eda.pcb_PrimitiveString.getAll().catch(() => [])) ?? [];
    for (const s of rawStrings) {
      const layer = normalizeSilkLayer(safeReadState(s, 'Layer') ?? safeReadState(s, 'Side'));
      if (!layer) continue; // ignore copper/doc strings

      const textRaw = safeReadState(s, 'Text') ?? safeReadState(s, 'Content');
      const text = typeof textRaw === 'string' ? textRaw.trim() : '';
      if (!text) continue;

      const x = safeReadState(s, 'X');
      const y = safeReadState(s, 'Y');
      if (typeof x !== 'number' || typeof y !== 'number') continue;

      const id = extractPrimitiveId(s);
      const parentIdRaw =
        safeReadState(s, 'ComponentPrimitiveId') ?? safeReadState(s, 'ParentPrimitiveId');
      const parentId = typeof parentIdRaw === 'string' ? parentIdRaw : undefined;
      const compRefRaw =
        safeReadState(s, 'ComponentDesignator') ??
        (parentId ? compIdToRef.get(parentId) : undefined);
      const isDesignatorFlag =
        safeReadState(s, 'IsDesignator') === true ||
        String(safeReadState(s, 'Type') ?? '').toLowerCase() === 'designator' ||
        Boolean(compRefRaw);
      const kind: 'free_text' | 'designator' = isDesignatorFlag ? 'designator' : 'free_text';
      const componentRef =
        typeof compRefRaw === 'string' && compRefRaw.trim()
          ? compRefRaw.trim()
          : kind === 'designator'
            ? text
            : undefined;
      if (componentRef && kind === 'designator') {
        coveredDesignatorRefs.add(componentRef.toUpperCase());
      }

      const rotRaw = safeReadState(s, 'Rotation');
      const mirrorRaw = safeReadState(s, 'Mirror');
      const fontSizeRaw = safeReadState(s, 'FontSize') ?? safeReadState(s, 'Height');
      const strokeRaw = safeReadState(s, 'LineWidth') ?? safeReadState(s, 'StrokeWidth');
      const boundsMil = extractBounds(s);

      silkTexts.push({
        ...(id ? { id } : {}),
        text,
        kind,
        ...(componentRef ? { componentRef } : {}),
        layer,
        xMil: x,
        yMil: y,
        rotationDeg: typeof rotRaw === 'number' ? rotRaw : 0,
        mirror: typeof mirrorRaw === 'boolean' ? mirrorRaw : false,
        ...(typeof fontSizeRaw === 'number' && fontSizeRaw > 0 ? { fontSizeMil: fontSizeRaw } : {}),
        ...(typeof strokeRaw === 'number' && strokeRaw > 0 ? { strokeWidthMil: strokeRaw } : {}),
        ...(boundsMil ? { boundsMil } : {}),
      });
    }
  } else {
    warnings.push('PCB_PrimitiveString.getAll unavailable');
  }

  // Outline bounds from BoardOutline layer (11) lines if present
  let outlineBoundsMil: { minX: number; minY: number; maxX: number; maxY: number } | undefined;
  if (eda.pcb_PrimitiveLine?.getAll) {
    const lines = (await eda.pcb_PrimitiveLine.getAll().catch(() => [])) ?? [];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let found = false;
    for (const ln of lines) {
      const layer = safeReadState(ln, 'Layer');
      const isOutline =
        layer === 11 || String(layer ?? '').toLowerCase().includes('outline');
      if (!isOutline) continue;
      const x1 = safeReadState(ln, 'StartX') ?? safeReadState(ln, 'X1');
      const y1 = safeReadState(ln, 'StartY') ?? safeReadState(ln, 'Y1');
      const x2 = safeReadState(ln, 'EndX') ?? safeReadState(ln, 'X2');
      const y2 = safeReadState(ln, 'EndY') ?? safeReadState(ln, 'Y2');
      if (
        typeof x1 === 'number' &&
        typeof y1 === 'number' &&
        typeof x2 === 'number' &&
        typeof y2 === 'number'
      ) {
        found = true;
        minX = Math.min(minX, x1, x2);
        minY = Math.min(minY, y1, y2);
        maxX = Math.max(maxX, x1, x2);
        maxY = Math.max(maxY, y1, y2);
      }
    }
    if (found) {
      outlineBoundsMil = { minX, minY, maxX, maxY };
    }
  }

  const freeSilkTexts = silkTexts.filter((s) => s.kind === 'free_text').length;
  const designatorSilkTexts = silkTexts.length - freeSilkTexts;

  return {
    ...(status.documentUuid ? { pcbUuid: status.documentUuid } : {}),
    pads,
    silkTexts,
    ...(outlineBoundsMil ? { outlineBoundsMil } : {}),
    counts: {
      components: rawComps.length,
      pads: pads.length,
      silkTexts: silkTexts.length,
      freeSilkTexts,
      designatorSilkTexts,
    },
    warnings,
  };
}
