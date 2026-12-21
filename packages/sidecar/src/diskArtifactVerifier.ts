import { createHash } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';

export interface EproDiskCheckResult {
  ok: boolean;
  filePath: string;
  sizeBytes: number;
  mtimeMs: number;
  sha256?: string;
  errors: string[];
}

export function verifyEproSaveOnDisk(
  filePath: string,
  opts: { previousSha256?: string; minMtimeMs?: number } = {},
): EproDiskCheckResult {
  const errors: string[] = [];
  if (!existsSync(filePath)) {
    return {
      ok: false,
      filePath,
      sizeBytes: 0,
      mtimeMs: 0,
      errors: [`File not found on disk: ${filePath}`],
    };
  }

  const st = statSync(filePath);
  const buf = readFileSync(filePath);
  const sha256 = createHash('sha256').update(buf).digest('hex');

  if (st.size === 0) {
    errors.push('File is empty (0 bytes).');
  }
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    errors.push('File does not start with valid ZIP (PK) magic bytes.');
  }
  if (opts.minMtimeMs !== undefined && st.mtimeMs < opts.minMtimeMs) {
    errors.push(
      `File mtime (${st.mtimeMs}) is older than required minMtimeMs (${opts.minMtimeMs}) — save may not have flushed to disk.`,
    );
  }
  if (opts.previousSha256 && sha256 === opts.previousSha256) {
    errors.push('File SHA-256 is unchanged from previousSha256 — save did not modify file.');
  }

  return {
    ok: errors.length === 0,
    filePath,
    sizeBytes: st.size,
    mtimeMs: st.mtimeMs,
    sha256,
    errors,
  };
}

/**
 * Extract entry filenames from a ZIP archive using Central Directory headers (0x02014b50)
 * without requiring external `unzip` binaries.
 */
export function listZipEntryNames(zipBuffer: Buffer): string[] {
  const names: string[] = [];
  let offset = 0;
  while (offset + 46 <= zipBuffer.length) {
    const idx = zipBuffer.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), offset);
    if (idx < 0 || idx + 46 > zipBuffer.length) break;
    const nameLen = zipBuffer.readUInt16LE(idx + 28);
    const extraLen = zipBuffer.readUInt16LE(idx + 30);
    const commentLen = zipBuffer.readUInt16LE(idx + 32);
    const nameStart = idx + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd <= zipBuffer.length) {
      names.push(zipBuffer.subarray(nameStart, nameEnd).toString('utf8'));
    }
    offset = nameEnd + extraLen + commentLen;
  }
  return names;
}

export interface JlcpcbDirCheckResult {
  ok: boolean;
  dirPath: string;
  gerberZip?: string;
  bomCsv?: string;
  pickPlaceCsv?: string;
  gerberEntries: string[];
  bomRowCount: number;
  pnpRowCount: number;
  detectedLayerCount?: 2 | 4;
  layerCountSource?: 'explicit' | 'auto_detected';
  errors: string[];
}

export function verifyJlcpcbExportDir(
  dirPath: string,
  opts: { layerCount?: 2 | 4 } = {},
): JlcpcbDirCheckResult {
  const errors: string[] = [];
  const layerCountSource: 'explicit' | 'auto_detected' =
    opts.layerCount !== undefined ? 'explicit' : 'auto_detected';
  let effectiveLayerCount: 2 | 4 | undefined = opts.layerCount;

  if (!existsSync(dirPath)) {
    return {
      ok: false,
      dirPath,
      gerberEntries: [],
      bomRowCount: 0,
      pnpRowCount: 0,
      ...(effectiveLayerCount !== undefined ? { detectedLayerCount: effectiveLayerCount } : {}),
      layerCountSource,
      errors: [`Export directory not found: ${dirPath}`],
    };
  }

  const files = readdirSync(dirPath);
  const gerberFile = files.find((f) => /gerber.*\.zip$/i.test(f)) ?? files.find((f) => /\.zip$/i.test(f));
  const bomFile = files.find((f) => /(^|[_-])bom.*\.(csv|tsv)$/i.test(f) || /bom.*\.(csv|tsv)$/i.test(f));
  const pnpFile = files.find((f) => /((^|[_-])(pnp|cpl|pos)|pick[_-]?place).*\.(csv|tsv)$/i.test(f));

  let gerberEntries: string[] = [];
  if (!gerberFile) {
    errors.push('Missing Gerber .zip file in export directory.');
  } else {
    const zipBuf = readFileSync(join(dirPath, gerberFile));
    gerberEntries = listZipEntryNames(zipBuf);
    if (gerberEntries.length === 0) {
      errors.push(`Gerber archive ${gerberFile} contains 0 readable ZIP entries.`);
    } else {
      const upper = gerberEntries.map((e) => e.toUpperCase());
      const hasMatch = (patterns: RegExp[]) =>
        upper.some((name) => patterns.some((re) => re.test(name)));

      if (!hasMatch([/\.GTL$/, /TOPLAYER/])) errors.push('Gerber ZIP missing Top Copper (.GTL).');
      if (!hasMatch([/\.GBL$/, /BOTTOMLAYER/])) errors.push('Gerber ZIP missing Bottom Copper (.GBL).');
      if (!hasMatch([/\.GTS$/, /TOPSOLDERMASK/])) errors.push('Gerber ZIP missing Top Soldermask (.GTS).');
      if (!hasMatch([/\.GBS$/, /BOTTOMSOLDERMASK/])) errors.push('Gerber ZIP missing Bottom Soldermask (.GBS).');
      if (!hasMatch([/\.GKO$/, /BOARDOUTLINE/])) errors.push('Gerber ZIP missing Board Outline (.GKO).');
      if (!hasMatch([/\.DRL$/, /DRILL/])) errors.push('Gerber ZIP missing Drill file (.DRL).');

      const hasInner1 = hasMatch([/\.G1$/, /\.GL2$/, /INNER1/, /INNERLAYER1/]);
      const hasInner2 = hasMatch([/\.G2$/, /\.GL3$/, /INNER2/, /INNERLAYER2/]);
      if (effectiveLayerCount === undefined) {
        effectiveLayerCount = hasInner1 || hasInner2 ? 4 : 2;
      }

      if (effectiveLayerCount === 4) {
        if (!hasInner1) {
          errors.push('4-layer Gerber ZIP missing Inner1 copper layer (.G1).');
        }
        if (!hasInner2) {
          errors.push('4-layer Gerber ZIP missing Inner2 copper layer (.G2).');
        }
      }
    }
  }

  let bomRowCount = 0;
  if (!bomFile) {
    errors.push('Missing BOM CSV file in export directory.');
  } else {
    const lines = readFileSync(join(dirPath, bomFile), 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    bomRowCount = Math.max(0, lines.length - 1);
    if (bomRowCount === 0) {
      errors.push(`BOM file ${bomFile} has 0 component rows.`);
    }
  }

  let pnpRowCount = 0;
  if (!pnpFile) {
    errors.push('Missing Pick-and-Place / CPL CSV file in export directory.');
  } else {
    const lines = readFileSync(join(dirPath, pnpFile), 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    pnpRowCount = Math.max(0, lines.length - 1);
    if (pnpRowCount === 0) {
      errors.push(`Pick-and-Place file ${pnpFile} has 0 placement rows.`);
    }
  }

  return {
    ok: errors.length === 0,
    dirPath,
    gerberZip: gerberFile,
    bomCsv: bomFile,
    pickPlaceCsv: pnpFile,
    gerberEntries,
    bomRowCount,
    pnpRowCount,
    ...(effectiveLayerCount !== undefined ? { detectedLayerCount: effectiveLayerCount } : {}),
    layerCountSource,
    errors,
  };
}
