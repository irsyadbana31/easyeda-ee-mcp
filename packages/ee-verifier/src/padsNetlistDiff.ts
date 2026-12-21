import type {
  NetlistParityDiff,
  PcbAuditDiagnostic,
  PcbLivePadGeometry,
  SchematicPcbParity,
} from '@easyeda-ee-mcp/shared';

/**
 * Parse a PADS ASCII (.asc) netlist into a map of netName -> sorted unique pin tokens ("U1.1", "R2.2").
 * Handles `*NET*` / `*SIGNAL* <name>` blocks terminated by `*END*` or the next `*SECTION*`.
 */
export function parsePadsNetlist(ascText: string): Map<string, string[]> {
  const nets = new Map<string, Set<string>>();
  const lines = ascText.split(/\r?\n/);
  let inNetSection = false;
  let currentNet: string | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('!')) continue;

    if (/^\*NET\*/i.test(line)) {
      inNetSection = true;
      currentNet = null;
      continue;
    }
    if (/^\*END\*/i.test(line)) {
      inNetSection = false;
      currentNet = null;
      continue;
    }
    if (line.startsWith('*')) {
      const sigMatch = line.match(/^\*SIGNAL\*\s+(.+)$/i);
      if (sigMatch) {
        inNetSection = true;
        currentNet = sigMatch[1].trim();
        if (!nets.has(currentNet)) nets.set(currentNet, new Set());
      } else {
        inNetSection = false;
        currentNet = null;
      }
      continue;
    }

    if (inNetSection && currentNet) {
      const tokens = line.split(/\s+/).filter((t) => t.includes('.'));
      const bucket = nets.get(currentNet)!;
      for (const tok of tokens) {
        bucket.add(tok.toUpperCase());
      }
    }
  }

  const out = new Map<string, string[]>();
  for (const [name, pinSet] of nets.entries()) {
    if (pinSet.size > 0) {
      out.set(name, Array.from(pinSet).sort());
    }
  }
  return out;
}

/**
 * Compare two PADS netlists by pin-set topology (independent of auto-generated net names).
 * Detects exact net matches, merged-net shorts, split nets (opens), and missing/extra pins.
 */
export function diffPadsNetlists(
  baselineAsc: string,
  candidateAsc: string,
): NetlistParityDiff {
  const baseNets = parsePadsNetlist(baselineAsc);
  const candNets = parsePadsNetlist(candidateAsc);

  const pinToBaseNet = new Map<string, string>();
  const baseKeyToName = new Map<string, string>();
  for (const [net, pins] of baseNets.entries()) {
    baseKeyToName.set(pins.join(','), net);
    for (const pin of pins) pinToBaseNet.set(pin, net);
  }

  const pinToCandNet = new Map<string, string>();
  const candKeyToName = new Map<string, string>();
  for (const [net, pins] of candNets.entries()) {
    candKeyToName.set(pins.join(','), net);
    for (const pin of pins) pinToCandNet.set(pin, net);
  }

  let matchedNetCount = 0;
  for (const key of baseKeyToName.keys()) {
    if (candKeyToName.has(key)) matchedNetCount++;
  }

  // Detect merged nets (shorts): a candidate net containing pins from >=2 baseline nets
  const mergedNetShorts: NetlistParityDiff['mergedNetShorts'] = [];
  for (const [cNet, cPins] of candNets.entries()) {
    const touchedBase = new Set<string>();
    for (const p of cPins) {
      const b = pinToBaseNet.get(p);
      if (b) touchedBase.add(b);
    }
    if (touchedBase.size >= 2) {
      mergedNetShorts.push({
        candidateNet: cNet,
        baselineNets: Array.from(touchedBase).sort(),
        pins: cPins,
      });
    }
  }

  // Detect split nets (opens): a baseline net whose pins end up in >=2 candidate nets
  const splitNets: NetlistParityDiff['splitNets'] = [];
  for (const [bNet, bPins] of baseNets.entries()) {
    const touchedCand = new Set<string>();
    for (const p of bPins) {
      const c = pinToCandNet.get(p);
      if (c) touchedCand.add(c);
    }
    if (touchedCand.size >= 2) {
      splitNets.push({
        baselineNet: bNet,
        candidateNets: Array.from(touchedCand).sort(),
        pins: bPins,
      });
    }
  }

  // Missing pins (present in baseline, absent from any candidate net)
  const missingConnections: NetlistParityDiff['missingConnections'] = [];
  for (const [bNet, bPins] of baseNets.entries()) {
    const missing = bPins.filter((p) => !pinToCandNet.has(p));
    if (missing.length > 0) {
      missingConnections.push({ net: bNet, pins: missing });
    }
  }

  // Extra pins (present in candidate, absent from any baseline net)
  const extraConnections: NetlistParityDiff['extraConnections'] = [];
  for (const [cNet, cPins] of candNets.entries()) {
    const extra = cPins.filter((p) => !pinToBaseNet.has(p));
    if (extra.length > 0) {
      extraConnections.push({ net: cNet, pins: extra });
    }
  }

  const matched =
    matchedNetCount === baseNets.size &&
    baseNets.size === candNets.size &&
    mergedNetShorts.length === 0 &&
    splitNets.length === 0 &&
    missingConnections.length === 0 &&
    extraConnections.length === 0;

  return {
    matched,
    baselineNetCount: baseNets.size,
    candidateNetCount: candNets.size,
    matchedNetCount,
    missingConnections,
    extraConnections,
    mergedNetShorts,
    splitNets,
  };
}

/**
 * Expand a compound pad token (e.g. "A1_B12", "A4/B9", "A1+B12", "A1,B12") ONLY when
 * the raw token is absent from the counterpart ref's pin set AND every split sub-token
 * IS present in the counterpart ref's pin set (fail-closed — never masks real mismatches).
 */
function expandCompoundPin(
  refU: string,
  padNumU: string,
  counterpartPinsForRef: Set<string> | undefined,
  expandedLog: Set<string>,
): string[] {
  if (!counterpartPinsForRef || counterpartPinsForRef.has(padNumU)) {
    return [padNumU];
  }
  if (/[_/+,]/.test(padNumU)) {
    const parts = padNumU.split(/[_/+,]+/).map((p) => p.trim()).filter(Boolean);
    if (parts.length > 1 && parts.every((p) => counterpartPinsForRef.has(p))) {
      expandedLog.add(`${refU}.${padNumU}->[${parts.join(',')}]`);
      return parts;
    }
  }
  // Separator-less compound pad token (e.g. "A1B12", "B1A12", "A4B9", "B4A9")
  const alphaParts = padNumU.match(/[A-Z]+\d+/g);
  if (
    alphaParts &&
    alphaParts.length > 1 &&
    alphaParts.join('') === padNumU &&
    alphaParts.every((p) => counterpartPinsForRef.has(p))
  ) {
    expandedLog.add(`${refU}.${padNumU}->[${alphaParts.join(',')}]`);
    return alphaParts;
  }
  return [padNumU];
}

/**
 * Compare a PADS ASCII (.asc) schematic netlist against live PCB pad net assignments.
 * Reuses `parsePadsNetlist` and `diffPadsNetlists` directly; verifies pad net assignment only
 * (NOT physical copper continuity, which remains PCB DRC's job).
 */
export function diffPadsNetlistAgainstPcbPads(
  schematicAsc: string,
  pcbPads: readonly PcbLivePadGeometry[],
  ignoreParityRefs: readonly string[] = [],
): { parity: SchematicPcbParity; diagnostics: PcbAuditDiagnostic[] } {
  const ignoreSet = new Set(ignoreParityRefs.map((r) => r.trim().toUpperCase()).filter(Boolean));
  const pcbNets = new Map<string, Set<string>>();
  const unassignedPcbPads: string[] = [];
  const expandedLog = new Set<string>();

  const rawBaseNets = parsePadsNetlist(schematicAsc);
  const schPinsByRef = new Map<string, Set<string>>();
  for (const pins of rawBaseNets.values()) {
    for (const tok of pins) {
      const dot = tok.indexOf('.');
      if (dot <= 0) continue;
      const refU = tok.slice(0, dot).trim().toUpperCase();
      const pinU = tok.slice(dot + 1).trim().toUpperCase();
      if (ignoreSet.has(refU) || !pinU) continue;
      let s = schPinsByRef.get(refU);
      if (!s) {
        s = new Set();
        schPinsByRef.set(refU, s);
      }
      s.add(pinU);
    }
  }

  const pcbPinsByRef = new Map<string, Set<string>>();
  for (const pad of pcbPads) {
    const refU = pad.componentRef.trim().toUpperCase();
    if (ignoreSet.has(refU)) continue;
    const pinU = pad.padNumber.trim().toUpperCase();
    if (!pinU) continue;
    let s = pcbPinsByRef.get(refU);
    if (!s) {
      s = new Set();
      pcbPinsByRef.set(refU, s);
    }
    s.add(pinU);
  }

  let freePadCount = 0;
  for (const pad of pcbPads) {
    const refU = pad.componentRef.trim().toUpperCase();
    if (refU.startsWith('FREE_PAD_')) freePadCount++;
    if (ignoreSet.has(refU)) continue;
    const pinU = pad.padNumber.trim().toUpperCase();
    const expandedPins = expandCompoundPin(refU, pinU, schPinsByRef.get(refU), expandedLog);
    const net = pad.net?.trim();
    if (!net) {
      for (const ep of expandedPins) {
        unassignedPcbPads.push(`${refU}.${ep}`);
      }
      continue;
    }
    let bucket = pcbNets.get(net);
    if (!bucket) {
      bucket = new Set();
      pcbNets.set(net, bucket);
    }
    for (const ep of expandedPins) {
      bucket.add(`${refU}.${ep}`);
    }
  }

  // Synthesize minimal PADS netlist block from PCB pad assignments to reuse diffPadsNetlists
  const synthLines: string[] = ['*NET*'];
  for (const [netName, pins] of pcbNets.entries()) {
    synthLines.push(`*SIGNAL* ${netName}`);
    synthLines.push(Array.from(pins).sort().join(' '));
  }
  synthLines.push('*END*');

  // Filter ignored refs out of schematic netlist cleanly before diffing (and expand symmetric compound pins)
  const filteredBaseLines: string[] = ['*NET*'];
  for (const [netName, pins] of rawBaseNets.entries()) {
    const keptSet = new Set<string>();
    for (const tok of pins) {
      const dot = tok.indexOf('.');
      const refPart = (dot >= 0 ? tok.slice(0, dot) : tok).trim().toUpperCase();
      if (ignoreSet.has(refPart)) continue;
      if (dot > 0) {
        const pinPart = tok.slice(dot + 1).trim().toUpperCase();
        const expanded = expandCompoundPin(refPart, pinPart, pcbPinsByRef.get(refPart), expandedLog);
        for (const ep of expanded) {
          keptSet.add(`${refPart}.${ep}`);
        }
      } else {
        keptSet.add(tok);
      }
    }
    if (keptSet.size > 0) {
      filteredBaseLines.push(`*SIGNAL* ${netName}`);
      filteredBaseLines.push(Array.from(keptSet).sort().join(' '));
    }
  }
  filteredBaseLines.push('*END*');

  const diff = diffPadsNetlists(filteredBaseLines.join('\n'), synthLines.join('\n'));
  const diagnostics: PcbAuditDiagnostic[] = [];

  if (diff.mergedNetShorts.length > 0) {
    diagnostics.push({
      code: 'PCB_SCH_NETLIST_SHORT',
      severity: 'error',
      message: `${diff.mergedNetShorts.length} schematic net group(s) merged into a single PCB pad net.`,
      nets: diff.mergedNetShorts.flatMap((m) => [m.candidateNet, ...m.baselineNets]),
    });
  }
  if (diff.splitNets.length > 0) {
    diagnostics.push({
      code: 'PCB_SCH_NETLIST_SPLIT',
      severity: 'error',
      message: `${diff.splitNets.length} schematic net(s) split across multiple PCB pad nets.`,
      nets: diff.splitNets.map((s) => s.baselineNet),
    });
  }
  if (diff.missingConnections.length > 0 || diff.extraConnections.length > 0) {
    const missCount = diff.missingConnections.reduce((acc, m) => acc + m.pins.length, 0);
    const extraCount = diff.extraConnections.reduce((acc, e) => acc + e.pins.length, 0);
    const freeNote =
      freePadCount > 0
        ? `; pad_refs_unresolved: ${freePadCount} FREE_PAD_* pad(s) lacked component designators`
        : '';
    diagnostics.push({
      code: 'PCB_SCH_NETLIST_MISMATCH',
      severity: 'error',
      message: `Schematic .asc vs PCB pad net mismatch: ${missCount} missing pin(s), ${extraCount} extra pin(s) (pad_net_assignment_only_not_copper_continuity${freeNote}).`,
      nets: Array.from(
        new Set([
          ...diff.missingConnections.map((m) => m.net),
          ...diff.extraConnections.map((e) => e.net),
        ]),
      ),
    });
  }

  const compoundPadsExpanded = Array.from(expandedLog).sort();
  return {
    parity: {
      ...diff,
      unassignedPcbPads: unassignedPcbPads.sort(),
      ignoredRefs: Array.from(ignoreSet).sort(),
      ...(compoundPadsExpanded.length > 0 ? { compoundPadsExpanded } : {}),
      note: 'pad_net_assignment_only_not_copper_continuity',
    },
    diagnostics,
  };
}
