import { describe, expect, it } from 'vitest';
import type { PcbLivePadGeometry, PinContract, SchematicBlueprint } from '@easyeda-ee-mcp/shared';
import {
  diffPadsNetlistAgainstPcbPads,
  runLivePinContractChecks,
  verifySchematic,
} from '../src/index.js';

function makeMinimalBp(): SchematicBlueprint {
  return {
    title: 'PinContract Test',
    revision: '1.0',
    blocks: [
      {
        id: 'core',
        title: 'Core',
        role: 'processing',
        components: [
          {
            ref: 'U1',
            kind: 'ic',
            value: 'ESP32-TEST',
            pins: [
              { number: '1', name: 'VDD', side: 'top', electricalType: 'power_in' },
              { number: '2', name: 'GND', side: 'bottom', electricalType: 'gnd' },
              { number: '3', name: 'EN', side: 'left', electricalType: 'input' },
              { number: '4', name: 'NC1', side: 'right', electricalType: 'nc', noConnect: true },
              { number: '5', name: 'GPIO9', side: 'right', electricalType: 'bidirectional' },
            ],
          },
          {
            ref: 'C1',
            kind: 'capacitor',
            value: '100nF',
            roleHint: 'decoupling',
            pins: [
              { number: '1', name: '1', side: 'top', electricalType: 'passive' },
              { number: '2', name: '2', side: 'bottom', electricalType: 'passive' },
            ],
          },
          {
            ref: 'R1',
            kind: 'resistor',
            value: '10k',
            roleHint: 'pullup',
            pins: [
              { number: '1', name: '1', side: 'top', electricalType: 'passive' },
              { number: '2', name: '2', side: 'bottom', electricalType: 'passive' },
            ],
          },
        ],
      },
    ],
    nets: [
      { name: '+3V3', kind: 'power', connections: [{ ref: 'U1', pin: '1' }, { ref: 'C1', pin: '1' }, { ref: 'R1', pin: '1' }] },
      { name: 'GND', kind: 'gnd', connections: [{ ref: 'U1', pin: '2' }, { ref: 'C1', pin: '2' }] },
      { name: 'EN_SIG', kind: 'signal', connections: [{ ref: 'U1', pin: '3' }, { ref: 'R1', pin: '2' }] },
      { name: 'BTN_IO', kind: 'signal', connections: [{ ref: 'U1', pin: '5' }] },
    ],
  };
}

describe('Phase 13.1.2 — Opsi B pinContract & PADS .asc <-> PCB pad parity', () => {
  it('passes cleanly when schematic satisfies verified datasheet pinContract', () => {
    const bp = makeMinimalBp();
    const contract: PinContract = {
      ref: 'U1',
      partNumber: 'ESP32-TEST',
      sourceDoc: 'esp32_ds_v4.pdf',
      verifiedBy: 'user-acc-2026-12-21',
      pins: [
        { pin: '1', name: 'VDD', electricalType: 'power_in', mustConnectNetPattern: '3V3', requiresDecoupling: true, maxVoltageV: 3.6, datasheetPage: 'p.10' },
        { pin: '2', name: 'GND', electricalType: 'gnd', mustConnectNetPattern: '^GND$', datasheetPage: 'p.10' },
        { pin: '3', name: 'EN', aliases: ['CHIP_PU'], electricalType: 'input', requiresPull: 'up', datasheetPage: 'p.11' },
        { pin: '4', name: 'NC1', electricalType: 'nc', ncOnly: true, datasheetPage: 'p.11' },
        { pin: '5', name: 'GPIO9', electricalType: 'io', forbiddenNetPattern: '^GND$', datasheetPage: 'p.12' },
      ],
    };

    const report = verifySchematic(bp, { includeLayoutLint: false, pinContracts: [contract] });
    expect(report.summary.checksRun).toContain('pin_contract');
    expect(report.diagnostics.filter((d) => d.code.startsWith('PIN_CONTRACT_'))).toHaveLength(0);
  });

  it('catches name mismatch, type mismatch, NC connected, forbidden/must net, missing pull/decoupling, voltage exceeded, and unverified source', () => {
    const bp = makeMinimalBp();
    // Connect VDD to 5V (exceeds 3.6V), remove C1/R1, connect NC1 to BTN_IO, rename pin 5 to GPIO8, tie EN to GND
    bp.nets = [
      { name: '+5V', kind: 'power', connections: [{ ref: 'U1', pin: '1' }] },
      { name: 'GND', kind: 'gnd', connections: [{ ref: 'U1', pin: '2' }, { ref: 'U1', pin: '3' }] },
      { name: 'BTN_IO', kind: 'signal', connections: [{ ref: 'U1', pin: '4' }, { ref: 'U1', pin: '5' }] },
    ];
    const u1 = bp.blocks[0].components[0];
    u1.pins[4].name = 'GPIO8';
    u1.pins[4].electricalType = 'power_out';

    const contract: PinContract = {
      ref: 'U1',
      partNumber: 'ESP32-TEST',
      sourceDoc: 'esp32_ds_v4.pdf',
      pins: [
        { pin: '1', name: 'VDD', electricalType: 'power_in', requiresDecoupling: true, maxVoltageV: 3.6, datasheetPage: 'p.10' },
        { pin: '3', name: 'EN', electricalType: 'input', requiresPull: 'up', forbiddenNetPattern: '^GND$', datasheetPage: 'p.11' },
        { pin: '4', name: 'NC1', electricalType: 'nc', ncOnly: true, datasheetPage: 'p.11' },
        { pin: '5', name: 'GPIO9', electricalType: 'io', mustConnectNetPattern: '^STRAP_', datasheetPage: 'p.12' },
      ],
    };

    const report = verifySchematic(bp, { includeLayoutLint: false, pinContracts: [contract] });
    const codes = new Set(report.diagnostics.map((d) => d.code));
    expect(codes.has('PIN_CONTRACT_UNVERIFIED_SOURCE')).toBe(true);
    expect(codes.has('PIN_CONTRACT_VOLTAGE_EXCEEDED')).toBe(true);
    expect(codes.has('PIN_CONTRACT_DECOUPLING_MISSING')).toBe(true);
    expect(codes.has('PIN_CONTRACT_PULL_MISSING')).toBe(true);
    expect(codes.has('PIN_CONTRACT_NET_VIOLATION')).toBe(true);
    expect(codes.has('PIN_CONTRACT_NC_CONNECTED')).toBe(true);
    expect(codes.has('PIN_CONTRACT_NAME_MISMATCH')).toBe(true);
    expect(codes.has('PIN_CONTRACT_TYPE_MISMATCH')).toBe(true);
    expect(report.summary.passed).toBe(false);
  });

  it('cross-checks live schematic symbol pinout against pinContracts', () => {
    const diags = runLivePinContractChecks(
      [
        {
          ref: 'U1',
          value: 'ESP32-TEST',
          x: 0,
          y: 0,
          pins: [{ number: '1', name: 'GND', x: 0, y: 0 }],
        },
      ],
      [
        {
          ref: 'U1',
          partNumber: 'ESP32-TEST',
          sourceDoc: 'ds.pdf',
          verifiedBy: 'acc',
          pins: [
            { pin: '1', name: 'VDD', datasheetPage: 'p.4' },
            { pin: '2', name: 'EN', datasheetPage: 'p.4' },
          ],
        },
      ],
    );
    expect(diags.map((d) => d.code).sort()).toEqual([
      'PIN_CONTRACT_NAME_MISMATCH',
      'PIN_CONTRACT_PIN_MISSING',
    ]);
  });

  it('detects exact match, merged short, split net, missing/extra pins, and unassigned pads in .asc vs PCB pad parity', () => {
    const asc = [
      '*NET*',
      '*SIGNAL* VCC',
      'U1.1 C1.1',
      '*SIGNAL* GND',
      'U1.2 C1.2 MH1.1',
      '*END*',
    ].join('\n');

    const basePad = (componentRef: string, padNumber: string, net?: string): PcbLivePadGeometry => ({
      componentRef,
      padNumber,
      ...(net ? { net } : {}),
      layer: 'top',
      xMil: 0,
      yMil: 0,
      widthMil: 20,
      heightMil: 20,
      rotationDeg: 0,
      shape: 'rect',
    });

    // 1. Exact match ignoring MH1
    const okRes = diffPadsNetlistAgainstPcbPads(
      asc,
      [
        basePad('U1', '1', 'VCC'),
        basePad('C1', '1', 'VCC'),
        basePad('U1', '2', 'GND'),
        basePad('C1', '2', 'GND'),
        basePad('MH1', '1'),
      ],
      ['MH1'],
    );
    expect(okRes.parity.matched).toBe(true);
    expect(okRes.diagnostics).toHaveLength(0);
    expect(okRes.parity.note).toBe('pad_net_assignment_only_not_copper_continuity');

    // 2. Merged short: VCC and GND collapsed into one PCB net
    const shortRes = diffPadsNetlistAgainstPcbPads(
      asc,
      [
        basePad('U1', '1', 'SHORTED'),
        basePad('C1', '1', 'SHORTED'),
        basePad('U1', '2', 'SHORTED'),
        basePad('C1', '2', 'SHORTED'),
      ],
      ['MH1'],
    );
    expect(shortRes.parity.matched).toBe(false);
    expect(shortRes.diagnostics.some((d) => d.code === 'PCB_SCH_NETLIST_SHORT')).toBe(true);

    // 3. Split + missing/unassigned + extra pin
    const splitRes = diffPadsNetlistAgainstPcbPads(
      asc,
      [
        basePad('U1', '1', 'VCC_A'),
        basePad('C1', '1', 'VCC_B'),
        basePad('U1', '2', 'GND'),
        basePad('C1', '2'), // unassigned
        basePad('TP1', '1', 'GND'), // extra pin
      ],
      ['MH1'],
    );
    const codes = new Set(splitRes.diagnostics.map((d) => d.code));
    expect(codes.has('PCB_SCH_NETLIST_SPLIT')).toBe(true);
    expect(codes.has('PCB_SCH_NETLIST_MISMATCH')).toBe(true);
    expect(splitRes.parity.unassignedPcbPads).toEqual(['C1.2']);
  });
});
