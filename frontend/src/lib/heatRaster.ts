/**
 * Corridor heatmap as a smooth raster: the grid's *values* are interpolated per
 * pixel and then coloured, so the colour at any point encodes the forecast value
 * there (not the density of overlapping points, as a kernel heatmap would).
 *
 * - Interpolation: Catmull-Rom (bicubic, passes exactly through every node and
 *   is smooth across cells), clamped to the four surrounding nodes so it never
 *   overshoots. Two rings of *ghost* nodes around the grid take the mean of
 *   their real (or inner ghost) neighbours each hour, so the field stays
 *   continuous out to the corridor edge instead of switching scheme along grid
 *   cells (which showed as stair steps, worst on coarse coast-to-coast grids and
 *   on the flat-coloured Risk layer). Where a 4×4 neighbourhood is still
 *   incomplete it falls back to bilinear over the valid corners.
 * - Shape: pixels fade out with distance from the route lines only (the
 *   corridor buffer), never with grid-cell coverage, so the edge follows the
 *   routes smoothly instead of stepping along grid cells. A pixel near the edge
 *   with none of its four surrounding nodes takes the nearest node's value
 *   (it is almost transparent there anyway).
 * - Projection: rows are spaced evenly in Web Mercator, matching how MapLibre
 *   stretches an image source, so every pixel sits at its true latitude.
 *
 * All per-pixel geometry (neighbour indices, weights, edge alpha) is computed
 * once per heatmap in `buildRaster`. Each forecast hour is then a single pass of
 * multiply-adds (`renderRaster`), cheap enough to run on every slider step.
 */
/* eslint-disable @typescript-eslint/no-non-null-assertion --
   Hot typed-array loops: every index is in range by construction, and `?? 0`
   on each read would hide real bugs behind silent zeros. */
import type { HeatmapResponse, LonLat } from '../api/types'
import { LEVELS, SCORE_MAX } from './risk'

/** Interpolation weights for a list of sample points (struct-of-arrays). */
interface Weights {
  /** 16 node indices per point (-1 = unused), with matching weights. */
  idx: Int32Array
  wts: Float32Array
  /** The 4 surrounding nodes (for clamping and the bilinear fallback). */
  corners: Int32Array
  /** Bilinear fractions (tx, ty) inside the surrounding cell. */
  frac: Float32Array
}

export interface Raster extends Weights {
  /** Image corners for MapLibre: top-left, top-right, bottom-right, bottom-left. */
  coordinates: [LonLat, LonLat, LonLat, LonLat]
  width: number
  height: number
  /** Active (inside the corridor) pixels: their offset in the image. */
  offsets: Int32Array
  /** Corridor-edge alpha 0–1 per active pixel. */
  alpha: Float32Array
  /** Geometry needed to sample the field at an arbitrary point. */
  grid: GridIndex
  /** How long the precomputation took (diagnostics). */
  buildMs: number
}

interface GridIndex {
  lon0: number
  lat0: number
  lonStep: number
  latStep: number
  nx: number
  ny: number
  /** nx × ny → node index, or -1 where the corridor has no node. */
  cells: Int32Array
  /** Real nodes; indices from here up are ghosts. */
  nodes: number
  /** Per ghost (in fill order), the indices it averages. */
  ghostParents: number[][]
}

/** Rings of ghost nodes added around the real ones (Catmull-Rom reads 2 out). */
const GHOST_RINGS = 2

export interface RasterOptions {
  /** Target pixels per grid step (resolution of the interpolated image). */
  pixelsPerStep?: number
  /** Longest image side in pixels. */
  maxSide?: number
}

const R = 6_378_137
const KM_PER_DEG = 111.195
const toMercY = (lat: number) => R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))
const fromMercY = (y: number) => (360 / Math.PI) * Math.atan(Math.exp(y / R)) - 90

function buildGridIndex(hm: HeatmapResponse): GridIndex {
  const lonStep = hm.grid.lon_step
  const latStep = hm.grid.lat_step
  let lon0 = Infinity
  let lat0 = Infinity
  let lon1 = -Infinity
  let lat1 = -Infinity
  for (const [lon, lat] of hm.points) {
    lon0 = Math.min(lon0, lon)
    lat0 = Math.min(lat0, lat)
    lon1 = Math.max(lon1, lon)
    lat1 = Math.max(lat1, lat)
  }
  lon0 -= GHOST_RINGS * lonStep
  lat0 -= GHOST_RINGS * latStep
  const nx = Math.round((lon1 - lon0) / lonStep) + 1 + GHOST_RINGS
  const ny = Math.round((lat1 - lat0) / latStep) + 1 + GHOST_RINGS
  const cells = new Int32Array(nx * ny).fill(-1)
  hm.points.forEach(([lon, lat], i) => {
    const ix = Math.round((lon - lon0) / lonStep)
    const iy = Math.round((lat - lat0) / latStep)
    cells[iy * nx + ix] = i
  })
  // Each ring: every empty cell touching a filled one becomes a ghost of its
  // filled 8-neighbours (filled as of the previous ring).
  const ghostParents: number[][] = []
  let next = hm.points.length
  for (let ring = 0; ring < GHOST_RINGS; ring++) {
    const added: Array<[number, number[]]> = []
    for (let iy = 0; iy < ny; iy++)
      for (let ix = 0; ix < nx; ix++) {
        if (cells[iy * nx + ix]! >= 0) continue
        const parents: number[] = []
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const x = ix + dx
            const y = iy + dy
            if ((dx || dy) && x >= 0 && y >= 0 && x < nx && y < ny && cells[y * nx + x]! >= 0)
              parents.push(cells[y * nx + x]!)
          }
        if (parents.length) added.push([iy * nx + ix, parents])
      }
    for (const [cell, parents] of added) {
      cells[cell] = next++
      ghostParents.push(parents)
    }
  }
  return { lon0, lat0, lonStep, latStep, nx, ny, cells, nodes: hm.points.length, ghostParents }
}

/** Node scores with the ghosts filled in: each the mean of its parents that have data. */
function withGhosts(g: GridIndex, scores: Float32Array, out?: Float32Array): Float32Array {
  const all =
    out && out.length === g.nodes + g.ghostParents.length
      ? out
      : new Float32Array(g.nodes + g.ghostParents.length)
  all.set(scores.subarray(0, g.nodes))
  g.ghostParents.forEach((parents, i) => {
    let sum = 0
    let n = 0
    for (const p of parents) {
      const v = all[p]!
      if (v === v) {
        sum += v
        n++
      }
    }
    all[g.nodes + i] = n ? sum / n : NaN
  })
  return all
}

function node(g: GridIndex, ix: number, iy: number): number {
  if (ix < 0 || iy < 0 || ix >= g.nx || iy >= g.ny) return -1
  return g.cells[iy * g.nx + ix] as number
}

/** Catmull-Rom weights for the 4 samples around fraction t ∈ [0, 1). */
function catmullRom(t: number, out: Float64Array): void {
  const t2 = t * t
  const t3 = t2 * t
  out[0] = 0.5 * (-t3 + 2 * t2 - t)
  out[1] = 0.5 * (3 * t3 - 5 * t2 + 2)
  out[2] = 0.5 * (-3 * t3 + 4 * t2 + t)
  out[3] = 0.5 * (t3 - t2)
}

interface Stencil {
  idx: number[]
  wts: number[]
  corners: number[]
  tx: number
  ty: number
  /** Bilinear weight carried by corners that exist (0 = nearest-node fallback). */
  validWeight: number
}

/** Whether a stencil has any node to read from. */
const hasData = (st: Stencil) => st.idx.some((n) => n >= 0)

/** Which nodes, with which weights, interpolate the field at a lon/lat. */
function stencil(g: GridIndex, lon: number, lat: number): Stencil {
  const fx = (lon - g.lon0) / g.lonStep
  const fy = (lat - g.lat0) / g.latStep
  const ix = Math.floor(fx)
  const iy = Math.floor(fy)
  const tx = fx - ix
  const ty = fy - iy
  const corners = [
    node(g, ix, iy),
    node(g, ix + 1, iy),
    node(g, ix, iy + 1),
    node(g, ix + 1, iy + 1),
  ]
  const bw = [(1 - tx) * (1 - ty), tx * (1 - ty), (1 - tx) * ty, tx * ty]
  let validWeight = 0
  for (let k = 0; k < 4; k++) if (corners[k]! >= 0) validWeight += bw[k]!
  const block: number[] = []
  for (let j = -1; j <= 2; j++) for (let i = -1; i <= 2; i++) block.push(node(g, ix + i, iy + j))
  const idx: number[] = []
  const wts: number[] = []
  if (block.every((n) => n >= 0)) {
    // Full 4×4 neighbourhood → Catmull-Rom.
    const wx = new Float64Array(4)
    const wy = new Float64Array(4)
    catmullRom(tx, wx)
    catmullRom(ty, wy)
    block.forEach((n, k) => {
      idx.push(n)
      wts.push(wx[k % 4]! * wy[Math.floor(k / 4)]!)
    })
  } else if (validWeight > 0) {
    // Corridor edge → bilinear over the corners that exist.
    for (let k = 0; k < 16; k++) {
      const ok = k < 4 && corners[k]! >= 0
      idx.push(ok ? corners[k]! : -1)
      wts.push(ok ? bw[k]! / validWeight : 0)
    }
  } else {
    // Outermost edge, no corner at all → the nearest node of the 4×4 block.
    let best = -1
    let bestD = Infinity
    for (let j = -1; j <= 2; j++)
      for (let i = -1; i <= 2; i++) {
        const n = node(g, ix + i, iy + j)
        const d = (i - tx) ** 2 + (j - ty) ** 2
        if (n >= 0 && d < bestD) {
          best = n
          bestD = d
        }
      }
    for (let k = 0; k < 16; k++) {
      idx.push(k === 0 ? best : -1)
      wts.push(k === 0 && best >= 0 ? 1 : 0)
    }
    corners[0] = best
  }
  return { idx, wts, corners, tx, ty, validWeight }
}

const smoothstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)))
  return t * t * (3 - 2 * t)
}

/**
 * Distance (km) from each pixel to the nearest route line, computed only near
 * each segment (its bounding box grown by the buffer).
 */
function corridorDistance(
  lines: LonLat[][],
  width: number,
  height: number,
  west: number,
  east: number,
  rowLat: Float64Array,
  maxKm: number,
): Float32Array {
  const dist = new Float32Array(width * height).fill(Infinity)
  const midLat = (rowLat[0]! + rowLat[height - 1]!) / 2
  const kx = KM_PER_DEG * Math.cos((midLat * Math.PI) / 180) // km per degree of longitude
  const degPerPx = (east - west) / width
  const colLon = (px: number) => west + (px + 0.5) * degPerPx
  const north = rowLat[0]!
  const south = rowLat[height - 1]!
  const rowOf = (lat: number) =>
    Math.round(((toMercY(north) - toMercY(lat)) / (toMercY(north) - toMercY(south))) * (height - 1))
  const padLon = maxKm / kx
  const padLat = maxKm / KM_PER_DEG
  for (const line of lines) {
    for (let s = 0; s < line.length - 1; s++) {
      const [ax, ay] = line[s]!
      const [bx, by] = line[s + 1]!
      const px0 = Math.max(0, Math.floor((Math.min(ax, bx) - padLon - west) / degPerPx))
      const px1 = Math.min(width - 1, Math.ceil((Math.max(ax, bx) + padLon - west) / degPerPx))
      const py0 = Math.max(0, rowOf(Math.max(ay, by) + padLat) - 1)
      const py1 = Math.min(height - 1, rowOf(Math.min(ay, by) - padLat) + 1)
      const dx = (bx - ax) * kx
      const dy = (by - ay) * KM_PER_DEG
      const len2 = dx * dx + dy * dy
      for (let py = py0; py <= py1; py++) {
        const qy = (rowLat[py]! - ay) * KM_PER_DEG
        for (let px = px0; px <= px1; px++) {
          const qx = (colLon(px) - ax) * kx
          const t = len2 > 0 ? Math.min(1, Math.max(0, (qx * dx + qy * dy) / len2)) : 0
          const ex = qx - t * dx
          const ey = qy - t * dy
          const d = Math.sqrt(ex * ex + ey * ey)
          const o = py * width + px
          if (d < dist[o]!) dist[o] = d
        }
      }
    }
  }
  return dist
}

/** Precompute the per-pixel interpolation plan for one heatmap response. */
export function buildRaster(
  hm: HeatmapResponse,
  lines: LonLat[][],
  { pixelsPerStep = 24, maxSide = 1024 }: RasterOptions = {},
): Raster {
  const started = performance.now()
  const grid = buildGridIndex(hm)
  const bufferKm = hm.buffer_km
  const allLons = lines.flat().map((p) => p[0])
  const allLats = lines.flat().map((p) => p[1])
  const midLat = (Math.min(...allLats) + Math.max(...allLats)) / 2
  const padLat = bufferKm / KM_PER_DEG
  const padLon = padLat / Math.max(0.2, Math.cos((midLat * Math.PI) / 180))
  const west = Math.min(...allLons) - padLon
  const east = Math.max(...allLons) + padLon
  const south = Math.min(...allLats) - padLat
  const north = Math.max(...allLats) + padLat

  const lonSpan = east - west
  const mercSpanDeg = ((toMercY(north) - toMercY(south)) / R) * (180 / Math.PI)
  let scale = pixelsPerStep / grid.lonStep // px per degree of longitude (= per Mercator degree)
  scale = Math.min(scale, maxSide / Math.max(lonSpan, mercSpanDeg))
  const width = Math.max(2, Math.round(lonSpan * scale))
  const height = Math.max(2, Math.round(mercSpanDeg * scale))

  const yN = toMercY(north)
  const yS = toMercY(south)
  const rowLat = new Float64Array(height)
  for (let py = 0; py < height; py++) rowLat[py] = fromMercY(yN + ((py + 0.5) / height) * (yS - yN))

  const dist = corridorDistance(lines, width, height, west, east, rowLat, bufferKm)

  const offsets: number[] = []
  const idx: number[] = []
  const wts: number[] = []
  const corners: number[] = []
  const frac: number[] = []
  const alpha: number[] = []
  // Fade over the outer 60 % of the buffer, by distance from the routes only.
  const fadeStart = bufferKm * 0.4

  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const o = py * width + px
      const d = dist[o]!
      if (!(d < bufferKm)) continue
      const st = stencil(grid, west + ((px + 0.5) / width) * lonSpan, rowLat[py]!)
      if (!hasData(st)) continue
      offsets.push(o)
      idx.push(...st.idx)
      wts.push(...st.wts)
      corners.push(...st.corners)
      frac.push(st.tx, st.ty)
      alpha.push(1 - smoothstep(fadeStart, bufferKm, d))
    }
  }

  return {
    coordinates: [
      [west, north],
      [east, north],
      [east, south],
      [west, south],
    ],
    width,
    height,
    offsets: Int32Array.from(offsets),
    idx: Int32Array.from(idx),
    wts: Float32Array.from(wts),
    corners: Int32Array.from(corners),
    frac: Float32Array.from(frac),
    alpha: Float32Array.from(alpha),
    grid,
    buildMs: performance.now() - started,
  }
}

/** Value at active pixel `k` for node scores `s` (NaN = no data). NaN if none. */
function pixelValue(r: Weights, s: Float32Array, k: number): number {
  let lo = Infinity
  let hi = -Infinity
  for (let c = 0; c < 4; c++) {
    const n = r.corners[k * 4 + c]!
    if (n < 0) continue
    const v = s[n]!
    if (v !== v) continue
    if (v < lo) lo = v
    if (v > hi) hi = v
  }
  if (lo === Infinity) return NaN
  let sum = 0
  let ok = true
  const base = k * 16
  for (let j = 0; j < 16; j++) {
    const n = r.idx[base + j]!
    if (n < 0) continue
    const v = s[n]!
    if (v !== v) {
      ok = false
      break
    }
    sum += r.wts[base + j]! * v
  }
  if (!ok) {
    // Some neighbour has no data this hour: bilinear over the corners that do.
    const tx = r.frac[k * 2]!
    const ty = r.frac[k * 2 + 1]!
    const bw = [(1 - tx) * (1 - ty), tx * (1 - ty), (1 - tx) * ty, tx * ty]
    let wsum = 0
    sum = 0
    for (let c = 0; c < 4; c++) {
      const n = r.corners[k * 4 + c]!
      const v = n >= 0 ? s[n]! : NaN
      if (v !== v) continue
      sum += bw[c]! * v
      wsum += bw[c]!
    }
    sum = wsum > 0 ? sum / wsum : lo
  }
  return Math.min(hi, Math.max(lo, sum))
}

/** One reused node-score buffer (real + ghost) per raster. */
const ghostBuffers = new WeakMap<Raster, Float32Array>()

/**
 * Paint one hour into `out` (RGBA, width × height). Pixels outside the corridor
 * are never written, so a zeroed buffer keeps them transparent. Returns the
 * number of painted pixels.
 */
export function renderRaster(
  r: Raster,
  scores: Float32Array,
  lut: Uint8ClampedArray,
  out: Uint8ClampedArray,
): number {
  const steps = lut.length / 4 - 1
  const all = withGhosts(r.grid, scores, ghostBuffers.get(r))
  ghostBuffers.set(r, all)
  let painted = 0
  for (let k = 0; k < r.offsets.length; k++) {
    const o = r.offsets[k]! * 4
    const v = pixelValue(r, all, k)
    if (v !== v) {
      out[o + 3] = 0
      continue
    }
    const li = Math.round((Math.min(SCORE_MAX, Math.max(0, v)) / SCORE_MAX) * steps) * 4
    out[o] = lut[li]!
    out[o + 1] = lut[li + 1]!
    out[o + 2] = lut[li + 2]!
    out[o + 3] = lut[li + 3]! * r.alpha[k]!
    painted++
  }
  return painted
}

/** Interpolated score at a lon/lat, exactly as the raster renders it (tests, tooltips). */
export function sampleScore(r: Raster, scores: Float32Array, lon: number, lat: number): number {
  const st = stencil(r.grid, lon, lat)
  if (!hasData(st)) return NaN
  const one: Weights = {
    idx: Int32Array.from(st.idx),
    wts: Float32Array.from(st.wts),
    corners: Int32Array.from(st.corners),
    frac: Float32Array.from([st.tx, st.ty]),
  }
  return pixelValue(one, withGhosts(r.grid, scores), 0)
}

// ---------------------------------------------------------------------------
// Colour

/**
 * Hue says the level, intensity says how far into the band the value is:
 * within each band opacity rises from `from` to `to`. Low starts almost clear so
 * calm air reads as a faint wash and the basemap stays legible.
 *
 * Around each threshold the two band colours cross-fade over `BLEND` (in score
 * units), meeting exactly 50/50 at the threshold, so the field has no colour
 * seams while every band centre is its level's pure colour. Scores run 0–5:
 * No Travel is the band 4–5 (see `continuousScore`).
 */
const BAND_ALPHA: ReadonlyArray<[from: number, to: number]> = [
  [0.07, 0.4],
  [0.46, 0.62],
  [0.6, 0.72],
  [0.7, 0.8],
  [0.82, 0.9],
]
const BLEND = 0.3

type Rgba = [number, number, number, number]

function hexRgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

const BAND_RGB = LEVELS.map((l) => hexRgb(l.hex))

function bandColor(band: number, f: number): Rgba {
  const [a0, a1] = BAND_ALPHA[band]!
  return [...BAND_RGB[band]!, a0 + (a1 - a0) * f]
}

const mix = (a: Rgba, b: Rgba, t: number): Rgba => a.map((v, i) => v + (b[i]! - v) * t) as Rgba

/** RGBA (0–255, alpha 0–1) for a continuous 0–5 score. */
export function heatColor(score: number): Rgba {
  const s = Math.min(SCORE_MAX, Math.max(0, score))
  const band = Math.min(LEVELS.length - 1, Math.floor(s))
  const f = Math.min(1, s - band)
  const own = bandColor(band, f)
  const half = BLEND / 2
  if (f > 1 - half && band < LEVELS.length - 1)
    return mix(own, bandColor(band + 1, 0), (f - (1 - half)) / BLEND)
  if (f < half && band > 0) return mix(own, bandColor(band - 1, 1), 0.5 - f / BLEND)
  return own
}

/** One flat colour per risk level: Low a faint wash, then stronger by level. */
const LEVEL_ALPHA = [0.16, 0.56, 0.66, 0.76, 0.86]

/**
 * Colour for the Risk metric, where node values are whole levels (0–4). The
 * field between nodes is still interpolated in space, but each pixel takes the
 * colour of the *nearest level* with no cross-fade, so a colour on the map is
 * always exactly one level: a Low node near a threshold never looks Moderate.
 */
export function levelColor(score: number): Rgba {
  const level = Math.min(LEVELS.length - 1, Math.max(0, Math.round(score)))
  return [...BAND_RGB[level]!, LEVEL_ALPHA[level]!]
}

/** Continuous metrics (wind, rain, snow) blend; the Risk metric is stepped by level. */
export type ColorScale = 'continuous' | 'levels'

const SCALES: Record<ColorScale, (score: number) => Rgba> = {
  continuous: heatColor,
  levels: levelColor,
}

/** Lookup table of `size` + 1 RGBA entries covering scores 0–5. */
export function colorLut(scale: ColorScale = 'continuous', size = 1024): Uint8ClampedArray {
  const color = SCALES[scale]
  const lut = new Uint8ClampedArray((size + 1) * 4)
  for (let i = 0; i <= size; i++) {
    const [r, g, b, a] = color((i / size) * SCORE_MAX)
    lut.set([r, g, b, Math.round(a * 255)], i * 4)
  }
  return lut
}

const rgba = ([r, g, b, a]: Rgba) =>
  `rgba(${Math.round(r)},${Math.round(g)},${Math.round(b)},${a.toFixed(2)})`

/** CSS gradient for the legend, built from the same colour function as the map. */
export function legendGradient(scale: ColorScale = 'continuous'): string {
  if (scale === 'levels') {
    // Five equal blocks, one per level, with hard edges.
    const stops = LEVELS.map((_, i) => {
      const c = rgba(levelColor(i))
      return `${c} ${i * 20}%, ${c} ${(i + 1) * 20}%`
    })
    return `linear-gradient(to right, ${stops.join(', ')})`
  }
  const stops: string[] = []
  for (let i = 0; i <= 80; i++) {
    stops.push(`${rgba(heatColor((i / 80) * SCORE_MAX))} ${(i / 80) * 100}%`)
  }
  return `linear-gradient(to right, ${stops.join(', ')})`
}
