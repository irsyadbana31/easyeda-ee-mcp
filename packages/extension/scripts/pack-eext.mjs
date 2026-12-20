import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { deflateRawSync } from 'node:zlib';
import ts from 'typescript';

const here = dirname(fileURLToPath(import.meta.url));
const extRoot = resolve(here, '..');
const repoRoot = resolve(extRoot, '../..');
const distDir = resolve(extRoot, 'dist');
const bundleDir = resolve(distDir, 'bundle');
const bundleFile = resolve(bundleDir, 'index.js');
const outFile = resolve(distDir, 'easyeda-ee-mcp-bridge.eext');

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function transpileCjs(filePath) {
  const source = readFileSync(filePath, 'utf8');
  const res = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
      strict: true,
    },
  });
  return res.outputText;
}

function buildStandaloneCjsBundle() {
  const modules = {
    'shared/grid.js': transpileCjs(resolve(repoRoot, 'packages/shared/src/grid.ts')),
    'shared/bridgeProtocol.js': transpileCjs(resolve(repoRoot, 'packages/shared/src/bridgeProtocol.ts')),
    'shared/layoutIr.js': transpileCjs(resolve(repoRoot, 'packages/shared/src/layoutIr.ts')),
    'shared/liveSchematicTypes.js': transpileCjs(resolve(repoRoot, 'packages/shared/src/liveSchematicTypes.ts')),
    'shared/pcbBatchTypes.js': transpileCjs(resolve(repoRoot, 'packages/shared/src/pcbBatchTypes.ts')),
    'shared/pcbAuditTypes.js': transpileCjs(resolve(repoRoot, 'packages/shared/src/pcbAuditTypes.ts')),
    'shared/schBatchTypes.js': transpileCjs(resolve(repoRoot, 'packages/shared/src/schBatchTypes.ts')),

    'ee-layout/symbolGeometry.js': transpileCjs(resolve(repoRoot, 'packages/ee-layout/src/symbolGeometry.ts')),
    'ee-layout/subcircuitIdioms.js': transpileCjs(resolve(repoRoot, 'packages/ee-layout/src/subcircuitIdioms.ts')),
    'ee-layout/blockPlacer.js': transpileCjs(resolve(repoRoot, 'packages/ee-layout/src/blockPlacer.ts')),
    'ee-layout/labelPlacer.js': transpileCjs(resolve(repoRoot, 'packages/ee-layout/src/labelPlacer.ts')),
    'ee-layout/router.js': transpileCjs(resolve(repoRoot, 'packages/ee-layout/src/router.ts')),
    'ee-layout/coreLayout.js': transpileCjs(resolve(repoRoot, 'packages/ee-layout/src/coreLayout.ts')),

    'ee-verifier/layoutLint.js': transpileCjs(resolve(repoRoot, 'packages/ee-verifier/src/layoutLint.ts')),

    'ext/edaTypes.js': '// type-only',
    'ext/runtimeShim.js': transpileCjs(resolve(extRoot, 'src/runtimeShim.ts')),
    'ext/edaHelpers.js': transpileCjs(resolve(extRoot, 'src/edaHelpers.ts')),
    'ext/schematicHandlers.js': transpileCjs(resolve(extRoot, 'src/schematicHandlers.ts')),
    'ext/schBatchHandler.js': transpileCjs(resolve(extRoot, 'src/schBatchHandler.ts')),
    'ext/pcbBatchHandler.js': transpileCjs(resolve(extRoot, 'src/pcbBatchHandler.ts')),
    'ext/pcbGeometryHandler.js': transpileCjs(resolve(extRoot, 'src/pcbGeometryHandler.ts')),
    'ext/handlers.js': transpileCjs(resolve(extRoot, 'src/handlers.ts')),
    'ext/bridgeClient.js': transpileCjs(resolve(extRoot, 'src/bridgeClient.ts')),
    'ext/index.js': transpileCjs(resolve(extRoot, 'src/index.ts')),
  };

  const modEntries = Object.entries(modules)
    .map(
      ([id, code]) => `    ${JSON.stringify(id)}: function (require, module, exports) {\n${code}\n    }`,
    )
    .join(',\n');

  return `// Standalone CJS bundle for EasyEDA Pro Desktop (.eext)
(function (rootExports) {
  var __mods = {
${modEntries},
    "@easyeda-ee-mcp/shared": function (require, module, exports) {
      Object.assign(
        exports,
        require("shared/grid.js"),
        require("shared/bridgeProtocol.js"),
        require("shared/layoutIr.js"),
        require("shared/liveSchematicTypes.js"),
        require("shared/pcbBatchTypes.js"),
        require("shared/pcbAuditTypes.js"),
        require("shared/schBatchTypes.js")
      );
    },
    "@easyeda-ee-mcp/ee-layout": function (require, module, exports) {
      Object.assign(
        exports,
        require("ee-layout/coreLayout.js"),
        require("ee-layout/router.js"),
        require("ee-layout/blockPlacer.js"),
        require("ee-layout/labelPlacer.js"),
        require("ee-layout/symbolGeometry.js"),
        require("ee-layout/subcircuitIdioms.js")
      );
    },
    "@easyeda-ee-mcp/ee-verifier": function (require, module, exports) {
      Object.assign(exports, require("ee-verifier/layoutLint.js"));
    }
  };
  var __cache = {};
  function __resolve(fromId, reqId) {
    if (__mods[reqId]) return reqId;
    if (reqId.indexOf("./") === 0) {
      var dir = fromId.indexOf("/") >= 0 ? fromId.slice(0, fromId.indexOf("/")) : "ext";
      var cand = dir + "/" + reqId.slice(2);
      if (__mods[cand]) return cand;
    }
    throw new Error("Cannot find bundled module: " + reqId + " (from " + fromId + ")");
  }
  function __reqFrom(fromId) {
    return function (reqId) {
      var resolved = __resolve(fromId, reqId);
      if (__cache[resolved]) return __cache[resolved].exports;
      var m = { exports: {} };
      __cache[resolved] = m;
      __mods[resolved](__reqFrom(resolved), m, m.exports);
      return m.exports;
    };
  }
  var entry = __reqFrom("ext/index.js")("ext/index.js");
  entry.__layoutFromValidatedBlueprint = __reqFrom("ee-layout/coreLayout.js")("ee-layout/coreLayout.js").layoutFromValidatedBlueprint;
  Object.assign(rootExports, entry);
})(typeof module !== "undefined" && module.exports ? module.exports : (this.easyedaEeMcpBridge = {}));
`;
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.zipPath, 'utf8');
    const compressed = deflateRawSync(entry.data);
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

mkdirSync(bundleDir, { recursive: true });
const bundleCode = buildStandaloneCjsBundle();

// Smoke-verify standalone CJS bundle + pure-TS layout engine in isolated VM
const sandbox = {
  module: { exports: {} },
  exports: {},
  console,
  setTimeout,
  clearTimeout,
  Buffer,
};
runInNewContext(bundleCode, sandbox);
if (typeof sandbox.module.exports.eeMcpConnect !== 'function') {
  throw new Error('Bundle smoke check failed: eeMcpConnect missing');
}
const smokeLayout = sandbox.module.exports.__layoutFromValidatedBlueprint({
  title: 'Smoke',
  revision: '1.0',
  blocks: [
    {
      id: 'b1',
      title: 'Block 1',
      role: 'power',
      components: [
        {
          ref: 'R1',
          kind: 'resistor',
          value: '10k',
          pins: [
            { number: '1', name: '1', side: 'top', electricalType: 'passive' },
            { number: '2', name: '2', side: 'bottom', electricalType: 'passive' },
          ],
        },
      ],
    },
  ],
  nets: [],
});
if (!smokeLayout || smokeLayout.components.length !== 1) {
  throw new Error('Bundle smoke check failed: __layoutFromValidatedBlueprint failed');
}

writeFileSync(bundleFile, bundleCode, 'utf8');

const entries = [
  {
    zipPath: 'extension.json',
    data: readFileSync(resolve(extRoot, 'extension.json')),
  },
  {
    zipPath: 'dist/index.js',
    data: Buffer.from(bundleCode, 'utf8'),
  },
];

const zipBuf = buildZip(entries);
writeFileSync(outFile, zipBuf);
console.log(
  `Packed standalone CJS .eext (${entries.length} files, ${zipBuf.length} bytes) -> ${outFile}`,
);
