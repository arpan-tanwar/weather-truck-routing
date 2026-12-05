import * as maplibregl from 'maplibre-gl'
import type { Map as MlMap } from 'maplibre-gl'
import { useEffect, type RefObject } from 'react'
import type { PlanResponse } from '../api/types'
import { debugSet } from './debug'
import { fitPadding, type Box } from './fitPadding'

/** Everything drawn over the map that a fitted trip must stay clear of. */
const OVERLAY_SELECTOR = [
  '.panel',
  '.legend',
  '.timeline',
  '.sim-banner[data-compact="true"]',
  '.maplibregl-ctrl-top-right',
].join(', ')

function overlayElements(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR)).filter(
    // On phones the planner is a sheet below the map that only covers it while
    // scrolled; it floats over the map only in the wide layout.
    (el) => !el.classList.contains('panel') || getComputedStyle(el).position === 'absolute',
  )
}

const toBox = (r: DOMRect): Box => ({ top: r.top, left: r.left, right: r.right, bottom: r.bottom })

/**
 * Fit the camera to a new trip, clear of every overlay, and refit while overlays
 * change size (the legend gains the heat scale, the timeline a status line, the
 * window rotates) until the user moves the map (`userMovedRef`).
 */
export function useTripFit(
  mapRef: RefObject<MlMap | null>,
  plan: PlanResponse | null,
  userMovedRef: RefObject<boolean>,
): void {
  useEffect(() => {
    const map = mapRef.current
    if (!map || !plan) return
    const bounds = new maplibregl.LngLatBounds()
    for (const r of plan.routes) for (const c of r.geometry) bounds.extend(c)
    userMovedRef.current = false
    const fit = (duration: number) => {
      const padding = fitPadding(
        toBox(map.getContainer().getBoundingClientRect()),
        overlayElements().map((el) => toBox(el.getBoundingClientRect())),
      )
      debugSet({ fitPadding: padding })
      map.fitBounds(bounds, { padding, duration, maxZoom: 10 })
    }
    fit(900)
    let frame: number | null = null
    const observer = new ResizeObserver(() => {
      if (userMovedRef.current || frame !== null) return
      frame = requestAnimationFrame(() => {
        frame = null
        fit(300)
      })
    })
    observer.observe(map.getContainer())
    for (const el of overlayElements()) observer.observe(el)
    return () => {
      observer.disconnect()
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [mapRef, plan, userMovedRef])
}
