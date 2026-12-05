import type { Map as MlMap } from 'maplibre-gl'
import type { Padding } from './fitPadding'

/**
 * Read-only hooks the end-to-end tests use to check map behaviour (heat repaint
 * per hour, interpolated values, camera padding). They exist only in dev builds,
 * which is what the Playwright suite runs against, or in a build made with
 * VITE_E2E_HOOKS=1; production bundles compile them away.
 */
export const DEBUG_HOOKS: boolean = import.meta.env.DEV || import.meta.env.VITE_E2E_HOOKS === '1'

export interface MapDebug {
  map: MlMap
  heatUpdates: number
  lastHeatHour: number
  /** Corridor pixels painted in the last frame. */
  lastHeatPixels: number
  /** Raster build time (ms) and size, for the performance log. */
  heatBuildMs?: number
  heatSize?: [number, number]
  /** Interpolated 0–5 score at a point for the shown hour (what the colour encodes). */
  heatSample?: (lon: number, lat: number) => number
  /** Camera padding used by the last trip fit (tests check endpoints stay visible). */
  fitPadding?: Padding
}

declare global {
  interface Window {
    __wtr?: MapDebug
  }
}

export function debugAttach(map: MlMap): void {
  if (DEBUG_HOOKS) window.__wtr = { map, heatUpdates: 0, lastHeatHour: -1, lastHeatPixels: 0 }
}

export function debugDetach(): void {
  if (DEBUG_HOOKS) delete window.__wtr
}

export function debugSet(patch: Partial<MapDebug>): void {
  if (DEBUG_HOOKS && window.__wtr) Object.assign(window.__wtr, patch)
}

/** Record one heat repaint. */
export function debugHeatFrame(
  hour: number,
  pixels: number,
  sample: (lon: number, lat: number) => number,
): void {
  const dbg = DEBUG_HOOKS ? window.__wtr : undefined
  if (!dbg) return
  dbg.heatUpdates += 1
  dbg.lastHeatHour = hour
  dbg.lastHeatPixels = pixels
  dbg.heatSample = sample
}
