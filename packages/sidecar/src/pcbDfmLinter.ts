import type { VerificationDiagnostic } from '@easyeda-ee-mcp/shared';
import type {
  BoardSnapshot,
  NetClass,
  PcbComponentSnapshot,
} from './snapshotTypes.js';
import { auditPadPairs, auditSilkBounds } from './pcbGeometryAudit.js';

export interface PcbDfmLintOptions {
  padGapWarnMil?: number;
  silkOverhangAllow?: string[];
}

interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export function getComponentBBox(c: PcbComponentSnapshot): Box {
  if (c.boundsMil) {
    return {
      x1: c.boundsMil.minX,
      y1: c.boundsMil.minY,
      x2: c.boundsMil.maxX,
      y2: c.boundsMil.maxY,
    };
  }
  const rad = (c.rotationDeg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const w = c.widthMil * cos + c.heightMil * sin;
  const h = c.widthMil * sin + c.heightMil * cos;
  return {
    x1: c.xMil - w / 2,
    y1: c.yMil - h / 2,
    x2: c.xMil + w / 2,
    y2: c.yMil + h / 2,
  };
}

function boxesOverlap(a: Box, b: Box): boolean {
  return !(a.x2 <= b.x1 || b.x2 <= a.x1 || a.y2 <= b.y1 || b.y2 <= a.y1);
}

function distPointToBox(px: number, py: number, b: Box): number {
  const dx = px < b.x1 ? b.x1 - px : px > b.x2 ? px - b.x2 : 0;
  const dy = py < b.y1 ? b.y1 - py : py > b.y2 ? py - b.y2 : 0;
  return Math.hypot(dx, dy);
}

const OUTER_MIN_WIDTH_MIL: Record<NetClass, number> = {
  signal: 10,
  usb_diff: 8.5,
  gate_drive: 20,
  power_low: 20,
  power_mid: 35,
  power_high: 60,
};

export function runPcbDfmLint(
  snapshot: BoardSnapshot,
  options: PcbDfmLintOptions = {},
): VerificationDiagnostic[] {
  const diagnostics: VerificationDiagnostic[] = [];

  // 1. Courtyard overlap check
  const bboxes = snapshot.components.map((c) => ({
    comp: c,
    box: getComponentBBox(c),
  }));

  for (let i = 0; i < bboxes.length; i++) {
    for (let j = i + 1; j < bboxes.length; j++) {
      const a = bboxes[i];
      const b = bboxes[j];
      if (!a.comp.isThroughHole && !b.comp.isThroughHole && a.comp.layer !== b.comp.layer) {
        continue;
      }
      if (boxesOverlap(a.box, b.box)) {
        const sameLayer = a.comp.layer === b.comp.layer;
        diagnostics.push({
          code: sameLayer ? 'PCB_COURTYARD_OVERLAP' : 'PCB_TH_OPPOSITE_SMD_OVERLAP',
          severity: sameLayer ? 'error' : 'warning',
          category: 'layout',
          message: sameLayer
            ? `Courtyard overlap between ${a.comp.ref} and ${b.comp.ref} on ${a.comp.layer}.`
            : `Through-hole/opposite-side overlap between ${a.comp.ref} (${a.comp.layer}) and ${b.comp.ref} (${b.comp.layer}); verify pin clearance.`,
          refs: [a.comp.ref, b.comp.ref],
          suggestion: `Move ${a.comp.ref} or ${b.comp.ref} to clear courtyard collision.`,
        });
      }
    }
  }

  // 2. Acute / 90-degree trace corners & 3. Trace underwidth (accounting for 0.5oz inner layers)
  for (const track of snapshot.tracks) {
    const netClass: NetClass = track.netClass ?? 'signal';
    const isPowerOrGate = netClass !== 'signal' && netClass !== 'usb_diff';

    // 2. Corner angle check
    for (let i = 1; i < track.points.length - 1; i++) {
      const prev = track.points[i - 1];
      const curr = track.points[i];
      const next = track.points[i + 1];

      const v1x = prev.xMil - curr.xMil;
      const v1y = prev.yMil - curr.yMil;
      const v2x = next.xMil - curr.xMil;
      const v2y = next.yMil - curr.yMil;

      const len1 = Math.hypot(v1x, v1y);
      const len2 = Math.hypot(v2x, v2y);
      if (len1 < 1e-6 || len2 < 1e-6) continue;

      const cosTheta = Math.max(
        -1,
        Math.min(1, (v1x * v2x + v1y * v2y) / (len1 * len2)),
      );
      const angleDeg = (Math.acos(cosTheta) * 180) / Math.PI;

      if (angleDeg <= 95) {
        diagnostics.push({
          code: 'PCB_ACUTE_OR_90_TRACE',
          severity: isPowerOrGate ? 'error' : 'warning',
          category: 'layout',
          message: `Track "${track.net}" (${track.layer}) has a ${Math.round(angleDeg)}° bend at (${curr.xMil}, ${curr.yMil}) mil.`,
          nets: [track.net],
          suggestion: `Miter the ${Math.round(angleDeg)}° corner into two 45° segments (135° interior angle) and enable teardrops.`,
        });
      }
    }

    // 3. Width check
    const isInner =
      snapshot.layerCount === 4 &&
      (track.layer === 'L15' || track.layer === 'L16');
    const outerMin = OUTER_MIN_WIDTH_MIL[netClass];
    const minRequired = isInner
      ? netClass === 'signal' || netClass === 'usb_diff'
        ? 12
        : outerMin * 2
      : outerMin;

    if (track.widthMil < minRequired - 1e-6) {
      diagnostics.push({
        code: 'PCB_TRACE_UNDERWIDTH',
        severity: isPowerOrGate ? 'error' : 'warning',
        category: 'power',
        message: `Track "${track.net}" (${netClass}) on ${track.layer} is ${track.widthMil} mil, below ${minRequired} mil minimum${isInner ? ' (0.5oz inner layer)' : ''}.`,
        nets: [track.net],
        suggestion: `Widen "${track.net}" on ${track.layer} to at least ${minRequired} mil.`,
      });
    }
  }

  // 4. Passive parade decoupling distance check
  const ics = bboxes.filter((b) => b.comp.role === 'ic' || b.comp.role === 'antenna_module');
  for (const item of bboxes) {
    if (item.comp.role !== 'decoupling') continue;
    const target = item.comp.targetIcRef
      ? ics.find((ic) => ic.comp.ref === item.comp.targetIcRef)
      : ics.reduce<(typeof ics)[number] | undefined>((best, cur) => {
          const dCur = distPointToBox(item.comp.xMil, item.comp.yMil, cur.box);
          const dBest = best
            ? distPointToBox(item.comp.xMil, item.comp.yMil, best.box)
            : Infinity;
          return dCur < dBest ? cur : best;
        }, undefined);

    if (target) {
      const dist = distPointToBox(item.comp.xMil, item.comp.yMil, target.box);
      if (dist > 160) {
        diagnostics.push({
          code: 'PCB_PASSIVE_PARADE_DECOUPLING',
          severity: 'warning',
          category: 'layout',
          message: `Decoupling cap ${item.comp.ref} is ${Math.round(dist)} mil from ${target.comp.ref} (> 160 mil / ~4 mm).`,
          refs: [item.comp.ref, target.comp.ref],
          suggestion: `Move ${item.comp.ref} within 80–120 mil of ${target.comp.ref} power/GND pins.`,
        });
      }
    }
  }

  // 5. Via-in-pad check on SMD components
  for (const via of snapshot.vias) {
    const r = via.padMil / 2;
    const viaBox: Box = {
      x1: via.xMil - r,
      y1: via.yMil - r,
      x2: via.xMil + r,
      y2: via.yMil + r,
    };
    for (const item of bboxes) {
      if (
        item.comp.isThroughHole ||
        item.comp.role === 'mounting_hole' ||
        item.comp.role === 'test_point' ||
        item.comp.role === 'fiducial'
      ) {
        continue;
      }
      if (boxesOverlap(viaBox, item.box)) {
        diagnostics.push({
          code: 'PCB_VIA_IN_PAD',
          severity: 'warning',
          category: 'layout',
          message: `Via (${via.net}) at (${via.xMil}, ${via.yMil}) mil falls inside SMD footprint ${item.comp.ref}.`,
          refs: [item.comp.ref],
          nets: [via.net],
          suggestion: `Offset via 12–15 mil outside ${item.comp.ref} pad with a soldermask dam.`,
        });
      }
    }
  }

  // 6. Antenna module keepout & lateral clearance check
  for (const item of bboxes) {
    if (item.comp.role !== 'antenna_module') continue;

    const hasKeepout = snapshot.keepouts.some((k) => {
      const kBox: Box = {
        x1: k.xMil,
        y1: k.yMil,
        x2: k.xMil + k.widthMil,
        y2: k.yMil + k.heightMil,
      };
      return boxesOverlap(item.box, kBox) && k.layers.length >= snapshot.layerCount;
    });

    if (!hasKeepout) {
      diagnostics.push({
        code: 'PCB_ANTENNA_LATERAL_KEEPOUT',
        severity: 'error',
        category: 'layout',
        message: `Antenna module ${item.comp.ref} is missing a full ${snapshot.layerCount}-layer copper keepout zone.`,
        refs: [item.comp.ref],
        suggestion: `Add a ${snapshot.layerCount}-layer copper keepout under and around ${item.comp.ref}'s PCB antenna.`,
      });
    }

    // Check lateral 250-mil clearance around the antenna module (board-edge aware)
    const ox = snapshot.originXMil ?? 0;
    const oy = snapshot.originYMil ?? 0;
    const bx2 = ox + snapshot.widthMil;
    const by2 = oy + snapshot.heightMil;
    const dLeft = Math.abs(item.box.x1 - ox);
    const dRight = Math.abs(bx2 - item.box.x2);
    const dBottom = Math.abs(item.box.y1 - oy);
    const dTop = Math.abs(by2 - item.box.y2);
    const minEdge = Math.min(dLeft, dRight, dBottom, dTop);

    const lateralZone: Box =
      minEdge === dTop
        ? { x1: item.box.x1 - 250, y1: item.box.y1 - 100, x2: item.box.x2 + 250, y2: by2 }
        : minEdge === dBottom
          ? { x1: item.box.x1 - 250, y1: oy, x2: item.box.x2 + 250, y2: item.box.y2 + 100 }
          : minEdge === dLeft
            ? { x1: ox, y1: item.box.y1 - 250, x2: item.box.x2 + 100, y2: item.box.y2 + 250 }
            : { x1: item.box.x1 - 100, y1: item.box.y1 - 250, x2: bx2, y2: item.box.y2 + 250 };
    for (const other of bboxes) {
      if (other.comp.ref === item.comp.ref) continue;
      if (other.comp.role === 'fiducial' || other.comp.role === 'test_point') continue;
      if (boxesOverlap(lateralZone, other.box)) {
        diagnostics.push({
          code: 'PCB_ANTENNA_LATERAL_KEEPOUT',
          severity: 'error',
          category: 'layout',
          message: `Component ${other.comp.ref} intrudes within 250 mil lateral clearance of antenna module ${item.comp.ref}.`,
          refs: [item.comp.ref, other.comp.ref],
          suggestion: `Move ${other.comp.ref} > 250 mil away laterally or shift ${item.comp.ref} clear of adjacent parts.`,
        });
      }
    }
  }

  // 7. Missing DFM features (Fiducials, Mounting Holes, Test Points)
  const fiducials = snapshot.components.filter((c) => c.role === 'fiducial').length;
  const mountingHoles = snapshot.components.filter((c) => c.role === 'mounting_hole').length;
  const testPoints = snapshot.components.filter((c) => c.role === 'test_point').length;

  if (fiducials < 3 || mountingHoles < 2 || testPoints < 1) {
    diagnostics.push({
      code: 'PCB_MISSING_DFM_FEATURES',
      severity: 'warning',
      category: 'layout',
      message: `DFM/testability gaps: fiducials=${fiducials} (need >=3), mounting_holes=${mountingHoles} (need >=2), test_points=${testPoints} (need >=1).`,
      suggestion: `Add 3 global fiducials, >=2 M3 mounting holes, and oscilloscope test points.`,
    });
  }

  // 8. Pad-pair overlap & paste aperture audit (P9.1)
  const padAudit = auditPadPairs(snapshot, {
    padGapWarnMil: options.padGapWarnMil,
  });
  diagnostics.push(...padAudit.diagnostics);

  // 9. Silkscreen GTO/GBO bounds vs board outline audit (P9.5)
  const silkAudit = auditSilkBounds(snapshot, {
    silkOverhangAllow: options.silkOverhangAllow,
  });
  diagnostics.push(...silkAudit.diagnostics);

  return diagnostics;
}
