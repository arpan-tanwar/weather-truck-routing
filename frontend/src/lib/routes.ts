/** Route identity colors: cool hues kept clear of the warm risk scale. */
export const ROUTE_COLORS: Record<string, string> = {
  A: '#7cc0ff',
  B: '#c3a3ff',
  C: '#f1ede2',
}

export function routeColor(id: string): string {
  return ROUTE_COLORS[id] ?? '#e0e0e0'
}

export const INTERVALS = [10, 25, 50] as const
export type Interval = (typeof INTERVALS)[number]
