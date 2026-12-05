import type { RouteStop } from '../api/types'
import { formatDayClockZone, formatDuration } from '../lib/format'

/** DOM for the truck that follows the forecast hour along the selected route. */
export function truckElement(): HTMLDivElement {
  const el = document.createElement('div')
  el.className = 'truck-marker'
  el.setAttribute('data-testid', 'truck-marker')
  el.innerHTML =
    '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M2 6h11v9H2zM13 9h4.5l3.5 3.5V15h-8z" fill="currentColor"/><circle cx="6" cy="17" r="2" fill="currentColor"/><circle cx="17" cy="17" r="2" fill="currentColor"/></svg>'
  return el
}

/** DOM for a hours-of-service stop: Z = 10 h rest, B = 30 min break. */
export function stopElement(stop: RouteStop, zone?: string | null): HTMLDivElement {
  const el = document.createElement('div')
  el.className = `stop-marker stop-${stop.kind}`
  el.dataset.testid = 'stop-marker'
  const length = formatDuration((Date.parse(stop.end) - Date.parse(stop.start)) / 1000)
  el.title = `${stop.kind === 'rest' ? 'Off-duty rest' : 'Break'} (${length}), mile ${Math.round(
    stop.mile,
  )}, ${formatDayClockZone(stop.start, zone)} to ${formatDayClockZone(stop.end, zone)}`
  el.setAttribute('aria-label', el.title)
  el.textContent = stop.kind === 'rest' ? 'Z' : 'B'
  return el
}
