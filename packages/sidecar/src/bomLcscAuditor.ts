import type { VerificationDiagnostic } from '@easyeda-ee-mcp/shared';
import { parseOhms } from '@easyeda-ee-mcp/ee-verifier';
import type { BoardSnapshot, PcbComponentSnapshot } from './snapshotTypes.js';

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

export async function defaultLcscFetcher(lcsc: string): Promise<LcscPartMetadata | null> {
  try {
    const url = `https://cart.jlcpcb.com/shoppingCart/smtGood/getComponentDetail?componentCode=${encodeURIComponent(lcsc)}`;
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'easyeda-ee-mcp-sidecar/0.1.0' },
      signal: AbortSignal.timeout(6000),
    });
    if (!resp.ok) return null;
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
    if (!data) return null;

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
  } catch {
    return null;
  }
}

export interface BomAuditOptions {
  checkLiveStock?: boolean;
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
  const minStock = options.minStock ?? 20;
  const fetcher = options.fetcher ?? defaultLcscFetcher;
  const concurrency = options.concurrency ?? 6;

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
            severity: 'warning',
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

    // MPN / description resistance cross-check against schematic value
    const expectedOhms = parseOhms(comp.value);
    if (expectedOhms !== null && expectedOhms > 0) {
      const candidates = [comp.mpn, meta?.mpn, meta?.description].filter(
        (v): v is string => Boolean(v && v.trim()),
      );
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
  }

  return { diagnostics, basicCount, extendedCount };
}

function parseDelimitedRows(text: string): Array<Record<string, string>> {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) return [];

  const delimiter = lines[0].includes('\t') ? '\t' : ',';
  const splitLine = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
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

  const headers = splitLine(lines[0]).map((h) => h.toLowerCase());
  const rows: Array<Record<string, string>> = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = splitLine(lines[i]);
    const row: Record<string, string> = {};
    headers.forEach((h, idx) => {
      row[h] = cols[idx] ?? '';
    });
    rows.push(row);
  }
  return rows;
}

function parseCoordToMil(raw: string): number {
  const cleaned = raw.trim().toLowerCase();
  const num = Number.parseFloat(cleaned.replace(/[^0-9.-]/g, ''));
  if (!Number.isFinite(num)) return 0;
  if (cleaned.endsWith('mm')) return Math.round(num * 39.3701 * 100) / 100;
  return num;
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
  const bomRows = parseDelimitedRows(params.bomCsv);
  const pnpRows = parseDelimitedRows(params.pickPlaceCsv);

  const pnpByRef = new Map<string, Record<string, string>>();
  for (const row of pnpRows) {
    const ref = row['designator'] || row['ref'] || '';
    if (ref) pnpByRef.set(ref, row);
  }

  const components: PcbComponentSnapshot[] = [];
  for (const row of bomRows) {
    const desRaw = row['designator'] || row['designators'] || row['ref'] || '';
    const refs = desRaw
      .split(/[\s,;]+/)
      .map((r) => r.trim())
      .filter(Boolean);

    const value = row['comment'] || row['value'] || 'UNKNOWN';
    const lcsc = row['lcsc part name'] || row['supplier part'] || row['lcsc'] || undefined;
    const mpn = row['manufacturer part'] || row['mpn'] || undefined;
    const footprint = row['footprint'] || undefined;

    for (const ref of refs) {
      const pnp = pnpByRef.get(ref);
      const xMil = pnp ? parseCoordToMil(pnp['mid x'] || pnp['x'] || '0') : 0;
      const yMil = pnp ? parseCoordToMil(pnp['mid y'] || pnp['y'] || '0') : 0;
      const rotationDeg = pnp ? Number.parseFloat(pnp['rotation'] || '0') || 0 : 0;
      const layerRaw = (pnp?.['layer'] || 'top').toLowerCase();
      const layer = layerRaw.includes('bot') ? 'bottom' : 'top';

      components.push({
        ref,
        value,
        lcsc,
        mpn,
        footprint,
        layer,
        xMil,
        yMil,
        rotationDeg,
        widthMil: 80,
        heightMil: 50,
      });
    }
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
  };
}
