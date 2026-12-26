import * as maplibregl from './maplibre-gl.js';
import {
  ALERT_CATEGORIES,
  LOCAL_ZOOM,
  LightningQueue,
  USA_CENTER,
  alertCategory,
  boundsContain,
  boundsIntersect,
  boundsQuery,
  decodeSavedLocation,
  distanceMeters,
  encodeSavedLocation,
  formatAge,
  geometryContains,
  lightningBounds,
  nearestStation,
  parseAlerts,
  parseFlashes,
  parseStations,
  reflow,
  sameOriginPath,
  usaZoom,
} from './core.js';

maplibregl.setWorkerUrl(new URL('./maplibre-gl-worker.js', import.meta.url).href);

const BASEMAP = 'https://tiles.openfreemap.org/styles/dark';
const DETAIL_ZOOM = 7.5; // from here the API can sharpen the mosaic with one station
const EMPTY = { type: 'FeatureCollection', features: [] };

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

// --- Saved preferences -----------------------------------------------------

const storage = {
  get(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  },
  set(key, value) {
    try { value === null ? localStorage.removeItem(key) : localStorage.setItem(key, value); } catch { /* private mode */ }
  },
};
const PREFS_KEY = 'hyprradar.prefs.v1';
const LOCATION_KEY = 'hyprradar.location.v1';

const prefs = { lightning: false, alerts: true, stations: true, opacity: 0.7, hiddenTypes: [] };
try {
  const saved = JSON.parse(storage.get(PREFS_KEY)) ?? {};
  for (const key of Object.keys(prefs)) if (typeof saved[key] === typeof prefs[key]) prefs[key] = saved[key];
} catch { /* start from defaults */ }
const hiddenTypes = new Set(Array.isArray(prefs.hiddenTypes) ? prefs.hiddenTypes : []);
const savePrefs = () => storage.set(PREFS_KEY, JSON.stringify({ ...prefs, hiddenTypes: [...hiddenTypes] }));

// --- State -----------------------------------------------------------------

const state = {
  mode: 'aggregate',
  station: null, // chosen by the user for station and velocity views
  detail: null, // nearest radar, used to sharpen the combined view
  stations: [],
  alerts: [],
  alertsAt: 0,
  alertsFailed: false,
  shown: null, // the scan actually visible on the map
  radarFailed: false,
  location: null,
  following: false,
};

let map;
let interacted = false;

const visibleAlerts = () => (prefs.alerts ? state.alerts.filter((a) => !hiddenTypes.has(a.event)) : []);

async function getJSON(path, options) {
  const response = await fetch(path, { signal: AbortSignal.timeout(20000), ...options });
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  return { data: await response.json(), headers: response.headers };
}

// --- Basemap ---------------------------------------------------------------

const labelLayer = /^(place_|highway_name|boundary_)/;

/** OpenFreeMap's dark style, recoloured and split so labels stay above radar. */
async function buildStyle() {
  let style;
  try {
    ({ data: style } = await getJSON(BASEMAP, { credentials: 'omit' }));
  } catch {
    // Radar is still useful without roads and place names.
    style = { version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: {} }] };
  }
  const paint = (id, values) => {
    const layer = style.layers.find((candidate) => candidate.id === id);
    if (layer) layer.paint = { ...layer.paint, ...values };
  };
  paint('background', { 'background-color': '#141312' });
  paint('water', { 'fill-color': '#1d242b' });
  paint('waterway', { 'line-color': '#1d242b' });
  paint('boundary_state', { 'line-color': '#6f6e69', 'line-opacity': 0.75 });
  for (const id of ['boundary_country_z0-4', 'boundary_country_z5-']) paint(id, { 'line-color': '#9f9d96' });
  for (const id of ['highway_major_subtle', 'highway_motorway_subtle']) paint(id, { 'line-color': '#343331' });
  paint('highway_motorway_inner', { 'line-color': '#403e3c' });
  paint('highway_major_inner', { 'line-color': '#343331' });
  paint('highway_minor', { 'line-color': '#282726' });
  for (const layer of style.layers) {
    if (!layer.id.startsWith('place_')) continue;
    if (layer.layout?.['icon-image']) {
      // The style points at a dot its sprite does not include. Centre the name instead.
      const { 'icon-image': _, ...layout } = layer.layout;
      layer.layout = { ...layout, 'text-anchor': 'center', 'text-offset': [0, 0] };
    }
    const town = /city|town/.test(layer.id);
    layer.paint = {
      ...layer.paint,
      'text-color': town ? '#e6e4d9' : '#b7b5ac',
      'text-halo-color': 'rgba(16,15,15,.85)',
      'text-halo-width': 1.4,
    };
  }
  paint('highway_name_motorway', { 'text-color': '#9f9d96' });

  const above = style.layers.filter(({ id }) => labelLayer.test(id));
  const below = style.layers.filter(({ id }) => !labelLayer.test(id));
  const font = style.layers.find(({ layout }) => layout?.['text-font'])?.layout['text-font'];

  style.sources.alerts = { type: 'geojson', data: EMPTY };
  style.sources.picked = { type: 'geojson', data: EMPTY };
  style.sources.stations = { type: 'geojson', data: EMPTY, promoteId: 'id' };
  const selected = ['boolean', ['feature-state', 'selected'], false];
  style.layers = [
    ...below,
    {
      id: 'alerts-fill', type: 'fill', source: 'alerts',
      layout: { 'fill-sort-key': ['get', 'rank'] },
      paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.2 },
    },
    // Radar layers are inserted here, so the fill never tints an echo.
    {
      id: 'alerts-line', type: 'line', source: 'alerts',
      layout: { 'line-sort-key': ['get', 'rank'], 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-opacity': 0.95,
        'line-width': ['interpolate', ['linear'], ['zoom'], 3, 1, 8, 2.5],
      },
    },
    {
      id: 'picked-line', type: 'line', source: 'picked', layout: { 'line-join': 'round' },
      paint: { 'line-color': '#fffcf0', 'line-width': 3 },
    },
    {
      id: 'stations', type: 'circle', source: 'stations',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'],
          3, ['case', selected, 6, 2.5], 7, ['case', selected, 9, 5.5], 11, ['case', selected, 12, 9]],
        'circle-color': ['case', selected, '#fffcf0', '#3aa99f'],
        'circle-stroke-color': ['case', selected, '#3aa99f', '#100f0f'],
        'circle-stroke-width': ['case', selected, 3, 1.5],
      },
    },
    ...above,
    ...(font ? [{
      id: 'station-names', type: 'symbol', source: 'stations', minzoom: 6.5,
      layout: { 'text-field': ['get', 'id'], 'text-font': font, 'text-size': 11, 'text-anchor': 'top', 'text-offset': [0, 0.8] },
      paint: { 'text-color': '#87d3c3', 'text-halo-color': '#100f0f', 'text-halo-width': 1.4 },
    }] : []),
  ];
  return style;
}

// --- Radar layer -----------------------------------------------------------

// The visible scan stays up until every tile of its replacement has loaded, so
// refreshing, changing stations, and changing views never blank the map.
let active = null;
let pending = null;
let layerSerial = 0;

function removeRadar(layer) {
  if (!layer) return;
  map.removeLayer(layer.id);
  map.removeSource(layer.id);
}

function showScan(scan) {
  if (active?.scan.key === scan.key) {
    removeRadar(pending);
    pending = null;
    state.shown = active.scan = scan;
    return renderStatus();
  }
  if (pending?.scan.key === scan.key) return;
  removeRadar(pending);
  pending = { id: `radar-${++layerSerial}`, scan };
  map.addSource(pending.id, {
    type: 'raster',
    tiles: [location.origin + sameOriginPath(scan.tileTemplate)],
    tileSize: 256,
    maxzoom: 12,
    attribution: '<a href="https://www.weather.gov">NOAA/NWS</a>',
  });
  map.addLayer({
    id: pending.id,
    type: 'raster',
    source: pending.id,
    paint: {
      'raster-opacity': active ? 0 : prefs.opacity,
      'raster-opacity-transition': { duration: 0 },
      'raster-fade-duration': 150,
      // Velocity colours are measurements. Blending them would invent values.
      'raster-resampling': scan.product === 'velocity' ? 'nearest' : 'linear',
    },
  }, 'alerts-line');
  if (!active) promoteScan();
  renderStatus();
}

function promoteScan() {
  map.setPaintProperty(pending.id, 'raster-opacity', prefs.opacity);
  removeRadar(active);
  active = pending;
  pending = null;
  state.shown = active.scan;
  renderStatus();
}

const promoteWhenLoaded = () => {
  if (pending && map.isSourceLoaded(pending.id)) promoteScan();
};

// --- Radar feed ------------------------------------------------------------

let feed = null; // {stream, query}
let feedAt = 0;
let feedOpenedAt = 0;
let polledAt = 0;

function selection() {
  const station = state.mode === 'aggregate' ? state.detail : state.station;
  const query = new URLSearchParams({ product: state.mode });
  if (station) query.set('station', station.id);
  if (state.mode !== 'aggregate' && station) query.set('elevation', station[state.mode][0] ?? '0.5');
  return query.toString();
}

function acceptScan(scan, query) {
  if (query !== selection()) return; // the view changed while this was in flight
  state.radarFailed = false;
  const key = `${query}:${scan.version}`;
  const previous = pending?.scan ?? active?.scan;
  const older = previous?.query === query && state.mode !== 'aggregate' &&
    Date.parse(scan.observedAt) < Date.parse(previous.observedAt);
  if (!older) showScan({ ...scan, key, query });
}

function openFeed({ force = false } = {}) {
  const query = selection();
  if (!force && !document.hidden && feed?.query === query) return;
  feed?.stream.close();
  feed = null;
  if (document.hidden) return;
  feedOpenedAt = Date.now();
  feedAt = 0;
  const stream = new EventSource(`/api/v1/updates?${query}`);
  feed = { stream, query };
  stream.addEventListener('refresh', (event) => {
    feedAt = Date.now();
    const update = JSON.parse(event.data);
    if (update.radar) acceptScan(update.radar, query);
    if (update.refreshAlerts) refreshAlerts();
  });
  stream.addEventListener('error', (event) => {
    if (stream !== feed?.stream) return;
    // The API reports upstream trouble as a named "error" event with data; a
    // dropped connection arrives as a plain event and reconnects by itself.
    if (event.data === undefined) return;
    feedAt = Date.now();
    pollScan();
  });
}

async function pollScan() {
  polledAt = Date.now();
  const query = selection();
  try {
    acceptScan((await getJSON(`/api/v1/radar/latest?${query}`)).data, query);
  } catch {
    if (query !== selection()) return;
    if (state.mode === 'aggregate' && state.detail) {
      // One radar being down must not take the combined view with it.
      try {
        const { data } = await getJSON('/api/v1/radar/latest?product=aggregate');
        return acceptScan(data, query);
      } catch { /* report the outage below */ }
    }
    state.radarFailed = true;
    renderStatus();
  }
}

/** Covers proxies that buffer event streams, and streams that go quiet. */
function watchFeed() {
  if (document.hidden) return;
  const now = Date.now();
  if (now - Math.max(feedAt, feedOpenedAt) > 45000) {
    openFeed({ force: true });
    pollScan();
  } else if (!feedAt && now - feedOpenedAt > 6000 && now - polledAt > 15000) {
    pollScan();
  }
  refreshAlerts();
}

function changeView() {
  state.radarFailed = false;
  openFeed();
  renderControls();
  renderStatus();
}

function selectMode(mode) {
  if (mode !== 'aggregate' && !state.station) {
    const center = map.getCenter();
    const { lat, lon } = state.location && map.getBounds().contains([state.location.lon, state.location.lat])
      ? state.location : { lat: center.lat, lon: center.lng };
    state.station = nearestStation(state.stations, lat, lon);
    if (!state.station) return renderControls();
  }
  state.mode = mode;
  if (mode !== 'aggregate') showStation(state.station);
  changeView();
}

function selectStation(id) {
  const station = state.stations.find((candidate) => candidate.id === id);
  if (!station) return;
  state.station = station;
  if (state.mode === 'aggregate') state.mode = 'reflectivity';
  showStation(station);
  changeView();
}

function showStation({ lat, lon }) {
  if (map.getZoom() >= 5.5 && map.getBounds().contains([lon, lat])) return;
  interacted = true;
  setFollowing(false);
  map.flyTo({ center: [lon, lat], zoom: Math.max(7, map.getZoom()) });
}

function updateDetail() {
  if (map.getZoom() < DETAIL_ZOOM) return;
  const { lat, lng } = map.getCenter();
  const next = nearestStation(state.stations, lat, lng, state.detail);
  if (!next || next.id === state.detail?.id) return;
  state.detail = next;
  if (state.mode === 'aggregate') openFeed();
}

async function loadStations() {
  try {
    const { data } = await getJSON('/api/v1/stations');
    state.stations = parseStations(data);
  } catch {
    setTimeout(loadStations, 15000);
    return;
  }
  const byName = [...state.stations].sort((a, b) => a.name.localeCompare(b.name));
  $('station').replaceChildren(...byName.map((s) => new Option(`${s.name} (${s.id})`, s.id)));
  map.getSource('stations').setData({
    type: 'FeatureCollection',
    features: state.stations.map((s) => ({
      type: 'Feature',
      properties: { id: s.id, name: s.name },
      geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
    })),
  });
  updateDetail();
  renderControls();
}

// --- Alerts ----------------------------------------------------------------

let alertsTag = null;
let alertsLoading = false;
let alertsStartedAt = 0;

async function refreshAlerts() {
  if (alertsLoading || Date.now() - alertsStartedAt < 30000) return;
  alertsLoading = true;
  alertsStartedAt = Date.now();
  try {
    // The browser revalidates with the ETag, so an unchanged set costs little.
    const response = await fetch('/api/v1/alerts', { cache: 'no-cache', signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`alerts returned ${response.status}`);
    state.alertsAt = Date.parse(response.headers.get('X-Data-Checked-At')) || Date.now();
    state.alertsFailed = response.headers.get('X-Radar-Cache')?.toUpperCase().includes('STALE') ?? false;
    const tag = response.headers.get('ETag');
    if (!tag || tag !== alertsTag) {
      state.alerts = parseAlerts(await response.json());
      alertsTag = tag;
      renderAlerts();
    }
  } catch {
    state.alertsFailed = true;
  } finally {
    alertsLoading = false;
    renderStatus();
  }
}

function renderAlerts() {
  const alerts = visibleAlerts();
  map.getSource('alerts').setData({
    type: 'FeatureCollection',
    features: alerts.filter((a) => a.geometry).map((a) => ({
      type: 'Feature',
      properties: { id: a.id, color: a.color, rank: a.rank },
      geometry: a.geometry,
    })),
  });
  $('alerts-button').hidden = !alerts.length;
  $('alerts-count').textContent = alerts.length;
  renderHere();
  if (panel.view === 'alerts') renderAlertList();
}

/** Names the top alert covering the user's position. Worked out in the browser. */
function renderHere() {
  const button = $('here');
  const { location: here } = state;
  const covering = here ? visibleAlerts().filter((a) => geometryContains(a.geometry, here.lon, here.lat)) : [];
  button.hidden = !covering.length;
  if (!covering.length) return;
  const more = covering.length - 1;
  button.textContent = `${covering[0].event} at your location${more ? `, and ${more} more` : ''}`;
  button.style.setProperty('--tone', covering[0].color);
  button.onclick = () => (more ? openAlertsAt(covering, 'Alerts at your location') : openAlert(covering[0]));
}

// --- Panel -----------------------------------------------------------------

const panel = { view: null, scope: 'view', back: null, opener: null };

function openPanel(view, title, ...content) {
  if (!$('panel').open) {
    panel.opener = document.activeElement;
    $('panel').show();
  }
  panel.view = view;
  $('panel-title').textContent = title;
  $('panel-back').hidden = !panel.back;
  $('panel-body').replaceChildren(...content);
  $('panel-body').scrollTop = 0;
  $('panel-title').focus({ preventScroll: true });
  renderExpanded();
}

function closePanel() {
  if (!$('panel').open) return;
  $('panel').close();
  Object.assign(panel, { view: null, back: null });
  pickAlert(null);
  renderExpanded();
  panel.opener?.focus?.({ preventScroll: true });
}

function renderExpanded() {
  $('settings-button').setAttribute('aria-expanded', panel.view === 'settings');
  $('alerts-button').setAttribute('aria-expanded', ['alerts', 'alert', 'at'].includes(panel.view));
}

function pickAlert(alert) {
  map.getSource('picked').setData(
    alert?.geometry ? { type: 'Feature', properties: {}, geometry: alert.geometry } : EMPTY,
  );
}

const alertRows = (alerts) => el('ul', { className: 'alerts' }, ...alerts.map((alert) => {
  const button = el('button', { type: 'button', value: alert.id, onclick: () => openAlert(alert) },
    el('i'), el('b', { textContent: alert.event }),
    el('small', { textContent: alert.area || alert.headline }));
  button.style.setProperty('--tone', alert.color);
  return el('li', {}, button);
}));

function openAlertList() {
  panel.back = null;
  pickAlert(null);
  openPanel('alerts', 'Weather alerts', el('div', { id: 'alert-list' }));
  renderAlertList();
}

function renderAlertList() {
  const all = visibleAlerts();
  const view = viewBounds();
  const inView = all.filter((a) => boundsIntersect(a.bounds, view));
  const list = panel.scope === 'view' ? inView : all;
  const choice = (scope, label) => {
    const button = el('button', {
      type: 'button',
      textContent: label,
      onclick: () => { panel.scope = scope; renderAlertList(); $('alert-list').querySelector('[aria-pressed="true"]').focus(); },
    });
    button.setAttribute('aria-pressed', panel.scope === scope);
    return button;
  };
  // Keep keyboard focus on the same row when the list refreshes underneath it.
  const focused = $('alert-list').contains(document.activeElement) ? document.activeElement.value : '';
  $('alert-list').replaceChildren(
    el('div', { className: 'filter' },
      choice('view', `On this map (${inView.length})`), choice('all', `Nationwide (${all.length})`)),
    list.length ? alertRows(list)
      : el('p', { className: 'empty', textContent: 'No mapped alerts here. Nationwide includes alerts whose area could not be drawn.' }),
  );
  if (focused) [...$('alert-list').querySelectorAll('button')].find(({ value }) => value === focused)?.focus();
}

function openAlertsAt(alerts, title) {
  panel.back = null;
  pickAlert(null);
  openPanel('at', title, alertRows(alerts));
}

const alertTime = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });

function openAlert(alert) {
  // Return to the list this came from, not to a list the user never opened.
  const { view } = panel;
  if (view === 'alerts') panel.back = openAlertList;
  else if (view === 'at') {
    const title = $('panel-title').textContent;
    const rows = $('panel-body').firstChild;
    panel.back = () => { panel.back = null; pickAlert(null); openPanel('at', title, rows); };
  } else if (view !== 'alert') panel.back = null;

  const times = [
    alert.effective && `From ${alertTime.format(alert.effective)}`,
    alert.ends && `until ${alertTime.format(alert.ends)}`,
  ].filter(Boolean).join(' ');
  const areas = alert.area.split('; ');
  const longArea = alert.area.length > 140 && areas.length > 3;
  const body = el('div', { className: 'detail' },
    el('p', { className: 'lead', textContent: longArea ? `${areas.slice(0, 2).join('; ')}, and ${areas.length - 2} more areas` : alert.area || alert.headline }),
    el('p', { className: 'meta', textContent: [
      times, `Severity: ${alert.severity}`, `Urgency: ${alert.urgency}`, `Certainty: ${alert.certainty}`,
    ].filter(Boolean).join(' · ') }));
  body.style.setProperty('--tone', alert.color);
  if (alert.instruction) {
    body.append(el('p', { className: 'todo text' }, el('b', { textContent: 'What to do' }), reflow(alert.instruction)));
  }
  if (alert.description) body.append(el('p', { className: 'text', textContent: reflow(alert.description) }));
  if (alert.bounds) {
    const { west, south, east, north } = alert.bounds;
    body.append(el('button', {
      type: 'button',
      className: 'button',
      textContent: 'Show area on map',
      onclick: () => { interacted = true; setFollowing(false); map.fitBounds([west, south, east, north], { padding: mapPadding(), maxZoom: 9 }); },
    }));
  }
  if (!alert.geometry || alert.partial) {
    body.append(el('p', { className: 'meta', textContent: alert.geometry
      ? 'Only part of this alert’s area could be drawn on the map.'
      : 'This alert’s area could not be drawn on the map.' }));
  }
  if (longArea) body.append(el('p', { className: 'meta', textContent: `All areas: ${alert.area}` }));
  body.append(el('p', { className: 'meta', textContent: `Issued by ${alert.sender}` }));
  openPanel('alert', alert.event, body);
  pickAlert(alert);
}

/** Space the controls cover, so fitted areas land in the open part of the map. */
function mapPadding() {
  const wide = innerWidth > 720;
  return wide
    ? { top: 40, bottom: 40, left: 400, right: 80 }
    : { top: 170, bottom: Math.min(innerHeight * 0.62, innerHeight - 330), left: 24, right: 24 };
}

function openSettings() {
  panel.back = null;
  pickAlert(null);
  openPanel('settings', 'Map settings', $('settings-template').content.cloneNode(true));
  for (const input of $('panel-body').querySelectorAll('[data-pref]')) {
    const key = input.dataset.pref;
    const isSwitch = input.type === 'checkbox';
    input[isSwitch ? 'checked' : 'value'] = prefs[key];
    input.addEventListener('input', () => {
      prefs[key] = isSwitch ? input.checked : Number(input.value);
      savePrefs();
      applyPref(key);
    });
  }
  renderAlertTypes();
  renderLightningStatus();
}

function applyPref(key) {
  if (key === 'opacity' && active) map.setPaintProperty(active.id, 'raster-opacity', prefs.opacity);
  if (key === 'alerts') renderAlerts();
  if (key === 'stations') renderControls();
  if (key === 'lightning') syncLightning();
}

function renderAlertTypes() {
  const counts = new Map([...hiddenTypes].map((type) => [type, 0]));
  for (const { event } of state.alerts) counts.set(event, (counts.get(event) ?? 0) + 1);
  const groups = Map.groupBy([...counts.keys()].sort(), alertCategory);
  const sections = ALERT_CATEGORIES.filter((name) => groups.has(name)).map((name) => {
    const types = groups.get(name);
    const summary = el('summary', { textContent: name });
    const summarize = () => {
      const shown = types.filter((type) => !hiddenTypes.has(type)).length;
      summary.dataset.summary = shown === types.length ? 'All shown' : `${shown} of ${types.length} shown`;
    };
    summarize();
    return el('details', {}, summary, el('div', { className: 'types' }, ...types.map((type) => {
      const input = el('input', { type: 'checkbox', checked: !hiddenTypes.has(type) });
      input.addEventListener('change', () => {
        hiddenTypes[input.checked ? 'delete' : 'add'](type);
        savePrefs();
        summarize();
        renderAlerts();
      });
      return el('label', {}, input, type, el('small', { textContent: counts.get(type) }));
    })));
  });
  $('alert-types').replaceChildren(...(sections.length ? sections
    : [el('p', { className: 'empty', textContent: 'No active alerts to filter.' })]));
}

// --- Location --------------------------------------------------------------

let locationWatch = null;
let wakeLock = null;
let youMarker = null;

const permissionState = async () => {
  try { return (await navigator.permissions.query({ name: 'geolocation' })).state; } catch { return 'prompt'; }
};

function acceptLocation({ coords }) {
  if (!(coords.accuracy <= 20000)) return false; // too coarse to centre a map on
  const here = (state.location = { lat: coords.latitude, lon: coords.longitude });
  storage.set(LOCATION_KEY, encodeSavedLocation(here.lat, here.lon, Date.now()));
  youMarker ??= new maplibregl.Marker({ element: el('div', { className: 'you', title: 'Your location' }) });
  youMarker.setLngLat([here.lon, here.lat]).addTo(map);
  $('locate').dataset.fix = '';
  renderHere();
  return true;
}

const requestLocation = (options) => new Promise((resolve, reject) => {
  if (!navigator.geolocation) return reject(new Error('unsupported'));
  navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 20000, maximumAge: 300000, ...options });
});

/** Asks once on load. Without an answer the map simply stays on the USA. */
async function locateOnLoad(startedAt, permission) {
  if (permission === 'denied') return;
  if (permission === 'prompt') notify('location', 'Allow location to center the map on you, or just look around.');
  try {
    const position = await requestLocation();
    if (!acceptLocation(position)) return;
    const { lat, lon } = state.location;
    const nearby = startedAt && distanceMeters(startedAt.lat, startedAt.lon, lat, lon) < 10000;
    if (!interacted && !nearby) map.flyTo({ center: [lon, lat], zoom: LOCAL_ZOOM });
  } catch (error) {
    if (error.code === 1) storage.set(LOCATION_KEY, null); // permission refused: forget the old place too
  } finally {
    notify('location', null);
  }
}

async function toggleFollowing() {
  if (state.following) return setFollowing(false);
  interacted = true;
  try {
    const position = await requestLocation({ enableHighAccuracy: true, maximumAge: 10000 });
    if (!acceptLocation(position)) return notify('location', 'Your device only gave a rough location.', 6000);
  } catch (error) {
    return notify('location', error.code === 1
      ? 'Location is blocked. Allow it for this site in your browser settings.'
      : 'Your location is not available right now.', 7000);
  }
  setFollowing(true);
  recenter(map.getZoom() < 6 ? LOCAL_ZOOM : map.getZoom());
}

const recenter = (zoom = map.getZoom()) =>
  map.easeTo({ center: [state.location.lon, state.location.lat], zoom });

function setFollowing(on) {
  if (state.following === on) return;
  state.following = on;
  $('locate').setAttribute('aria-pressed', on);
  if (on) {
    locationWatch = navigator.geolocation.watchPosition((position) => {
      if (acceptLocation(position) && state.following) recenter();
    }, () => {}, { enableHighAccuracy: true, maximumAge: 5000 });
  } else {
    navigator.geolocation.clearWatch(locationWatch);
  }
  syncWakeLock();
}

/** Keep the screen on while following, as the mobile app does on the road. */
async function syncWakeLock() {
  if (!state.following) {
    wakeLock?.release();
    wakeLock = null;
  } else if (!document.hidden) {
    try {
      const lock = await navigator.wakeLock?.request('screen');
      if (state.following) wakeLock = lock;
      else lock?.release();
    } catch { /* battery saver or unsupported */ }
  }
}

// --- Lightning -------------------------------------------------------------

const flashes = new LightningQueue();
const bolt = new Path2D('M2 -11 -6 2h5l-3 9 8-13h-5z');
let lightning = null; // {stream, bounds}
let lightningState = 'connecting';
let drawing = false;

const viewBounds = () => {
  const bounds = map.getBounds();
  return { west: bounds.getWest(), south: bounds.getSouth(), east: bounds.getEast(), north: bounds.getNorth() };
};

function syncLightning() {
  const wanted = prefs.lightning && !document.hidden;
  const view = viewBounds();
  if (wanted && lightning) {
    const best = lightningBounds(view);
    if (boundsContain(lightning.bounds, view) || boundsQuery(best) === boundsQuery(lightning.bounds)) return;
  }
  lightning?.stream.close();
  lightning = null;
  if (!prefs.lightning) flashes.clear();
  if (wanted) {
    const bounds = lightningBounds(view);
    const stream = new EventSource(`/api/v1/lightning/updates?bbox=${boundsQuery(bounds)}`);
    lightning = { stream, bounds };
    setLightningState('connecting');
    const receive = (event) => {
      const snapshot = JSON.parse(event.data);
      const batch = parseFlashes(snapshot);
      if (event.type === 'snapshot') flashes.baseline(batch);
      else flashes.add(batch, performance.now());
      setLightningState(!snapshot.available ? 'unavailable' : snapshot.stale ? 'stale' : 'live');
      drawLightning();
    };
    stream.addEventListener('snapshot', receive);
    stream.addEventListener('lightning', receive);
    stream.addEventListener('error', () => {
      setLightningState('connecting');
      if (stream.readyState !== EventSource.CLOSED) return;
      setTimeout(() => {
        if (lightning?.stream !== stream) return;
        lightning = null;
        syncLightning();
      }, 5000);
    });
  }
  renderLightningStatus();
}

function setLightningState(next) {
  lightningState = next;
  renderLightningStatus();
}

function renderLightningStatus() {
  const label = $('lightning-status');
  if (!label) return;
  label.textContent = !prefs.lightning ? 'Flashes seen by NOAA satellites' : {
    connecting: 'Connecting…',
    live: 'Live. New flashes appear as they are reported',
    stale: 'Satellite data is delayed',
    unavailable: 'Satellite data is unavailable right now',
  }[lightningState];
}

/** Draws on its own canvas, so flashes never disturb the radar layers. */
function drawLightning() {
  if (drawing) return;
  drawing = true;
  const canvas = $('bolts');
  const context = canvas.getContext('2d');
  const frame = () => {
    const ratio = devicePixelRatio;
    const { clientWidth: width, clientHeight: height } = canvas;
    if (canvas.width !== Math.round(width * ratio)) canvas.width = Math.round(width * ratio);
    if (canvas.height !== Math.round(height * ratio)) canvas.height = Math.round(height * ratio);
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, canvas.width, canvas.height);
    const centerLon = map.getCenter().lng;
    const scale = Math.min(1.5, Math.max(0.75, map.getZoom() / 8));
    const visible = flashes.visible(performance.now());
    for (const { lat, lon, opacity } of visible) {
      const { x, y } = map.project([lon + 360 * Math.round((centerLon - lon) / 360), lat]);
      if (x < -20 || y < -20 || x > width + 20 || y > height + 20) continue;
      context.setTransform(ratio * scale, 0, 0, ratio * scale, x * ratio, y * ratio);
      context.globalAlpha = opacity * 0.3;
      context.fillStyle = '#fffcf0';
      context.beginPath();
      context.arc(0, 0, 13, 0, Math.PI * 2);
      context.fill();
      context.globalAlpha = opacity;
      context.lineWidth = 1.5;
      context.strokeStyle = '#100f0f';
      context.stroke(bolt);
      context.fill(bolt);
    }
    drawing = flashes.active.length > 0 && !document.hidden;
    if (visible.length && drawing) requestAnimationFrame(frame);
    else if (drawing) {
      // Nothing to fade right now: sleep until the next queued flash is due.
      const next = Math.min(...flashes.active.map(({ appearsAt }) => appearsAt));
      setTimeout(requestAnimationFrame, Math.max(0, next - performance.now()), frame);
    }
  };
  requestAnimationFrame(frame);
}

// --- Rendering -------------------------------------------------------------

const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const notices = new Map();

function notify(key, message, forMs) {
  if (notices.get(key)?.textContent === message) return;
  notices.get(key)?.remove();
  notices.delete(key);
  if (!message) return;
  const node = el('p', { textContent: message });
  notices.set(key, node);
  $('notices').append(node);
  if (forMs) setTimeout(() => { if (notices.get(key) === node) notify(key, null); }, forMs);
}

function renderStatus() {
  const { shown } = state;
  const offline = !navigator.onLine;
  // Trust the clock over the last report: a tab that lost its feed goes stale too.
  const age = shown ? Date.now() - Date.parse(shown.observedAt) : 0;
  const stale = shown?.stale || age > 15 * 60000;
  const status = offline || state.radarFailed ? 'offline' : !shown ? 'connecting' : stale ? 'stale' : 'live';
  $('badge').dataset.state = status;
  $('badge').textContent = status;

  // Sharpening the combined view with a nearby radar is not a new view.
  const viewOf = (scan) => scan && (scan.product === 'aggregate' ? 'aggregate' : `${scan.product} ${scan.station}`);
  const loading = pending && viewOf(pending.scan) !== viewOf(shown);
  const source = shown?.product === 'aggregate' ? '' : ` from ${shown?.station}`;
  $('scan').textContent = loading ? 'Loading new view…'
    : shown ? `Scan${source} at ${clock.format(Date.parse(shown.observedAt))}, ${formatAge(age)}`
      : 'Connecting to live radar…';

  const product = shown?.product ?? 'aggregate';
  if ($('legend').dataset.product !== product || !$('legend-ticks').childElementCount) {
    const velocity = product === 'velocity';
    $('legend').dataset.product = product;
    $('legend-name').textContent = velocity ? 'Radial velocity' : 'Reflectivity';
    $('legend-unit').textContent = velocity ? 'knots, RF = unresolved' : 'dBZ';
    $('legend-ticks').replaceChildren(...(velocity
      ? ['RF', '−100 toward', '0', 'away +100'] : ['15 light', '40', '70 intense'])
      .map((text) => el('span', { textContent: text })));
  }

  notify('radar', offline ? 'You are offline. The map shows the last scan received.'
    : state.radarFailed ? 'Live radar is not responding. Trying again…' : null);
  const alertsLate = state.alertsFailed || (state.alertsAt && Date.now() - state.alertsAt > 5 * 60000);
  notify('alerts', prefs.alerts && alertsLate && !offline
    ? state.alertsAt ? `Weather alerts may be out of date. Last checked ${formatAge(Date.now() - state.alertsAt)}.`
      : 'Weather alerts are not loading. Trying again…' : null);
}

function renderControls() {
  document.querySelector(`input[name="mode"][value="${state.mode}"]`).checked = true;
  const single = state.mode !== 'aggregate';
  $('station-field').hidden = !single;
  if (single) $('station').value = state.station.id;
  const visibility = prefs.stations || single ? 'visible' : 'none';
  for (const id of ['stations', 'station-names']) {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visibility);
  }
  map.removeFeatureState({ source: 'stations' });
  if (single) map.setFeatureState({ source: 'stations', id: state.station.id }, { selected: true });
}

// --- Start -----------------------------------------------------------------

function bindMap() {
  map.on('sourcedata', ({ sourceId }) => { if (sourceId === pending?.id) promoteWhenLoaded(); });
  map.on('idle', promoteWhenLoaded);
  // Phones have no room for the full credit line, so fold it into its button
  // once the map has settled. It stays one tap away.
  if (innerWidth <= 720) {
    map.once('idle', () => document.querySelector('.maplibregl-compact-show')?.classList.remove('maplibregl-compact-show'));
  }
  map.on('error', ({ error }) => console.debug('map:', error?.message));
  map.on('movestart', ({ originalEvent }) => { if (originalEvent) interacted = true; });
  map.on('dragstart', () => setFollowing(false));
  map.on('moveend', () => {
    updateDetail();
    syncLightning();
    if (panel.view === 'alerts' && panel.scope === 'view') renderAlertList();
  });

  const near = ({ x, y }, reach) => {
    if (map.getLayoutProperty('stations', 'visibility') === 'none') return null;
    const hits = map.queryRenderedFeatures([[x - reach, y - reach], [x + reach, y + reach]], { layers: ['stations'] });
    const distance = ({ geometry }) => {
      const point = map.project(geometry.coordinates);
      return Math.hypot(point.x - x, point.y - y);
    };
    return hits.sort((a, b) => distance(a) - distance(b))[0];
  };
  map.on('click', ({ point, originalEvent }) => {
    const station = near(point, originalEvent.pointerType === 'mouse' ? 4 : 12);
    if (station) return selectStation(station.properties.id);
    const ids = new Set(map.queryRenderedFeatures(point, { layers: ['alerts-fill'] }).map((f) => f.properties.id));
    const alerts = state.alerts.filter((a) => ids.has(a.id));
    if (alerts.length === 1) {
      Object.assign(panel, { view: null });
      openAlert(alerts[0]);
    } else if (alerts.length) openAlertsAt(alerts, 'Alerts at this spot');
  });

  if (matchMedia('(hover: hover)').matches) {
    const tip = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 12 });
    map.on('mousemove', ({ point }) => {
      const station = near(point, 4);
      const alert = station ? null : map.queryRenderedFeatures(point, { layers: ['alerts-fill'] })[0];
      map.getCanvas().style.cursor = station || alert ? 'pointer' : '';
      if (station) tip.setLngLat(station.geometry.coordinates).setText(`${station.properties.name} (${station.properties.id})`).addTo(map);
      else tip.remove();
    });
    map.on('mouseout', () => tip.remove());
  }
}

function bindPage() {
  for (const input of document.querySelectorAll('input[name="mode"]')) {
    input.addEventListener('change', () => selectMode(input.value));
  }
  $('station').addEventListener('change', ({ target }) => selectStation(target.value));
  $('zoom-in').addEventListener('click', () => map.zoomIn());
  $('zoom-out').addEventListener('click', () => map.zoomOut());
  $('locate').addEventListener('click', toggleFollowing);
  $('alerts-button').addEventListener('click', () =>
    ($('alerts-button').getAttribute('aria-expanded') === 'true' ? closePanel() : openAlertList()));
  $('settings-button').addEventListener('click', () => (panel.view === 'settings' ? closePanel() : openSettings()));
  $('panel-close').addEventListener('click', closePanel);
  $('panel-back').addEventListener('click', () => panel.back?.());
  addEventListener('keydown', ({ key }) => { if (key === 'Escape') closePanel(); });
  for (const event of ['online', 'offline']) addEventListener(event, () => { openFeed({ force: true }); renderStatus(); });
  document.addEventListener('visibilitychange', () => {
    openFeed(); // closes the stream when hidden, reopens it when visible
    syncLightning();
    syncWakeLock();
    if (!document.hidden) {
      refreshAlerts();
      renderStatus();
      drawLightning();
    }
  });
  setInterval(watchFeed, 5000);
  setInterval(renderStatus, 10000);
}

async function start() {
  const [style, permission] = await Promise.all([buildStyle(), permissionState()]);
  if (permission === 'denied') storage.set(LOCATION_KEY, null);
  const saved = decodeSavedLocation(storage.get(LOCATION_KEY), Date.now());
  map = new maplibregl.Map({
    container: 'map',
    style,
    center: saved ? [saved.lon, saved.lat] : USA_CENTER,
    zoom: saved ? LOCAL_ZOOM : usaZoom(innerWidth, innerHeight),
    minZoom: 2.5,
    maxZoom: 15,
    dragRotate: false,
    pitchWithRotate: false,
    maxPitch: 0,
    attributionControl: { compact: true },
  });
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  locateOnLoad(saved, permission);
  await map.once('style.load');
  bindPage();
  bindMap();
  refreshAlerts();
  const stations = loadStations();
  if (saved) await Promise.race([stations, new Promise((done) => setTimeout(done, 1500))]); // open on the sharper scan
  openFeed();
  syncLightning();
  renderStatus();
}

start().catch((error) => {
  console.error(error);
  document.body.append(el('p', {
    className: 'fatal',
    textContent: 'The map could not start. Live radar needs a browser with WebGL turned on.',
  }));
});
