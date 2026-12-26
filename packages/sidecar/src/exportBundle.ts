import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  verifyEproSaveOnDisk,
  verifyJlcpcbExportDir,
  type EproDiskCheckResult,
  type JlcpcbDirCheckResult,
} from './diskArtifactVerifier.js';

export type ExportBundleFormat = 'gerber' | 'bom' | 'pnp' | 'netlist' | 'pdf';

export interface LiveExportPayload {
  format: ExportBundleFormat;
  fileName?: string;
  base64?: string;
  text?: string;
  csv?: string;
  exported?: boolean;
  apiPresent?: Record<string, boolean>;
  error?: string;
  hint?: string;
}

export interface BundleFileEntry {
  fileName: string;
  sizeBytes: number;
  sha256: string;
}

export interface BomDiffEntry {
  ref: string;
  before: { value: string; footprint: string; lcsc: string };
  after: { value: string; footprint: string; lcsc: string };
}

export interface PnpMoveEntry {
  ref: string;
  dxMm: number;
  dyMm: number;
  dRot: number;
  beforeLayer: string;
  afterLayer: string;
}

export interface ExportBaselineDiff {
  unchangedFiles: string[];
  changedFiles: string[];
  addedFiles: string[];
  removedFiles: string[];
  bomAdded: string[];
  bomRemoved: string[];
  bomChanged: BomDiffEntry[];
  pnpAdded: string[];
  pnpRemoved: string[];
  pnpMoved: PnpMoveEntry[];
}

export interface PdfDiagnosis {
  exported: boolean;
  apiPresent?: Record<string, boolean>;
  error?: string;
  hint?: string;
}

export interface ExportBundleReport {
  ok: boolean;
  outputDir: string;
  source: 'live' | 'existing_dir';
  manifestPath: string;
  files: BundleFileEntry[];
  jlcGenerated: {
    bomFile?: string;
    bomRowCount?: number;
    cplFile?: string;
    cplRowCount?: number;
  };
  verification: JlcpcbDirCheckResult;
  eproCheck?: EproDiskCheckResult & { expectedSha256Match?: boolean };
  boardBCheck?: EproDiskCheckResult & { expectedSha256: string; matched: boolean };
  baselineDiff?: ExportBaselineDiff;
  pdfDiagnosis?: PdfDiagnosis;
  errors: string[];
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function parseCsvLine(line: string, delimiter: string): string[] {
  const fields: string[] = [];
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
      fields.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur.trim());
  return fields;
}

function parseCsvRows(raw: string): { headers: string[]; rows: Array<Record<string, string>> } {
  const lines = raw
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return { headers: [], rows: [] };
  const delimiter = lines[0].includes('\t') && !lines[0].includes(',') ? '\t' : ',';
  const headers = parseCsvLine(lines[0], delimiter).map((h) => h.toLowerCase().trim());
  const rows: Array<Record<string, string>> = [];
  for (let i = 1; i < lines.length; i++) {
    const vals = parseCsvLine(lines[i], delimiter);
    const rec: Record<string, string> = {};
    for (let j = 0; j < headers.length; j++) {
      rec[headers[j]] = vals[j] ?? '';
    }
    rows.push(rec);
  }
  return { headers, rows };
}

function csvEscape(v: string): string {
  if (/[",\n\r]/.test(v)) {
    return `"${v.replace(/"/g, '""')}"`;
  }
  return v;
}

function pickCol(row: Record<string, string>, keys: string[]): string {
  for (const k of keys) {
    const val = row[k];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return '';
}

function parseCoordMm(raw: string): number {
  const cleaned = raw.trim().toLowerCase();
  const num = parseFloat(cleaned.replace(/[^0-9eE+\-.]/g, ''));
  if (!Number.isFinite(num)) return 0;
  if (cleaned.endsWith('mil')) return num * 0.0254;
  return num;
}

function normalizeLayerName(raw: string): string {
  const u = raw.trim().toLowerCase();
  if (u === 'b' || u === 'bot' || u.includes('bottom')) return 'Bottom';
  return 'Top';
}

/**
 * Group BOM rows by (value, footprint, lcsc) into JLCPCB assembly format:
 * Comment,Designator,Footprint,LCSC Part #
 */
export function generateJlcBomCsv(rawBomCsv: string): { csv: string; rowCount: number } {
  const { rows } = parseCsvRows(rawBomCsv);
  const groups = new Map<
    string,
    { comment: string; footprint: string; lcsc: string; designators: string[] }
  >();

  for (const row of rows) {
    const desRaw = pickCol(row, ['reference', 'designator', 'designators', 'refdes', 'ref']);
    if (!desRaw) continue;
    const comment = pickCol(row, ['comment', 'value', 'name']) || 'UNKNOWN';
    const footprint = pickCol(row, ['footprint', 'package']);
    const lcsc = pickCol(row, ['lcsc part #', 'lcsc part', 'lcsc', 'supplier part', 'lcsc part name']);

    const refs = desRaw
      .split(/[,;\s]+/)
      .map((r) => r.trim())
      .filter(Boolean);
    const key = `${comment}||${footprint}||${lcsc}`;
    let g = groups.get(key);
    if (!g) {
      g = { comment, footprint, lcsc, designators: [] };
      groups.set(key, g);
    }
    for (const r of refs) {
      if (!g.designators.includes(r)) g.designators.push(r);
    }
  }

  const outLines: string[] = ['Comment,Designator,Footprint,LCSC Part #'];
  for (const g of groups.values()) {
    const sortedRefs = [...g.designators].sort();
    outLines.push(
      [
        csvEscape(g.comment),
        csvEscape(sortedRefs.join(',')),
        csvEscape(g.footprint),
        csvEscape(g.lcsc),
      ].join(','),
    );
  }
  return { csv: outLines.join('\n'), rowCount: groups.size };
}

/**
 * Normalize Pick-and-Place / CPL CSV into JLCPCB assembly format:
 * Designator,Mid X,Mid Y,Layer,Rotation
 */
export function generateJlcCplCsv(rawPnpCsv: string): { csv: string; rowCount: number } {
  const { rows } = parseCsvRows(rawPnpCsv);
  const outLines: string[] = ['Designator,Mid X,Mid Y,Layer,Rotation'];
  let count = 0;

  for (const row of rows) {
    const des = pickCol(row, ['designator', 'reference', 'refdes', 'ref']);
    if (!des) continue;
    const midX = parseCoordMm(pickCol(row, ['mid x', 'center-x(mm)', 'x', 'posx', 'midx']));
    const midY = parseCoordMm(pickCol(row, ['mid y', 'center-y(mm)', 'y', 'posy', 'midy']));
    const layer = normalizeLayerName(pickCol(row, ['layer', 'side']));
    const rotRaw = pickCol(row, ['rotation', 'rot', 'angle']);
    const rot = parseFloat(rotRaw);
    const rotNorm = Number.isFinite(rot) ? rot : 0;

    outLines.push(
      [
        csvEscape(des),
        `${midX.toFixed(4)}mm`,
        `${midY.toFixed(4)}mm`,
        layer,
        rotNorm.toFixed(2),
      ].join(','),
    );
    count++;
  }
  return { csv: outLines.join('\n'), rowCount: count };
}

function readBomMap(dirPath: string): Map<string, { value: string; footprint: string; lcsc: string }> {
  const map = new Map<string, { value: string; footprint: string; lcsc: string }>();
  if (!existsSync(dirPath)) return map;
  const files = readdirSync(dirPath);
  const bomFile =
    files.find((f) => /bom_jlc\.csv$/i.test(f)) ??
    files.find((f) => /bom.*\.(csv|tsv)$/i.test(f));
  if (!bomFile) return map;
  const { rows } = parseCsvRows(readFileSync(join(dirPath, bomFile), 'utf8'));
  for (const row of rows) {
    const desRaw = pickCol(row, ['reference', 'designator', 'designators', 'refdes', 'ref']);
    if (!desRaw) continue;
    const value = pickCol(row, ['comment', 'value', 'name']);
    const footprint = pickCol(row, ['footprint', 'package']);
    const lcsc = pickCol(row, ['lcsc part #', 'lcsc part', 'lcsc', 'supplier part', 'lcsc part name']);
    for (const ref of desRaw.split(/[,;\s]+/).map((r) => r.trim().toUpperCase()).filter(Boolean)) {
      map.set(ref, { value, footprint, lcsc });
    }
  }
  return map;
}

function readPnpMap(dirPath: string): Map<string, { xMm: number; yMm: number; layer: string; rot: number }> {
  const map = new Map<string, { xMm: number; yMm: number; layer: string; rot: number }>();
  if (!existsSync(dirPath)) return map;
  const files = readdirSync(dirPath);
  const pnpFile =
    files.find((f) => /cpl_jlc\.csv$/i.test(f)) ??
    files.find((f) => /((^|[_-])(pnp|cpl|pos)|pick[_-]?place).*\.(csv|tsv)$/i.test(f));
  if (!pnpFile) return map;
  const { rows } = parseCsvRows(readFileSync(join(dirPath, pnpFile), 'utf8'));
  for (const row of rows) {
    const des = pickCol(row, ['designator', 'reference', 'refdes', 'ref']).toUpperCase();
    if (!des) continue;
    const xMm = parseCoordMm(pickCol(row, ['mid x', 'center-x(mm)', 'x', 'posx', 'midx']));
    const yMm = parseCoordMm(pickCol(row, ['mid y', 'center-y(mm)', 'y', 'posy', 'midy']));
    const layer = normalizeLayerName(pickCol(row, ['layer', 'side']));
    const rotRaw = parseFloat(pickCol(row, ['rotation', 'rot', 'angle']));
    const rot = Number.isFinite(rotRaw) ? rotRaw : 0;
    map.set(des, { xMm, yMm, layer, rot });
  }
  return map;
}

function listDirHashes(dirPath: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(dirPath)) return out;
  for (const name of readdirSync(dirPath).sort()) {
    if (name === 'bundle-manifest.json') continue;
    const full = join(dirPath, name);
    if (!statSync(full).isFile()) continue;
    out.set(name, sha256Buffer(readFileSync(full)));
  }
  return out;
}

export function diffExportBaselines(baselineDir: string, candidateDir: string): ExportBaselineDiff {
  const baseHashes = listDirHashes(baselineDir);
  const candHashes = listDirHashes(candidateDir);

  const unchangedFiles: string[] = [];
  const changedFiles: string[] = [];
  const addedFiles: string[] = [];
  const removedFiles: string[] = [];

  for (const [name, hash] of baseHashes.entries()) {
    const candHash = candHashes.get(name);
    if (candHash === undefined) removedFiles.push(name);
    else if (candHash === hash) unchangedFiles.push(name);
    else changedFiles.push(name);
  }
  for (const name of candHashes.keys()) {
    if (!baseHashes.has(name)) addedFiles.push(name);
  }

  const baseBom = readBomMap(baselineDir);
  const candBom = readBomMap(candidateDir);
  const bomAdded: string[] = [];
  const bomRemoved: string[] = [];
  const bomChanged: BomDiffEntry[] = [];

  for (const [ref, before] of baseBom.entries()) {
    const after = candBom.get(ref);
    if (!after) {
      bomRemoved.push(ref);
    } else if (
      before.value !== after.value ||
      before.footprint !== after.footprint ||
      before.lcsc !== after.lcsc
    ) {
      bomChanged.push({ ref, before, after });
    }
  }
  for (const ref of candBom.keys()) {
    if (!baseBom.has(ref)) bomAdded.push(ref);
  }

  const basePnp = readPnpMap(baselineDir);
  const candPnp = readPnpMap(candidateDir);
  const pnpAdded: string[] = [];
  const pnpRemoved: string[] = [];
  const pnpMoved: PnpMoveEntry[] = [];

  for (const [ref, before] of basePnp.entries()) {
    const after = candPnp.get(ref);
    if (!after) {
      pnpRemoved.push(ref);
      continue;
    }
    const dxMm = after.xMm - before.xMm;
    const dyMm = after.yMm - before.yMm;
    const dRot = after.rot - before.rot;
    if (
      Math.abs(dxMm) > 0.01 ||
      Math.abs(dyMm) > 0.01 ||
      Math.abs(dRot) > 0.1 ||
      before.layer !== after.layer
    ) {
      pnpMoved.push({
        ref,
        dxMm: Number(dxMm.toFixed(4)),
        dyMm: Number(dyMm.toFixed(4)),
        dRot: Number(dRot.toFixed(2)),
        beforeLayer: before.layer,
        afterLayer: after.layer,
      });
    }
  }
  for (const ref of candPnp.keys()) {
    if (!basePnp.has(ref)) pnpAdded.push(ref);
  }

  return {
    unchangedFiles: unchangedFiles.sort(),
    changedFiles: changedFiles.sort(),
    addedFiles: addedFiles.sort(),
    removedFiles: removedFiles.sort(),
    bomAdded: bomAdded.sort(),
    bomRemoved: bomRemoved.sort(),
    bomChanged: bomChanged.sort((a, b) => a.ref.localeCompare(b.ref)),
    pnpAdded: pnpAdded.sort(),
    pnpRemoved: pnpRemoved.sort(),
    pnpMoved: pnpMoved.sort((a, b) => a.ref.localeCompare(b.ref)),
  };
}

export interface BuildExportBundleOptions {
  outputDir: string;
  source: 'live' | 'existing_dir';
  sourceDir?: string;
  payloads?: LiveExportPayload[];
  requestedFormats?: ExportBundleFormat[];
  layerCount?: 2 | 4;
  generateJlcCsv?: boolean;
  baselineDir?: string;
  eproPath?: string;
  expectedEproSha256?: string;
  boardBHashCheck?: { filePath: string; expectedSha256: string };
}

function defaultFileName(format: ExportBundleFormat, rawName?: string): string {
  if (rawName && rawName.trim()) {
    const clean = basename(rawName.trim());
    if (clean) return clean;
  }
  switch (format) {
    case 'gerber':
      return 'gerber.zip';
    case 'bom':
      return 'bom.csv';
    case 'pnp':
      return 'pnp.csv';
    case 'netlist':
      return 'netlist.asc';
    case 'pdf':
      return 'schematic.pdf';
  }
}

export function buildExportBundle(opts: BuildExportBundleOptions): ExportBundleReport {
  const outDir = resolve(opts.outputDir);
  mkdirSync(outDir, { recursive: true });
  const errors: string[] = [];
  let pdfDiagnosis: PdfDiagnosis | undefined;

  if (opts.source === 'existing_dir') {
    if (!opts.sourceDir || !existsSync(opts.sourceDir)) {
      errors.push(`sourceDir not found: ${opts.sourceDir ?? '(missing)'}`);
    } else {
      const srcDir = resolve(opts.sourceDir);
      if (srcDir !== outDir) {
        for (const name of readdirSync(srcDir)) {
          if (name === 'bundle-manifest.json') continue;
          const srcPath = join(srcDir, name);
          if (statSync(srcPath).isFile()) {
            copyFileSync(srcPath, join(outDir, name));
          }
        }
      }
    }
  } else {
    for (const p of opts.payloads ?? []) {
      if (p.format === 'pdf' && p.exported === false) {
        pdfDiagnosis = {
          exported: false,
          apiPresent: p.apiPresent,
          error: p.error,
          hint: p.hint,
        };
        continue;
      }
      const targetName = defaultFileName(p.format, p.fileName);
      const targetPath = join(outDir, targetName);
      if (typeof p.base64 === 'string' && p.base64.length > 0) {
        writeFileSync(targetPath, Buffer.from(p.base64, 'base64'));
        if (p.format === 'pdf') pdfDiagnosis = { exported: true };
      } else if (typeof p.csv === 'string' && p.csv.length > 0) {
        writeFileSync(targetPath, p.csv, 'utf8');
      } else if (typeof p.text === 'string' && p.text.length > 0) {
        writeFileSync(targetPath, p.text, 'utf8');
      } else {
        errors.push(`Export format "${p.format}" returned empty payload.`);
      }
    }
  }

  const jlcGenerated: ExportBundleReport['jlcGenerated'] = {};
  if (opts.generateJlcCsv !== false) {
    const outFiles = readdirSync(outDir);
    const bomFile = outFiles.find((f) => /bom.*\.(csv|tsv)$/i.test(f) && !/bom_jlc\.csv$/i.test(f));
    if (bomFile) {
      const jlcBom = generateJlcBomCsv(readFileSync(join(outDir, bomFile), 'utf8'));
      const bomOutName = 'bom_jlc.csv';
      writeFileSync(join(outDir, bomOutName), jlcBom.csv, 'utf8');
      jlcGenerated.bomFile = bomOutName;
      jlcGenerated.bomRowCount = jlcBom.rowCount;
    }
    const pnpFile = outFiles.find(
      (f) =>
        /((^|[_-])(pnp|cpl|pos)|pick[_-]?place).*\.(csv|tsv)$/i.test(f) && !/cpl_jlc\.csv$/i.test(f),
    );
    if (pnpFile) {
      const jlcCpl = generateJlcCplCsv(readFileSync(join(outDir, pnpFile), 'utf8'));
      const cplOutName = 'cpl_jlc.csv';
      writeFileSync(join(outDir, cplOutName), jlcCpl.csv, 'utf8');
      jlcGenerated.cplFile = cplOutName;
      jlcGenerated.cplRowCount = jlcCpl.rowCount;
    }
  }

  const rawVerification = verifyJlcpcbExportDir(
    outDir,
    opts.layerCount !== undefined ? { layerCount: opts.layerCount } : {},
  );
  let verification = rawVerification;
  if (opts.source === 'live' && opts.requestedFormats && opts.requestedFormats.length > 0) {
    const reqSet = new Set(opts.requestedFormats);
    const filteredErrors = rawVerification.errors.filter((err) => {
      if (!reqSet.has('gerber') && /Missing Gerber \.zip/i.test(err)) return false;
      if (!reqSet.has('bom') && /Missing BOM CSV/i.test(err)) return false;
      if (!reqSet.has('pnp') && /Missing Pick-and-Place/i.test(err)) return false;
      return true;
    });
    if (filteredErrors.length !== rawVerification.errors.length) {
      verification = {
        ...rawVerification,
        ok: filteredErrors.length === 0,
        errors: filteredErrors,
      };
    }
  }
  if (!verification.ok) {
    errors.push(...verification.errors);
  }

  let eproCheck: ExportBundleReport['eproCheck'];
  if (opts.eproPath) {
    const res = verifyEproSaveOnDisk(opts.eproPath);
    const expectedMatch = opts.expectedEproSha256
      ? res.sha256 === opts.expectedEproSha256
      : undefined;
    eproCheck = {
      ...res,
      ...(expectedMatch !== undefined ? { expectedSha256Match: expectedMatch } : {}),
    };
    if (!res.ok) errors.push(...res.errors.map((e) => `epro: ${e}`));
    if (expectedMatch === false) {
      errors.push(
        `epro SHA-256 mismatch: expected ${opts.expectedEproSha256}, got ${res.sha256 ?? '(none)'}`,
      );
    }
  }

  let boardBCheck: ExportBundleReport['boardBCheck'];
  if (opts.boardBHashCheck) {
    const res = verifyEproSaveOnDisk(opts.boardBHashCheck.filePath);
    const matched = res.ok && res.sha256 === opts.boardBHashCheck.expectedSha256;
    boardBCheck = {
      ...res,
      expectedSha256: opts.boardBHashCheck.expectedSha256,
      matched,
    };
    if (!matched) {
      errors.push(
        `boardB hash guard failed for ${opts.boardBHashCheck.filePath}: expected ${opts.boardBHashCheck.expectedSha256}, got ${res.sha256 ?? '(missing)'}`,
      );
    }
  }

  const baselineDiff = opts.baselineDir ? diffExportBaselines(opts.baselineDir, outDir) : undefined;

  const files: BundleFileEntry[] = [];
  for (const name of readdirSync(outDir).sort()) {
    if (name === 'bundle-manifest.json') continue;
    const full = join(outDir, name);
    const st = statSync(full);
    if (!st.isFile()) continue;
    const buf = readFileSync(full);
    files.push({ fileName: name, sizeBytes: st.size, sha256: sha256Buffer(buf) });
  }

  const manifestPath = join(outDir, 'bundle-manifest.json');
  const ok = errors.length === 0;
  const manifest = {
    ok,
    generatedAt: new Date().toISOString(),
    source: opts.source,
    files,
    jlcGenerated,
    verification,
    ...(eproCheck ? { eproCheck } : {}),
    ...(boardBCheck ? { boardBCheck } : {}),
    ...(baselineDiff ? { baselineDiff } : {}),
    ...(pdfDiagnosis ? { pdfDiagnosis } : {}),
    errors,
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  return {
    ok,
    outputDir: outDir,
    source: opts.source,
    manifestPath,
    files,
    jlcGenerated,
    verification,
    ...(eproCheck ? { eproCheck } : {}),
    ...(boardBCheck ? { boardBCheck } : {}),
    ...(baselineDiff ? { baselineDiff } : {}),
    ...(pdfDiagnosis ? { pdfDiagnosis } : {}),
    errors,
  };
}
