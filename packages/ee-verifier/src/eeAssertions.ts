import type {
  ComponentDef,
  NetDef,
  PinDef,
  SchematicBlueprint,
  VerificationDiagnostic,
} from '@easyeda-ee-mcp/shared';
import { parseOhms } from './valueParser.js';

interface CompRecord {
  comp: ComponentDef;
  blockId: string;
}

function findPin(comp: ComponentDef, pinId: string): PinDef | undefined {
  return comp.pins.find((p) => p.number === pinId || p.name === pinId);
}

export function runEeAssertions(bp: SchematicBlueprint): VerificationDiagnostic[] {
  const diagnostics: VerificationDiagnostic[] = [];

  const compMap = new Map<string, CompRecord>();
  for (const block of bp.blocks) {
    for (const comp of block.components) {
      compMap.set(comp.ref, { comp, blockId: block.id });
    }
  }

  // Map ref::pinNumber -> NetDef
  const pinToNet = new Map<string, NetDef>();
  for (const net of bp.nets) {
    for (const conn of net.connections) {
      const rec = compMap.get(conn.ref);
      if (!rec) continue;
      const pin = findPin(rec.comp, conn.pin);
      if (!pin) continue;
      pinToNet.set(`${rec.comp.ref}::${pin.number}`, net);
    }
  }

  const getPinNet = (comp: ComponentDef, pin: PinDef): NetDef | undefined =>
    pinToNet.get(`${comp.ref}::${pin.number}`);

  const hasResistorToKind = (
    net: NetDef,
    targetKind: 'power' | 'gnd',
    minOhms: number,
    maxOhms: number,
  ): boolean => {
    for (const conn of net.connections) {
      const rec = compMap.get(conn.ref);
      if (!rec || rec.comp.kind !== 'resistor' || rec.comp.pins.length !== 2) {
        continue;
      }
      const ohms = parseOhms(rec.comp.value);
      if (ohms === null || ohms < minOhms || ohms > maxOhms) continue;

      const thisPin = findPin(rec.comp, conn.pin);
      if (!thisPin) continue;
      const otherPin = rec.comp.pins.find((p) => p.number !== thisPin.number);
      if (!otherPin) continue;
      const otherNet = getPinNet(rec.comp, otherPin);
      if (otherNet && otherNet.kind === targetKind) {
        return true;
      }
    }
    return false;
  };

  // 1. USB-C CC1 & CC2 5.1k pull-down resistors
  for (const { comp } of compMap.values()) {
    if (comp.kind !== 'connector') continue;
    const cc1 = comp.pins.find((p) => p.name.toUpperCase() === 'CC1');
    const cc2 = comp.pins.find((p) => p.name.toUpperCase() === 'CC2');
    if (!cc1 || !cc2) continue;

    for (const ccPin of [cc1, cc2]) {
      const ccNet = getPinNet(comp, ccPin);
      if (!ccNet || !hasResistorToKind(ccNet, 'gnd', 4700, 5600)) {
        diagnostics.push({
          code: 'ASSERT_USBC_CC_PULLDOWN',
          severity: 'error',
          category: 'assertion',
          message: `USB-C connector ${comp.ref}.${ccPin.name} is missing a 5.1kΩ (4.7k–5.6kΩ) pull-down resistor to GND.`,
          refs: [comp.ref],
          nets: ccNet ? [ccNet.name] : undefined,
          suggestion: `Add a 5.1kΩ resistor from ${comp.ref}.${ccPin.name} to GND for proper USB-C sink detection.`,
        });
      }
    }
  }

  // 2. I2C pull-up resistors (1k - 10k to power)
  for (const net of bp.nets) {
    if (net.kind !== 'signal' && net.kind !== 'bus') continue;
    const isI2cNet =
      /i2c|sda|scl/i.test(net.name) ||
      net.connections.some((c) => {
        const rec = compMap.get(c.ref);
        const pin = rec ? findPin(rec.comp, c.pin) : undefined;
        return pin ? /^(sda|scl|sdi|sck)$/i.test(pin.name) : false;
      });

    if (!isI2cNet) continue;

    if (!hasResistorToKind(net, 'power', 1000, 10000)) {
      diagnostics.push({
        code: 'ASSERT_I2C_PULLUP',
        severity: 'warning',
        category: 'assertion',
        message: `I2C net "${net.name}" has no pull-up resistor (1kΩ–10kΩ) to a power rail.`,
        nets: [net.name],
        suggestion: `Add a 4.7kΩ (or 2.2kΩ–10kΩ) pull-up resistor from "${net.name}" to the I/O power rail.`,
      });
    }
  }

  // 3. IC decoupling capacitors in the same block
  for (const block of bp.blocks) {
    for (const comp of block.components) {
      if (comp.kind !== 'ic') continue;
      if (comp.pins.length < 4 || /usblc|esd|tvs/i.test(comp.value)) continue;

      const powerInNets = new Set<string>();
      for (const pin of comp.pins) {
        if (pin.electricalType !== 'power_in') continue;
        const net = getPinNet(comp, pin);
        if (net && net.kind === 'power') {
          powerInNets.add(net.name);
        }
      }

      for (const pwrNetName of powerInNets) {
        const hasDecapInBlock = block.components.some((other) => {
          if (other.kind !== 'capacitor' && other.kind !== 'cap_polarized') {
            return false;
          }
          if (other.pins.length !== 2) return false;
          const n0 = getPinNet(other, other.pins[0]);
          const n1 = getPinNet(other, other.pins[1]);
          return (
            (n0?.name === pwrNetName && n1?.kind === 'gnd') ||
            (n1?.name === pwrNetName && n0?.kind === 'gnd')
          );
        });

        if (!hasDecapInBlock) {
          diagnostics.push({
            code: 'ASSERT_IC_DECOUPLING',
            severity: 'warning',
            category: 'assertion',
            message: `IC ${comp.ref} (${comp.value}) on rail "${pwrNetName}" has no decoupling capacitor to GND in block "${block.id}".`,
            refs: [comp.ref],
            nets: [pwrNetName],
            suggestion: `Place a 100nF decoupling capacitor between "${pwrNetName}" and GND near ${comp.ref}.`,
          });
        }
      }
    }
  }

  // 4. LED current-limiting resistor check
  for (const { comp } of compMap.values()) {
    if (comp.kind !== 'led' || comp.pins.length !== 2) continue;
    const n0 = getPinNet(comp, comp.pins[0]);
    const n1 = getPinNet(comp, comp.pins[1]);
    if (!n0 || !n1) continue;

    const directRailToGnd =
      (n0.kind === 'power' && n1.kind === 'gnd') ||
      (n1.kind === 'power' && n0.kind === 'gnd');

    if (directRailToGnd) {
      diagnostics.push({
        code: 'ASSERT_LED_CURRENT_LIMIT',
        severity: 'error',
        category: 'assertion',
        message: `LED ${comp.ref} is connected directly between power (${n0.kind === 'power' ? n0.name : n1.name}) and GND without a current-limiting resistor.`,
        refs: [comp.ref],
        nets: [n0.name, n1.name],
        suggestion: `Add a series current-limiting resistor (e.g. 330Ω–1kΩ) with ${comp.ref}.`,
      });
    }
  }

  // 5. EN / RESET signal net pull-up check
  for (const { comp } of compMap.values()) {
    if (comp.kind !== 'ic') continue;
    for (const pin of comp.pins) {
      if (pin.electricalType !== 'input') continue;
      if (!/^(en|rst|reset|nrst)$/i.test(pin.name)) continue;

      const net = getPinNet(comp, pin);
      if (!net || net.kind === 'power') continue;
      if (net.kind === 'signal' && !hasResistorToKind(net, 'power', 1000, 100000)) {
        diagnostics.push({
          code: 'ASSERT_EN_PULLUP',
          severity: 'warning',
          category: 'assertion',
          message: `Enable/Reset pin ${comp.ref}.${pin.name} on net "${net.name}" has no pull-up resistor to a power rail.`,
          refs: [comp.ref],
          nets: [net.name],
          suggestion: `Add a 10kΩ pull-up resistor from "${net.name}" to the logic power rail.`,
        });
      }
    }
  }

  return diagnostics;
}
