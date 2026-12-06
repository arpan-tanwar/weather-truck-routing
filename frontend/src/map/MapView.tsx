import * as maplibregl from 'maplibre-gl'
import type { GeoJSONSource, Map as MlMap, MapLayerMouseEvent } from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url'
import { memo, useEffect, useRef, useState } from 'react'
import type { Checkpoint, HeatmapResponse, PlanResponse, RouteStop } from '../api/types'
import type { HeatMetric } from '../lib/risk'
import { debugAttach, debugDetach } from './debug'
import {
  CHECKPOINT_LAYERS,
  checkpointsCollection,
  endpointsCollection,
  ensureOverlay,
  LYR,
  routesCollection,
  SRC,
  STYLE_URLS,
  tintBasemap,
  type Theme,
} from './layers'
import { checkpointPopup } from './popup'
import { useHeatLayer } from './useHeatLayer'
import { useTripFit } from './useTripFit'
import { useStopMarkers, useTruckMarker } from './useTruckMarkers'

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
  /** Hours-of-service stops of the selected route. */
  stops: RouteStop[]
}

// MapLibre resolves its (self-contained) worker relative to import.meta.url, which
// bundlers rewrite; point it at the emitted asset explicitly.
maplibregl.setWorkerUrl(workerUrl)

const US_CENTER: [number, number] = [-98.5, 39]
/** Below this width the map sits above the planner sheet (see styles/layout.css). */
const NARROW_QUERY = '(max-width: 899px)'

/** Camera offset that puts the map's centre point just above the timeline overlay. */
function aboveTimelineOffset(map: MlMap): [number, number] {
  const mapRect = map.getContainer().getBoundingClientRect()
  const timeline = document.querySelector('.timeline')?.getBoundingClientRect()
  if (!timeline) return [0, 0]
  const targetY = timeline.top - mapRect.top - 16
  return [0, targetY - mapRect.height / 2]
}

function geojsonSource(map: MlMap, id: string): GeoJSONSource | undefined {
  return map.getSource(id) as GeoJSONSource | undefined
}

/**
 * The route map. This component owns the MapLibre instance, the basemap theme,
 * the route/checkpoint sources and popups; the heatmap, camera fit and markers
 * live in their own hooks (useHeatLayer, useTripFit, useTruckMarkers).
 */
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
  stops,
}: Props) {
  const container = useRef<HTMLDivElement>(null)
  const mapRef = useRef<MlMap | null>(null)
  const popupRef = useRef<maplibregl.Popup | null>(null)
  // Set once the user pans/zooms (or focuses a checkpoint) after a trip was fitted,
  // so later overlay resizes do not yank the camera back.
  const userMovedRef = useRef(false)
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
      attributionControl: false,
      fadeDuration: 0,
    })
    mapRef.current = map
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right')
    // Phones: the bottom edge belongs to the timeline, so the attribution sits
    // under the zoom buttons as its (i) button.
    const narrow = window.matchMedia(NARROW_QUERY).matches
    map.addControl(
      new maplibregl.AttributionControl({ compact: true }),
      narrow ? 'top-right' : 'bottom-right',
    )
    if (narrow)
      map.once('load', () =>
        map
          .getContainer()
          .querySelector('.maplibregl-ctrl-attrib')
          ?.classList.remove('maplibregl-compact-show'),
      )
    map.on('movestart', (e: { originalEvent?: unknown }) => {
      if (e.originalEvent) userMovedRef.current = true
    })
    debugAttach(map)

    map.on('style.load', () => {
      tintBasemap(map, themeRef.current)
      ensureOverlay(map, themeRef.current)
      setStyleVersion((v) => v + 1)
    })

    const onCheckpointClick = (e: MapLayerMouseEvent) => {
      const index = e.features?.[0]?.properties?.index as number | undefined
      const cp = latest.current.checkpoints.find((c) => c.index === index)
      if (cp) openPopup(cp)
    }
    for (const layer of CHECKPOINT_LAYERS) map.on('click', layer, onCheckpointClick)
    map.on('click', LYR.routeHit, (e: MapLayerMouseEvent) => {
      if (map.queryRenderedFeatures(e.point, { layers: CHECKPOINT_LAYERS }).length) return
      const id = e.features?.[0]?.properties?.id as string | undefined
      if (id) latest.current.onSelectRoute(id)
    })
    for (const layer of [...CHECKPOINT_LAYERS, LYR.routeHit]) {
      map.on('mouseenter', layer, () => (map.getCanvas().style.cursor = 'pointer'))
      map.on('mouseleave', layer, () => (map.getCanvas().style.cursor = ''))
    }

    function openPopup(cp: Checkpoint) {
      popupRef.current?.remove()
      popupRef.current = new maplibregl.Popup({
        closeButton: true,
        maxWidth: '280px',
        offset: 10,
        // On phones the timeline covers the lower map, so open above the point;
        // elsewhere MapLibre picks the side that fits.
        ...(window.matchMedia(NARROW_QUERY).matches ? { anchor: 'bottom' as const } : {}),
      })
        .setLngLat([cp.lon, cp.lat])
        .setDOMContent(checkpointPopup(cp, latest.current.selectedRouteId))
        .addTo(map)
    }
    openPopupRef.current = openPopup

    return () => {
      popupRef.current?.remove()
      map.remove()
      mapRef.current = null
      debugDetach()
    }
  }, [])

  // ---- theme: swap basemap; overlays are re-added on style.load -------------
  useEffect(() => {
    if (themeRef.current === theme) return
    themeRef.current = theme
    mapRef.current?.setStyle(STYLE_URLS[theme])
  }, [theme])

  // ---- routes and trip ends ----------------------------------------------------
  useEffect(() => {
    const map = mapRef.current
    if (!map || styleVersion === 0) return
    geojsonSource(map, SRC.routes)?.setData(
      plan ? routesCollection(plan, selectedRouteId) : { type: 'FeatureCollection', features: [] },
    )
  }, [plan, selectedRouteId, styleVersion])

  useEffect(() => {
    const map = mapRef.current
    if (!map || styleVersion === 0) return
    geojsonSource(map, SRC.endpoints)?.setData(endpointsCollection(plan))
  }, [plan, styleVersion])

  // ---- checkpoints of the selected route --------------------------------------
  useEffect(() => {
    const map = mapRef.current
    if (!map || styleVersion === 0) return
    geojsonSource(map, SRC.checkpoints)?.setData(checkpointsCollection(checkpoints))
    popupRef.current?.remove()
  }, [checkpoints, styleVersion])

  useTripFit(mapRef, plan, userMovedRef)
  useStopMarkers(mapRef, stops, checkpoints)
  useHeatLayer(mapRef, styleVersion, {
    heatmap,
    corridor: plan?.corridor,
    metric,
    visible: heatVisible,
  })
  useTruckMarker(mapRef, {
    checkpoints,
    departure: plan?.request.departure,
    route: plan?.routes.find((r) => r.id === selectedRouteId),
    stops,
  })

  // ---- focus a checkpoint from the list ----------------------------------------
  useEffect(() => {
    const map = mapRef.current
    if (!map || !focus) return
    const cp = focus.checkpoint
    userMovedRef.current = true
    map.easeTo({
      center: [cp.lon, cp.lat],
      zoom: Math.max(map.getZoom(), 7),
      duration: 600,
      // On phones the timeline covers much of the short map: put the point just above
      // it, so the popup (anchored above the point) has the most room.
      ...(window.matchMedia(NARROW_QUERY).matches ? { offset: aboveTimelineOffset(map) } : {}),
    })
    openPopupRef.current(cp)
  }, [focus])

  return (
    <div ref={container} className="map" role="region" aria-label="Route map" data-testid="map" />
  )
}

export const MapView = memo(MapViewImpl)
