import type {
  ComponentDef,
  PinDef,
  SchematicBlueprint,
  VerificationDiagnostic,
} from '@easyeda-ee-mcp/shared';

export function runErcRules(bp: SchematicBlueprint): VerificationDiagnostic[] {
  const diagnostics: VerificationDiagnostic[] = [];

  const compMap = new Map<string, ComponentDef>();
  for (const block of bp.blocks) {
    for (const comp of block.components) {
      compMap.set(comp.ref, comp);
    }
  }

  const connectedPins = new Set<string>();

  const findPin = (comp: ComponentDef, pinId: string): PinDef | undefined =>
    comp.pins.find((p) => p.number === pinId || p.name === pinId);

  for (const net of bp.nets) {
    const validPins: Array<{ ref: string; pin: PinDef }> = [];

    for (const conn of net.connections) {
      const comp = compMap.get(conn.ref);
      if (!comp) {
        diagnostics.push({
          code: 'ERC_UNKNOWN_REF_OR_PIN',
          severity: 'error',
          category: 'connectivity',
          message: `Net "${net.name}" references unknown component "${conn.ref}".`,
          refs: [conn.ref],
          nets: [net.name],
          suggestion: `Add component "${conn.ref}" to a block or remove it from net "${net.name}".`,
        });
        continue;
      }
      const pin = findPin(comp, conn.pin);
      if (!pin) {
        diagnostics.push({
          code: 'ERC_UNKNOWN_REF_OR_PIN',
          severity: 'error',
          category: 'connectivity',
          message: `Net "${net.name}" references unknown pin "${conn.pin}" on "${conn.ref}".`,
          refs: [conn.ref],
          nets: [net.name],
          suggestion: `Check pin numbers/names on "${conn.ref}".`,
        });
        continue;
      }

      connectedPins.add(`${comp.ref}::${pin.number}`);
      validPins.push({ ref: comp.ref, pin });
    }

    if (/^(nc|n\/c|n\.c\.|no_?connect)$/i.test(net.name.trim()) && validPins.length >= 2) {
      diagnostics.push({
        code: 'ERC_NC_NET_SHORT',
        severity: 'error',
        category: 'connectivity',
        message: `Net "${net.name}" shorts ${validPins.length} unconnected pins together instead of using No-Connect (X) flags.`,
        refs: Array.from(new Set(validPins.map((v) => v.ref))),
        nets: [net.name],
        suggestion: `Remove net "${net.name}" and mark unused pins with electricalType="nc" or noConnect=true.`,
      });
    }

    if ((net.kind === 'signal' || net.kind === 'bus') && validPins.length === 1) {
      diagnostics.push({
        code: 'ERC_SINGLE_PIN_NET',
        severity: 'warning',
        category: 'connectivity',
        message: `Signal net "${net.name}" has only 1 connected pin (${validPins[0].ref}.${validPins[0].pin.name}).`,
        refs: [validPins[0].ref],
        nets: [net.name],
        suggestion: `Connect "${net.name}" to another pin or remove the dangling net.`,
      });
    }

    const hasPowerPin = validPins.some(
      (v) => v.pin.electricalType === 'power_in' || v.pin.electricalType === 'power_out',
    );
    const hasGndPin = validPins.some((v) => v.pin.electricalType === 'gnd');

    if (
      (hasPowerPin && hasGndPin) ||
      (net.kind === 'power' && hasGndPin) ||
      (net.kind === 'gnd' && hasPowerPin)
    ) {
      diagnostics.push({
        code: 'ERC_POWER_GND_SHORT',
        severity: 'error',
        category: 'power',
        message: `Power/GND conflict on net "${net.name}": mixes power and ground pins.`,
        refs: validPins.map((v) => v.ref),
        nets: [net.name],
        suggestion: `Separate power and ground connections into distinct nets.`,
      });
    }

    if (net.kind === 'signal' || net.kind === 'bus') {
      const outputDrivers = validPins.filter((v) => v.pin.electricalType === 'output');
      if (outputDrivers.length >= 2) {
        diagnostics.push({
          code: 'ERC_OUTPUT_CONTENTION',
          severity: 'error',
          category: 'erc',
          message: `Output contention on net "${net.name}": driven by ${outputDrivers.length} output pins (${outputDrivers.map((d) => `${d.ref}.${d.pin.name}`).join(', ')}).`,
          refs: outputDrivers.map((d) => d.ref),
          nets: [net.name],
          suggestion: `Ensure at most one output driver or mark bidirectional/open-drain pins appropriately.`,
        });
      }
    }

    if (net.kind === 'power') {
      const hasPowerIn = validPins.some((v) => v.pin.electricalType === 'power_in');
      const hasPowerOut = validPins.some((v) => v.pin.electricalType === 'power_out');
      if (hasPowerIn && !hasPowerOut) {
        diagnostics.push({
          code: 'ERC_MISSING_POWER_SOURCE',
          severity: 'warning',
          category: 'power',
          message: `Power net "${net.name}" has power_in loads but no power_out source.`,
          nets: [net.name],
          suggestion: `Verify a regulator, connector, or power source drives "${net.name}".`,
        });
      }
    }
  }

  // Check for unconnected pins
  for (const block of bp.blocks) {
    for (const comp of block.components) {
      for (const pin of comp.pins) {
        const isConnected = connectedPins.has(`${comp.ref}::${pin.number}`);
        const isNoConnect = pin.electricalType === 'nc' || pin.noConnect === true;
        if (isNoConnect) {
          if (isConnected) {
            diagnostics.push({
              code: 'ERC_NC_PIN_CONNECTED',
              severity: 'warning',
              category: 'connectivity',
              message: `No-connect pin ${comp.ref}.${pin.name} (pin ${pin.number}) is wired to a net.`,
              refs: [comp.ref],
              suggestion: `Remove the net connection or change electricalType from "nc".`,
            });
          }
          continue;
        }
        if (isConnected) continue;

        const isCritical =
          pin.electricalType === 'power_in' ||
          pin.electricalType === 'gnd' ||
          pin.electricalType === 'input';

        diagnostics.push({
          code: 'ERC_UNCONNECTED_PIN',
          severity: isCritical ? 'error' : 'warning',
          category: 'connectivity',
          message: `Unconnected ${pin.electricalType} pin ${comp.ref}.${pin.name} (pin ${pin.number}).`,
          refs: [comp.ref],
          suggestion: isCritical
            ? `Connect ${comp.ref}.${pin.name} to an appropriate net (critical ${pin.electricalType} pin).`
            : `Verify whether ${comp.ref}.${pin.name} is intentionally left floating.`,
        });
      }
    }
  }

  return diagnostics;
}
