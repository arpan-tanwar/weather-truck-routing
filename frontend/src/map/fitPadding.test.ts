import { describe, expect, it } from 'vitest'
import { fitPadding, type Box } from './fitPadding'

const box = (left: number, top: number, right: number, bottom: number): Box => ({
  left,
  top,
  right,
  bottom,
})

describe('fitPadding', () => {
  it('desktop: panel pads the left, timeline the bottom, legend the top', () => {
    const map = box(0, 0, 1440, 900)
    const panel = box(16, 16, 436, 884)
    const timeline = box(452, 730, 1424, 866)
    const legend = box(1010, 16, 1382, 126)
    const zoom = box(1394, 10, 1430, 70)
    const pad = fitPadding(map, [panel, timeline, legend, zoom])
    expect(pad.left).toBe(436 + 24)
    expect(pad.bottom).toBe(900 - 730 + 24)
    expect(pad.top).toBe(126 + 24)
    expect(pad.right).toBe(1440 - 1394 + 24) // narrow zoom column: cheaper on the right
  })

  it('phone: legend at the top, compact timeline and the sheet edge at the bottom', () => {
    const map = box(0, 0, 390, 439)
    const legend = box(8, 8, 300, 80)
    const timeline = box(8, 330, 382, 417)
    const sheet = box(0, 423, 390, 2000) // the planner sheet overlaps the map by 16 px
    const pad = fitPadding(map, [legend, timeline, sheet])
    expect(pad.top).toBe(80 + 24)
    expect(pad.bottom).toBe(439 - 330 + 24)
    expect(pad.left).toBe(24)
    expect(pad.right).toBe(24)
  })

  it('ignores overlays that are not over the map', () => {
    const pad = fitPadding(box(0, 0, 800, 600), [box(0, 700, 800, 900)])
    expect(pad).toEqual({ top: 24, bottom: 24, left: 24, right: 24 })
  })

  it('always leaves part of the map for the routes', () => {
    const map = box(0, 0, 390, 300)
    const pad = fitPadding(map, [box(0, 0, 390, 150), box(0, 140, 390, 300)])
    expect(300 - pad.top - pad.bottom).toBeGreaterThanOrEqual(0.35 * 300 - 1)
  })
})
