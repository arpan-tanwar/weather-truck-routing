/**
 * Camera padding that keeps a fitted trip clear of whatever floats over the map
 * (planner panel, legend, timeline, banners, zoom buttons), from their measured
 * boxes rather than per-layout constants, so it holds on every screen size and
 * after an overlay changes height (the legend grows when the heatmap arrives).
 */

export interface Box {
  top: number
  left: number
  right: number
  bottom: number
}

export interface Padding {
  top: number
  bottom: number
  left: number
  right: number
}

/** Smallest share of the map, per axis, left for the routes. */
const MIN_VISIBLE = 0.35

/**
 * Padding for `map` given the boxes of overlays drawn on top of it.
 *
 * Each overlay pushes in the edge it hugs: a bar spanning most of the width
 * pads the top or bottom, one spanning most of the height pads the left or
 * right, and a corner box pads whichever side costs the smaller share of the
 * map. `margin` is added beyond every overlay (and is the minimum padding).
 */
export function fitPadding(map: Box, overlays: readonly Box[], margin = 24): Padding {
  const width = map.right - map.left
  const height = map.bottom - map.top
  const pad: Padding = { top: margin, bottom: margin, left: margin, right: margin }
  if (width <= 0 || height <= 0) return pad

  for (const o of overlays) {
    const top = Math.max(o.top, map.top)
    const bottom = Math.min(o.bottom, map.bottom)
    const left = Math.max(o.left, map.left)
    const right = Math.min(o.right, map.right)
    if (bottom <= top || right <= left) continue // not over the map

    const fromTop = bottom - map.top + margin
    const fromBottom = map.bottom - top + margin
    const fromLeft = right - map.left + margin
    const fromRight = map.right - left + margin
    const vertical = Math.min(fromTop, fromBottom)
    const horizontal = Math.min(fromLeft, fromRight)
    const wide = (right - left) / width >= 0.5
    const tall = (bottom - top) / height >= 0.5
    const useVertical =
      wide && !tall ? true : tall && !wide ? false : vertical / height <= horizontal / width
    if (useVertical) {
      if (fromTop <= fromBottom) pad.top = Math.max(pad.top, fromTop)
      else pad.bottom = Math.max(pad.bottom, fromBottom)
    } else if (fromLeft <= fromRight) pad.left = Math.max(pad.left, fromLeft)
    else pad.right = Math.max(pad.right, fromRight)
  }

  shrink(pad, 'top', 'bottom', height)
  shrink(pad, 'left', 'right', width)
  return pad
}

/** Scale a pair of paddings down so at least MIN_VISIBLE of `size` stays free. */
function shrink(pad: Padding, a: keyof Padding, b: keyof Padding, size: number): void {
  const allowed = size * (1 - MIN_VISIBLE)
  const used = pad[a] + pad[b]
  if (used <= allowed) return
  const k = allowed / used
  pad[a] = Math.floor(pad[a] * k)
  pad[b] = Math.floor(pad[b] * k)
}
