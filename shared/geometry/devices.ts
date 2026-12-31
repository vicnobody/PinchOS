import type { Edge, ScreenMetrics } from '../protocol/types.js';

export const CREDIT_CARD_WIDTH_MM = 85.6;
export const CREDIT_CARD_HEIGHT_MM = 53.98;
export const MM_PER_INCH = 25.4;

export const BEZEL_PRESETS = {
  bare: { label: '手機裸機 (2.0 mm)', mm: 2.0 },
  slim: { label: '手機薄殼 (3.5 mm)', mm: 3.5 },
  thick: { label: '手機厚殼 (5.0 mm)', mm: 5.0 },
  ipad: { label: 'iPad 邊框 (9.0 mm)', mm: 9.0 },
} as const;

export type BezelPresetKey = keyof typeof BEZEL_PRESETS;

export interface DeviceBucket {
  name: string;
  shortCss: number;
  longCss: number;
  dpr: number;
  ppi: number;
}

/**
 * Common mobile CSS viewport buckets (portrait-normalized short x long @ dpr)
 * used as Tier 2 fallback before user credit-card calibration (Spec §3).
 */
export const DEVICE_LOOKUP_TABLE: DeviceBucket[] = [
  // iPhone 16 Pro Max / 15 Pro Max / 14 Pro Max
  { name: 'iPhone Pro Max (6.7–6.9")', shortCss: 440, longCss: 956, dpr: 3, ppi: 460 },
  { name: 'iPhone Pro Max / Plus (6.7")', shortCss: 430, longCss: 932, dpr: 3, ppi: 460 },
  { name: 'iPhone 12/13/14 Pro Max', shortCss: 428, longCss: 926, dpr: 3, ppi: 458 },
  // iPhone 16 Pro
  { name: 'iPhone 16 Pro (6.3")', shortCss: 402, longCss: 874, dpr: 3, ppi: 460 },
  // iPhone 14 Pro / 15 / 15 Pro / 16
  { name: 'iPhone 14–16 (6.1")', shortCss: 393, longCss: 852, dpr: 3, ppi: 460 },
  // iPhone 12 / 13 / 14
  { name: 'iPhone 12/13/14 (6.1")', shortCss: 390, longCss: 844, dpr: 3, ppi: 460 },
  // iPhone X / XS / 11 Pro / 12 mini / 13 mini (bucket collision noted in §3)
  { name: 'iPhone X/XS/11 Pro/mini', shortCss: 375, longCss: 812, dpr: 3, ppi: 458 },
  // iPhone XR / 11
  { name: 'iPhone XR/11 (6.1")', shortCss: 414, longCss: 896, dpr: 2, ppi: 326 },
  // iPhone XS Max / 11 Pro Max
  { name: 'iPhone XS Max / 11 Pro Max', shortCss: 414, longCss: 896, dpr: 3, ppi: 458 },
  // iPhone SE 2/3 / 8
  { name: 'iPhone SE / 8 (4.7")', shortCss: 375, longCss: 667, dpr: 2, ppi: 326 },
  // Common Android flagship & midrange buckets
  { name: 'Pixel / Galaxy (6.1–6.3")', shortCss: 412, longCss: 915, dpr: 2.625, ppi: 416 },
  { name: 'Galaxy S / Pixel Pro', shortCss: 412, longCss: 915, dpr: 3, ppi: 489 },
  { name: 'Galaxy S23/S24 (6.1–6.2")', shortCss: 360, longCss: 780, dpr: 3, ppi: 425 },
  { name: 'Android Compact (6.1")', shortCss: 360, longCss: 800, dpr: 3, ppi: 420 },
  { name: 'Android Large (6.7")', shortCss: 384, longCss: 854, dpr: 2.8125, ppi: 440 },
  // iPad lineup (portrait-normalized short x long @2x)
  { name: 'iPad Pro 13" / 12.9"', shortCss: 1024, longCss: 1366, dpr: 2, ppi: 264 },
  { name: 'iPad Pro 13" (M4)', shortCss: 1032, longCss: 1376, dpr: 2, ppi: 264 },
  { name: 'iPad Pro 11" (M4)', shortCss: 834, longCss: 1210, dpr: 2, ppi: 264 },
  { name: 'iPad Pro 11" / Air 11"', shortCss: 834, longCss: 1194, dpr: 2, ppi: 264 },
  { name: 'iPad Air 10.9" / iPad 10', shortCss: 820, longCss: 1180, dpr: 2, ppi: 264 },
  { name: 'iPad 10.2"', shortCss: 810, longCss: 1080, dpr: 2, ppi: 264 },
  { name: 'iPad mini 6/7 (8.3")', shortCss: 744, longCss: 1133, dpr: 2, ppi: 326 },
  { name: 'iPad mini 5 / Air 9.7"', shortCss: 768, longCss: 1024, dpr: 2, ppi: 264 },
];

export interface SavedCalibration {
  ppi: number;
  bezelMm: Record<Edge, number>;
  preset?: BezelPresetKey;
}

export function uniformEdges(mm: number): Record<Edge, number> {
  return { L: mm, R: mm, T: mm, B: mm };
}

export function cssPxPerMmFromPpi(ppi: number, dpr: number): number {
  return ppi / MM_PER_INCH / dpr;
}

export function calibrationFromCreditCard(boxCssWidth: number, dpr: number): {
  cssPxPerMm: number;
  ppi: number;
} {
  const safeBox = Math.max(40, boxCssWidth);
  const cssPxPerMm = safeBox / CREDIT_CARD_WIDTH_MM;
  const ppi = cssPxPerMm * dpr * MM_PER_INCH;
  return { cssPxPerMm, ppi };
}

export function lookupDevicePpi(
  cssWidth: number,
  cssHeight: number,
  dpr: number
): DeviceBucket | undefined {
  const shortCss = Math.min(cssWidth, cssHeight);
  const longCss = Math.max(cssWidth, cssHeight);

  let best: DeviceBucket | undefined;
  let bestScore = Infinity;

  for (const entry of DEVICE_LOOKUP_TABLE) {
    const dw = Math.abs(entry.shortCss - shortCss);
    const dh = Math.abs(entry.longCss - longCss);
    const dd = Math.abs(entry.dpr - dpr);
    // Allow small browser chrome differences on height (e.g. Safari/Chrome address bar)
    if (dw <= 6 && dh <= 140 && dd <= 0.35) {
      const score = dw * 5 + dh * 0.4 + dd * 40;
      if (score < bestScore) {
        bestScore = score;
        best = entry;
      }
    }
  }
  return best;
}

export interface EstimateScreenInput {
  cssWidth: number;
  cssHeight: number;
  dpr: number;
  isTouch?: boolean;
  savedCalibration?: SavedCalibration;
  safeAreaCssPx?: Record<Edge, number>;
}

/**
 * Three-Tier Physical Calibration Waterfall (Spec §3):
 * 1. Saved user calibration (calibrated: true)
 * 2. Device lookup table (calibrated: false)
 * 3. Fallback: ~155 CSS ppi for mobile / 96 CSS ppi for desktop (calibrated: false)
 */
export function estimateScreenMetrics(input: EstimateScreenInput): ScreenMetrics {
  const dpr = Math.max(1, input.dpr || 1);
  const cssWidth = Math.max(100, input.cssWidth);
  const cssHeight = Math.max(100, input.cssHeight);
  const isTouch = input.isTouch ?? Math.min(cssWidth, cssHeight) <= 500;

  let ppi: number;
  let calibrated = false;
  let bezelMm = uniformEdges(BEZEL_PRESETS.bare.mm);

  if (input.savedCalibration && Number.isFinite(input.savedCalibration.ppi) && input.savedCalibration.ppi > 50) {
    ppi = input.savedCalibration.ppi;
    bezelMm = { ...input.savedCalibration.bezelMm };
    calibrated = true;
  } else {
    const match = lookupDevicePpi(cssWidth, cssHeight, dpr);
    if (match) {
      ppi = match.ppi;
      if (match.name.startsWith('iPad')) {
        bezelMm = uniformEdges(BEZEL_PRESETS.ipad.mm);
      }
    } else {
      // Tier 3 fallback: ~155 CSS ppi (6.1 CSS px/mm) on mobile web, 96 CSS ppi on desktop
      const fallbackCssPpi = isTouch ? (Math.min(cssWidth, cssHeight) >= 650 ? 132 : 155) : 96;
      ppi = fallbackCssPpi * dpr;
    }
  }

  const pxPerMm = cssPxPerMmFromPpi(ppi, dpr);
  const safePx = input.safeAreaCssPx ?? { L: 0, R: 0, T: 0, B: 0 };

  return {
    widthMm: cssWidth / pxPerMm,
    heightMm: cssHeight / pxPerMm,
    cssWidth,
    cssHeight,
    dpr,
    ppi,
    calibrated,
    bezelMm,
    safeAreaMm: {
      L: (safePx.L || 0) / pxPerMm,
      R: (safePx.R || 0) / pxPerMm,
      T: (safePx.T || 0) / pxPerMm,
      B: (safePx.B || 0) / pxPerMm,
    },
  };
}
