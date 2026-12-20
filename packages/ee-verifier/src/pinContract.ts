import type {
  ComponentDef,
  LiveComponent,
  NetDef,
  PinContract,
  PinContractElectricalType,
  SchematicBlueprint,
  VerificationDiagnostic,
} from '@easyeda-ee-mcp/shared';

function normToken(s: string): string {
  return s.trim().toUpperCase().replace(/\s+/g, '');
}

function isGndNet(net: NetDef): boolean {
  if (net.kind === 'gnd') return true;
  return /^(GND|PGND|AGND|DGND|VSS)(_|$)/i.test(net.name.trim());
}

function isPowerRailNet(net: NetDef): boolean {
  if (net.kind === 'power') return true;
  return /^(VCC|VDD|VBUS|\+\d|\d+V\d|VBAT|VREF|VIN|VOUT)/i.test(net.name.trim());
}

function extractRailVoltageV(netName: string): number | null {
  const n = netName.trim().toUpperCase();
  const vDot = n.match(/(?:^|[^0-9])(\d+)\.(\d+)V(?:[^A-Z0-9]|$)/);
  if (vDot) return Number(`${vDot[1]}.${vDot[2]}`);
  const vSplit = n.match(/(?:^|[^0-9])(\d+)V(\d+)(?:[^A-Z0-9]|$)/);
  if (vSplit) return Number(`${vSplit[1]}.${vSplit[2]}`);
  const vInt = n.match(/(?:^|[+_\-])(\d{1,2})V(?:[_A-Z]|$)/);
  if (vInt) return Number(vInt[1]);
  if (/VBUS/.test(n)) return 5.0;
  if (/VBAT/.test(n)) return 4.2;
  return null;
}

function isCompatibleElectricalType(
  actual: string,
  expected: PinContractElectricalType,
): boolean {
  if (actual === expected) return true;
  if (expected === 'io' && actual === 'bidirectional') return true;
  if (
    expected === 'analog' &&
    (actual === 'input' ||
      actual === 'output' ||
      actual === 'bidirectional' ||
      actual === 'passive')
  ) {
    return true;
  }
  return false;
}

function safeRegex(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return null;
  }
}

export function runPinContractChecks(
  bp: SchematicBlueprint,
  contracts: readonly PinContract[],
): VerificationDiagnostic[] {
  const diagnostics: VerificationDiagnostic[] = [];
  if (!contracts || contracts.length === 0) return diagnostics;

  const compByRef = new Map<string, ComponentDef>();
  for (const block of bp.blocks) {
    for (const c of block.components) {
      compByRef.set(c.ref.trim().toUpperCase(), c);
    }
  }

  // Index pin -> nets[] and netName -> NetDef
  const netByName = new Map<string, NetDef>();
  const pinToNets = new Map<string, NetDef[]>();
  const netToCompPins = new Map<string, Array<{ ref: string; pin: string }>>();
  for (const net of bp.nets) {
    netByName.set(net.name, net);
    const arr: Array<{ ref: string; pin: string }> = [];
    for (const conn of net.connections) {
      const refU = conn.ref.trim().toUpperCase();
      const pk = `${refU}.${conn.pin.trim().toUpperCase()}`;
      let list = pinToNets.get(pk);
      if (!list) {
        list = [];
        pinToNets.set(pk, list);
      }
      list.push(net);
      arr.push({ ref: refU, pin: conn.pin.trim().toUpperCase() });
    }
    netToCompPins.set(net.name, arr);
  }

  const otherNetsOfTwoPinPart = (
    comp: ComponentDef,
    attachedNetName: string,
  ): NetDef[] => {
    if (comp.pins.length !== 2) return [];
    const out: NetDef[] = [];
    for (const p of comp.pins) {
      const pk = `${comp.ref.trim().toUpperCase()}.${p.number.trim().toUpperCase()}`;
      for (const n of pinToNets.get(pk) ?? []) {
        if (n.name !== attachedNetName) out.push(n);
      }
    }
    return out;
  };

  for (const contract of contracts) {
    const refU = contract.ref.trim().toUpperCase();
    if (!contract.verifiedBy) {
      diagnostics.push({
        code: 'PIN_CONTRACT_UNVERIFIED_SOURCE',
        severity: 'info',
        category: 'assertion',
        refs: [contract.ref],
        message: `Pin contract for ${contract.ref} (${contract.partNumber}, ${contract.sourceDoc}) has no verifiedBy marker.`,
        suggestion: 'Verify pin-by-pin table against official datasheet PDF and record verifiedBy.',
      });
    }

    const comp = compByRef.get(refU);
    if (!comp) {
      diagnostics.push({
        code: 'PIN_CONTRACT_PART_MISSING',
        severity: 'warning',
        category: 'assertion',
        refs: [contract.ref],
        message: `Pin contract targets ${contract.ref} (${contract.partNumber}), which is missing from blueprint.`,
      });
      continue;
    }

    const pinByNum = new Map<string, ComponentDef['pins'][number]>();
    for (const p of comp.pins) pinByNum.set(p.number.trim().toUpperCase(), p);

    for (const rule of contract.pins) {
      const pinU = rule.pin.trim().toUpperCase();
      const pinDef = pinByNum.get(pinU);
      const cite = `[${contract.sourceDoc} ${rule.datasheetPage}]`;
      if (!pinDef) {
        diagnostics.push({
          code: 'PIN_CONTRACT_PIN_MISSING',
          severity: 'error',
          category: 'assertion',
          refs: [contract.ref],
          message: `${contract.ref} pin ${rule.pin} (${rule.name}) missing from schematic component ${cite}.`,
        });
        continue;
      }

      const acceptedNames = new Set([normToken(rule.name), ...(rule.aliases ?? []).map(normToken)]);
      if (!acceptedNames.has(normToken(pinDef.name))) {
        diagnostics.push({
          code: 'PIN_CONTRACT_NAME_MISMATCH',
          severity: 'error',
          category: 'assertion',
          refs: [contract.ref],
          message: `${contract.ref}.${rule.pin} symbol name "${pinDef.name}" does not match datasheet "${rule.name}" ${cite}.`,
          suggestion: 'Confirm symbol pinout matches the exact IC package/revision in the datasheet.',
        });
      }

      if (rule.electricalType && !isCompatibleElectricalType(pinDef.electricalType, rule.electricalType)) {
        diagnostics.push({
          code: 'PIN_CONTRACT_TYPE_MISMATCH',
          severity: 'warning',
          category: 'assertion',
          refs: [contract.ref],
          message: `${contract.ref}.${rule.pin} electricalType "${pinDef.electricalType}" differs from contract "${rule.electricalType}" ${cite}.`,
        });
      }

      const attachedNets = pinToNets.get(`${refU}.${pinU}`) ?? [];

      if (rule.ncOnly && attachedNets.length > 0) {
        diagnostics.push({
          code: 'PIN_CONTRACT_NC_CONNECTED',
          severity: 'error',
          category: 'connectivity',
          refs: [contract.ref],
          nets: attachedNets.map((n) => n.name),
          message: `${contract.ref}.${rule.pin} (${rule.name}) is NC-only in datasheet but connected to net(s) [${attachedNets.map((n) => n.name).join(', ')}] ${cite}.`,
          suggestion: 'Disconnect this pin and mark it noConnect=true.',
        });
        continue;
      }

      if (rule.mustConnectNetPattern) {
        const rx = safeRegex(rule.mustConnectNetPattern);
        if (!rx) {
          diagnostics.push({
            code: 'PIN_CONTRACT_INVALID_REGEX',
            severity: 'error',
            category: 'assertion',
            refs: [contract.ref],
            message: `${contract.ref}.${rule.pin} has invalid mustConnectNetPattern "${rule.mustConnectNetPattern}".`,
          });
        } else if (!attachedNets.some((n) => rx.test(n.name))) {
          diagnostics.push({
            code: 'PIN_CONTRACT_NET_VIOLATION',
            severity: 'error',
            category: 'connectivity',
            refs: [contract.ref],
            nets: attachedNets.map((n) => n.name),
            message: `${contract.ref}.${rule.pin} (${rule.name}) must match net /${rule.mustConnectNetPattern}/i, got [${attachedNets.map((n) => n.name).join(', ') || 'UNCONNECTED'}] ${cite}.`,
          });
        }
      }

      if (rule.forbiddenNetPattern) {
        const rx = safeRegex(rule.forbiddenNetPattern);
        if (!rx) {
          diagnostics.push({
            code: 'PIN_CONTRACT_INVALID_REGEX',
            severity: 'error',
            category: 'assertion',
            refs: [contract.ref],
            message: `${contract.ref}.${rule.pin} has invalid forbiddenNetPattern "${rule.forbiddenNetPattern}".`,
          });
        } else {
          const bad = attachedNets.filter((n) => rx.test(n.name));
          if (bad.length > 0) {
            diagnostics.push({
              code: 'PIN_CONTRACT_NET_VIOLATION',
              severity: 'error',
              category: 'connectivity',
              refs: [contract.ref],
              nets: bad.map((n) => n.name),
              message: `${contract.ref}.${rule.pin} (${rule.name}) connected to forbidden net(s) [${bad.map((n) => n.name).join(', ')}] matching /${rule.forbiddenNetPattern}/i ${cite}.`,
            });
          }
        }
      }

      if (rule.maxVoltageV !== undefined) {
        for (const net of attachedNets) {
          const railV = extractRailVoltageV(net.name);
          if (railV !== null && railV > rule.maxVoltageV + 1e-6) {
            diagnostics.push({
              code: 'PIN_CONTRACT_VOLTAGE_EXCEEDED',
              severity: 'error',
              category: 'power',
              refs: [contract.ref],
              nets: [net.name],
              message: `${contract.ref}.${rule.pin} (${rule.name}) rated max ${rule.maxVoltageV} V is connected to "${net.name}" (${railV} V) ${cite}.`,
            });
          }
        }
      }

      if (rule.requiresPull) {
        let hasPull = false;
        for (const net of attachedNets) {
          for (const peer of netToCompPins.get(net.name) ?? []) {
            const pc = compByRef.get(peer.ref);
            if (!pc || pc.kind !== 'resistor') continue;
            const other = otherNetsOfTwoPinPart(pc, net.name);
            if (
              rule.requiresPull === 'up'
                ? other.some(isPowerRailNet)
                : other.some(isGndNet)
            ) {
              hasPull = true;
              break;
            }
          }
          if (hasPull) break;
        }
        if (!hasPull) {
          diagnostics.push({
            code: 'PIN_CONTRACT_PULL_MISSING',
            severity: 'warning',
            category: 'assertion',
            refs: [contract.ref],
            nets: attachedNets.map((n) => n.name),
            message: `${contract.ref}.${rule.pin} (${rule.name}) requires a pull-${rule.requiresPull} resistor per datasheet ${cite}.`,
          });
        }
      }

      if (rule.requiresDecoupling) {
        let hasCap = false;
        for (const net of attachedNets) {
          for (const peer of netToCompPins.get(net.name) ?? []) {
            const pc = compByRef.get(peer.ref);
            if (!pc || (pc.kind !== 'capacitor' && pc.kind !== 'cap_polarized')) continue;
            const other = otherNetsOfTwoPinPart(pc, net.name);
            if (other.some(isGndNet)) {
              hasCap = true;
              break;
            }
          }
          if (hasCap) break;
        }
        if (!hasCap) {
          diagnostics.push({
            code: 'PIN_CONTRACT_DECOUPLING_MISSING',
            severity: 'warning',
            category: 'power',
            refs: [contract.ref],
            nets: attachedNets.map((n) => n.name),
            message: `${contract.ref}.${rule.pin} (${rule.name}) requires decoupling capacitor to GND per datasheet ${cite}.`,
          });
        }
      }
    }
  }

  return diagnostics;
}

/**
 * Cross-check live EasyEDA schematic symbol pin numbers and names against verified pinContracts.
 * Only checks symbol identity/pinout (not pull-up/decoupling rules, since live snapshots lack part kind).
 */
export function runLivePinContractChecks(
  components: readonly LiveComponent[],
  contracts: readonly PinContract[],
): VerificationDiagnostic[] {
  const diagnostics: VerificationDiagnostic[] = [];
  if (!contracts || contracts.length === 0) return diagnostics;

  const compByRef = new Map<string, LiveComponent>();
  for (const c of components) compByRef.set(c.ref.trim().toUpperCase(), c);

  for (const contract of contracts) {
    const refU = contract.ref.trim().toUpperCase();
    const comp = compByRef.get(refU);
    if (!comp) {
      diagnostics.push({
        code: 'PIN_CONTRACT_PART_MISSING',
        severity: 'warning',
        category: 'assertion',
        refs: [contract.ref],
        message: `Live pin contract targets ${contract.ref} (${contract.partNumber}), missing from snapshot.`,
      });
      continue;
    }

    const pinByNum = new Map<string, LiveComponent['pins'][number]>();
    for (const p of comp.pins) pinByNum.set(p.number.trim().toUpperCase(), p);

    for (const rule of contract.pins) {
      const pin = pinByNum.get(rule.pin.trim().toUpperCase());
      const cite = `[${contract.sourceDoc} ${rule.datasheetPage}]`;
      if (!pin) {
        diagnostics.push({
          code: 'PIN_CONTRACT_PIN_MISSING',
          severity: 'error',
          category: 'assertion',
          refs: [contract.ref],
          message: `Live ${contract.ref} pin ${rule.pin} (${rule.name}) missing ${cite}.`,
        });
        continue;
      }
      const acceptedNames = new Set([normToken(rule.name), ...(rule.aliases ?? []).map(normToken)]);
      if (!acceptedNames.has(normToken(pin.name))) {
        diagnostics.push({
          code: 'PIN_CONTRACT_NAME_MISMATCH',
          severity: 'error',
          category: 'assertion',
          refs: [contract.ref],
          message: `Live ${contract.ref}.${rule.pin} symbol name "${pin.name}" does not match datasheet "${rule.name}" ${cite}.`,
        });
      }
    }
  }

  return diagnostics;
}
