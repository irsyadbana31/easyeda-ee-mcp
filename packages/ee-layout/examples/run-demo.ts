import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { layoutSchematic, renderSchematicSvg } from '../src/index.js';
import { esp32S3SensorBoard } from './esp32-s3-sensor-board.js';

const here = dirname(fileURLToPath(import.meta.url));
const outPath = resolve(here, 'output/esp32-s3-sensor-board.svg');

const layout = layoutSchematic(esp32S3SensorBoard);
const svg = renderSchematicSvg(layout);

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, svg, 'utf8');

console.log('Generated SVG:', outPath);
console.log('Metrics:', JSON.stringify(layout.metrics, null, 2));
