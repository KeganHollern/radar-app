// Pure logic for the browser radar. Nothing here touches the DOM, the network,
// or the map, so it runs unchanged under `node --test`.
//
// Station choice, lightning pacing, and saved-location rules mirror the Flutter
// app (mobile/lib/controllers and mobile/lib/services).

export const USA_CENTER = [-98.35, 39.5];
export const LOCAL_ZOOM = 8;

const EARTH_RADIUS_M = 6371008.8;
const radians = (degrees) => (degrees * Math.PI) / 180;
const wrapLongitude = (lon) => ((((lon + 180) % 360) + 360) % 360) - 180;

/** Zoom at which the lower 48 states fit a map of this size. */
export function usaZoom(width, height) {
  const tile = 512;
  const byWidth = Math.log2((width * 360) / (62 * tile));
  const byHeight = Math.log2(height / (0.0995 * tile));
  return Math.min(5, Math.max(3, Math.min(byWidth, byHeight)));
}

export function distanceMeters(lat1, lon1, lat2, lon2) {
  const dLat = radians(lat2 - lat1) / 2;
  const dLon = radians(wrapLongitude(lon2 - lon1)) / 2;
  const h =
    Math.sin(dLat) ** 2 +
    Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLon) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(Math.min(1, h)));
}

/**
 * Nearest radar to a point. The current station is kept until another one is
 * closer by more than `margin`, so a boundary does not flip the source back
 * and forth.
 */
export function nearestStation(stations, lat, lon, current = null, margin = 20000) {
  let nearest = null;
  let nearestDistance = Infinity;
  let currentDistance = Infinity;
  for (const station of stations) {
    const distance = distanceMeters(lat, lon, station.lat, station.lon);
    if (station.id === current?.id) currentDistance = distance;
    if (
      distance < nearestDistance ||
      (distance === nearestDistance && station.id < nearest.id)
    ) {
      nearest = station;
      nearestDistance = distance;
    }
  }
  if (Number.isFinite(currentDistance) && nearestDistance + margin >= currentDistance) {
    return stations.find((station) => station.id === current.id);
  }
  return nearest;
}

export function parseStations(collection) {
  return (collection?.features ?? [])
    .map(({ id, geometry, properties }) => ({
      id: String(properties?.id ?? id ?? ''),
      name: String(properties?.name ?? id ?? ''),
      lon: geometry?.coordinates?.[0],
      lat: geometry?.coordinates?.[1],
      reflectivity: properties?.reflectivity_elevations ?? [],
      velocity: properties?.velocity_elevations ?? [],
    }))
    .filter((s) => s.id && Number.isFinite(s.lat) && Number.isFinite(s.lon));
}

/** Tile URLs come back absolute. Keep them on the origin that served the page. */
export const sameOriginPath = (url) => url.replace(/^https?:\/\/[^/]+/, '');

// --- Saved location --------------------------------------------------------

const DAY_MS = 86400000;
const roundCoordinate = (value) => Math.round(value * 1000) / 1000;

export function encodeSavedLocation(lat, lon, now) {
  return JSON.stringify({ lat: roundCoordinate(lat), lon: roundCoordinate(lon), at: now });
}

/** Returns {lat, lon}, or null when the record is malformed or over 30 days old. */
export function decodeSavedLocation(text, now) {
  try {
    const { lat, lon, at } = JSON.parse(text);
    const valid =
      [lat, lon, at].every(Number.isFinite) &&
      Math.abs(lat) <= 85 &&
      Math.abs(lon) <= 180 &&
      at <= now + 300000 &&
      now - at <= 30 * DAY_MS;
    return valid ? { lat, lon } : null;
  } catch {
    return null;
  }
}

// --- Lightning -------------------------------------------------------------

const MAX_LON_SPAN = 160;
const MAX_LAT_SPAN = 80;

/**
 * Lightning subscription for a viewport: padded so ordinary panning does not
 * reconnect, snapped to whole degrees, and capped to what the API accepts.
 * `west`/`east` may lie outside ±180, as MapLibre reports them.
 */
export function lightningBounds({ west, south, east, north }) {
  const lonCenter = (west + east) / 2;
  const latCenter = (south + north) / 2;
  const lonHalf = Math.min(MAX_LON_SPAN / 2, Math.ceil((east - west) * 0.8) + 1);
  const latHalf = Math.min(MAX_LAT_SPAN / 2, Math.ceil((north - south) * 0.8) + 1);
  const midLat = Math.min(90 - latHalf, Math.max(latHalf - 90, Math.round(latCenter)));
  const midLon = Math.round(lonCenter);
  return {
    west: midLon - lonHalf,
    east: midLon + lonHalf,
    south: midLat - latHalf,
    north: midLat + latHalf,
  };
}

export const boundsContain = (outer, inner) =>
  !!outer &&
  outer.west <= inner.west &&
  outer.east >= inner.east &&
  outer.south <= inner.south &&
  outer.north >= inner.north;

export const boundsQuery = ({ west, south, east, north }) =>
  [wrapLongitude(west), south, wrapLongitude(east), north].join(',');

/**
 * Paces satellite lightning flashes. NOAA publishes a file roughly every 20
 * seconds, so each new batch is replayed over 20 seconds in the order it was
 * observed. Flashes already present when connecting are never drawn: they are
 * old news, not live lightning.
 */
export class LightningQueue {
  constructor({ fadeMs = 1000, playbackMs = 20000, maxSeen = 50000, maxActive = 5000 } = {}) {
    Object.assign(this, { fadeMs, playbackMs, maxSeen, maxActive });
    this.seen = new Set();
    this.active = [];
  }

  clear() {
    this.seen.clear();
    this.active = [];
  }

  baseline(flashes) {
    this.active = [];
    for (const flash of flashes) this.#markSeen(flash.id);
  }

  add(flashes, now) {
    const fresh = flashes.filter((flash) => this.#markSeen(flash.id));
    if (!fresh.length) return;
    // Merge flashes still waiting to appear, so an overlapping batch is
    // replayed in order and the backlog never exceeds one playback window.
    const waiting = this.active.filter((flash) => flash.appearsAt > now);
    const showing = this.active.filter(
      ({ appearsAt }) => appearsAt <= now && now - appearsAt < this.fadeMs,
    );
    const queue = [...waiting, ...fresh]
      .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
      .slice(-this.maxActive);
    const first = queue[0].at;
    const span = queue.at(-1).at - first;
    const scale = span > 0 ? this.playbackMs / span : 0;
    for (const flash of queue) flash.appearsAt = now + (flash.at - first) * scale;
    this.active = [...showing, ...queue];
  }

  /** Flashes to draw now, each with an opacity from 1 down to 0. */
  visible(now) {
    this.active = this.active.filter((flash) => now - flash.appearsAt < this.fadeMs);
    return this.active
      .filter((flash) => flash.appearsAt <= now)
      .map((flash) => ({ ...flash, opacity: 1 - (now - flash.appearsAt) / this.fadeMs }));
  }

  #markSeen(id) {
    const isNew = !this.seen.delete(id);
    this.seen.add(id);
    if (this.seen.size > this.maxSeen) this.seen.delete(this.seen.values().next().value);
    return isNew;
  }
}

export function parseFlashes(snapshot) {
  return (snapshot?.data?.features ?? [])
    .map(({ id, geometry, properties }) => ({
      id: String(id ?? ''),
      lon: geometry?.coordinates?.[0],
      lat: geometry?.coordinates?.[1],
      at: Date.parse(properties?.observedAt),
    }))
    .filter((f) => f.id && [f.lon, f.lat, f.at].every(Number.isFinite));
}

// --- Alerts ----------------------------------------------------------------

const SEVERITY = { extreme: 4, severe: 3, moderate: 2, minor: 1 };

export function parseAlerts(collection) {
  const alerts = (collection?.features ?? []).map(({ id, geometry, properties: p = {} }) => ({
    id: String(id ?? p.id ?? ''),
    event: p.event || 'Weather alert',
    headline: p.headline || p.event || 'Weather alert',
    area: p.areaDesc || '',
    description: p.description || '',
    instruction: p.instruction || '',
    severity: p.severity || 'Unknown',
    urgency: p.urgency || 'Unknown',
    certainty: p.certainty || 'Unknown',
    sender: p.senderName || 'National Weather Service',
    effective: Date.parse(p.onset ?? p.effective) || null,
    ends: Date.parse(p.ends ?? p.expires) || null,
    color: /^#[0-9a-f]{6}$/i.test(p.radarColor ?? '') ? p.radarColor : '#D0A215',
    partial: p.radarGeometryPartial === true,
    geometry: geometry?.coordinates?.length ? geometry : null,
    bounds: geometryBounds(geometry),
    rank: alertRank(p.event ?? '', p.severity ?? ''),
  }));
  return alerts.filter((a) => a.id).sort((a, b) => b.rank - a.rank || (a.ends ?? 0) - (b.ends ?? 0));
}

/** Warnings first, then watches, then everything else; severity breaks ties. */
export function alertRank(event, severity) {
  const name = event.toLowerCase();
  const kind = name.includes('warning') ? 2 : name.includes('watch') ? 1 : 0;
  const tornado = name === 'tornado warning' ? 10 : 0;
  return tornado + kind * 5 + (SEVERITY[severity.toLowerCase()] ?? 0);
}

const polygonsOf = (geometry) =>
  geometry?.type === 'Polygon'
    ? [geometry.coordinates]
    : geometry?.type === 'MultiPolygon'
      ? geometry.coordinates
      : [];

export function geometryBounds(geometry) {
  const box = { west: Infinity, south: Infinity, east: -Infinity, north: -Infinity };
  for (const [outer = []] of polygonsOf(geometry)) {
    for (const [lon, lat] of outer) {
      box.west = Math.min(box.west, lon);
      box.east = Math.max(box.east, lon);
      box.south = Math.min(box.south, lat);
      box.north = Math.max(box.north, lat);
    }
  }
  return Number.isFinite(box.west) ? box : null;
}

export const boundsIntersect = (a, b) =>
  !!a && !!b && a.west <= b.east && a.east >= b.west && a.south <= b.north && a.north >= b.south;

function ringContains(ring, lon, lat) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export const geometryContains = (geometry, lon, lat) =>
  polygonsOf(geometry).some(
    ([outer = [], ...holes]) =>
      ringContains(outer, lon, lat) && !holes.some((hole) => ringContains(hole, lon, lat)),
  );

const CATEGORIES = [
  ['Winter weather', /winter|blizzard|ice storm|snow|freez|frost/],
  ['Flooding & tropical', /flood|hurricane|tropical|storm surge|tsunami|coastal/],
  ['Heat, fire & air', /heat|fire|red flag|air quality|smoke/],
  ['Storms & wind', /tornado|thunderstorm|wind|dust|hail/],
];

export const alertCategory = (event) =>
  CATEGORIES.find(([, pattern]) => pattern.test(event.toLowerCase()))?.[0] ?? 'Other alerts';

export const ALERT_CATEGORIES = [
  'Storms & wind',
  'Flooding & tropical',
  'Winter weather',
  'Heat, fire & air',
  'Other alerts',
];

/**
 * NWS bulletins are hard-wrapped at about 69 columns. Join the wrapped lines so
 * the text fits any width. Blank lines, bullets, and dotted period headings
 * keep their own line; no words change.
 */
export const reflow = (text) => text.replace(/([^\n])\n(?=[^\n*.\-\s])/g, '$1 ').trim();

// --- Time ------------------------------------------------------------------

export function formatAge(ms) {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 10) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
}
