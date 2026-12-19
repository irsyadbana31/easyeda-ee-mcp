import type { NetlistParityDiff } from '@easyeda-ee-mcp/shared';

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
