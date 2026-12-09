import { describe, expect, it } from 'vitest';
import type { SchematicBlueprint } from '@easyeda-ee-mcp/shared';
import { esp32S3SensorBoard } from '../../ee-layout/examples/esp32-s3-sensor-board.js';
import { parseFarads, parseOhms, verifySchematic } from '../src/index.js';

function cloneBoard(): SchematicBlueprint {
  return structuredClone(esp32S3SensorBoard);
}

describe('Value Parsers', () => {
  it('parses resistor values in standard and European notations', () => {
    expect(parseOhms('5.1k')).toBe(5100);
    expect(parseOhms('4.7kΩ')).toBe(4700);
    expect(parseOhms('2k2')).toBe(2200);
    expect(parseOhms('470R')).toBe(470);
    expect(parseOhms('1M')).toBe(1_000_000);
    expect(parseOhms('0R')).toBe(0);
    expect(parseOhms('bad')).toBeNull();
  });

  it('parses capacitor values', () => {
    expect(parseFarads('100nF')).toBeCloseTo(1e-7);
    expect(parseFarads('0.1uF')).toBeCloseTo(1e-7);
    expect(parseFarads('10µF')).toBeCloseTo(1e-5);
    expect(parseFarads('22pF')).toBeCloseTo(2.2e-11);
    expect(parseFarads('bad')).toBeNull();
  });
});

describe('EE Schematic Verifier', () => {
  it('passes ESP32-S3 reference board with 0 errors and 0 warnings', () => {
    const report = verifySchematic(esp32S3SensorBoard);
    expect(report.summary.passed).toBe(true);
    expect(report.summary.errorCount).toBe(0);
    expect(report.summary.warningCount).toBe(0);
    expect(report.diagnostics).toHaveLength(0);
  });

  it('catches missing USB-C CC pull-down resistor', () => {
    const bp = cloneBoard();
    const cc2 = bp.nets.find((n) => n.name === 'USB_CC2')!;
    cc2.connections = cc2.connections.filter((c) => c.ref !== 'R2');

    const report = verifySchematic(bp);
    expect(report.summary.passed).toBe(false);
    expect(report.diagnostics.some((d) => d.code === 'ASSERT_USBC_CC_PULLDOWN')).toBe(true);
  });

  it('catches wrong USB-C CC resistor value (100k instead of 5.1k)', () => {
    const bp = cloneBoard();
    const usbBlock = bp.blocks.find((b) => b.id === 'usb_input')!;
    const r1 = usbBlock.components.find((c) => c.ref === 'R1')!;
    r1.value = '100k';

    const report = verifySchematic(bp);
    expect(report.summary.passed).toBe(false);
    expect(report.diagnostics.some((d) => d.code === 'ASSERT_USBC_CC_PULLDOWN')).toBe(true);
  });

  it('catches missing I2C pull-up resistor', () => {
    const bp = cloneBoard();
    const sda = bp.nets.find((n) => n.name === 'I2C_SDA')!;
    sda.connections = sda.connections.filter((c) => c.ref !== 'R5');

    const report = verifySchematic(bp);
    expect(report.diagnostics.some((d) => d.code === 'ASSERT_I2C_PULLUP')).toBe(true);
  });

  it('catches missing IC decoupling capacitor in block', () => {
    const bp = cloneBoard();
    const mcuBlock = bp.blocks.find((b) => b.id === 'mcu_core')!;
    mcuBlock.components = mcuBlock.components.filter((c) => c.ref !== 'C5');
    for (const net of bp.nets) {
      net.connections = net.connections.filter((c) => c.ref !== 'C5');
    }

    const report = verifySchematic(bp);
    expect(report.diagnostics.some((d) => d.code === 'ASSERT_IC_DECOUPLING')).toBe(true);
  });

  it('catches LED wired directly between power and GND without current-limiting resistor', () => {
    const bp = cloneBoard();
    const pwrNet = bp.nets.find((n) => n.name === '+3V3')!;
    const ledNet = bp.nets.find((n) => n.name === 'PWR_LED_K')!;
    ledNet.connections = ledNet.connections.filter((c) => c.ref !== 'LED1');
    pwrNet.connections.push({ ref: 'LED1', pin: 'A' });

    const report = verifySchematic(bp);
    expect(report.summary.passed).toBe(false);
    expect(report.diagnostics.some((d) => d.code === 'ASSERT_LED_CURRENT_LIMIT')).toBe(true);
  });

  it('catches unconnected critical input pin', () => {
    const bp = cloneBoard();
    const enNet = bp.nets.find((n) => n.name === 'MCU_EN')!;
    enNet.connections = enNet.connections.filter((c) => c.ref !== 'U2');

    const report = verifySchematic(bp);
    expect(report.summary.passed).toBe(false);
    expect(
      report.diagnostics.some(
        (d) => d.code === 'ERC_UNCONNECTED_PIN' && d.refs?.includes('U2'),
      ),
    ).toBe(true);
  });

  it('catches power-to-GND short', () => {
    const bp = cloneBoard();
    const pwrNet = bp.nets.find((n) => n.name === '+3V3')!;
    pwrNet.connections.push({ ref: 'U2', pin: 'GND' });

    const report = verifySchematic(bp);
    expect(report.summary.passed).toBe(false);
    expect(report.diagnostics.some((d) => d.code === 'ERC_POWER_GND_SHORT')).toBe(true);
  });

  it('catches output contention (two output pins driving same net)', () => {
    const bp = cloneBoard();
    const txNet = bp.nets.find((n) => n.name === 'UART_TX')!;
    // J2.TX is normally input; change it to output to simulate contention
    const sensorBlock = bp.blocks.find((b) => b.id === 'sensor_debug')!;
    const j2 = sensorBlock.components.find((c) => c.ref === 'J2')!;
    j2.pins.find((p) => p.name === 'TX')!.electricalType = 'output';

    expect(txNet.connections.length).toBe(2);
    const report = verifySchematic(bp);
    expect(report.summary.passed).toBe(false);
    expect(report.diagnostics.some((d) => d.code === 'ERC_OUTPUT_CONTENTION')).toBe(true);
  });

  it('catches unknown component ref in netlist', () => {
    const bp = cloneBoard();
    bp.nets[0].connections.push({ ref: 'U99', pin: '1' });

    const report = verifySchematic(bp);
    expect(report.summary.passed).toBe(false);
    expect(report.diagnostics.some((d) => d.code === 'ERC_UNKNOWN_REF_OR_PIN')).toBe(true);
  });
});
