import * as maplibregl from 'maplibre-gl'
import type { Map as MlMap } from 'maplibre-gl'
import { useEffect, type RefObject } from 'react'
import type { Checkpoint, RouteStop } from '../api/types'
import { hourStore } from '../lib/hourStore'
import { levelInfo } from '../lib/risk'
import { routeColor } from '../lib/routes'
import { positionAt } from '../lib/timeline'
import { stopElement, truckElement } from './markers'

/** Hours-of-service stops of the selected route as HTML markers. */
export function useStopMarkers(mapRef: RefObject<MlMap | null>, stops: RouteStop[]): void {
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const markers = stops.map((stop) =>
      new maplibregl.Marker({ element: stopElement(stop) })
        .setLngLat([stop.lon, stop.lat])
        .addTo(map),
    )
    return () => {
      for (const m of markers) m.remove()
    }
  }, [mapRef, stops])
}

interface TruckInput {
  checkpoints: Checkpoint[]
  departure: string | undefined
  routeId: string
  stops: RouteStop[]
}

/** The truck on the selected route at the timeline's hour, ringed in its risk colour. */
export function useTruckMarker(
  mapRef: RefObject<MlMap | null>,
  { checkpoints, departure, routeId, stops }: TruckInput,
): void {
  useEffect(() => {
    const map = mapRef.current
    if (!map || !departure || checkpoints.length === 0) return
    const el = truckElement()
    // A pin standing on its position (anchor bottom) rather than a disc centred
    // on it, so the place name under the truck, such as the origin city at
    // departure, stays readable.
    const marker = new maplibregl.Marker({ element: el, anchor: 'bottom', offset: [0, -5] })
    const base = new Date(departure)
    base.setUTCMinutes(0, 0, 0)
    let frame: number | null = null
    const update = () => {
      frame = null
      const t = base.getTime() + hourStore.get() * 3_600_000
      const pos = positionAt(checkpoints, Math.max(t, Date.parse(departure)), stops)
      if (!pos) return
      marker.setLngLat([pos.lon, pos.lat])
      if (!marker.getElement().isConnected) marker.addTo(map)
      el.dataset.status = pos.status
      el.style.setProperty(
        '--truck-ring',
        pos.level ? levelInfo(pos.level).hex : routeColor(routeId),
      )
    }
    update()
    const unsubscribe = hourStore.subscribe(() => {
      if (frame === null) frame = requestAnimationFrame(update)
    })
    return () => {
      unsubscribe()
      if (frame !== null) cancelAnimationFrame(frame)
      marker.remove()
    }
  }, [mapRef, checkpoints, departure, routeId, stops])
}
