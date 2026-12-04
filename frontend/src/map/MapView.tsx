import * as maplibregl from 'maplibre-gl'
import type { GeoJSONSource, ImageSource, Map as MlMap, MapLayerMouseEvent } from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { Checkpoint, HeatmapResponse, PlanResponse } from '../api/types'
import { hourScores } from '../lib/heatmap'
import { buildRaster, colorLut, renderRaster, sampleScore, type Raster } from '../lib/heatRaster'
import { hourStore } from '../lib/hourStore'
import { levelInfo, type HeatMetric } from '../lib/risk'
import { routeColor } from '../lib/routes'
import { positionAt } from '../lib/timeline'
import {
  checkpointsCollection,
  ensureOverlay,
  LYR,
  routesCollection,
  SRC,
  STYLE_URLS,
  tintBasemap,
  type Theme,
} from './layers'
import { checkpointPopup } from './popup'

export interface FocusRequest {
  checkpoint: Checkpoint
  nonce: number
}

interface Props {
  plan: PlanResponse | null
  selectedRouteId: string
  checkpoints: Checkpoint[]
  onSelectRoute: (id: string) => void
  heatmap: HeatmapResponse | null
  metric: HeatMetric
  heatVisible: boolean
  theme: Theme
  focus: FocusRequest | null
}

/** Debug hooks used by the end-to-end tests to verify scrubbing behaviour. */
interface MapDebug {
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
}

declare global {
  interface Window {
    __wtr?: MapDebug
  }
}

// MapLibre resolves its (self-contained) worker relative to import.meta.url, which
// bundlers rewrite; point it at the emitted asset explicitly.
maplibregl.setWorkerUrl(workerUrl)

const US_CENTER: [number, number] = [-98.5, 39]

function geojsonSource(map: MlMap, id: string): GeoJSONSource | undefined {
  return map.getSource(id) as GeoJSONSource | undefined
}

function truckElement(): HTMLDivElement {
  const el = document.createElement('div')
  el.className = 'truck-marker'
  el.setAttribute('data-testid', 'truck-marker')
  el.innerHTML =
    '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M2 6h11v9H2zM13 9h4.5l3.5 3.5V15h-8z" fill="currentColor"/><circle cx="6" cy="17" r="2" fill="currentColor"/><circle cx="17" cy="17" r="2" fill="currentColor"/></svg>'
  return el
}

function endpointElement(kind: 'origin' | 'destination'): HTMLDivElement {
  const el = document.createElement('div')
  el.className = `endpoint-marker endpoint-${kind}`
  el.setAttribute('aria-label', kind === 'origin' ? 'Origin' : 'Destination')
  return el
}

function MapViewImpl({
  plan,
  selectedRouteId,
  checkpoints,
  onSelectRoute,
  heatmap,
  metric,
  heatVisible,
  theme,
  focus,
}: Props) {
  const container = useRef<HTMLDivElement>(null)
  const mapRef = useRef<MlMap | null>(null)
  const popupRef = useRef<maplibregl.Popup | null>(null)
  const truckRef = useRef<maplibregl.Marker | null>(null)
  const endpointsRef = useRef<maplibregl.Marker[]>([])
  const [styleVersion, setStyleVersion] = useState(0)
  const themeRef = useRef(theme)
  const openPopupRef = useRef<(cp: Checkpoint) => void>(() => undefined)

  // Latest values for map event handlers registered once.
  const latest = useRef({ checkpoints, selectedRouteId, onSelectRoute })
  useEffect(() => {
    latest.current = { checkpoints, selectedRouteId, onSelectRoute }
  }, [checkpoints, selectedRouteId, onSelectRoute])

  // ---- create the map once -------------------------------------------------
  useEffect(() => {
    if (!container.current) return
    const map = new maplibregl.Map({
      container: container.current,
      style: STYLE_URLS[themeRef.current],
      center: US_CENTER,
      zoom: 3.4,
      attributionControl: { compact: true },
      fadeDuration: 0,
    })
    mapRef.current = map
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right')
    window.__wtr = { map, heatUpdates: 0, lastHeatHour: -1, lastHeatPixels: 0 }

    map.on('style.load', () => {
      tintBasemap(map, themeRef.current)
      ensureOverlay(map)
      setStyleVersion((v) => v + 1)
    })

    map.on('click', LYR.checkpoints, (e: MapLayerMouseEvent) => {
      const index = e.features?.[0]?.properties?.index as number | undefined
      const cp = latest.current.checkpoints.find((c) => c.index === index)
      if (!cp) return
      openPopup(cp)
    })
    map.on('click', LYR.routeHit, (e: MapLayerMouseEvent) => {
      if (map.queryRenderedFeatures(e.point, { layers: [LYR.checkpoints] }).length) return
      const id = e.features?.[0]?.properties?.id as string | undefined
      if (id) latest.current.onSelectRoute(id)
    })
    for (const layer of [LYR.checkpoints, LYR.routeHit]) {
      map.on('mouseenter', layer, () => (map.getCanvas().style.cursor = 'pointer'))
      map.on('mouseleave', layer, () => (map.getCanvas().style.cursor = ''))
    }

    function openPopup(cp: Checkpoint) {
      popupRef.current?.remove()
      popupRef.current = new maplibregl.Popup({ closeButton: true, maxWidth: '280px', offset: 10 })
        .setLngLat([cp.lon, cp.lat])
        .setDOMContent(checkpointPopup(cp, latest.current.selectedRouteId))
        .addTo(map)
    }
    openPopupRef.current = openPopup

    return () => {
      popupRef.current?.remove()
      map.remove()
      mapRef.current = null
      delete window.__wtr
    }
  }, [])

  // ---- theme: swap basemap; overlays are re-added on style.load -------------
  useEffect(() => {
    if (themeRef.current === theme) return
    themeRef.current = theme
    mapRef.current?.setStyle(STYLE_URLS[theme])
  }, [theme])

  // ---- routes ----------------------------------------------------------------
  useEffect(() => {
    const map = mapRef.current
    if (!map || styleVersion === 0) return
    const src = geojsonSource(map, SRC.routes)
    src?.setData(
      plan ? routesCollection(plan, selectedRouteId) : { type: 'FeatureCollection', features: [] },
    )
  }, [plan, selectedRouteId, styleVersion])

  // ---- checkpoints of the selected route --------------------------------------
  useEffect(() => {
    const map = mapRef.current
    if (!map || styleVersion === 0) return
    geojsonSource(map, SRC.checkpoints)?.setData(checkpointsCollection(checkpoints))
    popupRef.current?.remove()
  }, [checkpoints, styleVersion])

  // ---- endpoints + fit to the trip when a new plan arrives ---------------------
  useEffect(() => {
    const map = mapRef.current
    for (const m of endpointsRef.current) m.remove()
    endpointsRef.current = []
    if (!map || !plan) return
    const { origin, destination } = plan.request
    endpointsRef.current = [
      new maplibregl.Marker({ element: endpointElement('origin') })
        .setLngLat([origin.lon, origin.lat])
        .addTo(map),
      new maplibregl.Marker({ element: endpointElement('destination') })
        .setLngLat([destination.lon, destination.lat])
        .addTo(map),
    ]
    const bounds = new maplibregl.LngLatBounds()
    for (const r of plan.routes) for (const c of r.geometry) bounds.extend(c)
    const wide = window.matchMedia('(min-width: 900px)').matches
    // The timeline card floats over the bottom of the map; keep the routes clear of it.
    const timeline = map.getContainer().closest('.map-area')?.querySelector('.timeline')
    const covered = timeline ? timeline.getBoundingClientRect().height + 40 : 0
    map.fitBounds(bounds, {
      padding: wide
        ? { top: 110, bottom: Math.max(200, covered), left: 480, right: 70 }
        : { top: 48, bottom: Math.max(215, covered), left: 30, right: 30 },
      duration: 900,
      maxZoom: 10,
    })
  }, [plan])

  // ---- heatmap: interpolate once per trip, repaint one image per hour ----------
  const corridor = plan?.corridor
  const raster = useMemo<Raster | null>(
    () =>
      heatmap && corridor && heatmap.points.length > 0 ? buildRaster(heatmap, corridor) : null,
    [heatmap, corridor],
  )
  const scores = useMemo(() => (heatmap ? hourScores(heatmap, metric) : null), [heatmap, metric])
  const lut = useMemo(() => colorLut(), [])

  useEffect(() => {
    const map = mapRef.current
    if (!map || styleVersion === 0 || !map.getLayer(LYR.heat)) return
    map.setLayoutProperty(LYR.heat, 'visibility', heatVisible && raster ? 'visible' : 'none')
  }, [heatVisible, raster, styleVersion])

  useEffect(() => {
    const map = mapRef.current
    if (!map || styleVersion === 0 || !raster || !scores) return
    const src = map.getSource(SRC.heat) as ImageSource | undefined
    if (!src) return
    // One pixel buffer per trip; corridor pixels are overwritten each hour and
    // everything outside the corridor stays transparent.
    const pixels = new Uint8ClampedArray(raster.width * raster.height * 4)
    const image = new ImageData(pixels, raster.width, raster.height)
    const dbg = window.__wtr
    if (dbg) {
      dbg.heatBuildMs = raster.buildMs
      dbg.heatSize = [raster.width, raster.height]
    }
    let frame: number | null = null
    let shown = -1
    let placed = false
    const apply = () => {
      frame = null
      const hour = hourStore.get()
      if (hour === shown) return
      shown = hour
      const hourScores = scores[hour] ?? scores[0]
      if (!hourScores) return
      const painted = renderRaster(raster, hourScores, lut, pixels)
      src.updateImage(placed ? { image } : { image, coordinates: raster.coordinates })
      placed = true
      const dbg = window.__wtr
      if (dbg) {
        dbg.heatUpdates += 1
        dbg.lastHeatHour = hour
        dbg.lastHeatPixels = painted
        dbg.heatSample = (lon, lat) => sampleScore(raster, hourScores, lon, lat)
      }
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
  }, [raster, scores, lut, styleVersion])

  // ---- truck marker follows the forecast hour ---------------------------------
  const departure = plan?.request.departure
  useEffect(() => {
    const map = mapRef.current
    truckRef.current?.remove()
    truckRef.current = null
    if (!map || !departure || checkpoints.length === 0) return
    const el = truckElement()
    const marker = new maplibregl.Marker({ element: el })
    truckRef.current = marker
    const base = new Date(departure)
    base.setUTCMinutes(0, 0, 0)
    let frame: number | null = null
    const update = () => {
      frame = null
      const t = base.getTime() + hourStore.get() * 3_600_000
      const pos = positionAt(checkpoints, Math.max(t, Date.parse(departure)))
      if (!pos) return
      marker.setLngLat([pos.lon, pos.lat])
      if (!marker.getElement().isConnected) marker.addTo(map)
      el.dataset.status = pos.status
      el.style.setProperty(
        '--truck-ring',
        pos.level ? levelInfo(pos.level).hex : routeColor(selectedRouteId),
      )
    }
    update()
    const unsubscribe = hourStore.subscribe(() => {
      if (frame === null) frame = requestAnimationFrame(update)
    })
    return () => {
      unsubscribe()
      if (frame !== null) cancelAnimationFrame(frame)
      marker.remove()
    }
  }, [checkpoints, departure, selectedRouteId])

  // ---- focus a checkpoint from the list ----------------------------------------
  useEffect(() => {
    const map = mapRef.current
    if (!map || !focus) return
    const cp = focus.checkpoint
    map.easeTo({ center: [cp.lon, cp.lat], zoom: Math.max(map.getZoom(), 7), duration: 600 })
    openPopupRef.current(cp)
  }, [focus])

  return (
    <div ref={container} className="map" role="region" aria-label="Route map" data-testid="map" />
  )
}

export const MapView = memo(MapViewImpl)
