import assert from 'node:assert/strict';
import test from 'node:test';

import {
  LightningQueue,
  alertCategory,
  alertRank,
  boundsContain,
  boundsIntersect,
  boundsQuery,
  decodeSavedLocation,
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
} from '../assets/core.js';

const station = (id, lat, lon) => ({ id, lat, lon });

test('the national view fits phones and large monitors', () => {
  assert.equal(usaZoom(390, 844), 3);
  assert.ok(usaZoom(1440, 900) > 3.9 && usaZoom(1440, 900) < 4.2);
  assert.equal(usaZoom(7680, 4320), 5);
});

test('nearest station wins, with a margin before leaving the current one', () => {
  const austin = station('KEWX', 29.7, -98.0);
  const dallas = station('KFWS', 32.6, -97.3);
  const all = [austin, dallas];
  assert.equal(nearestStation(all, 30.0, -97.9).id, 'KEWX');
  assert.equal(nearestStation(all, 31.17, -97.65).id, 'KFWS');
  assert.equal(nearestStation(all, 31.17, -97.65, austin).id, 'KEWX');
  assert.equal(nearestStation(all, 32.5, -97.3, austin).id, 'KFWS');
  assert.equal(nearestStation([], 30, -98), null);
  assert.equal(nearestStation(all, 30.0, -97.9, station('GONE', 0, 0)).id, 'KEWX');
});

test('nearest station measures across the antimeridian', () => {
  const guam = station('PGUA', 13.45, 144.8);
  const west = station('PAEC', 64.5, -165.3);
  assert.equal(nearestStation([guam, west], 64.5, 179.5).id, 'PAEC');
});

test('stations without usable coordinates are dropped', () => {
  const parsed = parseStations({
    features: [
      { id: 'KEWX', geometry: { coordinates: [-98, 29.7] }, properties: { id: 'KEWX', name: 'Austin' } },
      { id: 'KBAD', geometry: null, properties: { id: 'KBAD' } },
    ],
  });
  assert.deepEqual(parsed.map((s) => s.id), ['KEWX']);
});

test('tile templates stay on the page origin with placeholders intact', () => {
  assert.equal(
    sameOriginPath('https://radar.example/api/v1/radar/tiles/a/b/0.5/{z}/{x}/{y}.png?timestamp=1'),
    '/api/v1/radar/tiles/a/b/0.5/{z}/{x}/{y}.png?timestamp=1',
  );
});

test('saved location is coarse, expires, and rejects bad records', () => {
  const now = 1_800_000_000_000;
  const text = encodeSavedLocation(30.267153, -97.743061, now);
  assert.deepEqual(decodeSavedLocation(text, now), { lat: 30.267, lon: -97.743 });
  assert.equal(decodeSavedLocation(text, now + 31 * 86400000), null);
  assert.equal(decodeSavedLocation(text, now - 3600000), null);
  for (const bad of [null, '', '{}', 'nope', '{"lat":99,"lon":0,"at":1}']) {
    assert.equal(decodeSavedLocation(bad, now), null);
  }
});

test('lightning bounds cover the view and respect API limits', () => {
  const view = { west: -100.3, south: 28.1, east: -95.2, north: 32.6 };
  const bounds = lightningBounds(view);
  assert.ok(boundsContain(bounds, view));
  assert.ok(!boundsContain(null, view));
  assert.match(boundsQuery(bounds), /^-?\d+,-?\d+,-?\d+,-?\d+$/);

  const world = lightningBounds({ west: -260, south: -80, east: 60, north: 84 });
  assert.ok(world.east - world.west <= 160 && world.north - world.south <= 80);
  assert.ok(world.south >= -90 && world.north <= 90);

  const dateline = lightningBounds({ west: 170, south: 50, east: 190, north: 60 });
  const [west, , east] = boundsQuery(dateline).split(',').map(Number);
  assert.ok(west > 0 && east < 0);
});

test('lightning replays only new flashes, in order, over the playback window', () => {
  const queue = new LightningQueue();
  queue.baseline([{ id: 'old', at: 0 }]);
  queue.add([{ id: 'c', at: 10000 }, { id: 'old', at: 0 }, { id: 'b', at: 0 }], 1000);
  assert.deepEqual(queue.visible(1000).map((f) => [f.id, f.opacity]), [['b', 1]]);
  assert.equal(queue.visible(1500)[0].opacity, 0.5);
  assert.equal(queue.visible(2000).length, 0);
  assert.deepEqual(queue.visible(21000).map((f) => f.id), ['c']);
  queue.add([{ id: 'c', at: 10000 }], 22000);
  assert.equal(queue.visible(22000).length, 0);
});

test('an overlapping lightning batch cannot grow the backlog', () => {
  const queue = new LightningQueue({ maxActive: 3 });
  queue.add([{ id: '1', at: 0 }, { id: '2', at: 20000 }], 0);
  queue.add([{ id: '3', at: 40000 }, { id: '4', at: 30000 }], 5000);
  assert.deepEqual(queue.active.map((f) => f.id), ['2', '4', '3']);
  assert.equal(queue.active.at(-1).appearsAt, 25000);
});

test('flashes without coordinates or time are ignored', () => {
  const feature = (id, coordinates, observedAt) => ({ id, geometry: { coordinates }, properties: { observedAt } });
  const flashes = parseFlashes({
    data: { features: [feature('a', [-98, 30], '2026-12-26T03:37:05Z'), feature('b', [null, 30], 'x')] },
  });
  assert.deepEqual(flashes.map((f) => f.id), ['a']);
});

test('alerts sort by urgency of type, then severity', () => {
  assert.ok(alertRank('Tornado Warning', 'Extreme') > alertRank('Blizzard Warning', 'Extreme'));
  assert.ok(alertRank('Flood Warning', 'Minor') > alertRank('Tornado Watch', 'Extreme'));
  const parsed = parseAlerts({
    features: [
      { id: '1', geometry: null, properties: { event: 'Dense Fog Advisory', severity: 'Minor' } },
      { id: '2', geometry: null, properties: { event: 'Tornado Warning', severity: 'Extreme', radarColor: 'red;' } },
    ],
  });
  assert.deepEqual(parsed.map((a) => a.id), ['2', '1']);
  assert.equal(parsed[0].color, '#D0A215');
  assert.equal(parsed[0].geometry, null);
});

test('alert areas answer point and viewport queries, including holes', () => {
  const square = (min, max) => [[min, min], [max, min], [max, max], [min, max], [min, min]];
  const geometry = { type: 'MultiPolygon', coordinates: [[square(0, 10), square(4, 6)], [square(20, 21)]] };
  assert.ok(geometryContains(geometry, 1, 1));
  assert.ok(!geometryContains(geometry, 5, 5));
  assert.ok(geometryContains(geometry, 20.5, 20.5));
  assert.ok(!geometryContains(null, 1, 1));
  const [alert] = parseAlerts({ features: [{ id: 'x', geometry, properties: {} }] });
  assert.ok(boundsIntersect(alert.bounds, { west: 9, south: 9, east: 12, north: 12 }));
  assert.ok(!boundsIntersect(alert.bounds, { west: 22, south: 22, east: 23, north: 23 }));
  assert.ok(!boundsIntersect(null, alert.bounds));
});

test('alert types are grouped like the mobile app', () => {
  assert.equal(alertCategory('Winter Storm Warning'), 'Winter weather');
  assert.equal(alertCategory('Coastal Flood Advisory'), 'Flooding & tropical');
  assert.equal(alertCategory('Red Flag Warning'), 'Heat, fire & air');
  assert.equal(alertCategory('High Wind Watch'), 'Storms & wind');
  assert.equal(alertCategory('Special Weather Statement'), 'Other alerts');
});

test('bulletins reflow without losing structure', () => {
  assert.equal(
    reflow('* WHAT...Heavy snow\nexpected.\n\n* WHERE...Lubbock.\n.TONIGHT...Snow\nand wind.'),
    '* WHAT...Heavy snow expected.\n\n* WHERE...Lubbock.\n.TONIGHT...Snow and wind.',
  );
});

test('ages read naturally', () => {
  assert.deepEqual([-5000, 9000, 42000, 150000, 7300000].map(formatAge), [
    'just now', 'just now', '42s ago', '2m ago', '2h ago',
  ]);
});
