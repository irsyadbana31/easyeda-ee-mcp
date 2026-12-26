import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildExportBundle,
  generateJlcBomCsv,
  generateJlcCplCsv,
} from '../src/exportBundle.js';

function makeMinimalZip(entryNames: string[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const name of entryNames) {
    const nameBuf = Buffer.from(name, 'utf8');
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localParts.push(localHeader, nameBuf);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt32LE(offset, 42);
    cdParts.push(cdHeader, nameBuf);

    offset += localHeader.length + nameBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entryNames.length, 8);
  eocd.writeUInt16LE(entryNames.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe('Phase 13.4 exportBundle', () => {
  it('generates grouped JLCPCB BOM and normalized CPL CSVs', () => {
    const rawBom = [
      'reference,value,footprint,lcsc',
      'R1,10k,0603,C25804',
      'R2,10k,0603,C25804',
      'D1,LED,0603,C84256',
    ].join('\n');
    const bom = generateJlcBomCsv(rawBom);
    expect(bom.rowCount).toBe(2);
    expect(bom.csv).toContain('Comment,Designator,Footprint,LCSC Part #');
    expect(bom.csv).toContain('10k,"R1,R2",0603,C25804');

    const rawPnp = [
      'Designator,Mid X,Mid Y,Layer,Rotation',
      'R1,10.5,20.25,T,90',
      'D1,15.0,22.0,B,180',
    ].join('\n');
    const cpl = generateJlcCplCsv(rawPnp);
    expect(cpl.rowCount).toBe(2);
    expect(cpl.csv).toContain('R1,10.5000mm,20.2500mm,Top,90.00');
    expect(cpl.csv).toContain('D1,15.0000mm,22.0000mm,Bottom,180.00');
  });

  it('builds verified bundle in existing_dir mode with SHA-256 manifest, baseline diff, and hash guards', () => {
    const baseDir = makeTmp('ee-base-');
    const candDir = makeTmp('ee-cand-');
    const outDir = makeTmp('ee-out-');
    const zip = makeMinimalZip([
      'board.GTL',
      'board.GBL',
      'board.G1',
      'board.G2',
      'board.GTS',
      'board.GBS',
      'board.GKO',
      'board.DRL',
    ]);

    writeFileSync(join(baseDir, 'gerber_a.zip'), zip);
    writeFileSync(
      join(baseDir, 'bom_a.csv'),
      'reference,value,footprint,lcsc\nD1,LED,0603,C268450\nR1,10k,0603,C25804\n',
    );
    writeFileSync(
      join(baseDir, 'pnp_a.csv'),
      'Designator,Mid X,Mid Y,Layer,Rotation\nD1,10.0,20.0,T,0\nR1,15.0,20.0,T,0\n',
    );

    writeFileSync(join(candDir, 'gerber_a.zip'), zip);
    writeFileSync(
      join(candDir, 'bom_a.csv'),
      'reference,value,footprint,lcsc\nD1,LED,0603,C84256\nR1,10k,0603,C25804\nC99,100nF,0402,C1525\n',
    );
    writeFileSync(
      join(candDir, 'pnp_a.csv'),
      'Designator,Mid X,Mid Y,Layer,Rotation\nD1,12.5,20.0,T,90\nR1,15.0,20.0,T,0\nC99,18.0,20.0,T,0\n',
    );

    const eproPath = join(makeTmp('ee-epro-'), 'board_a.epro');
    const eproBuf = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('board-a')]);
    writeFileSync(eproPath, eproBuf);
    const eproSha = createHash('sha256').update(eproBuf).digest('hex');

    const boardBPath = join(makeTmp('ee-boardb-'), 'board_b.epro');
    const boardBBuf = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('board-b')]);
    writeFileSync(boardBPath, boardBBuf);
    const boardBSha = createHash('sha256').update(boardBBuf).digest('hex');

    const report = buildExportBundle({
      outputDir: outDir,
      source: 'existing_dir',
      sourceDir: candDir,
      layerCount: 4,
      baselineDir: baseDir,
      eproPath,
      expectedEproSha256: eproSha,
      boardBHashCheck: { filePath: boardBPath, expectedSha256: boardBSha },
    });

    expect(report.ok).toBe(true);
    expect(report.jlcGenerated.bomFile).toBe('bom_jlc.csv');
    expect(report.jlcGenerated.cplFile).toBe('cpl_jlc.csv');
    expect(existsSync(report.manifestPath)).toBe(true);
    expect(report.eproCheck?.expectedSha256Match).toBe(true);
    expect(report.boardBCheck?.matched).toBe(true);
    expect(report.baselineDiff?.bomAdded).toEqual(['C99']);
    expect(report.baselineDiff?.bomChanged.map((c) => c.ref)).toEqual(['D1']);
    expect(report.baselineDiff?.pnpMoved.map((m) => m.ref)).toEqual(['D1']);
    expect(report.baselineDiff?.pnpMoved[0].dxMm).toBe(2.5);

    const manifest = JSON.parse(readFileSync(report.manifestPath, 'utf8')) as {
      files: Array<{ fileName: string; sha256: string }>;
    };
    expect(manifest.files.some((f) => f.fileName === 'bom_jlc.csv')).toBe(true);
    expect(manifest.files.some((f) => f.fileName === 'cpl_jlc.csv')).toBe(true);
  });

  it('captures live payloads and records structured pdf diagnosis without failing bundle', () => {
    const outDir = makeTmp('ee-live-out-');
    const zip = makeMinimalZip(['b.GTL', 'b.GBL', 'b.GTS', 'b.GBS', 'b.GKO', 'b.DRL']);

    const report = buildExportBundle({
      outputDir: outDir,
      source: 'live',
      layerCount: 2,
      payloads: [
        { format: 'gerber', fileName: 'gerber.zip', base64: zip.toString('base64') },
        { format: 'bom', csv: 'reference,value,footprint,lcsc\nR1,10k,0603,C25804\n' },
        { format: 'pnp', csv: 'Designator,Mid X,Mid Y,Layer,Rotation\nR1,1.0,2.0,Top,0\n' },
        {
          format: 'pdf',
          exported: false,
          apiPresent: { sch_ManufactureData: true, getPdfFile: false },
          error: 'unavailable',
          hint: 'Export PDF manually',
        },
      ],
    });

    expect(report.ok).toBe(true);
    expect(report.pdfDiagnosis?.exported).toBe(false);
    expect(report.pdfDiagnosis?.apiPresent?.getPdfFile).toBe(false);
  });

  it('auto-detects 2-layer Gerber when layerCount is omitted and catches incomplete 4-layer Gerbers', () => {
    const out2L = makeTmp('ee-auto-2l-');
    const zip2L = makeMinimalZip(['b.GTL', 'b.GBL', 'b.GTS', 'b.GBS', 'b.GKO', 'b.DRL']);

    const rep2L = buildExportBundle({
      outputDir: out2L,
      source: 'live',
      payloads: [
        { format: 'gerber', fileName: 'gerber_2l.zip', base64: zip2L.toString('base64') },
        { format: 'bom', csv: 'reference,value,footprint,lcsc\nR1,10k,0603,C25804\n' },
        { format: 'pnp', csv: 'Designator,Mid X,Mid Y,Layer,Rotation\nR1,1.0,2.0,Top,0\n' },
      ],
    });
    expect(rep2L.ok).toBe(true);
    expect(rep2L.verification.detectedLayerCount).toBe(2);
    expect(rep2L.verification.layerCountSource).toBe('auto_detected');

    // Explicit layerCount=4 must still fail closed on a 2-layer Gerber
    const outExplicit4L = makeTmp('ee-exp-4l-');
    const repExplicit4L = buildExportBundle({
      outputDir: outExplicit4L,
      source: 'live',
      layerCount: 4,
      payloads: [
        { format: 'gerber', fileName: 'gerber_2l.zip', base64: zip2L.toString('base64') },
        { format: 'bom', csv: 'reference,value,footprint,lcsc\nR1,10k,0603,C25804\n' },
        { format: 'pnp', csv: 'Designator,Mid X,Mid Y,Layer,Rotation\nR1,1.0,2.0,Top,0\n' },
      ],
    });
    expect(repExplicit4L.ok).toBe(false);
    expect(repExplicit4L.verification.detectedLayerCount).toBe(4);
    expect(repExplicit4L.verification.layerCountSource).toBe('explicit');

    // Partial 4-layer Gerber (has G1, missing G2) auto-detects 4 layers and fails closed
    const outPartial4L = makeTmp('ee-part-4l-');
    const zipPartial4L = makeMinimalZip(['b.GTL', 'b.GBL', 'b.G1', 'b.GTS', 'b.GBS', 'b.GKO', 'b.DRL']);
    const repPartial4L = buildExportBundle({
      outputDir: outPartial4L,
      source: 'live',
      payloads: [
        { format: 'gerber', fileName: 'gerber_4l.zip', base64: zipPartial4L.toString('base64') },
        { format: 'bom', csv: 'reference,value,footprint,lcsc\nR1,10k,0603,C25804\n' },
        { format: 'pnp', csv: 'Designator,Mid X,Mid Y,Layer,Rotation\nR1,1.0,2.0,Top,0\n' },
      ],
    });
    expect(repPartial4L.ok).toBe(false);
    expect(repPartial4L.verification.detectedLayerCount).toBe(4);
    expect(repPartial4L.verification.layerCountSource).toBe('auto_detected');
    expect(repPartial4L.errors.some((e) => e.includes('.G2'))).toBe(true);
  });

  it('scopes live verification to requestedFormats so SCH pdf+netlist passes without Gerber/BOM/PnP', () => {
    const outSch = makeTmp('ee-sch-subset-');
    const pdfB64 = Buffer.from('%PDF-1.4\n%test\n').toString('base64');
    const repSch = buildExportBundle({
      outputDir: outSch,
      source: 'live',
      requestedFormats: ['pdf', 'netlist'],
      payloads: [
        { format: 'pdf', fileName: 'schematic.pdf', base64: pdfB64 },
        { format: 'netlist', fileName: 'netlist.enet', text: '*NET*\n*END*\n' },
      ],
    });
    expect(repSch.ok).toBe(true);
    expect(repSch.verification.ok).toBe(true);
    expect(repSch.errors).toEqual([]);

    const outMissingGerb = makeTmp('ee-gerb-subset-');
    const repMissingGerb = buildExportBundle({
      outputDir: outMissingGerb,
      source: 'live',
      requestedFormats: ['gerber', 'pdf'],
      payloads: [
        { format: 'pdf', fileName: 'schematic.pdf', base64: pdfB64 },
      ],
    });
    expect(repMissingGerb.ok).toBe(false);
    expect(repMissingGerb.errors.some((e) => /Missing Gerber \.zip/i.test(e))).toBe(true);
    expect(repMissingGerb.errors.some((e) => /Missing BOM CSV/i.test(e))).toBe(false);
    expect(repMissingGerb.errors.some((e) => /Missing Pick-and-Place/i.test(e))).toBe(false);
  });
});
