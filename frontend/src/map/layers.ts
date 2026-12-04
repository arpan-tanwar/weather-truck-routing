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

export const SRC = { routes: 'routes', checkpoints: 'checkpoints', heat: 'heat' } as const
export const LYR = {
  heat: 'heat',
  routeCasing: 'route-casing',
  routeLine: 'route-line',
  routeHit: 'route-hit',
  checkpoints: 'checkpoints',
} as const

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
export function ensureOverlay(map: MlMap): void {
  for (const id of [SRC.routes, SRC.checkpoints]) {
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
      paint: {
        'circle-color': LEVEL_COLOR_EXPR,
        'circle-radius': [
          'interpolate',
          ['linear'],
          ['zoom'],
          4,
          ['case', ['==', ['get', 'kind'], 'waypoint'], 3.5, 5.5],
          10,
          ['case', ['==', ['get', 'kind'], 'waypoint'], 7, 9],
        ],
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
