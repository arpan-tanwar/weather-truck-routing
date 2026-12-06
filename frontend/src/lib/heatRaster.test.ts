import { describe, expect, it } from 'vitest'
import type { HeatmapResponse, LonLat } from '../api/types'
import { THRESHOLDS } from '../test/fixtures'
import {
  buildRaster,
  colorLut,
  heatColor,
  legendGradient,
  levelColor,
  renderRaster,
  sampleScore,
} from './heatRaster'
import { LEVELS } from './risk'

/** A 9×5 lattice (0.5° steps) around an east-west route at 35°N, buffer 60 km. */
const LINE: LonLat[] = [
  [-100, 35],
  [-97, 35],
]

function grid(): HeatmapResponse {
  const points: LonLat[] = []
  for (let iy = 0; iy < 5; iy++)
    for (let ix = 0; ix < 9; ix++) points.push([-100.5 + ix * 0.5, 34 + iy * 0.5])
  return {
    points,
    grid: { lon_step: 0.5, lat_step: 0.5 },
    buffer_km: 60,
    times: ['2030-01-01T00:00:00Z'],
    wind_mph: [points.map(() => 0)],
    rain_in_hr: [points.map(() => 0)],
    snow_in_hr: [points.map(() => 0)],
    risk: [points.map(() => 0)],
    thresholds: THRESHOLDS,
    scenario: null,
    warnings: [],
  }
}

const hm = grid()
const raster = buildRaster(hm, [LINE], { pixelsPerStep: 8 })
const n = hm.points.length
const nodeAt = (lon: number, lat: number) =>
  hm.points.findIndex(([x, y]) => Math.abs(x - lon) < 1e-9 && Math.abs(y - lat) < 1e-9)

describe('buildRaster', () => {
  it('covers the corridor with rows evenly spaced in Web Mercator', () => {
    const [nw, ne, se, sw] = raster.coordinates
    expect(nw[1]).toBeCloseTo(35 + 60 / 111.195, 3)
    expect(se[1]).toBeCloseTo(35 - 60 / 111.195, 3)
    expect(ne[0]).toBeGreaterThan(-97)
    expect(sw[0]).toBeLessThan(-100)
    // 16 px per degree of longitude; Mercator stretches latitude by ~1/cos(35°).
    expect(raster.width).toBeGreaterThan(raster.height * 2)
    expect(raster.offsets.length).toBeGreaterThan(0)
    expect(raster.offsets.length).toBeLessThanOrEqual(raster.width * raster.height)
  })

  it('fades out toward the corridor edge', () => {
    const alphaAtRow = (row: number) => {
      const mid = Math.floor(raster.width / 2)
      const k = Array.from(raster.offsets).indexOf(row * raster.width + mid)
      return k < 0 ? 0 : (raster.alpha[k] ?? 0)
    }
    const centre = Math.floor(raster.height / 2)
    expect(alphaAtRow(centre)).toBeCloseTo(1, 2)
    expect(alphaAtRow(0)).toBeLessThan(0.1)
    expect(alphaAtRow(0)).toBeLessThan(alphaAtRow(1))
    expect(alphaAtRow(1)).toBeLessThan(alphaAtRow(3))
  })

  it('fades by distance from the route only, so the edge has no grid-cell steps', () => {
    // A ragged corridor, as the server's grid is along a diagonal route: only
    // the node rows next to the route exist, and one edge node is missing, so
    // the outer buffer has incomplete (or no) grid cells around it.
    const thin: HeatmapResponse = {
      ...hm,
      points: hm.points.filter(
        ([lon, lat]) =>
          (lat === 34.5 || lat === 35 || lat === 35.5) && !(lon === -98.5 && lat === 35.5),
      ),
    }
    thin.wind_mph = [thin.points.map(() => 0)]
    thin.risk = [thin.points.map(() => 0)]
    const r = buildRaster(thin, [LINE], { pixelsPerStep: 8 })
    const offsets = Array.from(r.offsets)
    // Along one row (same distance from the east-west route) alpha is constant
    // across grid columns, wherever the pixel falls inside its cell.
    for (const row of [1, 2, Math.floor(r.height / 2), r.height - 2]) {
      const alphas = [0.2, 0.35, 0.5, 0.65, 0.8]
        .map((f) => offsets.indexOf(row * r.width + Math.floor(r.width * f)))
        .map((k) => (k < 0 ? -1 : (r.alpha[k] ?? -1)))
      for (const a of alphas) expect(a).toBeCloseTo(alphas[0] ?? 0, 5)
      expect(alphas[0]).toBeGreaterThanOrEqual(0)
    }
  })
})

describe('sampleScore', () => {
  it('passes exactly through the node values (interior and edge)', () => {
    const scores = Float32Array.from(hm.points, ([lon, lat]) => ((lon + lat) * 7) % 4)
    for (const [lon, lat] of [
      [-99, 35],
      [-98.5, 35.5],
      [-100.5, 34], // corner node: bilinear fallback
    ] as LonLat[]) {
      expect(sampleScore(raster, scores, lon, lat)).toBeCloseTo(scores[nodeAt(lon, lat)] ?? -1, 4)
    }
  })

  it('reproduces a linear field between nodes (no grid-cell steps)', () => {
    const scores = Float32Array.from(
      hm.points,
      ([lon, lat]) => 0.8 * (lon + 101) + 0.6 * (lat - 34),
    )
    for (const [lon, lat] of [
      [-99.2, 35.1],
      [-98.37, 34.83],
      [-99.75, 35.4],
    ] as LonLat[]) {
      expect(sampleScore(raster, scores, lon, lat)).toBeCloseTo(
        0.8 * (lon + 101) + 0.6 * (lat - 34),
        4,
      )
    }
  })

  it('never overshoots the surrounding nodes around a sharp peak', () => {
    const scores = new Float32Array(n)
    scores[nodeAt(-99, 35)] = 4
    for (let lon = -99.5; lon <= -98.5; lon += 0.05) {
      const v = sampleScore(raster, scores, lon, 35.2)
      expect(v).toBeGreaterThanOrEqual(0)
      expect(v).toBeLessThanOrEqual(4)
    }
    // Continuous: small steps change the value a little, never jump.
    let prev = sampleScore(raster, scores, -99.5, 35)
    for (let lon = -99.48; lon <= -98.5; lon += 0.02) {
      const v = sampleScore(raster, scores, lon, 35)
      expect(Math.abs(v - prev)).toBeLessThan(0.25)
      prev = v
    }
  })

  it('falls back to the nodes that have data this hour', () => {
    const scores = new Float32Array(n).fill(2)
    scores[nodeAt(-99, 35)] = NaN
    expect(sampleScore(raster, scores, -99.2, 35.1)).toBeCloseTo(2, 5)
    expect(sampleScore(raster, scores, -99, 35)).toBeCloseTo(2, 5)
  })
})

describe('renderRaster', () => {
  it('colours corridor pixels by value and leaves the rest transparent', () => {
    const lut = colorLut()
    const out = new Uint8ClampedArray(raster.width * raster.height * 4)
    const severe = new Float32Array(n).fill(3.5)
    const painted = renderRaster(raster, severe, lut, out)
    expect(painted).toBe(raster.offsets.length)
    const centre = (Math.floor(raster.height / 2) * raster.width + Math.floor(raster.width / 2)) * 4
    expect(Array.from(out.slice(centre, centre + 3))).toEqual([0xe2, 0x45, 0x5a]) // Severe hue
    expect(out[3]).toBe(0) // top-left corner is far outside the corridor
    // Uniform value → uniform colour wherever the corridor is fully opaque.
    const k = Array.from(raster.alpha).findIndex((a) => a > 0.999)
    const o = (raster.offsets[k] ?? 0) * 4
    expect(out[o + 3]).toBe(lut[Math.round((3.5 / 5) * 1024) * 4 + 3])
  })
})

describe('heat colours', () => {
  it('uses each level colour as the hue of its band', () => {
    LEVELS.forEach((level, band) => {
      const [r, g, b] = heatColor(band + 0.5)
      expect(`#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`).toBe(
        level.hex,
      )
    })
  })

  it('gets more opaque deeper into a band and across bands', () => {
    const alphas = [0, 0.5, 0.9, 1, 1.5, 2, 3, 4, 4.5, 5].map((s) => heatColor(s)[3])
    for (let i = 1; i < alphas.length; i++) expect(alphas[i]).toBeGreaterThan(alphas[i - 1] ?? 1)
    expect(heatColor(0)[3]).toBeLessThan(0.1) // calm air is a faint wash
  })

  it('builds a LUT and a legend gradient from the same colours', () => {
    const lut = colorLut('continuous', 4)
    expect(lut).toHaveLength(20)
    expect(Array.from(lut.slice(16, 19))).toEqual([0xa6, 0x4e, 0xe0])
    expect(legendGradient()).toMatch(/^linear-gradient\(to right, rgba\(/)
  })
})

describe('risk level colours', () => {
  const hex = ([r, g, b]: number[]) =>
    `#${[r, g, b]
      .map((v) =>
        Math.round(v ?? 0)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')}`

  it('gives every level one flat colour, never a blend of two', () => {
    LEVELS.forEach((level, i) => {
      for (const s of [i - 0.49, i, i + 0.49].filter((v) => v >= 0))
        expect(hex(levelColor(s))).toBe(level.hex)
    })
    // Halfway between a Low and a Moderate node the colour is one of the two, not a mix.
    expect([LEVELS[0]?.hex, LEVELS[1]?.hex]).toContain(hex(levelColor(0.5)))
  })

  it('steps the LUT at the halfway points between levels', () => {
    const lut = colorLut('levels', 100) // 0.05 score units per entry
    const at = (score: number) => Array.from(lut.slice(score * 20 * 4, score * 20 * 4 + 3))
    expect(hex(at(0.45))).toBe(LEVELS[0]?.hex)
    expect(hex(at(0.55))).toBe(LEVELS[1]?.hex)
    expect(hex(at(3.45))).toBe(LEVELS[3]?.hex)
    expect(hex(at(3.55))).toBe(LEVELS[4]?.hex)
  })

  it('renders a near-threshold Low node as Low', () => {
    // The old blended scale showed a Low node with wind just under 25 mph in a
    // Moderate tint; as a level it is plain Low.
    const out = new Uint8ClampedArray(raster.width * raster.height * 4)
    renderRaster(raster, new Float32Array(n).fill(0), colorLut('levels'), out)
    const k = Array.from(raster.alpha).findIndex((a) => a > 0.999)
    const o = (raster.offsets[k] ?? 0) * 4
    expect(hex(Array.from(out.slice(o, o + 3)))).toBe(LEVELS[0]?.hex)
  })

  it('draws the legend as five hard-edged blocks', () => {
    const gradient = legendGradient('levels')
    expect(gradient.match(/rgba\(/g)).toHaveLength(10)
    expect(gradient).toContain('20%, rgba(')
  })
})

describe('diagonal corridor edge', () => {
  // A staircase of nodes along a diagonal route (a coarse coast-to-coast grid in
  // miniature), values rising west to east. Sampled along a line just off the
  // last nodes, the field must change gradually: no jump where one grid cell's
  // interpolation scheme meets the next one's (the old stair-step edge).
  const line: LonLat[] = [
    [-100, 35],
    [-96, 39],
  ]
  const points: LonLat[] = []
  for (let i = 0; i <= 8; i++)
    for (const d of [-1, 0, 1]) points.push([-100 + i * 0.5 + d * 0.5, 35 + i * 0.5])
  const diag: HeatmapResponse = {
    ...grid(),
    points,
    buffer_km: 80,
    risk: [points.map(([lon]) => (lon + 100.5) / 1.25)],
  }
  const r = buildRaster(diag, [line], { pixelsPerStep: 8 })
  const scores = Float32Array.from((diag.risk[0] ?? []).map((v) => v ?? NaN))

  it('has no seams along the edge', () => {
    let worst = 0
    let prev = NaN
    for (let t = 0.1; t <= 3.9; t += 0.01) {
      // 0.55° south-east of the route, beyond the outermost real nodes.
      const v = sampleScore(r, scores, -100 + t + 0.4, 35 + t - 0.4)
      if (v === v && prev === prev) worst = Math.max(worst, Math.abs(v - prev))
      prev = v
    }
    // The steady gradient alone moves ~0.011 per step; the old edge jumped 0.023.
    expect(worst).toBeLessThan(0.015)
  })
})
