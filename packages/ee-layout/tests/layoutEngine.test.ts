import { describe, expect, it } from 'vitest';
import { layoutSchematic, renderSchematicSvg } from '../src/index.js';
import { esp32S3SensorBoard } from '../examples/esp32-s3-sensor-board.js';

describe('EE Schematic Layout Engine & SVG Renderer', () => {
  it('lays out ESP32-S3 sensor board with zero overlaps, zero label collisions, and zero spaghetti wires', () => {
    const layout = layoutSchematic(esp32S3SensorBoard);

    expect(layout.metrics.allGridSnapped).toBe(true);
    expect(layout.metrics.componentOverlaps).toBe(0);
    expect(layout.metrics.labelCollisions).toBe(0);
    expect(layout.metrics.visualOverlaps).toBe(0);
    expect(layout.metrics.interBlockSpaghettiWires).toBe(0);
    expect(layout.metrics.blockCount).toBe(4);
    expect(layout.metrics.componentCount).toBe(19);

    // Every VCC/power symbol points UP, every GND points DOWN
    const vccs = layout.powerSymbols.filter((s) => s.kind === 'vcc');
    const gnds = layout.powerSymbols.filter((s) => s.kind === 'gnd');
    expect(vccs.length).toBeGreaterThan(0);
    expect(gnds.length).toBeGreaterThan(0);
    expect(vccs.every((s) => s.orientation === 'up')).toBe(true);
    expect(gnds.every((s) => s.orientation === 'down')).toBe(true);

    // Left-to-right signal flow across columns
    const usbBlock = layout.blocks.find((b) => b.id === 'usb_input')!;
    const mcuBlock = layout.blocks.find((b) => b.id === 'mcu_core')!;
    const sensorBlock = layout.blocks.find((b) => b.id === 'sensor_debug')!;
    expect(usbBlock.rect.x).toBeLessThan(mcuBlock.rect.x);
    expect(mcuBlock.rect.x).toBeLessThan(sensorBlock.rect.x);
  });

  it('renders valid SVG containing all blocks, component refs, and inter-block net labels', () => {
    const layout = layoutSchematic(esp32S3SensorBoard);
    const svg = renderSchematicSvg(layout);

    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg.trimEnd().endsWith('</svg>')).toBe(true);

    for (const block of esp32S3SensorBoard.blocks) {
      expect(svg).toContain(block.title.toUpperCase().replace(/&/g, '&amp;'));
      for (const comp of block.components) {
        expect(svg).toContain(comp.ref);
      }
    }

    for (const netName of ['I2C_SDA', 'I2C_SCL', 'USB_DP', 'USB_DM']) {
      expect(svg).toContain(netName);
    }
  });
});
