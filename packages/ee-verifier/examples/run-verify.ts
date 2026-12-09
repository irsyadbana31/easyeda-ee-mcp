import { esp32S3SensorBoard } from '../../ee-layout/examples/esp32-s3-sensor-board.js';
import { formatVerificationReport, verifySchematic } from '../src/index.js';

const report = verifySchematic(esp32S3SensorBoard);
console.log(formatVerificationReport(report));
if (!report.summary.passed) {
  process.exitCode = 1;
}
