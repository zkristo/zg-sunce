import * as THREE from 'three';
import SunCalc from 'suncalc';

// The 3D map itself (ground, buildings, trees, light, shadows, camera) comes from zagreb-dedede; this app adds the
// cafés, their sun and shade, the time bar and the panels. ?map=… loads the map module from elsewhere (testing).
const params = new URLSearchParams(location.search);
// The dev site (zg-sunce-dev) uses the map's dev-branch preview and keeps a speed log: a "Log" button downloads it. The
// live site has neither.
const DEV = location.pathname.startsWith('/zg-sunce-dev/');
const MAP_HOST = DEV
  ? 'https://dev-zagreb-dedede.zvonimir-kristo.workers.dev' : 'https://zagreb-dedede.zvonimir-kristo.workers.dev';
const MAP_URL = params.get('map') || MAP_HOST + '/map/zagreb3d.js';
const early = []; // log lines [time, text] from before the map (and its log) exist

// Scene coordinates: X = east, Y = up (metres above data z0), Z = south. Data files use x = east, y = north.

const DEG = Math.PI / 180;
const STEP = 5 * 60 * 1000; // schedule resolution, and the slider's unit
const EYE = 1.2; // m above ground where a terrace is tested for sun
const SHADE = 0, TREE = 1, SUN = 2; // state of a terrace
const STATE_NAME = ['shade', 'tree', 'sun'];
const TREE_REACH = 250; // m, how far towards the sun a tree can still shade a terrace

const $ = (id) => document.getElementById(id);
const fmtTime = new Intl.DateTimeFormat('hr-HR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Zagreb' });
const fmtDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zagreb' });
const hhmm = (t) => fmtTime.format(t);

// ?now=2026-06-21T10:00 shifts the clock (handy for testing and for sharing a moment).
const nowParam = params.get('now');
const clockOffset = nowParam && !isNaN(Date.parse(nowParam)) ? Date.parse(nowParam) - Date.now() : 0;
const now = () => new Date(Date.now() + clockOffset);

const state = {
  live: true,
  time: now(),
  day: null, // { start, n, sunrise, sunset, tomorrow, key }
  alt: 0,
  cloud: null,
  selected: null,
  user: null, // { x, y } in data coordinates
  panel: null, // 'cafe' | 'search' | 'info'
  query: '', // text in the search field
  ready: false, // map loaded, sun tests possible
  toastUntil: 0,
};

let map, cafes;
const schedules = new Map();
const canvas = $('scene');
const coarse = matchMedia('(pointer: coarse)').matches;

// ---------- markers ----------

function dotTexture(fill, ring) {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  g.beginPath();
  g.arc(32, 32, ring ? 26 : 24, 0, 2 * Math.PI);
  if (ring) {
    g.lineWidth = 6;
    g.strokeStyle = fill;
    g.stroke();
  } else {
    g.fillStyle = fill;
    g.fill();
    g.lineWidth = 7;
    g.strokeStyle = '#fff';
    g.stroke();
    g.beginPath();
    g.arc(32, 32, 28.5, 0, 2 * Math.PI);
    g.lineWidth = 2;
    g.strokeStyle = 'rgba(0,0,0,.45)';
    g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
const spriteMat = (fill, ring) => new THREE.SpriteMaterial({ map: dotTexture(fill, ring), sizeAttenuation: false, depthTest: false, transparent: true });
const mats = { ring: spriteMat('#1f2933', true), user: spriteMat('#2f7cf6') };
// Café dots: one point cloud per state (shade, tree, sun), so all dots of a colour are a single draw call.
const DOT_COLORS = ['#55606e', '#7fa076', '#ffb800'];
const markers = new THREE.Group();
markers.visible = false;
const dots = DOT_COLORS.map((fill, st) => {
  const material = new THREE.PointsMaterial({ map: dotTexture(fill), size: 1, sizeAttenuation: false, depthTest: false, transparent: true });
  const points = new THREE.Points(new THREE.BufferGeometry(), material);
  points.frustumCulled = false;
  points.renderOrder = 1 + st; // sunny dots on top
  markers.add(points);
  return points;
});
const ringSprite = new THREE.Sprite(mats.ring);
const userSprite = new THREE.Sprite(mats.user);
ringSprite.visible = userSprite.visible = false;
ringSprite.renderOrder = 4;
userSprite.renderOrder = 5;

// Dot sizes in CSS pixels, the same for every café in a state, and growing as the camera comes closer.
const pxScale = (px) => (px / innerHeight) * 2 * Math.tan((map.camera.fov * DEG) / 2);
const DOT_PX = [11, 12, 15]; // shade, tree, sun at the reference zoom
const DOT_ZOOM_REF = 700; // m from camera to pivot where dots have DOT_PX
const DOT_ZOOM_RANGE = [0.3, 1.8]; // smallest and largest factor on DOT_PX
const stateCounts = [0, 0, 0];
let dotZoom = 0;
const zoomFactor = () => Math.min(DOT_ZOOM_RANGE[1], Math.max(DOT_ZOOM_RANGE[0], Math.sqrt(DOT_ZOOM_REF / map.camera.position.distanceTo(map.controls.target))));

function updateMarkerStates() {
  stateCounts[0] = stateCounts[1] = stateCounts[2] = 0;
  for (const d of dots) {
    if (!d.geometry.attributes.position) d.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(cafes.length * 3), 3));
  }
  for (const c of cafes) {
    const attr = dots[c.state].geometry.attributes.position;
    attr.setXYZ(stateCounts[c.state]++, c.pos.x, c.pos.y, c.pos.z);
  }
  dots.forEach((d, st) => {
    d.geometry.attributes.position.needsUpdate = true;
    d.geometry.setDrawRange(0, stateCounts[st]);
  });
}

function updateMarkerSizes() {
  dotZoom = zoomFactor();
  dots.forEach((d, st) => { d.material.size = DOT_PX[st] * dotZoom; }); // CSS pixels
  ringSprite.scale.setScalar(pxScale(Math.max(2 * DOT_PX[SUN] * dotZoom + 4, 16)));
  userSprite.scale.setScalar(pxScale(16));
}

// ---------- sun ----------

// Buildings and terrain: each café carries its skyline (tools/skyline.py), the highest angle above the
// horizon that roofs or the ground reach in every degree of compass direction, in half degrees.
function sunlit(cafe, s) {
  if (s.alt <= 0) return false;
  const azimuth = (Math.atan2(s.dir.x, -s.dir.z) / DEG + 360) % 360;
  return s.alt / DEG > cafe.sky[Math.floor(azimuth) % 360] / 2;
}

// Does a tree crown (the map's trees) stand between the terrace and the sun?
const treeCells = new Set();
const TREE_PAD = 9; // m (> max crown radius 8.5 m)
const TREE_STEP = 12; // m along the ground track of the ray
let evergreenGrid = null;
function getEvergreenGrid(t) {
  if (!evergreenGrid) {
    evergreenGrid = new Map();
    for (const [key, list] of t.grid) {
      const ev = list.filter((k) => t.evergreen[k]);
      if (ev.length) evergreenGrid.set(key, ev);
    }
  }
  return evergreenGrid;
}

function treeShaded(cafe, s) {
  const t = map.trees;
  if (!t) return false;
  const grid = s.leaf ? t.grid : getEvergreenGrid(t);
  const ox = cafe.x, oy = cafe.y, oz = cafe.z + EYE, cell = t.cell;
  const dx = s.dir.x, dy = -s.dir.z, dz = s.dir.y, flat = Math.hypot(dx, dy) || 1e-9;
  const ux = dx / flat, uy = dy / flat;
  // Cells within crown radius along the ground track of the ray, until it has climbed above the tallest tree.
  const reach = Math.min(TREE_REACH, (30 * flat) / Math.max(dz, 1e-3)) + TREE_PAD;
  treeCells.clear();
  const addRow = (d) => {
    const px = ox + ux * d, py = oy + uy * d;
    treeCells.add(t.key(Math.floor(px / cell), Math.floor(py / cell)));
    treeCells.add(t.key(Math.floor((px - uy * TREE_PAD) / cell), Math.floor((py + ux * TREE_PAD) / cell)));
    treeCells.add(t.key(Math.floor((px + uy * TREE_PAD) / cell), Math.floor((py - ux * TREE_PAD) / cell)));
  };
  for (let d = -TREE_PAD; d < reach; d += TREE_STEP) addRow(d);
  addRow(reach);
  for (const key of treeCells) {
    const list = grid.get(key);
    if (!list) continue;
    for (let idx = 0; idx < list.length; idx++) {
      const k = list[idx];
      if (t.conifer?.[k]) {
        if (coneHit(t, k, ox, oy, oz, dx, dy, dz)) return true;
        continue;
      }
      // Ray against the crown ellipsoid, in the space where the crown is a unit sphere.
      const rh = t.rh[k], rv = t.rv[k];
      const px = (ox - t.x[k]) / rh, py = (oy - t.y[k]) / rh, pz = (oz - t.z[k]) / rv;
      const c = px * px + py * py + pz * pz - 1;
      if (c <= 0) return true;
      const rdx = dx / rh, rdy = dy / rh, rdz = dz / rv;
      const b = px * rdx + py * rdy + pz * rdz;
      if (b < 0 && b * b - (rdx * rdx + rdy * rdy + rdz * rdz) * c >= 0) return true;
    }
  }
  return false;
}

// Ray against a conifer's cone (radius rh at the crown's bottom z - rv, a point at its top z + rv). Along the ray, its
// distance from the tree's axis minus the cone's radius there is convex (a distance to a point minus a straight line),
// so a few steps of ternary search find its lowest value: the ray hits the crown if that is not above zero.
function coneHit(t, k, ox, oy, oz, dx, dy, dz) {
  const bottom = t.z[k] - t.rv[k], top = t.z[k] + t.rv[k];
  if (dz <= 0 || oz >= top) return false;
  const gap = (d) => {
    const z = oz + dz * d;
    return Math.hypot(ox + dx * d - t.x[k], oy + dy * d - t.y[k]) - (t.rh[k] * (top - z)) / (top - bottom);
  };
  let lo = Math.max(0, (bottom - oz) / dz), hi = (top - oz) / dz;
  for (let i = 0; i < 24; i++) {
    const a = lo + (hi - lo) / 3, b = hi - (hi - lo) / 3;
    if (gap(a) < gap(b)) hi = b;
    else lo = a;
  }
  return gap((lo + hi) / 2) <= 0;
}

const stateAt = (cafe, s) => (!sunlit(cafe, s) ? SHADE : treeShaded(cafe, s) ? TREE : SUN);

// The day shown on the slider: today, or tomorrow once the sun has set.
function computeDay(t) {
  let times = SunCalc.getTimes(t, map.geo.lat0, map.geo.lon0);
  if (t > times.sunset) times = SunCalc.getTimes(new Date(+t + 12 * 3600e3), map.geo.lat0, map.geo.lon0);
  const start = Math.ceil(times.sunrise / STEP) * STEP;
  return {
    start,
    n: Math.floor((times.sunset - start) / STEP) + 1,
    sunrise: times.sunrise,
    sunset: times.sunset,
    tomorrow: fmtDay.format(times.sunrise) !== fmtDay.format(t),
    key: fmtDay.format(times.sunrise),
  };
}

// The sun at every step of the day (cached).
function getDaySun(d) {
  if (!d.sun) {
    d.sun = new Array(d.n);
    for (let i = 0; i < d.n; i++) d.sun[i] = map.sunAt(new Date(d.start + i * STEP));
  }
  return d.sun;
}

// The states of all cafés at one step of the day (cached: they take a phone 4 ms, half a frame).
function statesAt(d, i) {
  d.states ??= [];
  if (!d.states[i]) {
    const s = getDaySun(d)[i];
    d.states[i] = Uint8Array.from(cafes, (c) => stateAt(c, s));
  }
  return d.states[i];
}

// ... and all steps ahead of time while the phone has nothing else to do, those around the shown time first, so that the
// slider does not wait for them.
const whenIdle = window.requestIdleCallback ?? ((f) => setTimeout(f, 60));
function prepareStates(d) {
  if (d !== state.day) return;
  const here = Math.min(d.n - 1, Math.max(0, Math.floor((state.time - d.start) / STEP)));
  for (let k = 0; k < d.n; k++) {
    for (const i of [here + k, here - k]) {
      if (i < 0 || i >= d.n || d.states?.[i]) continue;
      statesAt(d, i);
      whenIdle(() => prepareStates(d));
      return;
    }
  }
}

// State of one café at every step of the day (cached).
function schedule(cafe) {
  const d = state.day, key = cafe.id + d.key;
  if (!schedules.has(key)) {
    const sun = getDaySun(d), s = new Array(d.n);
    for (let i = 0; i < s.length; i++) s[i] = stateAt(cafe, sun[i]);
    schedules.set(key, s);
  }
  return schedules.get(key);
}

function forecast(cafe) {
  const s = schedule(cafe), d = state.day;
  const idx = Math.min(d.n - 1, Math.floor((state.time - d.start) / STEP));
  const at = (i) => (d.tomorrow && state.live ? 'sutra ' : '') + hhmm(d.start + i * STEP);
  if (cafe.state === SUN) {
    const end = s.findIndex((v, i) => i > idx && v !== SUN);
    return end < 0 ? `do zalaska (${hhmm(d.sunset)})` : `do ${at(end)}`;
  }
  const next = s.indexOf(SUN, Math.max(0, idx + 1));
  if (next >= 0) return `sunce od ${at(next)}`;
  return s.includes(SUN) ? 'danas više nema sunca' : 'nema sunca cijeli dan';
}

// Show the chosen time (state.time): the dots and the texts at once, the sun on the map glides there (moveSun).
let shownStates = null;
function applyTime() {
  const s = map.sunAt(state.time), d = state.day, i = Math.floor((state.time - d.start) / STEP);
  state.alt = s.alt;
  if (state.ready) {
    const known = !state.live && i >= 0 && i < d.n ? statesAt(d, i) : null; // live: to the minute
    if (!known || known !== shownStates) {
      cafes.forEach((c, k) => { c.state = known ? known[k] : stateAt(c, s); });
      updateMarkerStates();
      shownStates = known;
    }
  }
  updateUI();
  map.requestRender();
}

// Before every frame: the map's sun (light, sky, shadows and leaves) runs after the chosen time and catches up within
// a few frames, so shadows move like in a film, whatever steps the finger on the slider makes.
const GLIDE = 40; // ms in which it covers two thirds of the way
let sunTime = NaN, sunMovedAt = -Infinity; // the moment the map shows, and when it got there
function moveSun() {
  const to = +state.time, left = to - sunTime;
  if (left === 0) return;
  const t = performance.now(), dt = t - sunMovedAt > 200 ? 16 : t - sunMovedAt; // from a standstill: one frame's way
  sunTime = Math.abs(left) > 2000 ? Math.round(sunTime + left * (1 - Math.exp(-dt / GLIDE))) : to; // (at first: NaN)
  sunMovedAt = t;
  map.setTime(new Date(sunTime));
}

// ---------- UI ----------

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  e.append(...children);
  return e;
}

function updateUI() {
  const d = state.day, night = state.alt <= 0;
  $('clock').textContent = hhmm(state.time);
  $('clock').classList.toggle('past', !state.live && !timeTween);
  $('t-rise').textContent = hhmm(d.sunrise);
  $('t-set').textContent = hhmm(d.sunset);
  const slider = $('slider');
  const at = Math.min(d.n - 1, Math.max(0, (state.time - d.start) / STEP));
  slider.max = d.n - 1;
  if (Math.abs(slider.value - at) > 0.01) slider.value = at; // (not while a finger moves it)

  const count = $('count');
  count.hidden = !state.ready || night;
  const under = state.ready ? stateCounts[TREE] : 0;
  if (state.ready) chip(count, '☀️', `${stateCounts[SUN]}/${cafes.length}`, 'terasa na suncu');
  $('under').hidden = !under || night;
  chip($('under'), '🌳', `${under}/${cafes.length}`, 'terasa pod krošnjom');

  const cloud = $('cloud'), cc = state.cloud;
  cloud.hidden = cc == null || !state.live || night;
  if (cc != null) {
    // Icon and shade follow the sky: clear, a few clouds, mostly cloudy, overcast.
    const level = cc < 20 ? 0 : cc < 50 ? 1 : cc < 80 ? 2 : 3;
    chip(cloud, ['☀️', '🌤️', '⛅', '☁️'][level], `${cc} %`, ['vedro', 'malo oblaka', 'pretežno oblačno', 'oblačno – sunca vjerojatno nema'][level]);
    cloud.className = `chip sky${level}`;
  }

  const banner = $('banner');
  if (Date.now() >= state.toastUntil) {
    banner.hidden = !(night && state.live);
    const msg = `Noć je – sunce izlazi ${d.tomorrow ? 'sutra ' : ''}u ${hhmm(d.sunrise)}. Klizačem pogledaj gdje će ga biti.`;
    if (banner.textContent !== msg) banner.textContent = msg;
  }
  if (state.ready) renderPanel();
}

// A top bubble: icon and value centred on each other; the meaning in words for screen readers and long presses.
function chip(e, icon, value, meaning) {
  const key = `${icon}|${value}|${meaning}`;
  if (e._chip === key) return;
  e._chip = key;
  e.replaceChildren(el('i', { 'aria-hidden': 'true' }, icon), value);
  e.title = `${value} ${meaning}`;
  e.setAttribute('aria-label', e.title);
}

function toast(msg) {
  state.toastUntil = Date.now() + 4000;
  $('banner').textContent = msg;
  $('banner').hidden = false;
  setTimeout(updateUI, 4100);
}

function distanceLabel(c) {
  const ref = state.user || { x: map.controls.target.x, y: -map.controls.target.z };
  const m = Math.hypot(c.x - ref.x, c.y - ref.y);
  return m < 950 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`;
}

let renderedPanelKey = null, lastSearchSlot = null, cafeDistEl = null, cafeNeedleEl = null;
function cafePanel(c) {
  const s = schedule(c), d = state.day, n = s.length;
  // Stretches of sun and tree shade over the day as a hard-edged gradient.
  const stops = [];
  for (let i = 0, j; i < n; i = j) {
    for (j = i; j < n && s[j] === s[i]; j++);
    stops.push(`${['transparent', 'var(--tree)', 'var(--sun)'][s[i]]} ${(i / n) * 100}% ${(j / n) * 100}%`);
  }
  const pos = (state.time - d.start) / (n * STEP);
  const bar = el('div', { class: 'daybar', style: `background-image:linear-gradient(90deg,${stops.join(',')})` });
  cafeNeedleEl = el('i', { style: `left:${pos * 100}%;${pos >= 0 && pos <= 1 ? '' : 'display:none'}` });
  bar.append(cafeNeedleEl);
  cafeDistEl = el('div', { class: 'dist' }, distanceLabel(c));
  return [
    el('h2', { class: 'name' }, c.name || 'Kafić bez imena'),
    cafeDistEl,
    bar,
    sunTimes(s, d),
    el('div', { class: 'links' }, el('a', { href: googleMapsUrl(c), target: '_blank', rel: 'noopener' }, 'Google karte')),
  ];
}

// Times under the day bar: where each stretch of sun starts and ends, then sunrise and sunset at the ends. A time
// too close to one already placed is left out, so they never overlap (a short stretch keeps only its start).
const LABEL_WIDTH = 0.12; // share of the bar width one time takes, with a little space
function sunTimes(s, d) {
  const n = s.length, want = [];
  for (let i = 0, j; i < n; i = j) {
    for (j = i; j < n && s[j] === s[i]; j++);
    if (s[i] === SUN) want.push([i / n, d.start + i * STEP], [j / n, d.start + j * STEP]);
  }
  want.push([0, d.sunrise], [1, d.sunset]);
  // A time is centred under its spot, except near the ends, where it lines up with the bar's edge.
  const span = (f) => { const a = Math.min(Math.max(f - LABEL_WIDTH / 2, 0), 1 - LABEL_WIDTH); return [a, a + LABEL_WIDTH]; };
  const placed = [];
  for (const w of want) {
    const [a, b] = span(w[0]);
    if (placed.every((q) => { const [c, e] = span(q[0]); return b <= c || a >= e; })) placed.push(w);
  }
  return el('div', { class: 'suntimes' }, ...placed.map(([f, t]) =>
    el('span', { class: f < LABEL_WIDTH / 2 ? 'first' : f > 1 - LABEL_WIDTH / 2 ? 'last' : '', style: `left:${span(f)[0] * 100}%` }, hhmm(t))));
}

function geoMeters(lat0) {
  const phi = lat0 * DEG;
  return {
    mLon: 111412.84 * Math.cos(phi) - 93.5 * Math.cos(3 * phi),
    mLat: 111132.92 - 559.82 * Math.cos(2 * phi) + 1.175 * Math.cos(4 * phi),
  };
}

// Google Maps searched for the café's name at its spot, which opens the café's own page (busyness, reviews) rather
// than a bare pin; cafés without a name fall back to the coordinates.
function googleMapsUrl(c) {
  const { mLon, mLat } = geoMeters(map.geo.lat0);
  const lon = (map.geo.lon0 + c.x / mLon).toFixed(6);
  const lat = (map.geo.lat0 + c.y / mLat).toFixed(6);
  return c.name
    ? `https://www.google.com/maps/search/${encodeURIComponent(c.name)}/@${lat},${lon},19z`
    : `https://www.google.com/maps/search/?api=1&query=${lat},${lon}`;
}

// Search: the nearest cafés while the field is empty, else the cafés whose names match, nearest first. The field
// is made once and kept, so typing is not interrupted when the list is redrawn (every minute, or on the slider).
const NEAREST = 30, MATCHES = 50;
const fold = (t) => t.toLowerCase().replace(/đ/g, 'd').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
let searchField, searchList;
function searchPanel() {
  if (!searchField) {
    searchList = el('div', {});
    searchField = el('input', { type: 'search', placeholder: 'Traži kafić…', enterkeyhint: 'search', autocomplete: 'off', 'aria-label': 'Traži kafić' });
    searchField.addEventListener('input', () => { state.query = searchField.value; renderSearchList(); });
    searchField.addEventListener('keydown', (e) => { if (e.key === 'Enter') searchField.blur(); });
  }
  renderSearchList();
  return [searchList, el('div', { class: 'searchbox' }, searchField)];
}

function renderSearchList() {
  const ref = state.user || { x: map.controls.target.x, y: -map.controls.target.z };
  const q = fold(state.query.trim());
  const matches = q ? cafes.filter((c) => c.folded.includes(q)) : cafes;
  for (let i = 0; i < matches.length; i++) {
    const c = matches[i], dx = c.x - ref.x, dy = c.y - ref.y;
    c._d2 = dx * dx + dy * dy;
  }
  const found = matches.slice().sort((a, b) => a._d2 - b._d2);
  const row = (c) => el('li', { onclick: () => { searchField.blur(); select(c); } },
    el('span', { class: 'dot ' + STATE_NAME[c.state] }),
    el('span', { class: 'name' }, c.name || 'Kafić bez imena'),
    el('span', { class: 'meta' }, `${forecast(c)} · ${distanceLabel(c)}`));
  const from = state.user ? 'tebe' : 'središta karte';
  const head = q
    ? el('div', { class: 'sub' }, found.length ? `${found.length} ${found.length % 10 === 1 && found.length % 100 !== 11 ? 'kafić' : 'kafića'}, poredano po udaljenosti od ${from}` : 'Nijedan kafić nema to ime.')
    : el('div', {}, el('h2', {}, 'Najbliži kafići'), el('div', { class: 'sub' }, `${hhmm(state.time)} · poredano po udaljenosti od ${from}`));
  searchList.replaceChildren(head, el('ul', { class: 'cafelist' }, ...found.slice(0, q ? MATCHES : NEAREST).map(row)));
  lastSearchSlot = `${state.day.key}:${Math.floor((state.time - state.day.start) / STEP)}`;
}

function renderPanel() {
  const panel = $('panel'), body = $('panel-body');
  panel.hidden = !state.panel;
  $('btn-search').classList.toggle('active', state.panel === 'search');
  $('btn-info').classList.toggle('active', state.panel === 'info');
  if (!state.panel) {
    renderedPanelKey = null;
    cafeDistEl = cafeNeedleEl = null;
    return;
  }
  const scroll = panel.scrollTop;
  if (state.panel === 'info') {
    if (renderedPanelKey === 'info') return;
    body.replaceChildren($('tpl-info').content.cloneNode(true));
    renderedPanelKey = 'info';
  } else if (state.panel === 'cafe') {
    const key = `cafe:${state.selected.id}:${state.day.key}`;
    if (renderedPanelKey === key && cafeNeedleEl) {
      const dist = distanceLabel(state.selected);
      if (cafeDistEl.textContent !== dist) cafeDistEl.textContent = dist;
      const pos = (state.time - state.day.start) / (schedule(state.selected).length * STEP);
      if (pos >= 0 && pos <= 1) {
        cafeNeedleEl.style.display = '';
        cafeNeedleEl.style.left = `${pos * 100}%`;
      } else {
        cafeNeedleEl.style.display = 'none';
      }
      return;
    }
    body.replaceChildren(...cafePanel(state.selected));
    renderedPanelKey = key;
  } else if (body.lastChild?.className === 'searchbox' && renderedPanelKey === 'search') {
    const slotKey = `${state.day.key}:${Math.floor((state.time - state.day.start) / STEP)}`;
    if (!timeTween || slotKey !== lastSearchSlot) renderSearchList(); // keep the field, and the keyboard, as they are
  } else {
    body.replaceChildren(...searchPanel());
    renderedPanelKey = 'search';
  }
  panel.scrollTop = scroll;
}

function openPanel(name) {
  state.panel = name;
  if (name !== 'cafe') {
    state.selected = null;
    ringSprite.visible = false;
    map.requestRender();
  }
  $('panel').scrollTop = 0;
  renderPanel();
}

function select(cafe) {
  state.selected = cafe;
  ringSprite.position.copy(cafe.pos);
  ringSprite.visible = true;
  map.animateView({ x: cafe.x, y: cafe.y, maxDist: 450 });
  openPanel('cafe');
}

let timeChosen = false; // on the slider, since the last frame
// Tapping the time slides the slider back to now; shadows and markers follow as if it were dragged.
let timeTween = null;
function backToNow() {
  if (state.live || timeTween) return;
  const from = +state.time, gap = Math.abs(+now() - from) / (state.day.n * STEP);
  timeTween = { t0: performance.now(), from, ms: Math.min(1400, 450 + 900 * gap) };
  map.requestRender();
}

function stepTimeTween() {
  if (!timeTween) return;
  const k = Math.min(1, (performance.now() - timeTween.t0) / timeTween.ms), e = k * k * (3 - 2 * k);
  if (k === 1) {
    timeTween = null;
    state.live = true;
    tick(true);
    return;
  }
  state.time = new Date(timeTween.from + (+now() - timeTween.from) * e);
  applyTime();
}

// The buttons and the bottom sheet stack above the time bar, whatever their heights.
function trackLayout() {
  const root = document.documentElement, bar = $('timebar'), panel = $('panel');
  const wide = matchMedia('(min-width: 800px)');
  const update = () => {
    const gap = parseFloat(getComputedStyle(root).getPropertyValue('--gap'));
    root.style.setProperty('--bar', bar.offsetHeight + 'px');
    root.style.setProperty('--sheet', panel.hidden || wide.matches ? '0px' : panel.offsetHeight + gap + 'px');
  };
  new ResizeObserver(update).observe(bar);
  new ResizeObserver(update).observe(panel);
  addEventListener('resize', update);
  update();
}

// ---------- interaction ----------

let projected = null;
const pickVec = new THREE.Vector3();
function ensureProjected() {
  if (projected) return projected;
  projected = [];
  const w = innerWidth, h = innerHeight;
  for (let i = 0; i < cafes.length; i++) {
    const c = cafes[i];
    pickVec.copy(c.pos).project(map.camera);
    if (pickVec.z < -1 || pickVec.z > 1 || Math.abs(pickVec.x) > 1.05 || Math.abs(pickVec.y) > 1.05) continue;
    projected.push({ c, x: ((pickVec.x + 1) / 2) * w, y: ((1 - pickVec.y) / 2) * h });
  }
  return projected;
}

function pick(clientX, clientY) {
  let best = null, bestD = coarse ? 30 : 20;
  const list = ensureProjected();
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    const d = Math.hypot(p.x - clientX, p.y - clientY) - (p.c.state === SUN ? 4 : 0);
    if (d < bestD) { best = p.c; bestD = d; }
  }
  return best;
}

function bindUI() {
  let down = null, hoverRaf = 0, hoverX = 0, hoverY = 0;
  canvas.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, t: performance.now() }; });
  canvas.addEventListener('pointerup', (e) => {
    if (!down || !state.ready || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 8 || performance.now() - down.t > 600) return;
    const c = pick(e.clientX, e.clientY);
    if (c) select(c);
    else if (state.panel === 'cafe') openPanel(null);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse' || e.buttons !== 0 || !state.ready) return;
    hoverX = e.clientX;
    hoverY = e.clientY;
    if (!hoverRaf) {
      hoverRaf = requestAnimationFrame(() => {
        hoverRaf = 0;
        canvas.style.cursor = pick(hoverX, hoverY) ? 'pointer' : '';
      });
    }
  });

  $('slider').addEventListener('input', (e) => {
    timeTween = null;
    state.live = false;
    state.time = new Date(state.day.start + e.target.value * STEP);
    timeChosen = true; // shown with the next frame: there can be several of these in one
    map.requestRender();
  });
  $('clock').addEventListener('click', backToNow);
  $('btn-search').addEventListener('click', () => openPanel(state.panel === 'search' ? null : 'search'));
  $('btn-info').addEventListener('click', () => openPanel(state.panel === 'info' ? null : 'info'));
  $('panel-close').addEventListener('click', () => openPanel(null));
  $('btn-north').addEventListener('click', () => map.animateView({ theta: 0 }));
  $('btn-locate').addEventListener('click', locate);

  trackLayout();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    tick();
    if (Date.now() - lastCloudAt >= 15 * 60 * 1000) updateCloud();
    renderPanel();
    map.requestRender();
  });
}

function showUser(x, y) {
  state.user = { x, y };
  const b = map.bounds, inside = x >= b.minX && x <= b.maxX && y >= b.minY && y <= b.maxY;
  userSprite.visible = inside;
  if (inside) {
    userSprite.position.set(x, map.ground(x, y) + 2, -y);
    map.animateView({ x, y, maxDist: 700 });
  }
  return inside;
}

// Position fix as local metres {x, y}, or null when unavailable (denied, no answer within 10 s, no GPS).
function getFix() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition((p) => {
      const lat0 = map ? map.geo.lat0 : 45.8131, lon0 = map ? map.geo.lon0 : 15.9772;
      const { mLon, mLat } = geoMeters(lat0);
      resolve({
        x: (p.coords.longitude - lon0) * mLon,
        y: (p.coords.latitude - lat0) * mLat,
      });
    }, () => resolve(null), { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
  });
}

async function locate() {
  if (!navigator.geolocation) return toast('Preglednik ne podržava lokaciju.');
  $('btn-locate').classList.add('active');
  if (state.user) showUser(state.user.x, state.user.y); // start sliding at once, the fresh fix follows
  const fix = await getFix();
  $('btn-locate').classList.remove('active');
  if (!fix) toast('Lokacija nije dostupna.');
  else if (!showUser(fix.x, fix.y)) toast('Izvan si prikazanog područja – udaljenosti se ipak računaju od tebe.');
}

// Live mode follows the clock: recompute once the minute changes.
let lastMinute = -1;
function tick(force) {
  const t = now(), minute = Math.floor(t / 60000);
  const day = computeDay(t);
  if (!state.day || (state.live && day.key !== state.day.key)) {
    state.day = day;
    whenIdle(() => prepareStates(day));
  }
  if (!state.live || (minute === lastMinute && !force)) return;
  lastMinute = minute;
  state.time = t;
  applyTime();
}

let lastCloudAt = 0;
async function updateCloud() {
  if (document.hidden) return;
  try {
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${map.geo.lat0}&longitude=${map.geo.lon0}&current=cloud_cover`);
    if (!r.ok) return;
    state.cloud = Math.round((await r.json()).current.cloud_cover);
    lastCloudAt = Date.now();
    updateUI();
  } catch { /* the cloud chip is optional */ }
}

// ---------- start ----------

async function main() {
  // Start loading the map module and café data immediately while geolocation runs in parallel.
  const firstFix = getFix();
  early.push([performance.now(), `app start, map module ${MAP_URL}`]);
  const mapModReq = import(MAP_URL);
  const cafesReq = fetch('data/cafes.json').then((r) => { if (!r.ok) throw new Error('cafes'); return r.json(); });
  const skyReq = fetch('data/cafes.sky.bin').then((r) => { if (!r.ok) throw new Error('sky'); return r.arrayBuffer(); });
  const earlyView = (navigator.permissions?.query({ name: 'geolocation' }).then((r) => r.state === 'granted', () => false) ?? Promise.resolve(false))
    .then((granted) => (granted ? Promise.race([firstFix, new Promise((r) => setTimeout(r, 1500, null))]) : null))
    .then((early) => (early && Math.hypot(early.x, early.y) < 12000 ? { x: early.x, y: early.y, dist: 700 } : {}));
  const { createMap } = await mapModReq;
  early.push([performance.now(), 'map module imported']);
  const tiles = params.get('tiles');
  // ?ground1=<url>: the 1 m ground, only from the user's own computer (tests/ground1-serve.mjs in zagreb-dedede).
  const ground1 = params.get('ground1');
  let rawCafes, skyBufRaw;
  [map, rawCafes, skyBufRaw] = await Promise.all([
    createMap({ canvas, ...(tiles && { tiles }), ...(ground1 && { ground1 }), view: earlyView, log: DEV, dev: DEV }),
    cafesReq,
    skyReq,
  ]);
  map.scene.add(markers, ringSprite, userSprite);
  if (map.speedLog) setupLog();
  if (map.dev) setupDevMode().catch((e) => console.error(e));

  const skyBuf = new Uint8Array(skyBufRaw);
  cafes = rawCafes.map(([id, name, x, y, z], i) => {
    const off = i * 360;
    let acc = 0;
    for (let k = 0; k < 360; k++) {
      acc = (acc + skyBuf[off + k]) & 255;
      skyBuf[off + k] = acc;
    }
    return {
      id,
      name,
      folded: fold(name || ''),
      x,
      y,
      z,
      sky: skyBuf.subarray(off, off + 360),
      state: SHADE,
      pos: new THREE.Vector3(x, z + 2, -y),
    };
  });

  const needleEl = $('needle');
  let lastAzimuth = 0;
  map.onFrame(() => {
    stepTimeTween();
    if (timeChosen) applyTime();
    timeChosen = false;
    moveSun();
  });
  map.onRender(() => {
    projected = null;
    if (Math.abs(zoomFactor() - dotZoom) > 0.01) updateMarkerSizes();
    const az = map.controls.getAzimuthalAngle();
    if (Math.abs(az - lastAzimuth) > 1e-4) {
      lastAzimuth = az;
      needleEl.style.transform = `rotate(${az}rad)`;
    }
  });
  map.onResize(() => {
    projected = null;
    updateMarkerSizes();
  });
  state.ready = true;
  markers.visible = true;
  bindUI();
  updateMarkerSizes();
  tick(true);
  $('loading').hidden = true;
  map.logEvent?.(`app ready: ${cafes.length} cafés`);
  // Outside the map (or no answer) the view stays on the centre, without a message.
  firstFix.then((fix) => { if (fix && !state.user) showUser(fix.x, fix.y); });

  setInterval(tick, 10000);
  updateCloud();
  setInterval(updateCloud, 15 * 60 * 1000);
}

main().catch((e) => {
  console.error(e);
  $('loading').textContent = 'Greška pri učitavanju karte. Pokušaj osvježiti stranicu.';
});

// Log (dev site only): the map module keeps it; the app adds its own work, and a "Log" button downloads it as a
// text file the user sends back for analysis.
function setupLog() {
  const log = map.logEvent;
  for (const [t, what] of early) log(`${what} (at ${Math.round(t)} ms after page start)`);
  // Time the app's own work: every call of these functions gets a line.
  const timed = (name, f) => function (...args) {
    const t = performance.now(), r = f.apply(this, args);
    if (r instanceof Promise) r.then(() => log(`app ${name} done in ${Math.round(performance.now() - t)} ms`), (e) => log(`app ${name} failed: ${e}`));
    else log(`app ${name} ${(performance.now() - t).toFixed(1)} ms`);
    return r;
  };
  updateMarkerStates = timed('café states', updateMarkerStates);
  updateMarkerSizes = timed('marker sizes', updateMarkerSizes);
  computeDay = timed('day sun times', computeDay);
  applyTime = timed('apply time', applyTime);
  updateUI = timed('update bubbles', updateUI);
  renderPanel = timed('render panel', renderPanel);
  renderSearchList = timed('render search list', renderSearchList);
  select = timed('select café', select);
  openPanel = timed('open panel', openPanel);
  showUser = timed('show my location', showUser);
  updateCloud = timed('clouds', updateCloud);
  pick = timed('pick café under finger', pick);
  // What the user does outside the map.
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button, a, li, [role=button]');
    if (b) log(`click ${b.tagName.toLowerCase()}${b.id ? '#' + b.id : ''} "${(b.ariaLabel || b.textContent || '').trim().slice(0, 40)}"`);
  }, true);
  $('slider').addEventListener('input', (e) => log(`slider ${(+e.target.value).toFixed(2)}`));
  navigator.geolocation && navigator.permissions?.query({ name: 'geolocation' }).then((p) => log(`location permission ${p.state}`), () => {});

  const b = document.createElement('button');
  b.id = 'btn-log';
  b.textContent = 'Log';
  b.title = b.ariaLabel = 'Preuzmi zapis';
  b.addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([map.speedLog()], { type: 'text/plain' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: `zg-sunce-log-${new Date().toISOString().slice(0, 16).replace(':', '')}.txt` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  });
  document.getElementById('tools').append(b);
}

// Dev mode (dev site only): its panel comes with the map (devmode.js); a "Dev" button opens it.
async function setupDevMode() {
  const { createDevMode } = await import(new URL('devmode.js', MAP_URL).href);
  const devMode = createDevMode(map, { info: () => `Time shown: ${state.time.toISOString()}` });
  const b = document.createElement('button');
  b.id = 'btn-dev';
  b.textContent = 'Dev';
  b.title = b.ariaLabel = 'Dev mode';
  b.addEventListener('click', devMode.toggle);
  $('tools').append(b);
  window.devMode = devMode; // for tests and the console
}
