import { useSyncExternalStore } from 'react'

/**
 * The forecast hour lives outside React state so that scrubbing re-renders only
 * the components that subscribe to it (the timeline readout), while the map
 * layers listen directly and update imperatively.
 */
type Listener = (hour: number) => void

export function createHourStore(initial = 0) {
  let hour = initial
  const listeners = new Set<Listener>()
  return {
    get: () => hour,
    set(next: number) {
      if (next === hour) return
      hour = next
      for (const l of listeners) l(hour)
    },
    subscribe(listener: Listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export type HourStore = ReturnType<typeof createHourStore>

export const hourStore = createHourStore(0)

export function useHour(store: HourStore = hourStore): number {
  return useSyncExternalStore(store.subscribe, store.get, store.get)
}
