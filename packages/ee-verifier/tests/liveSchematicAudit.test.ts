import { describe, expect, it } from 'vitest';
import type { LiveSchematicSnapshot, SchematicBlueprint } from '@easyeda-ee-mcp/shared';
import { layoutSchematic, layoutToLiveSnapshot } from '../../ee-layout/src/index.js';
import { esp32S3SensorBoard } from '../../ee-layout/examples/esp32-s3-sensor-board.js';
import { auditLiveSchematic, verifySchematic } from '../src/index.js';

describe('EE Live Schematic Auditor & NC Net Rules', () => {
  it('flags NC net shorting in ERC while allowing explicit nc pins', () => {
    const bp: SchematicBlueprint = structuredClone(esp32S3SensorBoard);
    const mcu = bp.blocks.find((b) => b.id === 'mcu_core')!.components.find((c) => c.ref === 'U2')!;
    mcu.pins.push(
      { number: '24', name: 'NC1', side: 'right', electricalType: 'nc' },
      { number: '25', name: 'NC2', side: 'right', electricalType: 'nc' },
    );
    // Clean with explicit nc pins (not in any net)
    const cleanReport = verifySchematic(bp);
    expect(cleanReport.summary.passed).toBe(true);

    // Shorted via a shared "NC" net -> MUST fail with ERC_NC_NET_SHORT
    bp.nets.push({
      name: 'NC',
      kind: 'signal',
      connections: [
        { ref: 'U2', pin: '24' },
        { ref: 'U2', pin: '25' },
      ],
    });
    const badReport = verifySchematic(bp);
    expect(badReport.summary.passed).toBe(false);
    expect(badReport.diagnostics.some((d) => d.code === 'ERC_NC_NET_SHORT')).toBe(true);
  });

  it('rejects LapTimer-style pin-stub-soup schematic with Grade F and catches all anti-patterns', () => {
    const messySnapshot: LiveSchematicSnapshot = {
      sheet: { paper: 'A4', width: 1170, height: 830, originX: 0, originY: 0, yAxis: 'down' },
      components: [
        // 4 isolated horizontal 2-pin passives (pin-stub soup + horizontal power passives)
        {
          ref: 'C1',
          value: '100nF',
          x: 100,
          y: 100,
          pins: [
            { number: '1', name: '1', x: 80, y: 100 },
            { number: '2', name: '2', x: 120, y: 100 },
          ],
        },
        {
          ref: 'C2',
          value: '10uF',
          x: 100,
          y: 140,
          pins: [
            { number: '1', name: '1', x: 80, y: 140 },
            { number: '2', name: '2', x: 120, y: 140 },
          ],
        },
        {
          ref: 'R1',
          value: '10k',
          x: 100,
          y: 180,
          pins: [
            { number: '1', name: '1', x: 80, y: 180 },
            { number: '2', name: '2', x: 120, y: 180 },
          ],
        },
        {
          ref: 'R2',
          value: '470',
          x: 100,
          y: 220,
          pins: [
            { number: '1', name: '1', x: 80, y: 220 },
            { number: '2', name: '2', x: 120, y: 220 },
          ],
        },
        // MCU with 4 isolated GND stubs + 2 pins shorted to "NC" net
        {
          ref: 'U9',
          value: 'ESP32-C3-MINI-1',
          x: 300,
          y: 200,
          pins: [
            { number: '1', name: 'GND1', x: 280, y: 200 },
            { number: '2', name: 'GND2', x: 280, y: 220 },
            { number: '11', name: 'GND3', x: 280, y: 240 },
            { number: '14', name: 'GND4', x: 280, y: 260 },
            { number: '24', name: 'NC1', x: 360, y: 200 },
            { number: '25', name: 'NC2', x: 360, y: 220 },
          ],
        },
        // Test point overflowing outside A4 right edge (x=1250 > 1170)
        {
          ref: 'TP_3V3',
          value: 'TP',
          x: 1250,
          y: 300,
          pins: [{ number: '1', name: '1', x: 1250, y: 300 }],
        },
      ],
      wires: [
        { points: [80, 100, 50, 100], net: '+3V3' },
        { points: [120, 100, 150, 100], net: 'GND' },
        { points: [80, 140, 50, 140], net: '+3V3' },
        { points: [120, 140, 150, 140], net: 'GND' },
        { points: [80, 180, 50, 180], net: 'PREAMP_OUT' },
        { points: [120, 180, 150, 180], net: 'BPF_SUM' },
        { points: [80, 220, 50, 220], net: 'BPF_SUM' },
        { points: [120, 220, 150, 220], net: 'BPF_OUT' },
      ],
      netFlags: [],
      netPorts: [
        { net: '+3V3', x: 50, y: 100 },
        { net: 'GND', x: 150, y: 100 },
        { net: '+3V3', x: 50, y: 140 },
        { net: 'GND', x: 150, y: 140 },
        { net: 'PREAMP_OUT', x: 50, y: 180 },
        { net: 'BPF_SUM', x: 150, y: 180 },
        { net: 'BPF_SUM', x: 50, y: 220 },
        { net: 'BPF_OUT', x: 150, y: 220 },
        { net: 'GND', x: 280, y: 200 },
        { net: 'GND', x: 280, y: 220 },
        { net: 'GND', x: 280, y: 240 },
        { net: 'GND', x: 280, y: 260 },
        { net: 'NC', x: 360, y: 200 },
        { net: 'NC', x: 360, y: 220 },
      ],
      texts: [],
    };

    const report = auditLiveSchematic(messySnapshot);
    expect(report.passed).toBe(false);
    expect(report.grade).toBe('F');
    const codes = new Set(report.diagnostics.map((d) => d.code));
    expect(codes.has('SCH_PIN_STUB_SOUP')).toBe(true);
    expect(codes.has('SCH_HORIZONTAL_POWER_PASSIVE')).toBe(true);
    expect(codes.has('SCH_IC_GND_LABEL_WALL')).toBe(true);
    expect(codes.has('SCH_NC_NET_SHORT')).toBe(true);
    expect(codes.has('SCH_SHEET_OVERFLOW')).toBe(true);
  });

  it('passes EE Engine v2 clean layout snapshot with Grade A and score >= 95', () => {
    const layout = layoutSchematic(esp32S3SensorBoard);
    const snapshot = layoutToLiveSnapshot(layout);
    const report = auditLiveSchematic(snapshot);

    expect(report.passed).toBe(true);
    expect(report.grade).toBe('A');
    expect(report.score).toBeGreaterThanOrEqual(95);
    expect(report.errorCount).toBe(0);
    expect(report.metrics.isolatedPassiveIslands).toBe(0);
    expect(report.metrics.wireBodyCollisions).toBe(0);
    expect(report.metrics.fourWayJunctions).toBe(0);
    expect(report.metrics.sheetOverflows).toBe(0);
  });
});
