/** 10 schematic units = 100 mil (EasyEDA Pro standard schematic grid). */
export const GRID_UNIT = 10;

export type PaperSize = 'A4' | 'A3' | 'A2';

export interface PaperSpec {
  width: number;
  height: number;
  margin: number;
  titleBlockWidth: number;
  titleBlockHeight: number;
}

export const PAPER_DIMENSIONS: Record<PaperSize, PaperSpec> = {
  A4: { width: 1170, height: 830, margin: 40, titleBlockWidth: 420, titleBlockHeight: 130 },
  A3: { width: 1650, height: 1170, margin: 40, titleBlockWidth: 420, titleBlockHeight: 130 },
  A2: { width: 2340, height: 1650, margin: 40, titleBlockWidth: 420, titleBlockHeight: 130 },
};

/** Snap a numeric coordinate or dimension to the nearest grid multiple. */
export function snapToGrid(value: number, grid: number = GRID_UNIT): number {
  return Math.round(value / grid) * grid;
}
