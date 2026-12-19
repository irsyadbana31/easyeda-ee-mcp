import type { VerificationDiagnostic } from '@easyeda-ee-mcp/shared';
import { parseFarads, parseOhms } from '@easyeda-ee-mcp/ee-verifier';
import type {
  BoardSnapshot,
  BomParseMeta,
  ComponentRole,
  PcbComponentSnapshot,
} from './snapshotTypes.js';

export interface LcscPartMetadata {
  lcsc: string;
  mpn?: string;
  description?: string;
  stock: number;
  libraryType?: 'Basic' | 'Extended';
}

export type LcscFetcher = (lcsc: string) => Promise<LcscPartMetadata | null>;

/**
 * Decode resistance in Ohms from common industrial MPNs or part descriptions.
 * Examples:
 *  - "SQM10WS5RJB2" -> 5.0
 *  - "SQM10WS3R3JB2" -> 3.3
 *  - "RC0603FR-074K7L" -> 4700
 *  - "0603WAF3301T5E" -> 3300
 *  - "5Ω 10W" -> 5
 */
export function decodePartOhmsFromMpn(mpnOrDesc: string): number | null {
  const s = mpnOrDesc.trim();
  if (!s) return null;

  // 1. Explicit ohm token in description (e.g. "5Ω", "3.3 ohm", "4.7kΩ")
  const explicitMatch = /(\d+(?:\.\d+)?)\s*([kKmM]?)\s*(?:Ω|ohm|ohms)\b/i.exec(s);
  if (explicitMatch) {
    const val = Number.parseFloat(explicitMatch[1]);
    const unit = explicitMatch[2];
    if (unit === 'k' || unit === 'K') return val * 1e3;
    if (unit === 'M') return val * 1e6;
    return val;
  }

  // 2. Cement/power resistor R-decimal + tolerance suffix (e.g. SQM10WS5RJB2 -> 5R + J, 3R3J, R10J, 10R0F)
  const rTolMatch = /(?:^|[^0-9])(\d*)R(\d*)[JFKGDB](?:[A-Z0-9-]*)$/i.exec(s);
  if (rTolMatch && (rTolMatch[1] || rTolMatch[2])) {
    const whole = rTolMatch[1] || '0';
    const frac = rTolMatch[2] || '0';
    return Number.parseFloat(`${whole}.${frac}`);
  }

  // Strip Yageo reel/packing prefix (e.g. RC0603FR-074K7L -> 4K7L) before K/M value match
  const strippedYageo = s.replace(/^RC\d{4}[A-Z]{1,2}-(?:07|10|13|7W)/i, '');

  // 3. Embedded K/M code (e.g. 4K7, 10K, 1M5) followed by tolerance/packaging letter
  const kmMatch = /(?:^|[^0-9])(\d+)([KM])(\d*)[JFKGDTL]/i.exec(strippedYageo);
  if (kmMatch) {
    const num = Number.parseFloat(`${kmMatch[1]}.${kmMatch[3] || '0'}`);
    return kmMatch[2].toUpperCase() === 'K' ? num * 1e3 : num * 1e6;
  }

  // 4. 4-digit EIA SMD code in Yageo/UniOhm MPNs (e.g. 0603WAF3301T5E -> 330 * 10^1 = 3300)
  const eia4Match = /(?:WAF|FR-\d{2}|RC\d{4}[A-Z]*)(\d{3})(\d)[A-Z]/i.exec(s);
  if (eia4Match) {
    const sig = Number.parseInt(eia4Match[1], 10);
    const exp = Number.parseInt(eia4Match[2], 10);
    if (exp <= 6) return sig * Math.pow(10, exp);
  }

  return null;
}

/**
 * Decode capacitance in Farads from common MLCC MPNs or part descriptions.
 * Examples:
 *  - "0603N332J500CT" -> 3.3e-9 (3.3nF)
 *  - "C1206N473J101T" -> 47e-9 (47nF)
 *  - "CC0603KRX7R9BB104" -> 100e-9 (100nF)
 *  - "CL31B475KBHNNNE" -> 4.7e-6 (4.7uF)
 *  - "47nF ±5% 100V NP0" -> 47e-9
 */
export function decodePartFaradsFromMpn(mpnOrDesc: string): number | null {
  const s = mpnOrDesc.trim();
  if (!s) return null;

  // 1. Explicit capacitance token in description
  const explicitMatch = /(\d+(?:\.\d+)?)\s*([pnuμµ])[fF]\b/i.exec(s);
  if (explicitMatch) {
    const val = Number.parseFloat(explicitMatch[1]);
    const unit = explicitMatch[2].toLowerCase();
    if (unit === 'p') return val * 1e-12;
    if (unit === 'n') return val * 1e-9;
    if (unit === 'u' || unit === 'μ' || unit === 'µ') return val * 1e-6;
  }

  // 2. Standard 3-digit EIA pF code in MLCC MPNs
  const eiaCapMatch = /(?:N|X7R\d*[A-Z]*|X5R\d*[A-Z]*|C0G\d*[A-Z]*|NP0\d*[A-Z]*|CL\d{2}[A-Z])(\d{2})(\d)[JFKMGZ]/i.exec(s);
  if (eiaCapMatch) {
    const sig = Number.parseInt(eiaCapMatch[1], 10);
    const exp = Number.parseInt(eiaCapMatch[2], 10);
    if (sig >= 10 && exp <= 7) {
      return sig * Math.pow(10, exp) * 1e-12;
    }
  }

  return null;
}

export async function defaultLcscFetcher(lcsc: string): Promise<LcscPartMetadata | null> {
  try {
    const url = `https://cart.jlcpcb.com/shoppingCart/smtGood/getComponentDetail?componentCode=${encodeURIComponent(lcsc)}`;
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'easyeda-ee-mcp-sidecar/0.1.0' },
      signal: AbortSignal.timeout(6000),
    });
    if (resp.ok) {
      const json = (await resp.json()) as {
        data?: {
          componentCode?: string;
          componentModelEn?: string;
          describe?: string;
          stockCount?: number;
          componentLibraryType?: string;
        };
      };
      const data = json?.data;
      if (data) {
        const libType =
          data.componentLibraryType === 'base'
            ? 'Basic'
            : data.componentLibraryType
              ? 'Extended'
              : undefined;

        return {
          lcsc,
          mpn: data.componentModelEn,
          description: data.describe,
          stock: typeof data.stockCount === 'number' ? data.stockCount : 0,
          libraryType: libType,
        };
      }
    }
  } catch {
    // Fall through to wmsc.lcsc.com fallback
  }

  try {
    const fallbackUrl = `https://wmsc.lcsc.com/ftps/wm/product/detail?productCode=${encodeURIComponent(lcsc)}`;
    const resp = await fetch(fallbackUrl, {
      headers: { 'User-Agent': 'easyeda-ee-mcp-sidecar/0.1.0' },
      signal: AbortSignal.timeout(6000),
    });
    if (!resp.ok) return null;
    const json = (await resp.json()) as {
      result?: {
        productCode?: string;
        productModel?: string;
        productIntroEn?: string;
        stockNumber?: number;
      };
    };
    const res = json?.result;
    if (!res) return null;
    return {
      lcsc,
      mpn: res.productModel,
      description: res.productIntroEn,
      stock: typeof res.stockNumber === 'number' ? res.stockNumber : 0,
    };
  } catch {
    return null;
  }
}

export interface BomAuditOptions {
  checkLiveStock?: boolean;
  strictLiveStock?: boolean;
  minStock?: number;
  fetcher?: LcscFetcher;
  concurrency?: number;
}

export interface BomAuditResult {
  diagnostics: VerificationDiagnostic[];
  basicCount: number;
  extendedCount: number;
}

function isNonBomRole(comp: PcbComponentSnapshot): boolean {
  return (
    comp.dnp === true ||
    comp.role === 'test_point' ||
    comp.role === 'fiducial' ||
    comp.role === 'mounting_hole'
  );
}

export async function auditBomAndStock(
  snapshot: BoardSnapshot,
  options: BomAuditOptions = {},
): Promise<BomAuditResult> {
  const diagnostics: VerificationDiagnostic[] = [];
  const checkLive = options.checkLiveStock ?? false;
  const strictLiveStock = options.strictLiveStock ?? true;
  const minStock = options.minStock ?? 20;
  const fetcher = options.fetcher ?? defaultLcscFetcher;
  const concurrency = options.concurrency ?? 3;

  if (
    snapshot.bomParseMeta &&
    ((snapshot.bomParseMeta.missingRequired &&
      snapshot.bomParseMeta.missingRequired.length > 0) ||
      snapshot.bomParseMeta.parsedRows === 0)
  ) {
    const foundHeaders = (snapshot.bomParseMeta.headers ?? []).join(', ') || '(none)';
    const missing = (snapshot.bomParseMeta.missingRequired ?? []).join(', ') || 'rows';
    diagnostics.push({
      code: 'BOM_HEADER_UNMAPPED',
      severity: 'error',
      category: 'erc',
      message: `BOM CSV failed column mapping (missing: ${missing}; parsedRows=${snapshot.bomParseMeta.parsedRows}). Headers found: [${foundHeaders}].`,
      suggestion:
        'Ensure BOM CSV contains recognizable designator (reference/designator/refdes/ref) and LCSC (lcsc/lcsc part/supplier part) columns.',
    });
    return { diagnostics, basicCount: 0, extendedCount: 0 };
  }

  if (snapshot.components.length === 0) {
    diagnostics.push({
      code: 'BOM_EMPTY_SNAPSHOT',
      severity: 'error',
      category: 'erc',
      message: 'Board snapshot contains 0 components; refusing silent pass.',
      suggestion: 'Check BOM/PnP CSV headers or placement_context payload before auditing.',
    });
    return { diagnostics, basicCount: 0, extendedCount: 0 };
  }

  const bomComps = snapshot.components.filter((c) => !isNonBomRole(c));
  const uniqueLcsc = new Set<string>();

  for (const comp of bomComps) {
    if (!comp.lcsc || !/^C\d+$/i.test(comp.lcsc.trim())) {
      diagnostics.push({
        code: 'BOM_MISSING_LCSC',
        severity: 'error',
        category: 'erc',
        message: `Component ${comp.ref} (${comp.value}) is missing a valid LCSC part number (Cxxxx).`,
        refs: [comp.ref],
        suggestion: `Assign a valid in-stock LCSC part code to ${comp.ref}.`,
      });
    } else {
      uniqueLcsc.add(comp.lcsc.trim().toUpperCase());
    }
  }

  const metaMap = new Map<string, LcscPartMetadata | null>();
  let basicCount = 0;
  let extendedCount = 0;

  if (checkLive && uniqueLcsc.size > 0) {
    const codes = [...uniqueLcsc];
    for (let i = 0; i < codes.length; i += concurrency) {
      const batch = codes.slice(i, i + concurrency);
      const results = await Promise.all(
        batch.map(async (code) => [code, await fetcher(code)] as const),
      );
      for (const [code, meta] of results) {
        metaMap.set(code, meta);
        if (meta?.libraryType === 'Basic') basicCount++;
        else if (meta?.libraryType === 'Extended') extendedCount++;
      }
      if (i + concurrency < codes.length) {
        await new Promise((r) => setTimeout(r, 120));
      }
    }
  }

  // Check stock & MPN-vs-value consistency per component
  const reportedStockIssues = new Set<string>();
  for (const comp of bomComps) {
    const lcsc = comp.lcsc?.trim().toUpperCase();
    const meta = lcsc ? metaMap.get(lcsc) : undefined;

    if (checkLive && lcsc) {
      if (meta === null || meta === undefined) {
        if (!reportedStockIssues.has(`unverified:${lcsc}`)) {
          reportedStockIssues.add(`unverified:${lcsc}`);
          diagnostics.push({
            code: 'BOM_LIVE_STOCK_UNVERIFIED',
            severity: strictLiveStock ? 'error' : 'warning',
            category: 'erc',
            message: `Could not verify live LCSC stock for ${lcsc} (${comp.ref}).`,
            refs: [comp.ref],
            suggestion: `Check ${lcsc} stock manually on JLCPCB/LCSC before ordering.`,
          });
        }
      } else if (meta.stock <= 0) {
        if (!reportedStockIssues.has(`oos:${lcsc}`)) {
          reportedStockIssues.add(`oos:${lcsc}`);
          diagnostics.push({
            code: 'BOM_OUT_OF_STOCK',
            severity: 'error',
            category: 'erc',
            message: `LCSC part ${lcsc} (${comp.ref}, ${meta.mpn ?? comp.value}) has 0 stock.`,
            refs: [comp.ref],
            suggestion: `Swap ${comp.ref} to an in-stock LCSC alternative using swap_bom_part.`,
          });
        }
      } else if (meta.stock < minStock) {
        if (!reportedStockIssues.has(`low:${lcsc}`)) {
          reportedStockIssues.add(`low:${lcsc}`);
          diagnostics.push({
            code: 'BOM_LOW_STOCK',
            severity: 'warning',
            category: 'erc',
            message: `LCSC part ${lcsc} (${comp.ref}) has low stock (${meta.stock} < ${minStock}).`,
            refs: [comp.ref],
          });
        }
      }
    }

    // MPN / description resistance & capacitance cross-check against schematic value
    const candidates = [comp.mpn, meta?.mpn, meta?.description].filter(
      (v): v is string => Boolean(v && v.trim()),
    );
    const expectedOhms = parseOhms(comp.value);
    if (expectedOhms !== null && expectedOhms > 0) {
      for (const candidate of candidates) {
        const decoded = decodePartOhmsFromMpn(candidate);
        if (decoded !== null && decoded > 0) {
          const relDiff = Math.abs(decoded - expectedOhms) / expectedOhms;
          if (relDiff > 0.05) {
            diagnostics.push({
              code: 'BOM_VALUE_MPN_MISMATCH',
              severity: 'error',
              category: 'erc',
              message: `Component ${comp.ref} schematic value is ${comp.value} (${expectedOhms}Ω) but MPN/spec "${candidate}" decodes to ${decoded}Ω.`,
              refs: [comp.ref],
              suggestion: `Replace ${comp.ref} (${lcsc ?? 'no LCSC'}) with a part matching ${comp.value} or mark DNP.`,
            });
            break;
          }
        }
      }
    }

    const expectedFarads = parseFarads(comp.value);
    if (expectedFarads !== null && expectedFarads > 0) {
      for (const candidate of candidates) {
        const decoded = decodePartFaradsFromMpn(candidate);
        if (decoded !== null && decoded > 0) {
          const relDiff = Math.abs(decoded - expectedFarads) / expectedFarads;
          if (relDiff > 0.1) {
            diagnostics.push({
              code: 'BOM_VALUE_MPN_MISMATCH',
              severity: 'error',
              category: 'erc',
              message: `Component ${comp.ref} schematic value is ${comp.value} (${expectedFarads}F) but MPN/spec "${candidate}" decodes to ${decoded}F.`,
              refs: [comp.ref],
              suggestion: `Replace ${comp.ref} (${lcsc ?? 'no LCSC'}) with a capacitor matching ${comp.value} or mark DNP.`,
            });
            break;
          }
        }
      }
    }
  }

  return { diagnostics, basicCount, extendedCount };
}

function normalizeHeaderKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_#-]+/g, '');
}

function sniffDelimiter(headerLine: string): ',' | ';' | '\t' {
  const counts: Record<',' | ';' | '\t', number> = { ',': 0, ';': 0, '\t': 0 };
  let inQuotes = false;
  for (let i = 0; i < headerLine.length; i++) {
    const ch = headerLine[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && (ch === ',' || ch === ';' || ch === '\t')) {
      counts[ch]++;
    }
  }
  if (counts['\t'] >= counts[';'] && counts['\t'] >= counts[','] && counts['\t'] > 0) {
    return '\t';
  }
  if (counts[';'] > counts[',']) {
    return ';';
  }
  return ',';
}

interface ParsedDelimitedTable {
  delimiter: ',' | ';' | '\t';
  rawHeaders: string[];
  normalizedHeaders: string[];
  rows: Array<{ raw: Record<string, string>; norm: Record<string, string> }>;
}

function parseDelimitedTable(text: string): ParsedDelimitedTable {
  const cleaned = text.replace(/^\uFEFF/, '');
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) {
    return { delimiter: ',', rawHeaders: [], normalizedHeaders: [], rows: [] };
  }

  const delimiter = sniffDelimiter(lines[0]);
  const splitLine = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === delimiter && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };

  const rawHeaders = splitLine(lines[0]);
  const normalizedHeaders = rawHeaders.map(normalizeHeaderKey);
  const rows: Array<{ raw: Record<string, string>; norm: Record<string, string> }> = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = splitLine(lines[i]);
    if (cols.every((c) => c === '')) continue;
    const raw: Record<string, string> = {};
    const norm: Record<string, string> = {};
    rawHeaders.forEach((h, idx) => {
      const val = cols[idx] ?? '';
      raw[h.toLowerCase()] = val;
      norm[normalizedHeaders[idx]] = val;
    });
    rows.push({ raw, norm });
  }
  return { delimiter, rawHeaders, normalizedHeaders, rows };
}

const BOM_COLUMN_ALIASES: Record<
  'designator' | 'lcsc' | 'qty' | 'value' | 'footprint' | 'mpn' | 'dnp',
  string[]
> = {
  designator: ['reference', 'designator', 'designators', 'refdes', 'ref'],
  lcsc: [
    'lcsc',
    'lcscpart',
    'lcscpartnumber',
    'lcscpartname',
    'supplierpart',
    'jlcpcbpart',
  ],
  qty: ['quantity', 'qty', 'count'],
  value: ['value', 'comment', 'device'],
  footprint: ['footprint', 'package'],
  mpn: ['mpn', 'manufacturerpart', 'manufacturerpartnumber', 'partnumber'],
  dnp: ['dnp', 'bom', 'mounted'],
};

function mapBomColumns(rawHeaders: string[]): {
  mappedColumns: Record<string, string>;
  mappedNormKeys: Record<string, string>;
  unmappedColumns: string[];
  missingRequired: string[];
} {
  const normToRaw = new Map<string, string>();
  for (const raw of rawHeaders) {
    const nk = normalizeHeaderKey(raw);
    if (nk && !normToRaw.has(nk)) {
      normToRaw.set(nk, raw);
    }
  }

  const mappedColumns: Record<string, string> = {};
  const mappedNormKeys: Record<string, string> = {};
  const usedRaw = new Set<string>();

  for (const [canonical, aliases] of Object.entries(BOM_COLUMN_ALIASES)) {
    for (const alias of aliases) {
      const raw = normToRaw.get(alias);
      if (raw && !usedRaw.has(raw)) {
        mappedColumns[canonical] = raw;
        mappedNormKeys[canonical] = alias;
        usedRaw.add(raw);
        break;
      }
    }
  }

  const unmappedColumns = rawHeaders.filter((h) => h.trim() !== '' && !usedRaw.has(h));
  const missingRequired: string[] = [];
  if (!mappedColumns.designator) missingRequired.push('designator');
  if (!mappedColumns.lcsc) missingRequired.push('lcsc');

  return { mappedColumns, mappedNormKeys, unmappedColumns, missingRequired };
}

function parseCoordToMil(raw: string, assumeMm = false): number {
  const cleaned = raw.trim().toLowerCase();
  const num = Number.parseFloat(cleaned.replace(/[^0-9.-]/g, ''));
  if (!Number.isFinite(num)) return 0;
  if (assumeMm || cleaned.endsWith('mm')) return Math.round(num * 39.37007874 * 100) / 100;
  return num;
}

export function inferComponentRole(
  ref: string,
  value: string,
  footprint?: string,
): ComponentRole {
  const r = ref.trim().toUpperCase();
  const v = value.trim().toUpperCase();
  const fp = (footprint ?? '').trim().toUpperCase();

  if (/^FID/.test(r) || fp.includes('FIDUCIAL')) return 'fiducial';
  if (/^MH/.test(r) || fp.includes('MOUNT') || fp.includes('NPTH')) return 'mounting_hole';
  if (/^TP/.test(r) || fp.includes('TESTPOINT') || fp.includes('TP_')) return 'test_point';
  if (v.includes('ESP32') && (v.includes('MINI') || v.includes('WROOM') || fp.includes('MINI'))) {
    return 'antenna_module';
  }
  if (/^L\d/.test(r)) return 'inductor';
  if (/^(J|P|CN|USB|RF)\d*/.test(r) || fp.includes('USB') || fp.includes('BNC') || fp.includes('HDR')) {
    return 'connector';
  }
  if (/^U\d/.test(r)) return 'ic';
  if (/^C\d/.test(r)) {
    const f = parseFarads(value);
    if (f !== null && f >= 1e-8 && f <= 1e-5) return 'decoupling';
  }
  return 'passive';
}

export function estimateFootprintSizeMil(
  footprint?: string,
  ref?: string,
  value?: string,
): { widthMil: number; heightMil: number; isThroughHole: boolean } {
  const fp = (footprint ?? '').trim().toUpperCase();
  const val = (value ?? '').trim().toUpperCase();
  const isThroughHole =
    /\b(TH|THT|DIP|HDR|BNC|AXIAL|RADIAL|NPTH)\b/.test(fp) ||
    fp.includes('CONN-TH');

  if ((fp.includes('ESP32') || val.includes('ESP32')) && (fp.includes('MINI') || val.includes('MINI'))) {
    return { widthMil: 520, heightMil: 654, isThroughHole: false };
  }

  // Parse metric Lx.y-Wx.y or LxW mm embedded in EasyEDA Pro footprint names
  const lwMatch = /L(\d+(?:\.\d+)?)[_-]W(\d+(?:\.\d+)?)/.exec(fp);
  if (lwMatch) {
    const w = Math.max(20, Math.round(Number.parseFloat(lwMatch[1]) * 39.37007874));
    const h = Math.max(20, Math.round(Number.parseFloat(lwMatch[2]) * 39.37007874));
    return { widthMil: w, heightMil: h, isThroughHole };
  }

  const mmPairMatch = /(\d+(?:\.\d+)?)[xX×](\d+(?:\.\d+)?)\s*MM/.exec(fp);
  if (mmPairMatch) {
    const w = Math.max(20, Math.round(Number.parseFloat(mmPairMatch[1]) * 39.37007874));
    const h = Math.max(20, Math.round(Number.parseFloat(mmPairMatch[2]) * 39.37007874));
    return { widthMil: w, heightMil: h, isThroughHole };
  }

  const table: Array<[RegExp, number, number]> = [
    [/0201/, 30, 20],
    [/0402/, 45, 25],
    [/0603/, 70, 40],
    [/0805/, 90, 55],
    [/1206/, 135, 70],
    [/1210/, 135, 105],
    [/2512/, 260, 130],
    [/SOT-?23-?6/, 120, 115],
    [/SOT-?23/, 120, 100],
    [/SOT-?223/, 270, 260],
    [/SOD-?123/, 150, 75],
    [/SOD-?323/, 105, 55],
    [/SMA\b/, 210, 115],
    [/SMB\b/, 220, 150],
    [/SMC\b/, 320, 240],
    [/TSSOP-?8/, 200, 260],
    [/MSOP-?8/, 195, 195],
    [/E?SOP-?8|SOIC-?8/, 240, 200],
    [/SOIC-?16/, 400, 240],
    [/TO-?252|DPAK/, 270, 390],
    [/ESP32/, 650, 520],
  ];
  for (const [re, widthMil, heightMil] of table) {
    if (re.test(fp)) return { widthMil, heightMil, isThroughHole };
  }

  if (ref && /^(FID|TP)/i.test(ref)) return { widthMil: 45, heightMil: 45, isThroughHole: false };
  if (ref && /^SW\d/i.test(ref)) return { widthMil: 200, heightMil: 200, isThroughHole };
  if (ref && /^RV\d/i.test(ref)) return { widthMil: 190, heightMil: 190, isThroughHole };
  return { widthMil: 80, heightMil: 50, isThroughHole };
}

export interface ParsedBomRow {
  ref: string;
  value: string;
  lcsc?: string;
  mpn?: string;
  footprint?: string;
  dnp: boolean;
}

export interface ParsedPnpRow {
  ref: string;
  xMil: number;
  yMil: number;
  rotationDeg: number;
  layer: 'top' | 'bottom';
  footprint?: string;
  device?: string;
  dnp: boolean;
}

export function parseEasyEdaCsvMaps(params: {
  bomCsv?: string;
  pickPlaceCsv?: string;
}): {
  bomByRef: Map<string, ParsedBomRow>;
  pnpByRef: Map<string, ParsedPnpRow>;
  bomMeta?: BomParseMeta;
} {
  const bomByRef = new Map<string, ParsedBomRow>();
  const pnpByRef = new Map<string, ParsedPnpRow>();
  let bomMeta: BomParseMeta | undefined;

  if (params.pickPlaceCsv) {
    const pnpTable = parseDelimitedTable(params.pickPlaceCsv);
    for (const { raw: row, norm } of pnpTable.rows) {
      const ref = (
        norm['designator'] ||
        norm['reference'] ||
        norm['refdes'] ||
        norm['ref'] ||
        ''
      ).trim();
      if (!ref) continue;
      const xKey = ['mid x', 'center-x(mm)', 'center-x(mil)', 'pad x', 'x'].find(
        (k) => row[k] !== undefined && row[k] !== '',
      );
      const yKey = ['mid y', 'center-y(mm)', 'center-y(mil)', 'pad y', 'y'].find(
        (k) => row[k] !== undefined && row[k] !== '',
      );
      const xMil = xKey ? parseCoordToMil(row[xKey], xKey.includes('(mm)')) : 0;
      const yMil = yKey ? parseCoordToMil(row[yKey], yKey.includes('(mm)')) : 0;
      const rotationDeg = Number.parseFloat(norm['rotation'] || norm['rot'] || '0') || 0;
      const layerRaw = (norm['layer'] || 'top').trim().toLowerCase();
      const layer: 'top' | 'bottom' =
        layerRaw === 'b' || layerRaw.includes('bot') ? 'bottom' : 'top';
      const bomFlag = (norm['bom'] || norm['mounted'] || '').trim().toLowerCase();
      const dnp = bomFlag === 'no' || bomFlag === 'false' || bomFlag === 'dnp';

      pnpByRef.set(ref, {
        ref,
        xMil,
        yMil,
        rotationDeg,
        layer,
        footprint: norm['footprint'] || norm['package'] || undefined,
        device: norm['device'] || norm['comment'] || norm['value'] || undefined,
        dnp,
      });
    }
  }

  if (params.bomCsv) {
    const bomTable = parseDelimitedTable(params.bomCsv);
    const colMap = mapBomColumns(bomTable.rawHeaders);
    let parsedRows = 0;

    if (colMap.missingRequired.length === 0) {
      for (const { norm } of bomTable.rows) {
        const desRaw = colMap.mappedNormKeys.designator
          ? (norm[colMap.mappedNormKeys.designator] ?? '')
          : '';
        const refs = desRaw
          .split(/[\s,;]+/)
          .map((r) => r.trim())
          .filter(Boolean);
        if (refs.length === 0) continue;
        parsedRows++;

        const value =
          (colMap.mappedNormKeys.value ? norm[colMap.mappedNormKeys.value] : '') ||
          'UNKNOWN';
        const lcsc = colMap.mappedNormKeys.lcsc
          ? norm[colMap.mappedNormKeys.lcsc]
          : undefined;
        const mpn = colMap.mappedNormKeys.mpn
          ? norm[colMap.mappedNormKeys.mpn]
          : undefined;
        const footprint = colMap.mappedNormKeys.footprint
          ? norm[colMap.mappedNormKeys.footprint]
          : undefined;
        const dnpKey = colMap.mappedNormKeys.dnp;
        const dnpFlag = dnpKey ? (norm[dnpKey] ?? '').trim().toLowerCase() : '';
        const dnp =
          dnpFlag === 'no' ||
          dnpFlag === 'false' ||
          dnpFlag === 'dnp' ||
          (dnpFlag === 'yes' && dnpKey === 'dnp');

        for (const ref of refs) {
          bomByRef.set(ref, {
            ref,
            value,
            lcsc: lcsc?.trim() || undefined,
            mpn: mpn?.trim() || undefined,
            footprint: footprint?.trim() || undefined,
            dnp,
          });
        }
      }
    }

    bomMeta = {
      parsedRows,
      mappedColumns: colMap.mappedColumns,
      unmappedColumns: colMap.unmappedColumns,
      delimiter: bomTable.delimiter,
      missingRequired: colMap.missingRequired,
      headers: bomTable.rawHeaders,
    };
  }

  return { bomByRef, pnpByRef, bomMeta };
}

export function parseEasyEdaCsvToSnapshot(params: {
  boardUuid: string;
  boardName: string;
  widthMil: number;
  heightMil: number;
  layerCount?: 2 | 4;
  bomCsv: string;
  pickPlaceCsv: string;
}): BoardSnapshot {
  const { bomByRef, pnpByRef, bomMeta } = parseEasyEdaCsvMaps({
    bomCsv: params.bomCsv,
    pickPlaceCsv: params.pickPlaceCsv,
  });

  if (
    bomMeta &&
    ((bomMeta.missingRequired && bomMeta.missingRequired.length > 0) ||
      bomMeta.parsedRows === 0)
  ) {
    const foundHeaders = (bomMeta.headers ?? []).join(', ') || '(none)';
    const missing = (bomMeta.missingRequired ?? []).join(', ') || 'rows';
    throw new Error(
      `BOM_HEADER_UNMAPPED: missing required BOM column(s) [${missing}] (parsedRows=${bomMeta.parsedRows}). Found headers: [${foundHeaders}]`,
    );
  }

  const allRefs = new Set<string>([...bomByRef.keys(), ...pnpByRef.keys()]);
  const components: PcbComponentSnapshot[] = [];

  for (const ref of allRefs) {
    const bom = bomByRef.get(ref);
    const pnp = pnpByRef.get(ref);
    const value = bom?.value || pnp?.device || 'UNKNOWN';
    const footprint = bom?.footprint || pnp?.footprint;
    const role = inferComponentRole(ref, value, footprint);
    const size = estimateFootprintSizeMil(footprint, ref, value);
    const dnp = bom ? bom.dnp : bomByRef.size > 0 ? true : (pnp?.dnp ?? true);

    components.push({
      ref,
      value,
      lcsc: bom?.lcsc,
      mpn: bom?.mpn,
      footprint,
      role,
      dnp,
      layer: pnp?.layer ?? 'top',
      xMil: pnp?.xMil ?? 0,
      yMil: pnp?.yMil ?? 0,
      rotationDeg: pnp?.rotationDeg ?? 0,
      widthMil: size.widthMil,
      heightMil: size.heightMil,
      isThroughHole: size.isThroughHole,
    });
  }

  if (components.length === 0) {
    throw new Error(
      'CSV_PARSE_EMPTY: 0 components parsed from BOM/PnP CSV. Verify headers (e.g. reference/designator, value/comment, lcsc).',
    );
  }

  return {
    boardUuid: params.boardUuid,
    boardName: params.boardName,
    widthMil: params.widthMil,
    heightMil: params.heightMil,
    layerCount: params.layerCount ?? 4,
    components,
    tracks: [],
    vias: [],
    keepouts: [],
    bomParseMeta: bomMeta,
  };
}
