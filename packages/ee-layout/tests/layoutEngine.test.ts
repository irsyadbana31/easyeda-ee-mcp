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

  it('layouts multi-stage analog + divider + feedback + ganged GND bus + NC pins with Grade-A metrics', () => {
    const bp = {
      title: 'LapTimer Analog & MCU Stage',
      revision: '2.0',
      paper: 'auto' as const,
      blocks: [
        {
          id: 'analog_fe',
          title: '125kHz Tank, Preamp, MFB BPF & Comparator',
          role: 'input' as const,
          components: [
            {
              ref: 'L1',
              kind: 'inductor' as const,
              value: '470uH',
              roleHint: 'main' as const,
              pins: [
                { number: '1', name: 'IN', side: 'left' as const, electricalType: 'passive' as const },
                { number: '2', name: 'OUT', side: 'right' as const, electricalType: 'output' as const },
              ],
            },
            {
              ref: 'U8',
              kind: 'ic' as const,
              value: 'MCP6022',
              roleHint: 'main' as const,
              pins: [
                { number: '3', name: 'IN+', side: 'left' as const, electricalType: 'input' as const },
                { number: '2', name: 'IN-', side: 'left' as const, electricalType: 'input' as const },
                { number: '1', name: 'OUT', side: 'right' as const, electricalType: 'output' as const },
                { number: '8', name: 'VCC', side: 'top' as const, electricalType: 'power_in' as const },
                { number: '4', name: 'GND', side: 'bottom' as const, electricalType: 'gnd' as const },
              ],
            },
            {
              ref: 'R_FB',
              kind: 'resistor' as const,
              value: '100k',
              roleHint: 'feedback' as const,
              pins: [
                { number: '1', name: '1', side: 'left' as const, electricalType: 'passive' as const },
                { number: '2', name: '2', side: 'right' as const, electricalType: 'passive' as const },
              ],
            },
            {
              ref: 'R_TOP',
              kind: 'resistor' as const,
              value: '10k',
              roleHint: 'divider_top' as const,
              pins: [
                { number: '1', name: '1', side: 'top' as const, electricalType: 'passive' as const },
                { number: '2', name: '2', side: 'bottom' as const, electricalType: 'passive' as const },
              ],
            },
            {
              ref: 'R_BOT',
              kind: 'resistor' as const,
              value: '10k',
              roleHint: 'divider_bottom' as const,
              pins: [
                { number: '1', name: '1', side: 'top' as const, electricalType: 'passive' as const },
                { number: '2', name: '2', side: 'bottom' as const, electricalType: 'passive' as const },
              ],
            },
            {
              ref: 'C_D1',
              kind: 'capacitor' as const,
              value: '100nF',
              roleHint: 'decoupling' as const,
              pins: [
                { number: '1', name: '1', side: 'top' as const, electricalType: 'passive' as const },
                { number: '2', name: '2', side: 'bottom' as const, electricalType: 'passive' as const },
              ],
            },
            {
              ref: 'C_D2',
              kind: 'capacitor' as const,
              value: '10uF',
              roleHint: 'decoupling' as const,
              pins: [
                { number: '1', name: '1', side: 'top' as const, electricalType: 'passive' as const },
                { number: '2', name: '2', side: 'bottom' as const, electricalType: 'passive' as const },
              ],
            },
          ],
        },
        {
          id: 'mcu',
          title: 'ESP32-C3-MINI-1 Core',
          role: 'processing' as const,
          components: [
            {
              ref: 'U9',
              kind: 'ic' as const,
              value: 'ESP32-C3-MINI-1',
              roleHint: 'main' as const,
              pins: [
                { number: '3', name: '3V3', side: 'top' as const, electricalType: 'power_in' as const },
                { number: '12', name: 'DET_IN', side: 'left' as const, electricalType: 'input' as const },
                { number: '24', name: 'NC1', side: 'right' as const, electricalType: 'nc' as const },
                { number: '25', name: 'NC2', side: 'right' as const, electricalType: 'nc' as const },
                { number: '36', name: 'GND1', side: 'bottom' as const, electricalType: 'gnd' as const },
                { number: '37', name: 'GND2', side: 'bottom' as const, electricalType: 'gnd' as const },
                { number: '38', name: 'GND3', side: 'bottom' as const, electricalType: 'gnd' as const },
                { number: '39', name: 'GND4', side: 'bottom' as const, electricalType: 'gnd' as const },
              ],
            },
          ],
        },
      ],
      nets: [
        { name: '+3V3', kind: 'power' as const, connections: [{ ref: 'U8', pin: 'VCC' }, { ref: 'R_TOP', pin: '1' }, { ref: 'C_D1', pin: '1' }, { ref: 'C_D2', pin: '1' }, { ref: 'U9', pin: '3V3' }] },
        { name: 'GND', kind: 'gnd' as const, connections: [{ ref: 'U8', pin: 'GND' }, { ref: 'R_BOT', pin: '2' }, { ref: 'C_D1', pin: '2' }, { ref: 'C_D2', pin: '2' }, { ref: 'U9', pin: '36' }, { ref: 'U9', pin: '37' }, { ref: 'U9', pin: '38' }, { ref: 'U9', pin: '39' }] },
        { name: 'TANK_SIG', kind: 'signal' as const, connections: [{ ref: 'L1', pin: 'OUT' }, { ref: 'U8', pin: 'IN+' }] },
        { name: 'VREF', kind: 'signal' as const, connections: [{ ref: 'R_TOP', pin: '2' }, { ref: 'R_BOT', pin: '1' }, { ref: 'U8', pin: 'IN-' }, { ref: 'R_FB', pin: '1' }] },
        { name: 'PREAMP_OUT', kind: 'signal' as const, connections: [{ ref: 'U8', pin: 'OUT' }, { ref: 'R_FB', pin: '2' }, { ref: 'U9', pin: 'DET_IN' }] },
      ],
    };

    const layout = layoutSchematic(bp);
    expect(layout.metrics.componentOverlaps).toBe(0);
    expect(layout.metrics.wireBodyCollisions).toBe(0);
    expect(layout.metrics.fourWayJunctions).toBe(0);
    expect(layout.metrics.isolatedPassiveIslands).toBe(0);
    expect(layout.metrics.sheetOverflows).toBe(0);

    // Multi-stage L1 (stage 0) sits strictly left of U8 (stage 1)
    const l1 = layout.components.find((c) => c.ref === 'L1')!;
    const u8 = layout.components.find((c) => c.ref === 'U8')!;
    expect(l1.body.x).toBeLessThan(u8.body.x);

    // Feedback bridge R_FB sits above U8
    const rfb = layout.components.find((c) => c.ref === 'R_FB')!;
    expect(rfb.body.y).toBeLessThan(u8.body.y);

    // Voltage divider R_TOP directly above R_BOT
    const rtop = layout.components.find((c) => c.ref === 'R_TOP')!;
    const rbot = layout.components.find((c) => c.ref === 'R_BOT')!;
    expect(rtop.body.x).toBe(rbot.body.x);
    expect(rtop.body.y).toBeLessThan(rbot.body.y);

    // 4 GND pins on U9 ganged into 1 single GND symbol (not 4!)
    const u9 = layout.components.find((c) => c.ref === 'U9')!;
    const u9GndFlags = layout.powerSymbols.filter(
      (ps) => ps.kind === 'gnd' && ps.x >= u9.body.x && ps.x <= u9.body.x + u9.body.width,
    );
    expect(u9GndFlags.length).toBe(1);

    // Explicit No-Connect flags emitted for NC1 & NC2
    expect(layout.noConnects).toHaveLength(2);
  });
});
