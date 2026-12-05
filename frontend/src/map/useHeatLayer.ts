import type { ImageSource, Map as MlMap } from 'maplibre-gl'
import { useEffect, useMemo, type RefObject } from 'react'
import type { HeatmapResponse, LonLat } from '../api/types'
import { hourScores } from '../lib/heatmap'
import { buildRaster, colorLut, renderRaster, sampleScore, type Raster } from '../lib/heatRaster'
import { hourStore } from '../lib/hourStore'
import type { HeatMetric } from '../lib/risk'
import { debugHeatFrame, debugSet } from './debug'
import { LYR, SRC } from './layers'

interface HeatInput {
  heatmap: HeatmapResponse | null
  corridor: LonLat[][] | undefined
  metric: HeatMetric
  visible: boolean
}

/**
 * The corridor heatmap: interpolation stencils are built once per trip, then each
 * forecast hour is one multiply-add pass into a reused image, at most once per
 * animation frame, driven by the hour store rather than React renders.
 */
export function useHeatLayer(
  mapRef: RefObject<MlMap | null>,
  styleVersion: number,
  { heatmap, corridor, metric, visible }: HeatInput,
): void {
  const raster = useMemo<Raster | null>(
    () =>
      heatmap && corridor && heatmap.points.length > 0 ? buildRaster(heatmap, corridor) : null,
    [heatmap, corridor],
  )
  const scores = useMemo(() => (heatmap ? hourScores(heatmap, metric) : null), [heatmap, metric])
  const lut = useMemo(() => colorLut(metric === 'risk' ? 'levels' : 'continuous'), [metric])

  useEffect(() => {
    const map = mapRef.current
    if (!map || styleVersion === 0 || !map.getLayer(LYR.heat)) return
    map.setLayoutProperty(LYR.heat, 'visibility', visible && raster ? 'visible' : 'none')
  }, [mapRef, visible, raster, styleVersion])

  useEffect(() => {
    const map = mapRef.current
    if (!map || styleVersion === 0 || !raster || !scores) return
    const src = map.getSource(SRC.heat) as ImageSource | undefined
    if (!src) return
    // One pixel buffer per trip; corridor pixels are overwritten each hour and
    // everything outside the corridor stays transparent.
    const pixels = new Uint8ClampedArray(raster.width * raster.height * 4)
    const image = new ImageData(pixels, raster.width, raster.height)
    debugSet({ heatBuildMs: raster.buildMs, heatSize: [raster.width, raster.height] })
    let frame: number | null = null
    let shown = -1
    let placed = false
    const apply = () => {
      frame = null
      const hour = hourStore.get()
      if (hour === shown) return
      shown = hour
      const values = scores[hour] ?? scores[0]
      if (!values) return
      const painted = renderRaster(raster, values, lut, pixels)
      src.updateImage(placed ? { image } : { image, coordinates: raster.coordinates })
      placed = true
      debugHeatFrame(hour, painted, (lon, lat) => sampleScore(raster, values, lon, lat))
    }
    apply()
    // Coalesce bursts of slider events into at most one repaint per animation frame.
    const unsubscribe = hourStore.subscribe(() => {
      if (frame === null) frame = requestAnimationFrame(apply)
    })
    return () => {
      unsubscribe()
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [mapRef, raster, scores, lut, styleVersion])
}
