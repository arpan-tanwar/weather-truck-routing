import type { ExpressionSpecification, Map as MlMap } from 'maplibre-gl'
import type { FeatureCollection, LineString, Point } from 'geojson'
import type { Checkpoint, PlanResponse } from '../api/types'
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

const LEVEL_COLOR_EXPR: ExpressionSpecification = [
  'match',
  ['get', 'level'],
  ...LEVELS.flatMap((l) => [l.slug, l.hex]),
  '#7d8f93',
] as unknown as ExpressionSpecification

/**
 * Heatmap ramp aligned with the risk bands. Node weight is score/4, so 0–0.25 is
 * Low, 0.25–0.5 Moderate, 0.5–0.75 High, 0.75–1 Severe and 1 No Travel. With
 * HEAT_INTENSITY the interior density of the grid approximates the weight.
 */
const HEAT_COLOR: ExpressionSpecification = [
  'interpolate',
  ['linear'],
  ['heatmap-density'],
  0,
  'rgba(63,182,139,0)',
  0.02,
  'rgba(63,182,139,0.1)',
  0.08,
  'rgba(63,182,139,0.3)',
  0.24,
  'rgba(63,182,139,0.45)',
  0.27,
  'rgba(234,197,79,0.6)',
  0.52,
  'rgba(242,140,69,0.7)',
  0.77,
  'rgba(226,69,90,0.78)',
  0.98,
  'rgba(166,78,224,0.86)',
]

/**
 * MapLibre's kernel peaks at ~0.4·weight and neighbours overlap: with a radius of
 * 1.3 grid spacings the interior sum is ≈1.4·weight, so 0.7 brings it back to ≈1.
 */
export const HEAT_INTENSITY = 0.7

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
  for (const id of Object.values(SRC)) {
    if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: EMPTY })
  }
  if (!map.getLayer(LYR.heat)) {
    map.addLayer(
      {
        id: LYR.heat,
        type: 'heatmap',
        source: SRC.heat,
        paint: {
          'heatmap-weight': ['get', 'w'],
          'heatmap-intensity': HEAT_INTENSITY,
          'heatmap-radius': 20,
          'heatmap-color': HEAT_COLOR,
          'heatmap-opacity': 1,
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

/**
 * Heatmap radius that stays a fixed ground distance (≈1.3 grid spacings) at every
 * zoom, so neighbouring nodes blend into a continuous field instead of dots.
 */
export function heatRadiusExpression(spacingKm: number, midLat: number): ExpressionSpecification {
  const metersPerPixelZ0 = (40_075_016.686 * Math.cos((midLat * Math.PI) / 180)) / 512
  const k0 = (spacingKm * 1000 * 1.3) / metersPerPixelZ0
  return ['interpolate', ['exponential', 2], ['zoom'], 0, k0, 12, k0 * 4096]
}
