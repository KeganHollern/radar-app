# HyprRadar

HyprRadar is a live-only U.S. weather radar app designed for a glanceable
driving view. The Flutter client renders a dark MapLibre map, the device
location, active weather alerts, and either a multi-radar mosaic or a selected
WSR-88D station. The Go API owns NOAA/NWS access, validation, normalization, and
caching.

There are deliberately no forecasts, animation loops, or historical timeline.

## Download for Android

Each published [GitHub Release](https://github.com/KeganHollern/radar-app/releases)
includes a signed universal HyprRadar APK and its SHA-256 checksum. Download the
APK on an Android device and allow installation from that source when prompted.

## Repository layout

- `mobile/` — Flutter app for iOS and Android
- `backend/` — Go API and upstream adapters
- `docs/architecture.md` — data-source decisions, freshness model, safety notes,
  and the Level-II elevation roadmap
- `docs/google-play-release.md` — the audited Google Play publishing checklist
- `.github/workflows/api-image.yml` — Go tests and GHCR image publishing
- `.github/workflows/mobile.yml` — Flutter analysis and tests
- `.github/workflows/android-release.yml` — signed APK and Play App Bundle publishing

## What works

- dark, pannable/zoomable MapLibre map with roads and place labels
- device location dot, immediate regional startup at the last recent app or
  operating-system fix, one-time live-location correction, and opt-in follow
  mode that keeps the current zoom
- current MRMS/RIDGE aggregate reflectivity, enriched when zoomed in with one
  exact super-resolution station scan pinned to the viewport, with one shared
  weak-signal presentation floor across aggregate and station reflectivity
- tap-to-select WSR-88D stations with current reflectivity and radial velocity
- active NWS alert polygons, persisted per-type visibility settings, overlap
  selection, event colors, and tap-through alert details
- optional GOES lightning flashes, paced across each roughly 20-second source
  batch and briefly pulsed at their approximate satellite-detected locations
- foreground radar and alert refresh, plus coalesced manual retry with visible
  progress and last-check freshness feedback
- Android background notifications with independent per-type selection,
  Near-me or Nationwide scope, first-run permission guidance, persistent alert
  deduplication, and automatic cancellation when all notification types are off
- foreground wake lock so the screen remains on while HyprRadar is open
- bounded/coalesced upstream caching, stale-on-error behavior, and SSE refresh
- non-root container, health probes, and GHCR publishing
- responsive Flexoki landing page at `radar.lystic.dev` with no external asset
  dependencies
- the same live radar in a browser at `radar.lystic.dev/live`, with nothing to
  install

The current official RIDGE station service exposes only the `0.5°` scan. The UI
and API model support per-product elevation lists, but real higher tilts require
the Level-II ingest/decoder/tile pipeline described in
[`docs/architecture.md`](docs/architecture.md). The app never presents one image
under several fake elevation labels.

## Run the API

Go 1.25 or newer is required.

```bash
cd backend
go test ./...
export RADAR_AGGREGATE_TOKEN_KEY="local-development-key-change-me-32chars"
go run ./cmd/radar-api
```

The API listens on `:8080` by default. For local mobile development, use a
reachable host name or emulator loopback and set `RADAR_PUBLIC_BASE_URL` to the
same origin so generated tile templates remain reachable.

Useful endpoints:

- `GET /` — HyprRadar landing page
- `GET /live` — live radar in the browser
- `GET /healthz` and `GET /readyz`
- `GET /api/v1/config`
- `GET /api/v1/stations`
- `GET /api/v1/alerts`
- `POST /api/v1/alerts/nearby` with a rounded JSON `latitude`/`longitude` body
- `GET /api/v1/radar/latest?product=aggregate`
- `GET /api/v1/radar/latest?product=aggregate&station=KEWX`
- `GET /api/v1/radar/latest?product=velocity&station=KDMX&elevation=0.5`
- `GET /api/v1/updates` (server-sent events)
- `GET /api/v1/lightning/latest`
- `GET /api/v1/lightning/updates` (server-sent events)

All server configuration uses the `RADAR_` environment variables documented in
`backend/internal/config/config.go`. `RADAR_AGGREGATE_TOKEN_KEY` is a secret: keep
it out of source control and share the same value across every replica.

## Web radar

The API binary serves the browser radar at `/live`. Its source is in
`backend/internal/api/web`: plain HTML, CSS, and JavaScript modules with no build
step. To work on it, run the API with a matching origin and restart it after each
edit, because the files are embedded in the binary:

```bash
cd backend
RADAR_PUBLIC_BASE_URL=http://localhost:8080 \
RADAR_AGGREGATE_TOKEN_KEY="local-development-key-change-me-32chars" \
  go run ./cmd/radar-api
# open http://localhost:8080/live
(cd internal/api/web && node --test tests/*.test.js)
```

`assets/core.js` holds the logic that has tests; `assets/app.js` holds the map and
page. MapLibre GL JS 6.23.1 is vendored in `assets/`. To update it, copy
`maplibre-gl.mjs`, `maplibre-gl-worker.mjs`, and `maplibre-gl.css` from the npm
package's `dist` folder, rename the `.mjs` files to `.js`, and delete their
`sourceMappingURL` comments.

## Run the mobile app

```bash
cd mobile
flutter pub get
flutter run \
  --dart-define=API_BASE_URL=http://10.0.2.2:8080 \
  --dart-define=MAP_STYLE_URL=https://tiles.openfreemap.org/styles/dark
```

`10.0.2.2` is the Android emulator's host loopback. Use your Mac's LAN address
for a physical device, or omit `API_BASE_URL` to use
`https://radar.lystic.dev`. Location behavior and the native MapLibre renderer
should be validated on physical iOS and Android devices before release.

The default OpenFreeMap style is convenient for development. Choose a production
basemap provider or self-hosted style whose mobile and traffic terms fit the
release before distributing the app.

## Build and deployment

```bash
docker build -t radar-api .
docker run --rm -p 8080:8080 \
  -e RADAR_AGGREGATE_TOKEN_KEY=local-development-key-change-me-32chars \
  radar-api
```

Pushes to `main` publish `ghcr.io/<owner>/<repository>:latest` and a commit tag.
Version tags also publish semantic-version tags. CI never deploys to Kubernetes.
The configuration for `radar.lystic.dev` is kept outside this repository.

Do not treat this display as a replacement for Wireless Emergency Alerts, NOAA
Weather Radio, local authorities, or safe driving judgment. Radar reflectivity
is not an exact measurement of rain at road level, and radial velocity is motion
toward or away from a radar rather than absolute surface wind. GOES lightning
locations are delayed, approximate total-lightning flash centroids—not exact
cloud-to-ground strike locations or a proximity alarm.
