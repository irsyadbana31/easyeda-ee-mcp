import { describe, expect, it } from 'vitest';
import { diffPadsNetlistAgainstPcbPads } from '../src/index.js';
import type { PcbLivePadGeometry } from '@easyeda-ee-mcp/shared';

function makePad(
  componentRef: string,
  padNumber: string,
  net?: string,
): PcbLivePadGeometry {
  return {
    componentRef,
    padNumber,
    net,
    layer: 'top',
    xMil: 100,
    yMil: 100,
    widthMil: 20,
    heightMil: 20,
    rotationDeg: 0,
    shape: 'rect',
  };
}

describe('compound pad name parity normalization (USBC1)', () => {
  it('expands PCB compound pad token when all split pins exist in schematic .asc', () => {
    const asc = `
*NET*
*SIGNAL* GND
USBC1.A1 USBC1.B12 U1.1
*SIGNAL* VBUS
USBC1.A4 USBC1.B9 U1.2
*END*
`;
    const pcbPads = [
      makePad('USBC1', 'A1_B12', 'GND'),
      makePad('USBC1', 'A4/B9', 'VBUS'),
      makePad('U1', '1', 'GND'),
      makePad('U1', '2', 'VBUS'),
    ];
    const res = diffPadsNetlistAgainstPcbPads(asc, pcbPads);
    expect(res.parity.matched).toBe(true);
    expect(res.diagnostics).toHaveLength(0);
    expect(res.parity.compoundPadsExpanded).toEqual([
      'USBC1.A1_B12->[A1,B12]',
      'USBC1.A4/B9->[A4,B9]',
    ]);
  });

  it('expands schematic compound pad token symmetrically when split pins exist on PCB', () => {
    const asc = `
*NET*
*SIGNAL* GND
USBC1.A1+B12 U1.1
*END*
`;
    const pcbPads = [
      makePad('USBC1', 'A1', 'GND'),
      makePad('USBC1', 'B12', 'GND'),
      makePad('U1', '1', 'GND'),
    ];
    const res = diffPadsNetlistAgainstPcbPads(asc, pcbPads);
    expect(res.parity.matched).toBe(true);
    expect(res.diagnostics).toHaveLength(0);
    expect(res.parity.compoundPadsExpanded).toEqual(['USBC1.A1+B12->[A1,B12]']);
  });

  it('fails closed when not all split sub-tokens exist in counterpart netlist', () => {
    const asc = `
*NET*
*SIGNAL* GND
USBC1.A1 U1.1
*END*
`;
    const pcbPads = [
      makePad('USBC1', 'A1_B12', 'GND'),
      makePad('U1', '1', 'GND'),
    ];
    const res = diffPadsNetlistAgainstPcbPads(asc, pcbPads);
    expect(res.parity.matched).toBe(false);
    expect(res.parity.compoundPadsExpanded).toBeUndefined();
    expect(res.diagnostics.some((d) => d.code === 'PCB_SCH_NETLIST_MISMATCH')).toBe(true);
  });

  it('keeps genuine net mismatch as error even after expanding compound pad', () => {
    const asc = `
*NET*
*SIGNAL* GND
USBC1.A1 U1.1
*SIGNAL* VBUS
USBC1.B12 U1.2
*END*
`;
    const pcbPads = [
      makePad('USBC1', 'A1_B12', 'GND'),
      makePad('U1', '1', 'GND'),
      makePad('U1', '2', 'VBUS'),
    ];
    const res = diffPadsNetlistAgainstPcbPads(asc, pcbPads);
    expect(res.parity.matched).toBe(false);
    expect(res.diagnostics.some((d) => d.code === 'PCB_SCH_NETLIST_SHORT')).toBe(true);
  });

  it('expands separator-less Board A USBC1 tokens (A1B12, B1A12, A4B9, B4A9) symmetrically', () => {
    const asc = `
*NET*
*SIGNAL* GND
USBC1.A1B12 USBC1.B1A12 U1.1
*SIGNAL* +5V_USB
USBC1.A4B9 USBC1.B4A9 U1.2
*END*
`;
    const pcbPads = [
      makePad('USBC1', 'A1', 'GND'),
      makePad('USBC1', 'B12', 'GND'),
      makePad('USBC1', 'B1', 'GND'),
      makePad('USBC1', 'A12', 'GND'),
      makePad('USBC1', 'A4', '+5V_USB'),
      makePad('USBC1', 'B9', '+5V_USB'),
      makePad('USBC1', 'B4', '+5V_USB'),
      makePad('USBC1', 'A9', '+5V_USB'),
      makePad('U1', '1', 'GND'),
      makePad('U1', '2', '+5V_USB'),
    ];
    const res = diffPadsNetlistAgainstPcbPads(asc, pcbPads);
    expect(res.parity.matched).toBe(true);
    expect(res.diagnostics).toHaveLength(0);
    expect(res.parity.compoundPadsExpanded).toEqual([
      'USBC1.A1B12->[A1,B12]',
      'USBC1.A4B9->[A4,B9]',
      'USBC1.B1A12->[B1,A12]',
      'USBC1.B4A9->[B4,A9]',
    ]);
  });

  it('keeps unknown separator-less compound token (A1B99) fail-closed', () => {
    const asc = `
*NET*
*SIGNAL* GND
USBC1.A1B99 U1.1
*END*
`;
    const pcbPads = [
      makePad('USBC1', 'A1', 'GND'),
      makePad('USBC1', 'B12', 'GND'),
      makePad('U1', '1', 'GND'),
    ];
    const res = diffPadsNetlistAgainstPcbPads(asc, pcbPads);
    expect(res.parity.matched).toBe(false);
    expect(res.parity.compoundPadsExpanded).toBeUndefined();
  });
});
