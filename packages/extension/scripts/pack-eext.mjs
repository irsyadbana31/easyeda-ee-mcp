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

// Standard CRC-32 table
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
  const sharedProtocolCode = transpileCjs(
    resolve(repoRoot, 'packages/shared/src/bridgeProtocol.ts'),
  );
  const sharedGridCode = transpileCjs(
    resolve(repoRoot, 'packages/shared/src/layoutIr.ts'),
  );
  const routerCode = transpileCjs(
    resolve(repoRoot, 'packages/ee-layout/src/router.ts'),
  );
  const handlersCode = transpileCjs(resolve(extRoot, 'src/handlers.ts'));
  const shimCode = transpileCjs(resolve(extRoot, 'src/runtimeShim.ts'));
  const clientCode = transpileCjs(resolve(extRoot, 'src/bridgeClient.ts'));
  const indexCode = transpileCjs(resolve(extRoot, 'src/index.ts'));

  return `// Standalone CJS bundle for EasyEDA Pro Desktop (.eext)
(function (rootExports) {
  var __mods = {
    "@easyeda-ee-mcp/shared": function (require, module, exports) {
      var __p = { exports: {} };
      (function (module, exports) {
${sharedProtocolCode}
      })(__p, __p.exports);
      var __g = { exports: {} };
      (function (module, exports) {
${sharedGridCode}
      })(__g, __g.exports);
      Object.assign(exports, __p.exports, __g.exports);
    },
    "@easyeda-ee-mcp/ee-layout": function (require, module, exports) {
${routerCode}
    },
    "./edaTypes.js": function (require, module, exports) {
      // Type-only module
    },
    "./handlers.js": function (require, module, exports) {
${handlersCode}
    },
    "./runtimeShim.js": function (require, module, exports) {
${shimCode}
    },
    "./bridgeClient.js": function (require, module, exports) {
${clientCode}
    },
    "./index.js": function (require, module, exports) {
${indexCode}
    }
  };
  var __cache = {};
  function __req(id) {
    if (__cache[id]) return __cache[id].exports;
    var fn = __mods[id];
    if (!fn) {
      throw new Error("Cannot find bundled module: " + id);
    }
    var m = { exports: {} };
    __cache[id] = m;
    fn(__req, m, m.exports);
    return m.exports;
  }
  var entry = __req("./index.js");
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

// Smoke-verify that the standalone CJS bundle loads cleanly in an isolated VM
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
