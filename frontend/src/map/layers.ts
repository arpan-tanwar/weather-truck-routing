import type { ExpressionSpecification, Map as MlMap } from 'maplibre-gl'
import type { FeatureCollection, LineString, Point } from 'geojson'
import type { Checkpoint, LonLat, PlanResponse } from '../api/types'
import { LEVELS } from '../lib/risk'
import { routeColor } from '../lib/routes'

export type Theme = 'dark' | 'light'

export const STYLE_URLS: Record<Theme, string> = {
  dark: 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json',
  light: 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json',
}

export const SRC = {
  routes: 'routes',
  checkpoints: 'checkpoints',
  endpoints: 'endpoints',
  heat: 'heat',
} as const
export const LYR = {
  heat: 'heat',
  routeCasing: 'route-casing',
  routeLine: 'route-line',
  routeHit: 'route-hit',
  /** Checkpoints along the way, drawn above the basemap's labels. */
  checkpoints: 'checkpoints',
  /** The origin and destination checkpoints, drawn beneath the labels. */
  checkpointEnds: 'checkpoint-ends',
  endpoints: 'endpoints',
} as const

/** Layers whose features open a checkpoint popup when clicked. */
export const CHECKPOINT_LAYERS: string[] = [LYR.checkpoints, LYR.checkpointEnds]

/** Ring colours of the trip's two ends (match the From/To dots in the form). */
const ENDPOINT_RING: Record<Theme, { origin: string; destination: string }> = {
  dark: { origin: '#eaf2ee', destination: '#7cc0ff' },
  light: { origin: '#06303b', destination: '#0d6fb8' },
}

const EMPTY: FeatureCollection = { type: 'FeatureCollection', features: [] }
const HEAT_PLACEHOLDER: [LonLat, LonLat, LonLat, LonLat] = [
  [-100, 40],
  [-99.9, 40],
  [-99.9, 39.9],
  [-100, 39.9],
]

const LEVEL_COLOR_EXPR: ExpressionSpecification = [
  'match',
  ['get', 'level'],
  ...LEVELS.flatMap((l) => [l.slug, l.hex]),
  '#7d8f93',
] as unknown as ExpressionSpecification

/** Re-tint the CARTO basemap toward the console's teal ink. */
const BASEMAP_TINT: Record<Theme, Record<string, string>> = {
  dark: { background: '#05262e', water: '#03181e' },
  light: { background: '#eef3f1', water: '#c9dde0' },
}

export function tintBasemap(map: MlMap, theme: Theme): void {
  for (const [layer, color] of Object.entries(BASEMAP_TINT[theme])) {
    const type = map.getLayer(layer)?.type
    if (type === 'background') map.setPaintProperty(layer, 'background-color', color)
    else if (type === 'fill') map.setPaintProperty(layer, 'fill-color', color)
  }
}

/** Place overlays under the basemap's roads and labels so geography stays legible. */
function firstRoadOrLabelLayer(map: MlMap): string | undefined {
  return map
    .getStyle()
    .layers?.find((l) => l.type === 'symbol' || /^(tunnel|road|bridge)/.test(l.id))?.id
}

function firstLabelLayer(map: MlMap): string | undefined {
  return map.getStyle().layers?.find((l) => l.type === 'symbol')?.id
}

/** Idempotently add all sources and layers (called on first load and after style swaps). */
export function ensureOverlay(map: MlMap, theme: Theme): void {
  for (const id of [SRC.routes, SRC.checkpoints, SRC.endpoints]) {
    if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: EMPTY })
  }
  // The heatmap is a raster image painted in the browser (see lib/heatRaster.ts);
  // the source starts empty and receives one image per forecast hour.
  if (!map.getSource(SRC.heat)) {
    map.addSource(SRC.heat, { type: 'image', coordinates: HEAT_PLACEHOLDER })
  }
  if (!map.getLayer(LYR.heat)) {
    map.addLayer(
      {
        id: LYR.heat,
        type: 'raster',
        source: SRC.heat,
        layout: { visibility: 'none' },
        paint: {
          'raster-resampling': 'linear',
          'raster-fade-duration': 0,
          'raster-opacity': 1,
        },
      },
      firstRoadOrLabelLayer(map),
    )
  }
  const beforeLabels = firstLabelLayer(map)
  if (!map.getLayer(LYR.routeCasing)) {
    map.addLayer(
      {
        id: LYR.routeCasing,
        type: 'line',
        source: SRC.routes,
        layout: { 'line-join': 'round', 'line-cap': 'round', 'line-sort-key': ['get', 'z'] },
        paint: {
          'line-color': '#03222a',
          'line-width': [
            'interpolate',
            ['linear'],
            ['zoom'],
            4,
            ['case', ['get', 'selected'], 7, 5],
            10,
            ['case', ['get', 'selected'], 12, 8],
          ],
          'line-opacity': ['case', ['get', 'selected'], 0.9, 0.55],
        },
      },
      beforeLabels,
    )
  }
  if (!map.getLayer(LYR.routeLine)) {
    map.addLayer(
      {
        id: LYR.routeLine,
        type: 'line',
        source: SRC.routes,
        layout: { 'line-join': 'round', 'line-cap': 'round', 'line-sort-key': ['get', 'z'] },
        paint: {
          'line-color': ['get', 'color'],
          'line-width': [
            'interpolate',
            ['linear'],
            ['zoom'],
            4,
            ['case', ['get', 'selected'], 4, 2.5],
            10,
            ['case', ['get', 'selected'], 7, 4],
          ],
          'line-opacity': ['case', ['get', 'selected'], 1, 0.55],
        },
      },
      beforeLabels,
    )
  }
  // The trip's ends sit exactly where the basemap prints the city names, so they
  // are drawn *beneath* the labels: the name stays readable on its halo.
  if (!map.getLayer(LYR.checkpointEnds)) {
    map.addLayer(
      {
        id: LYR.checkpointEnds,
        type: 'circle',
        source: SRC.checkpoints,
        filter: ['!=', ['get', 'kind'], 'waypoint'],
        paint: {
          'circle-color': LEVEL_COLOR_EXPR,
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 4.5, 10, 7],
          'circle-stroke-color': '#03222a',
          'circle-stroke-width': 1.5,
        },
      },
      beforeLabels,
    )
  }
  if (!map.getLayer(LYR.endpoints)) {
    const ring = ENDPOINT_RING[theme]
    map.addLayer(
      {
        id: LYR.endpoints,
        type: 'circle',
        source: SRC.endpoints,
        paint: {
          'circle-color': 'rgba(0,0,0,0)',
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 8, 10, 11],
          'circle-stroke-color': [
            'case',
            ['==', ['get', 'kind'], 'origin'],
            ring.origin,
            ring.destination,
          ],
          'circle-stroke-width': 2.5,
        },
      },
      beforeLabels,
    )
  }
  if (!map.getLayer(LYR.routeHit)) {
    map.addLayer({
      id: LYR.routeHit,
      type: 'line',
      source: SRC.routes,
      paint: { 'line-color': '#000', 'line-width': 18, 'line-opacity': 0 },
    })
  }
  if (!map.getLayer(LYR.checkpoints)) {
    map.addLayer({
      id: LYR.checkpoints,
      type: 'circle',
      source: SRC.checkpoints,
      filter: ['==', ['get', 'kind'], 'waypoint'],
      paint: {
        'circle-color': LEVEL_COLOR_EXPR,
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 3.5, 10, 7],
        'circle-stroke-color': '#03222a',
        'circle-stroke-width': 1.5,
      },
    })
  }
}

export function routesCollection(
  plan: PlanResponse,
  selectedId: string,
): FeatureCollection<LineString> {
  return {
    type: 'FeatureCollection',
    features: plan.routes.map((r) => ({
      type: 'Feature',
      id: r.id.charCodeAt(0),
      geometry: { type: 'LineString', coordinates: r.geometry },
      properties: {
        id: r.id,
        color: routeColor(r.id),
        selected: r.id === selectedId,
        z: r.id === selectedId ? 10 : 1,
      },
    })),
  }
}

export function checkpointsCollection(
  checkpoints: readonly Checkpoint[],
): FeatureCollection<Point> {
  return {
    type: 'FeatureCollection',
    features: checkpoints.map((cp) => ({
      type: 'Feature',
      id: cp.index,
      geometry: { type: 'Point', coordinates: [cp.lon, cp.lat] },
      properties: { index: cp.index, level: cp.risk?.level ?? 'unknown', kind: cp.kind },
    })),
  }
}

export function endpointsCollection(plan: PlanResponse | null): FeatureCollection<Point> {
  if (!plan) return EMPTY as FeatureCollection<Point>
  const { origin, destination } = plan.request
  return {
    type: 'FeatureCollection',
    features: (
      [
        ['origin', origin],
        ['destination', destination],
      ] as const
    ).map(([kind, place]) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [place.lon, place.lat] },
      properties: { kind },
    })),
  }
}
