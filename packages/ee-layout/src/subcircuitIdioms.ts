import type { ComponentDef, NetDef } from '@easyeda-ee-mcp/shared';
import { findPinNet, type NetLookup } from './symbolGeometry.js';

export interface DividerPair {
  top: ComponentDef;
  bottom: ComponentDef;
  tapNet: string;
  targetMainRef?: string;
  targetPinYHint?: string;
  bypassCap?: ComponentDef;
}

export interface FeedbackBridge {
  comp: ComponentDef;
  parentMainRef: string;
}

export interface IndicatorPair {
  resistor: ComponentDef;
  led: ComponentDef;
}

/**
 * Compute Left->Right stage rank (0..K) for main components inside a block
 * based on directed signal flow (output/power_out -> input/power_in).
 */
export function computeMainStageRanks(
  mains: ComponentDef[],
  netLookup: NetLookup,
): Map<string, number> {
  const ranks = new Map<string, number>();
  for (const m of mains) ranks.set(m.ref, 0);
  if (mains.length <= 1) return ranks;

  const mainSet = new Set(mains.map((m) => m.ref));
  const netToDrivers = new Map<string, Set<string>>();
  const netToLoads = new Map<string, Set<string>>();

  for (const m of mains) {
    for (const p of m.pins) {
      const net = findPinNet(netLookup, m.ref, p);
      if (!net || net.kind === 'gnd') continue;
      if (p.electricalType === 'output' || p.electricalType === 'power_out' || p.side === 'right') {
        const set = netToDrivers.get(net.name) ?? new Set<string>();
        set.add(m.ref);
        netToDrivers.set(net.name, set);
      }
      if (p.electricalType === 'input' || p.electricalType === 'power_in' || p.side === 'left') {
        const set = netToLoads.get(net.name) ?? new Set<string>();
        set.add(m.ref);
        netToLoads.set(net.name, set);
      }
    }
  }

  const edges = new Map<string, Set<string>>();
  for (const m of mains) edges.set(m.ref, new Set());
  for (const [netName, drivers] of netToDrivers.entries()) {
    const loads = netToLoads.get(netName);
    if (!loads) continue;
    for (const d of drivers) {
      for (const l of loads) {
        if (d !== l && mainSet.has(d) && mainSet.has(l)) {
          edges.get(d)!.add(l);
        }
      }
    }
  }

  // Longest-path relaxation bounded to mains.length - 1 to remain cycle-safe
  for (let iter = 0; iter < mains.length; iter++) {
    let changed = false;
    for (const [u, nbrs] of edges.entries()) {
      const ru = ranks.get(u)!;
      for (const v of nbrs) {
        const rv = ranks.get(v)!;
        if (rv < ru + 1) {
          ranks.set(v, Math.min(mains.length - 1, ru + 1));
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  return ranks;
}

export function getCompSignalNets(comp: ComponentDef, netLookup: NetLookup): Set<string> {
  const nets = new Set<string>();
  for (const pin of comp.pins) {
    const net = findPinNet(netLookup, comp.ref, pin);
    if (net && net.kind !== 'power' && net.kind !== 'gnd') {
      nets.add(net.name);
    }
  }
  return nets;
}

export function detectDividerPairs(
  passives: ComponentDef[],
  mains: ComponentDef[],
  netLookup: NetLookup,
): { pairs: DividerPair[]; consumedRefs: Set<string> } {
  const pairs: DividerPair[] = [];
  const consumedRefs = new Set<string>();
  const resistors = passives.filter((p) => p.kind === 'resistor' && p.pins.length === 2);

  const getKinds = (c: ComponentDef): { nets: NetDef[]; hasPower: boolean; hasGnd: boolean; signals: string[] } => {
    const nets: NetDef[] = [];
    let hasPower = false;
    let hasGnd = false;
    const signals: string[] = [];
    for (const pin of c.pins) {
      const net = findPinNet(netLookup, c.ref, pin);
      if (!net) continue;
      nets.push(net);
      if (net.kind === 'power') hasPower = true;
      else if (net.kind === 'gnd') hasGnd = true;
      else signals.push(net.name);
    }
    return { nets, hasPower, hasGnd, signals };
  };

  for (const top of resistors) {
    if (consumedRefs.has(top.ref)) continue;
    const tk = getKinds(top);
    const isExplicitTop = top.roleHint === 'divider_top';
    if (!isExplicitTop && (!tk.hasPower || tk.signals.length !== 1)) continue;
    const tapNet = tk.signals[0];
    if (!tapNet) continue;

    const bot = resistors.find((cand) => {
      if (cand.ref === top.ref || consumedRefs.has(cand.ref)) return false;
      const bk = getKinds(cand);
      const isExplicitBot = cand.roleHint === 'divider_bottom';
      if (!isExplicitBot && !bk.hasGnd) return false;
      return bk.signals.includes(tapNet);
    });
    if (!bot) continue;

    let targetMainRef: string | undefined;
    let targetPinYHint: string | undefined;
    for (const m of mains) {
      for (const p of m.pins) {
        const net = findPinNet(netLookup, m.ref, p);
        if (net?.name === tapNet) {
          targetMainRef = m.ref;
          targetPinYHint = p.number;
          break;
        }
      }
      if (targetMainRef) break;
    }

    const bypassCap = passives.find((c) => {
      if (consumedRefs.has(c.ref) || c.kind !== 'capacitor') return false;
      const ck = getKinds(c);
      return ck.hasGnd && ck.signals.includes(tapNet);
    });

    consumedRefs.add(top.ref);
    consumedRefs.add(bot.ref);
    if (bypassCap) consumedRefs.add(bypassCap.ref);

    pairs.push({ top, bottom: bot, tapNet, targetMainRef, targetPinYHint, bypassCap });
  }

  return { pairs, consumedRefs };
}

export function detectFeedbackBridges(
  passives: ComponentDef[],
  mains: ComponentDef[],
  netLookup: NetLookup,
  consumedRefs: Set<string>,
): { bridges: FeedbackBridge[]; consumed: Set<string> } {
  const bridges: FeedbackBridge[] = [];
  const consumed = new Set<string>(consumedRefs);

  for (const p of passives) {
    if (consumed.has(p.ref)) continue;
    const sigNets = [...getCompSignalNets(p, netLookup)];
    let parentMainRef: string | undefined;

    for (const m of mains) {
      let touchesLeft = false;
      let touchesRight = false;
      for (const pin of m.pins) {
        const net = findPinNet(netLookup, m.ref, pin);
        if (!net || !sigNets.includes(net.name)) continue;
        if (pin.side === 'left') touchesLeft = true;
        if (pin.side === 'right') touchesRight = true;
      }
      if ((touchesLeft && touchesRight) || (p.roleHint === 'feedback' && (touchesLeft || touchesRight))) {
        parentMainRef = m.ref;
        break;
      }
    }

    if (parentMainRef) {
      bridges.push({ comp: p, parentMainRef });
      consumed.add(p.ref);
    }
  }

  return { bridges, consumed };
}

export function detectIndicatorPairs(
  passives: ComponentDef[],
  netLookup: NetLookup,
  consumedRefs: Set<string>,
): { indicators: IndicatorPair[]; consumed: Set<string> } {
  const indicators: IndicatorPair[] = [];
  const consumed = new Set<string>(consumedRefs);

  for (const c of passives) {
    if (consumed.has(c.ref) || c.roleHint !== 'indicator') continue;
    const cNets = getCompSignalNets(c, netLookup);
    const partner = passives.find(
      (other) =>
        other.ref !== c.ref &&
        !consumed.has(other.ref) &&
        other.roleHint === 'indicator' &&
        [...getCompSignalNets(other, netLookup)].some((n) => cNets.has(n)),
    );
    if (!partner) continue;

    const resistor = c.kind === 'resistor' ? c : partner;
    const led = c.kind === 'resistor' ? partner : c;
    indicators.push({ resistor, led });
    consumed.add(resistor.ref);
    consumed.add(led.ref);
  }

  return { indicators, consumed };
}
