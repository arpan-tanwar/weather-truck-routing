import type { Checkpoint } from '../api/types'
import { formatDayClockZone, formatHourWindow, formatRate } from '../lib/format'
import { levelInfo } from '../lib/risk'

const FACTOR_LABEL: Record<string, string> = {
  wind: 'wind',
  rain: 'rain',
  snow: 'snow',
  load: 'the load rule',
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/** Build popup content with DOM APIs (no HTML strings, nothing to escape). */
export function checkpointPopup(cp: Checkpoint, routeId: string): HTMLElement {
  const root = el('div', 'cp-popup')
  root.setAttribute('data-testid', 'checkpoint-popup')

  const head = el('div', 'cp-popup-head')
  const title =
    cp.kind === 'origin'
      ? 'Origin'
      : cp.kind === 'destination'
        ? 'Destination'
        : `Mile ${cp.mile.toFixed(0)}`
  head.append(
    el('strong', 'cp-popup-title', title),
    el('span', 'cp-popup-route', `Route ${routeId}`),
  )
  root.append(head)

  root.append(el('p', 'cp-popup-eta', `ETA ${formatDayClockZone(cp.eta, cp.timezone)}`))

  const risk = cp.risk
  if (!risk || !cp.weather) {
    root.append(
      el('p', 'cp-popup-note', 'No forecast for this arrival time (beyond the forecast horizon).'),
    )
    return root
  }
  const info = levelInfo(risk.level)
  const chip = el('span', 'level-chip')
  chip.dataset.level = risk.level
  chip.append(el('span', 'level-glyph', info.glyph), document.createTextNode(info.label))
  root.append(chip)

  const w = cp.weather
  const table = el('dl', 'cp-popup-grid')
  const rows: Array<[string, string, string | null]> = [
    ['Wind', w.wind_mph === null ? '—' : `${w.wind_mph.toFixed(1)} mph`, risk.factors.wind],
    ['Gusts', w.gust_mph === null ? '—' : `${w.gust_mph.toFixed(1)} mph`, null],
    ['Rain', formatRate(w.rain_in_hr, 'in/hr', 3), risk.factors.rain],
    ['Snow', formatRate(w.snow_in_hr, 'in/hr', 3), risk.factors.snow],
    ['Temp', w.temp_f === null ? '—' : `${w.temp_f.toFixed(0)}°F`, null],
  ]
  for (const [label, value, level] of rows) {
    const row = el('div')
    if (level) row.dataset.level = level
    row.append(el('dt', undefined, label), el('dd', undefined, value))
    table.append(row)
  }
  root.append(table)

  const why =
    risk.triggered_by.length === 0
      ? 'All conditions are below the Moderate limits.'
      : `${info.label} because of ${risk.triggered_by.map((f) => FACTOR_LABEL[f] ?? f).join(' and ')}.`
  root.append(el('p', 'cp-popup-why', why))
  if (risk.load_rule) root.append(el('p', 'cp-popup-rule', risk.load_rule))
  root.append(
    el('p', 'cp-popup-note', forecastTiming(w.valid_time, w.precip_hour_end, cp.timezone)),
  )
  return root
}

/**
 * Which forecast hours the values come from: wind, gusts and temperature are
 * the hourly value nearest the ETA; rain and snow are the totals for the hour
 * that contains the ETA (Open-Meteo stamps a total with the hour it ends).
 */
export function forecastTiming(
  validTime: string,
  precipHourEnd: string,
  zone?: string | null,
): string {
  return (
    `Wind, gusts and temperature: forecast for ${formatDayClockZone(validTime, zone)}. ` +
    `Rain and snow: totals for ${formatHourWindow(precipHourEnd, zone)}. ` +
    'Gusts are shown for context only.'
  )
}
