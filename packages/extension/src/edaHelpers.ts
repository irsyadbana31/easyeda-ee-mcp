import { extractLiveWireSegments, type PlacedPin, type LiveWireSegment } from '@easyeda-ee-mcp/shared';
import type { EdaPinInfo, EdaRuntime } from './edaTypes.js';

export function mapDocumentType(code?: number): 'schematic' | 'pcb' | 'none' {
  if (code === 1) return 'schematic';
  if (code === 3) return 'pcb';
  return 'none';
}

export function safeReadState(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  const rec = obj as Record<string, unknown>;
  const lower = key.length > 0 ? key.charAt(0).toLowerCase() + key.slice(1) : key;

  const getter = rec[`getState_${key}`];
  if (typeof getter === 'function') {
    try {
      const val = (getter as () => unknown).call(obj);
      if (val !== undefined) return val;
    } catch {
      // ignore
    }
  }

  if (typeof rec.getState === 'function') {
    try {
      const st = (rec.getState as () => unknown).call(obj);
      if (st && typeof st === 'object') {
        const sRec = st as Record<string, unknown>;
        if (key in sRec && sRec[key] !== undefined) return sRec[key];
        if (lower in sRec && sRec[lower] !== undefined) return sRec[lower];
      }
    } catch {
      // ignore
    }
  }

  if (rec.state && typeof rec.state === 'object') {
    const sRec = rec.state as Record<string, unknown>;
    if (key in sRec && sRec[key] !== undefined) return sRec[key];
    if (lower in sRec && sRec[lower] !== undefined) return sRec[lower];
  }

  if (lower in rec && rec[lower] !== undefined) return rec[lower];
  if (key in rec && rec[key] !== undefined) return rec[key];
  return undefined;
}

export function extractPrimitiveId(obj: unknown): string | undefined {
  const direct = safeReadState(obj, 'PrimitiveId') ?? safeReadState(obj, 'Uuid');
  return typeof direct === 'string' && direct.length > 0 ? direct : undefined;
}

/**
 * Pure-TS deterministic 128-bit hex hash (zero node:crypto dependency, safe inside EasyEDA .eext sandbox).
 */
export function canonicalHashHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x243f6a88;
  let h4 = 0xb7e15162;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((ch + i) & 0xff), 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ (ch ^ (h1 >>> 16)), 0xc2b2ae35) >>> 0;
    h4 = Math.imul(h4 ^ (ch ^ (h2 >>> 16)), 0x27d4eb2f) >>> 0;
  }
  const hex = (n: number) => n.toString(16).padStart(8, '0');
  return `${hex(h1)}${hex(h2)}${hex(h3)}${hex(h4)}`;
}

function pointOnOrthoSeg(px: number, py: number, seg: LiveWireSegment): boolean {
  const x1 = Math.round(seg[0]);
  const y1 = Math.round(seg[1]);
  const x2 = Math.round(seg[2]);
  const y2 = Math.round(seg[3]);
  if (x1 === x2 && px === x1 && py >= Math.min(y1, y2) && py <= Math.max(y1, y2)) return true;
  if (y1 === y2 && py === y1 && px >= Math.min(x1, x2) && px <= Math.max(x1, x2)) return true;
  return (px === x1 && py === y1) || (px === x2 && py === y2);
}

/**
 * Canonical electrical connectivity fingerprint equivalent to a PADS `*NET*` graph.
 * Invariant under wire primitive splitting/merging, 2D vs 1D wire encoding, and
 * redundant per-wire net labels (e.g. net on 1 wire vs all wires of a local net).
 */
export function computeConnectivityFingerprint(snap: {
  components: Array<{
    ref: string;
    x: number;
    y: number;
    rotation?: number;
    pins: Array<{ number: string; x: number; y: number }>;
  }>;
  wires: Array<{ points: number[]; segments?: LiveWireSegment[]; net?: string }>;
  netFlags: Array<{ kind: string; net: string; x: number; y: number }>;
  netPorts: Array<{ net: string; x: number; y: number }>;
}): string {
  const parent = new Map<string, string>();
  const ensure = (k: string): string => {
    if (!parent.has(k)) parent.set(k, k);
    return k;
  };
  const find = (k: string): string => {
    let cur = ensure(k);
    while (parent.get(cur) !== cur) {
      const next = parent.get(cur)!;
      parent.set(cur, parent.get(next)!);
      cur = next;
    }
    return cur;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  const ptKey = (x: number, y: number) => `${Math.round(x)},${Math.round(y)}`;
  const allPoints = new Map<string, [number, number]>();
  const registerPt = (x: number, y: number): string => {
    const rx = Math.round(x);
    const ry = Math.round(y);
    const k = `${rx},${ry}`;
    if (!allPoints.has(k)) allPoints.set(k, [rx, ry]);
    ensure(k);
    return k;
  };

  const pointNets = new Map<string, Set<string>>();
  const addNet = (k: string, net?: string) => {
    const trimmed = typeof net === 'string' ? net.trim() : '';
    if (!trimmed) return;
    if (!pointNets.has(k)) pointNets.set(k, new Set());
    pointNets.get(k)!.add(trimmed);
  };

  // 1. Register all component pins, flags, and ports
  for (const c of snap.components) {
    for (const p of c.pins) {
      registerPt(p.x, p.y);
    }
  }
  for (const f of snap.netFlags) {
    const k = registerPt(f.x, f.y);
    addNet(k, f.net);
  }
  for (const p of snap.netPorts) {
    const k = registerPt(p.x, p.y);
    addNet(k, p.net);
  }

  // 2. Register wire segments and union endpoints
  const wireSegs: Array<{ seg: LiveWireSegment; net?: string }> = [];
  for (const w of snap.wires) {
    const segs =
      Array.isArray(w.segments) && w.segments.length > 0
        ? w.segments
        : extractLiveWireSegments(w.points).segments;
    for (const seg of segs) {
      const k1 = registerPt(seg[0], seg[1]);
      const k2 = registerPt(seg[2], seg[3]);
      union(k1, k2);
      if (w.net) {
        addNet(k1, w.net);
        addNet(k2, w.net);
      }
      wireSegs.push({ seg, net: w.net });
    }
  }

  // 3. Union T-junctions / mid-segment taps (any pin/flag/port/endpoint lying on an orthogonal wire)
  for (const { seg } of wireSegs) {
    const anchor = ptKey(seg[0], seg[1]);
    for (const [k, [px, py]] of allPoints) {
      if (pointOnOrthoSeg(px, py, seg)) {
        union(anchor, k);
      }
    }
  }

  // 4. Union globally across identical non-empty net names (power/GND flags, net ports, named wires)
  const netFirstPt = new Map<string, string>();
  for (const [k, nets] of pointNets) {
    for (const n of nets) {
      const prev = netFirstPt.get(n);
      if (prev) {
        union(prev, k);
      } else {
        netFirstPt.set(n, k);
      }
    }
  }

  // 5. Collect canonical {netLabel -> sorted(ref.pin)} clusters
  const clusterPins = new Map<string, Set<string>>();
  const clusterNets = new Map<string, Set<string>>();

  for (const [k, nets] of pointNets) {
    const r = find(k);
    if (!clusterNets.has(r)) clusterNets.set(r, new Set());
    for (const n of nets) clusterNets.get(r)!.add(n);
  }

  for (const c of snap.components) {
    for (const p of c.pins) {
      const r = find(ptKey(p.x, p.y));
      if (!clusterPins.has(r)) clusterPins.set(r, new Set());
      clusterPins.get(r)!.add(`${c.ref}.${p.number}`);
    }
  }

  const canonicalEntries: string[] = [];
  for (const [r, pinSet] of clusterPins) {
    if (pinSet.size === 0) continue;
    const sortedPins = Array.from(pinSet).sort();
    const sortedNets = Array.from(clusterNets.get(r) ?? []).sort();
    const netLabel = sortedNets.length > 0 ? sortedNets.join('|') : '';
    canonicalEntries.push(`N:${netLabel}=${sortedPins.join(',')}`);
  }
  canonicalEntries.sort();

  return canonicalHashHex(canonicalEntries.join('\n'));
}

export function normalizePin(
  raw: unknown,
): EdaPinInfo & { rotation?: number; isNative: boolean } {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const isNative =
    typeof rec.getState_PinNumber === 'function' ||
    typeof rec.getState === 'function' ||
    (rec.state !== undefined && typeof rec.state === 'object');

  const primitiveId = extractPrimitiveId(raw) ?? '';
  const pinNumber = String(safeReadState(raw, 'PinNumber') ?? '');
  const pinName = String(safeReadState(raw, 'PinName') ?? pinNumber);
  const rawX = safeReadState(raw, 'X');
  const rawY = safeReadState(raw, 'Y');
  const rawRot = safeReadState(raw, 'Rotation');

  return {
    primitiveId,
    pinNumber,
    pinName,
    x: typeof rawX === 'number' ? rawX : 0,
    y: typeof rawY === 'number' ? rawY : 0,
    rotation: typeof rawRot === 'number' ? rawRot : undefined,
    isNative,
  };
}

export function extractStringField(
  value: unknown,
  opts: { allowUuid?: boolean } = {},
): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (typeof rec.getName === 'function') {
      try {
        const res = (rec.getName as () => unknown).call(value);
        if (typeof res === 'string' && res.trim()) return res.trim();
      } catch {
        // fall through
      }
    }
    const keys = opts.allowUuid
      ? ['name', 'title', 'footprintName', 'displayName', 'label', 'value', 'uuid']
      : ['name', 'title', 'footprintName', 'displayName', 'label', 'value'];
    for (const key of keys) {
      const candidate = safeReadState(value, key.charAt(0).toUpperCase() + key.slice(1)) ?? rec[key];
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
      if (typeof candidate === 'number' || typeof candidate === 'boolean') return String(candidate);
    }
  }
  return '';
}

function readOtherPropertyMap(raw: unknown): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const key of ['OtherProperty', 'Property', 'Properties', 'Attribute', 'Attributes']) {
    const bag = safeReadState(raw, key);
    if (!bag || typeof bag !== 'object' || Array.isArray(bag)) continue;
    for (const [k, v] of Object.entries(bag as Record<string, unknown>)) {
      if (v !== undefined && v !== null) {
        map.set(k.trim().toLowerCase(), v);
      }
    }
  }
  return map;
}

function isUnresolvedTemplate(text: string): boolean {
  return /^=\{[^{}]+\}$/.test(text.trim());
}

function resolveTemplateValue(
  rawText: string,
  rawComp: unknown,
  propMap: Map<string, unknown>,
  depth = 0,
): string {
  const trimmed = rawText.trim();
  if (!trimmed || depth > 3) return '';
  if (!trimmed.includes('={')) return trimmed;

  const replaced = trimmed.replace(/=\{([^{}]+)\}/g, (_, token: string) => {
    const key = token.trim();
    const keyLower = key.toLowerCase();
    const fromBag = propMap.get(keyLower);
    const bagStr = extractStringField(fromBag);
    if (bagStr && !isUnresolvedTemplate(bagStr) && bagStr !== trimmed) {
      return resolveTemplateValue(bagStr, rawComp, propMap, depth + 1);
    }
    const pascal = key.length > 0 ? key.charAt(0).toUpperCase() + key.slice(1) : key;
    const fromState = extractStringField(safeReadState(rawComp, pascal));
    if (fromState && !isUnresolvedTemplate(fromState) && fromState !== trimmed) {
      return resolveTemplateValue(fromState, rawComp, propMap, depth + 1);
    }
    return '';
  });

  const finalStr = replaced.trim();
  return finalStr.includes('={') ? '' : finalStr;
}

export function extractFootprintName(raw: unknown): string {
  const propMap = readOtherPropertyMap(raw);
  const candidates: unknown[] = [
    safeReadState(raw, 'FootprintName'),
    safeReadState(raw, 'Footprint'),
    safeReadState(raw, 'Package'),
    safeReadState(raw, 'PackageName'),
    propMap.get('footprint'),
    propMap.get('footprint name'),
    propMap.get('package'),
  ];
  for (const cand of candidates) {
    const extracted = extractStringField(cand, { allowUuid: false });
    if (!extracted) continue;
    const resolved = resolveTemplateValue(extracted, raw, propMap);
    if (resolved) return resolved;
  }
  // Last-resort fallback: accept uuid only if no human-readable footprint exists anywhere
  for (const cand of candidates) {
    const extracted = extractStringField(cand, { allowUuid: true });
    if (!extracted) continue;
    const resolved = resolveTemplateValue(extracted, raw, propMap);
    if (resolved) return resolved;
  }
  return '';
}

export function resolveComponentField(
  raw: unknown,
  stateKeys: readonly string[],
  propKeys: readonly string[],
): string {
  const propMap = readOtherPropertyMap(raw);
  const candidates: unknown[] = [
    ...stateKeys.map((k) => safeReadState(raw, k)),
    ...propKeys.map((k) => propMap.get(k.toLowerCase())),
  ];
  for (const cand of candidates) {
    const extracted = extractStringField(cand);
    if (!extracted) continue;
    const resolved = resolveTemplateValue(extracted, raw, propMap);
    if (resolved) return resolved;
  }
  return '';
}

export function resolveComponentValue(raw: unknown): string {
  return resolveComponentField(
    raw,
    ['Value', 'Name', 'Comment'],
    ['value', 'comment', 'resistance', 'capacitance', 'device name', 'symbol'],
  );
}

export function normalizeComponent(raw: unknown) {
  const primitiveId = extractPrimitiveId(raw) ?? '';
  const designator = safeReadState(raw, 'Designator');
  const name = safeReadState(raw, 'Name');
  const x = safeReadState(raw, 'X');
  const y = safeReadState(raw, 'Y');
  const rotation = safeReadState(raw, 'Rotation');
  const supplierId = safeReadState(raw, 'SupplierId');
  const manufacturerId = safeReadState(raw, 'ManufacturerId');
  const compType = safeReadState(raw, 'ComponentType');
  return {
    primitiveId,
    designator: typeof designator === 'string' ? designator : undefined,
    name: typeof name === 'string' ? name : undefined,
    x: typeof x === 'number' ? x : 0,
    y: typeof y === 'number' ? y : 0,
    rotation: typeof rotation === 'number' ? rotation : undefined,
    supplierId: typeof supplierId === 'string' ? supplierId : undefined,
    manufacturerId: typeof manufacturerId === 'string' ? manufacturerId : undefined,
    componentType: typeof compType === 'string' ? compType : undefined,
  };
}

export function inferPinSide(
  pin: { x: number; y: number; rotation?: number; isNative: boolean },
  center: { x: number; y: number },
  fallbackSide: PlacedPin['side'],
): PlacedPin['side'] {
  if (pin.isNative && typeof pin.rotation === 'number') {
    const norm = ((Math.round(pin.rotation / 90) * 90) % 360 + 360) % 360;
    if (norm === 0) return 'right';
    if (norm === 180) return 'left';
    if (norm === 90) return 'top';
    if (norm === 270) return 'bottom';
  }
  const dx = pin.x - center.x;
  const dy = pin.y - center.y;
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return fallbackSide;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx < 0 ? 'left' : 'right';
  }
  if (pin.isNative) {
    return dy >= 0 ? 'top' : 'bottom';
  }
  return dy <= 0 ? 'top' : 'bottom';
}

export function splitWireAtJunctions(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  junctions: Array<{ x: number; y: number }>,
): number[][] {
  if (x1 === x2) {
    const minY = Math.min(y1, y2);
    const maxY = Math.max(y1, y2);
    const splits = junctions
      .filter((j) => j.x === x1 && j.y > minY && j.y < maxY)
      .map((j) => j.y)
      .sort((a, b) => a - b);
    if (splits.length === 0) return [[x1, y1, x2, y2]];
    const pts = [minY, ...Array.from(new Set(splits)), maxY];
    const out: number[][] = [];
    for (let i = 0; i < pts.length - 1; i++) {
      out.push([x1, pts[i], x1, pts[i + 1]]);
    }
    return out;
  }
  if (y1 === y2) {
    const minX = Math.min(x1, x2);
    const maxX = Math.max(x1, x2);
    const splits = junctions
      .filter((j) => j.y === y1 && j.x > minX && j.x < maxX)
      .map((j) => j.x)
      .sort((a, b) => a - b);
    if (splits.length === 0) return [[x1, y1, x2, y2]];
    const pts = [minX, ...Array.from(new Set(splits)), maxX];
    const out: number[][] = [];
    for (let i = 0; i < pts.length - 1; i++) {
      out.push([pts[i], y1, pts[i + 1], y1]);
    }
    return out;
  }
  return [[x1, y1, x2, y2]];
}

export function summarizeCheckResult(result: unknown): {
  ok: boolean;
  violationCount: number;
} {
  if (result === false) return { ok: false, violationCount: 1 };
  if (Array.isArray(result)) {
    return { ok: result.length === 0, violationCount: result.length };
  }
  if (result && typeof result === 'object') {
    const obj = result as Record<string, unknown>;
    if (obj.passed === false) {
      const count = typeof obj.errorCount === 'number' ? obj.errorCount : 1;
      return { ok: false, violationCount: count };
    }
    if (typeof obj.errorCount === 'number' && obj.errorCount > 0) {
      return { ok: false, violationCount: obj.errorCount };
    }
    if (Array.isArray(obj.errors) && obj.errors.length > 0) {
      return { ok: false, violationCount: obj.errors.length };
    }
  }
  return { ok: true, violationCount: 0 };
}

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Pure-JS RFC 4648 base64 encoder (zero Node Buffer / browser btoa dependency).
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let out = '';
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < len ? bytes[i + 1] : 0;
    const b2 = i + 2 < len ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += B64_CHARS[(triple >> 18) & 0x3f];
    out += B64_CHARS[(triple >> 12) & 0x3f];
    out += i + 1 < len ? B64_CHARS[(triple >> 6) & 0x3f] : '=';
    out += i + 2 < len ? B64_CHARS[triple & 0x3f] : '=';
  }
  return out;
}

export async function serializeExportFile(
  raw: unknown,
  format: string,
): Promise<Record<string, unknown>> {
  if (raw && typeof raw === 'object') {
    const blobLike = raw as {
      name?: string;
      size?: number;
      type?: string;
      text?: () => Promise<string>;
      arrayBuffer?: () => Promise<ArrayBuffer>;
    };
    if (typeof blobLike.arrayBuffer === 'function' || typeof blobLike.text === 'function') {
      let fileName = blobLike.name ?? `export.${format}`;
      const sizeBytes = typeof blobLike.size === 'number' ? blobLike.size : 0;

      if (typeof blobLike.arrayBuffer === 'function') {
        const bytes = new Uint8Array(await blobLike.arrayBuffer());
        const isZip =
          bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
        const isPdf =
          bytes.length >= 4 &&
          bytes[0] === 0x25 &&
          bytes[1] === 0x50 &&
          bytes[2] === 0x44 &&
          bytes[3] === 0x46;

        if (isZip || isPdf || format === 'gerber' || format === 'pdf') {
          if (isZip && (format === 'pnp' || format === 'bom') && !/\.(xlsx|zip)$/i.test(fileName)) {
            fileName = `${fileName}.xlsx`;
          }
          if (format === 'gerber' && !/\.zip$/i.test(fileName)) {
            fileName = `${fileName}.zip`;
          }
          return {
            fileName,
            sizeBytes: bytes.length || sizeBytes,
            mimeType: blobLike.type,
            isBinaryZip: isZip,
            base64: uint8ArrayToBase64(bytes),
          };
        }

        let text = '';
        if (typeof TextDecoder === 'function') {
          text = new TextDecoder('utf-8').decode(bytes);
        } else if (typeof blobLike.text === 'function') {
          text = await blobLike.text();
        }
        return {
          fileName,
          sizeBytes: bytes.length || sizeBytes,
          mimeType: blobLike.type,
          text,
        };
      }

      if (typeof blobLike.text === 'function') {
        const text = await blobLike.text();
        return { fileName, sizeBytes: sizeBytes || text.length, mimeType: blobLike.type, text };
      }
    }
  }
  return { raw };
}

function extractPageUuid(raw: unknown): string | undefined {
  if (!raw) return undefined;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const id = extractPageUuid(item);
      if (id) return id;
    }
    return undefined;
  }
  const direct =
    safeReadState(raw, 'Uuid') ??
    safeReadState(raw, 'DocumentUuid') ??
    safeReadState(raw, 'PageUuid');
  return typeof direct === 'string' && direct.length > 0 ? direct : undefined;
}

export async function readCurrentDocInfo(eda: EdaRuntime) {
  const fromSelect = eda.dmt_SelectControl?.getCurrentDocumentInfo
    ? await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => null)
    : null;
  if (fromSelect && (fromSelect.uuid || fromSelect.documentType)) return fromSelect;
  const fromEditor = eda.dmt_EditorControl?.getCurrentDocumentInfo
    ? await eda.dmt_EditorControl.getCurrentDocumentInfo().catch(() => null)
    : null;
  return fromEditor ?? fromSelect;
}

export async function ensureActiveSchematicPage(
  eda: EdaRuntime,
): Promise<{ activated: boolean; pageUuid?: string }> {
  const docInfo = await readCurrentDocInfo(eda);
  if (docInfo?.documentType === 1 && docInfo.uuid) {
    return { activated: false, pageUuid: docInfo.uuid };
  }

  let pageUuid: string | undefined;
  if (eda.dmt_Schematic?.getCurrentSchematicPageInfo) {
    const cur = await eda.dmt_Schematic.getCurrentSchematicPageInfo().catch(() => null);
    pageUuid = extractPageUuid(cur);
  }
  if (!pageUuid && eda.dmt_Schematic?.getAllSchematicPagesInfo) {
    const all = await eda.dmt_Schematic.getAllSchematicPagesInfo().catch(() => null);
    pageUuid = extractPageUuid(all);
  }

  if (pageUuid && eda.dmt_EditorControl?.openDocument) {
    await eda.dmt_EditorControl.openDocument(pageUuid);
    return { activated: true, pageUuid };
  }
  return { activated: false, pageUuid };
}

export async function ensureActivePcbDocument(
  eda: EdaRuntime,
): Promise<{ activated: boolean; pcbUuid?: string }> {
  const docInfo = await readCurrentDocInfo(eda);
  if (docInfo?.documentType === 3 && docInfo.uuid) {
    return { activated: false, pcbUuid: docInfo.uuid };
  }

  let pcbUuid: string | undefined;
  if (eda.dmt_Pcb?.getCurrentPcbInfo) {
    const cur = await eda.dmt_Pcb.getCurrentPcbInfo().catch(() => null);
    pcbUuid = extractPageUuid(cur);
  }
  if (!pcbUuid && eda.dmt_Pcb?.getAllPcbsInfo) {
    const all = await eda.dmt_Pcb.getAllPcbsInfo().catch(() => null);
    pcbUuid = extractPageUuid(all);
  }

  if (pcbUuid && eda.dmt_EditorControl?.openDocument) {
    await eda.dmt_EditorControl.openDocument(pcbUuid);
    return { activated: true, pcbUuid };
  }
  return { activated: false, pcbUuid };
}

export interface SaveCapabilitiesReport {
  schDocumentSave?: boolean;
  pcbDocumentSave?: boolean;
  dmtPcbSave: boolean;
  dmtSchematicSave: boolean;
  dmtEditorControlSaveDocument: boolean;
  dmtProjectSave: boolean;
  pcbRebuildPours: boolean;
  pcbRebuildAllCopperRegions?: boolean;
  dirtyStateApiAvailable: boolean;
  dirty: boolean | null;
}

export async function probeSaveCapabilities(eda: EdaRuntime): Promise<SaveCapabilitiesReport> {
  const dirtyCandidates: Array<(() => boolean | Promise<boolean>) | undefined> = [
    eda.pcb_Document?.isModified?.bind(eda.pcb_Document),
    eda.pcb_Document?.hasUnsavedChanges?.bind(eda.pcb_Document),
    eda.sch_Document?.isModified?.bind(eda.sch_Document),
    eda.sch_Document?.hasUnsavedChanges?.bind(eda.sch_Document),
    eda.dmt_Pcb?.isModified?.bind(eda.dmt_Pcb),
    eda.dmt_Pcb?.hasUnsavedChanges?.bind(eda.dmt_Pcb),
    eda.dmt_Schematic?.isModified?.bind(eda.dmt_Schematic),
    eda.dmt_Schematic?.hasUnsavedChanges?.bind(eda.dmt_Schematic),
    eda.dmt_EditorControl?.isModified?.bind(eda.dmt_EditorControl),
    eda.dmt_EditorControl?.hasUnsavedChanges?.bind(eda.dmt_EditorControl),
    eda.dmt_Project?.isModified?.bind(eda.dmt_Project),
    eda.dmt_Project?.hasUnsavedChanges?.bind(eda.dmt_Project),
  ];

  let dirtyStateApiAvailable = false;
  let dirty: boolean | null = null;
  for (const fn of dirtyCandidates) {
    if (typeof fn !== 'function') continue;
    dirtyStateApiAvailable = true;
    try {
      const val = await fn();
      if (typeof val === 'boolean') {
        dirty = val;
        break;
      }
    } catch {
      // Ignore failing getter; continue probing other candidates
    }
  }

  const schDocumentSave = typeof eda.sch_Document?.save === 'function';
  const pcbDocumentSave = typeof eda.pcb_Document?.save === 'function';
  const pcbRebuildAllCopperRegions =
    typeof eda.pcb_PrimitivePour?.rebuildAllCopperRegions === 'function';

  return {
    schDocumentSave,
    pcbDocumentSave,
    dmtPcbSave: typeof eda.dmt_Pcb?.save === 'function',
    dmtSchematicSave: typeof eda.dmt_Schematic?.save === 'function',
    dmtEditorControlSaveDocument: typeof eda.dmt_EditorControl?.saveDocument === 'function',
    dmtProjectSave: typeof eda.dmt_Project?.save === 'function',
    pcbRebuildPours:
      pcbRebuildAllCopperRegions || typeof eda.pcb_PrimitivePour?.rebuildAll === 'function',
    pcbRebuildAllCopperRegions,
    dirtyStateApiAvailable,
    dirty,
  };
}

export interface TrySaveDocumentResult {
  saved: boolean;
  status: 'ok' | 'gui-required';
  documentType: 'schematic' | 'pcb' | 'none';
  attemptedCandidates: string[];
  succeededCandidate?: string;
  detail: string;
}

export async function trySaveDocument(eda: EdaRuntime): Promise<TrySaveDocumentResult> {
  const docInfo = await readCurrentDocInfo(eda);
  const documentType = mapDocumentType(docInfo?.documentType);

  const ordered: Array<{ name: string; fn?: () => Promise<boolean> }> = [];
  if (documentType === 'pcb') {
    ordered.push({ name: 'pcb_Document.save', fn: eda.pcb_Document?.save?.bind(eda.pcb_Document) });
    ordered.push({ name: 'dmt_Pcb.save', fn: eda.dmt_Pcb?.save?.bind(eda.dmt_Pcb) });
  } else if (documentType === 'schematic') {
    ordered.push({ name: 'sch_Document.save', fn: eda.sch_Document?.save?.bind(eda.sch_Document) });
    ordered.push({
      name: 'dmt_Schematic.save',
      fn: eda.dmt_Schematic?.save?.bind(eda.dmt_Schematic),
    });
  } else {
    ordered.push({ name: 'sch_Document.save', fn: eda.sch_Document?.save?.bind(eda.sch_Document) });
    ordered.push({ name: 'pcb_Document.save', fn: eda.pcb_Document?.save?.bind(eda.pcb_Document) });
    ordered.push({
      name: 'dmt_Schematic.save',
      fn: eda.dmt_Schematic?.save?.bind(eda.dmt_Schematic),
    });
    ordered.push({ name: 'dmt_Pcb.save', fn: eda.dmt_Pcb?.save?.bind(eda.dmt_Pcb) });
  }

  ordered.push({
    name: 'dmt_EditorControl.saveDocument',
    fn: eda.dmt_EditorControl?.saveDocument
      ? () => eda.dmt_EditorControl!.saveDocument!(docInfo?.uuid)
      : undefined,
  });
  ordered.push({ name: 'dmt_Project.save', fn: eda.dmt_Project?.save?.bind(eda.dmt_Project) });

  const attemptedCandidates: string[] = [];
  for (const cand of ordered) {
    if (typeof cand.fn !== 'function') continue;
    attemptedCandidates.push(cand.name);
    try {
      const res = await cand.fn();
      if (res) {
        return {
          saved: true,
          status: 'ok',
          documentType,
          attemptedCandidates,
          succeededCandidate: cand.name,
          detail: `saved via ${cand.name}`,
        };
      }
    } catch {
      // Try next candidate
    }
  }

  return {
    saved: false,
    status: 'gui-required',
    documentType,
    attemptedCandidates,
    detail:
      attemptedCandidates.length === 0
        ? 'No native save API available on this EasyEDA runtime; press Ctrl+S in EasyEDA Pro GUI'
        : `No native save API succeeded (tried: ${attemptedCandidates.join(', ')}); press Ctrl+S in EasyEDA Pro GUI`,
  };
}

export async function getEditorStatus(eda: EdaRuntime) {
  const version = eda.sys_Environment?.getEditorCurrentVersion
    ? await eda.sys_Environment.getEditorCurrentVersion()
    : undefined;
  const docInfo = await readCurrentDocInfo(eda);
  let projectName = docInfo?.projectName;
  if (!projectName && eda.dmt_Project?.getCurrentProjectInfo) {
    const proj = await eda.dmt_Project.getCurrentProjectInfo().catch(() => null);
    projectName = proj?.name;
  }

  const documentType = mapDocumentType(docInfo?.documentType);
  let availableSchematicPages: number | undefined;
  if (documentType === 'none' && eda.dmt_Schematic?.getAllSchematicPagesInfo) {
    const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo().catch(() => null);
    if (Array.isArray(pages)) availableSchematicPages = pages.length;
  }

  const saveCapabilities = await probeSaveCapabilities(eda);

  return {
    easyedaVersion: version,
    projectName,
    documentType,
    documentUuid: docInfo?.uuid,
    saveCapabilities,
    ...(availableSchematicPages !== undefined ? { availableSchematicPages } : {}),
  };
}
