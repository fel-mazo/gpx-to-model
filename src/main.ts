import './style.css';
import {
  CLASS_NAMES,
  DEFAULT_PARAMS,
  MAP_SHAPES,
  MAX_FILAMENTS,
  defaultFilaments,
  defaultElevationFilaments,
  type ColorBy,
  type MapShape,
  type BBox,
  type Body,
  type ClassId,
  type GridSpec,
  type LatLon,
  type ModelGrid,
  type ModelParams,
} from './types';
import { parseGpx, trackBBox, trackDistance } from './gpx';
import { fetchElevation } from './elevation';
import { fetchLandcover, rasterizePath } from './landcover';
import { buildModelGrid } from './model';
import { buildBodies } from './mesh';
import { export3MF, exportSTL } from './export';
import { estimatePrint } from './printplan';
import { createViewer } from './viewer';
import { fitPolygon, fitShape, polygonArea } from './shape';
import { autoLabelText, buildLabel } from './label';

const MAX_CELLS = 400_000;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const tick = () => new Promise((r) => setTimeout(r));
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(`trail-relief:${k}`);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(`trail-relief:${k}`, v);
    } catch {
      /* private mode: the choice just won't persist */
    }
  },
};

const params: ModelParams = structuredClone(DEFAULT_PARAMS);
const viewer = createViewer($('viewport'));

let track: { id: number; name: string; points: LatLon[] } | null = null;
// partial: land cover failed, so the next Generate refetches instead of reusing the all-ground raster.
let data: { key: string; spec: GridSpec; elev: Float32Array; land: Uint8Array; notes: string[]; partial: boolean } | null =
  null;
let grid: ModelGrid | null = null;
let bodies: Body[] = [];
let run = 0; // generation token: only the latest run may touch the scene, stats or status
let fetching = false; // the latest run is downloading terrain
let genKey = ''; // fetchKey of the last Generate, to tell whether the area/size fields are stale
let trackCount = 0;
let boundary: LatLon[] | null = null; // drawn footprint for the current track; null = params.shape around the track
let stopDraw: (() => void) | null = null; // cancels boundary drawing in progress
let syncShape = () => {};

// ---------- controls ----------

type NumKey = { [K in keyof ModelParams]: ModelParams[K] extends number ? K : never }[keyof ModelParams];
const FETCH_KEYS: NumKey[] = ['radiusKm', 'sizeMm', 'resolutionMm', 'rotationDeg'];
// key, label, unit, step, min, max, group, hint
const FIELDS: [NumKey, string, string, number, number, number, string, string][] = [
  ['radiusKm', 'Margin', 'km', 0.1, 0.2, 100, 'area', 'Terrain kept around the track on every side'],
  ['sizeMm', 'Longest side', 'mm', 5, 30, 400, 'area', 'Printed length of the longest side'],
  ['resolutionMm', 'Cell size', 'mm', 0.05, 0.2, 3, 'area', 'Terrain grid spacing on the print: smaller is finer but slower'],
  ['rotationDeg', 'Rotation', '°', 5, 0, 359, 'area', 'Turns the shape around the track'],
  ['reliefMm', 'Relief height', 'mm', 1, 2, 200, 'relief', 'Height from the lowest to the highest point; the exaggeration follows'],
  ['exaggeration', 'Exaggeration', '×', 0.1, 0.25, 20, 'relief', 'Vertical scale relative to the horizontal scale'],
  ['softenM', 'Soften above', 'm', 100, 0, 9000, 'relief', 'Heights this far above the lowest point are compressed so peaks don’t dominate; 0 = linear'],
  ['detailMm', 'Detail depth', 'mm', 0.1, 0, 3, 'relief', 'Ridges and valleys shallower than this are lifted toward it (at most ×3); 0 = off'],
  ['baseMm', 'Plinth', 'mm', 0.5, 0.5, 30, 'relief', 'Solid base under the terrain; carries the label'],
  ['minTerrainMm', 'Min. terrain', 'mm', 0.2, 0, 20, 'relief', 'Terrain thickness above the plinth at the lowest point'],
  ['skinMm', 'Colour skin', 'mm', 0.2, 0.4, 20, 'relief', 'Thickness of the coloured layer over the charcoal core'],
  ['pathWidthMm', 'Width', 'mm', 0.2, 0.4, 8, 'path', 'Width of the track wall'],
  ['pathRaiseMm', 'Height', 'mm', 0.1, 0, 5, 'path', 'Height of the track wall above the terrain'],
  ['puzzlePieces', 'Pieces', 'pcs', 1, 0, 100, 'puzzle', 'Cut the print into about this many interlocking jigsaw pieces; 0 = one solid print'],
  ['puzzleGapMm', 'Gap', 'mm', 0.05, 0.1, 1, 'puzzle', 'Clearance between neighbouring pieces: larger fits looser'],
  ['snowlineM', 'Snowline', 'm', 100, 0, 9000, 'terrain', 'Ground above this altitude becomes snow'],
  ['rockSlopeDeg', 'Rock above', '°', 1, 5, 89, 'terrain', 'Slopes steeper than this become rock'],
];

for (const [key, label, unit, step, min, max, group, hint] of FIELDS) {
  const el = document.createElement('label');
  el.className = 'field';
  el.dataset.key = key;
  el.dataset.range = `${min}–${max} ${unit}`;
  el.title = hint;
  el.innerHTML = `<span>${label}</span><span class="input"><input type="number" step="${step}" min="${min}" max="${max}" value="${params[key]}" title="${hint}" /><i>${unit}</i></span>`;
  const input = el.querySelector('input')!;
  const apply = (v: number) => {
    if (v === params[key]) return;
    params[key] = v;
    if (FETCH_KEYS.includes(key)) updateStale();
    else scheduleRebuild();
  };
  // valueAsNumber follows the browser locale, so "1,5" works where comma is the decimal mark.
  input.addEventListener('input', () => {
    const v = input.valueAsNumber;
    const ok = Number.isFinite(v) && v >= min && v <= max;
    input.toggleAttribute('aria-invalid', !ok);
    if (ok) apply(v);
  });
  // On commit, clamp out-of-range numbers and restore unparseable ones, so the field always shows what the model uses.
  input.addEventListener('change', () => {
    if (!input.hasAttribute('aria-invalid')) return;
    const v = input.valueAsNumber;
    const fixed = Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : params[key];
    input.valueAsNumber = fixed;
    input.removeAttribute('aria-invalid');
    apply(fixed);
    setStatus(`${label} must be between ${min} and ${max} ${unit}, so it was set to ${fixed} ${unit}.${isStale() ? ` ${STALE}` : ''}`, 'error');
  });
  document.querySelector(`[data-group="${group}"]`)!.append(el);
}

// Shape picker: a segmented control; the icons turn with the rotation field.
{
  const ICONS: Record<MapShape, string> = {
    rectangle: '<rect x="2" y="5" width="16" height="10"/>',
    square: '<rect x="4" y="4" width="12" height="12"/>',
    circle: '<circle cx="10" cy="10" r="7.5"/>',
    hexagon: '<path d="M18 10 14 16.9H6L2 10 6 3.1h8Z"/>',
    octagon: '<path d="M17.4 6.9v6.2l-4.3 4.3H6.9l-4.3-4.3V6.9l4.3-4.3h6.2Z"/>',
  };
  const group = document.createElement('div');
  group.className = 'shapes';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', 'Map shape');
  const rotation = document.querySelector<HTMLInputElement>('[data-key="rotationDeg"] input')!;
  const margin = document.querySelector<HTMLInputElement>('[data-key="radiusKm"] input')!;
  const sync = (syncShape = () => {
    for (const b of group.children) b.setAttribute('aria-pressed', String(!boundary && (b as HTMLElement).dataset.shape === params.shape));
    rotation.disabled = params.shape === 'circle' || !!boundary;
    margin.disabled = !!boundary;
    $('clear-boundary').hidden = !boundary;
    group.style.setProperty('--rot', `${-params.rotationDeg}deg`);
  });
  for (const shape of MAP_SHAPES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.shape = shape;
    b.title = shape[0].toUpperCase() + shape.slice(1);
    b.setAttribute('aria-label', b.title);
    b.innerHTML = `<svg viewBox="0 0 20 20" aria-hidden="true">${ICONS[shape]}</svg>`;
    b.addEventListener('click', () => {
      params.shape = shape;
      boundary = null;
      sync();
      updateStale();
    });
    group.append(b);
  }
  rotation.addEventListener('input', sync);
  rotation.addEventListener('change', sync);
  document.querySelector('[data-group="area"]')!.prepend(group);
  sync();
}

{
  const el = document.createElement('label');
  el.className = 'field toggle';
  el.innerHTML = `<input id="textures" type="checkbox" ${params.textures ? 'checked' : ''} /><span>Surface texture</span>`;
  const input = el.querySelector('input')!;
  input.addEventListener('change', () => {
    params.textures = input.checked;
    updateTextureNote();
    scheduleRebuild();
  });
  document.querySelector('[data-group="terrain"]')!.prepend(el);
}

// Relief: Auto derives the exaggeration from a target relief height; off shows the exaggeration field.
const reliefField = document.querySelector<HTMLElement>('[data-key="reliefMm"]')!;
const exagField = document.querySelector<HTMLElement>('[data-key="exaggeration"]')!;
{
  const el = document.createElement('label');
  el.className = 'field toggle';
  el.innerHTML = `<input id="auto-relief" type="checkbox" checked /><span>Auto relief</span><output id="exag-readout" class="readout"></output>`;
  el.querySelector('input')!.addEventListener('change', (e) => setAutoRelief((e.target as HTMLInputElement).checked));
  document.querySelector('[data-group="relief"]')!.prepend(el);
}

function setAutoRelief(on: boolean) {
  params.autoRelief = on;
  $<HTMLInputElement>('auto-relief').checked = on;
  if (!on && grid) {
    // Start from the exaggeration Auto was using, so switching it off doesn't make the model jump.
    params.exaggeration = Math.round(grid.exaggeration * 10) / 10;
    exagField.querySelector('input')!.valueAsNumber = params.exaggeration;
  }
  syncRelief();
  scheduleRebuild();
}

function syncRelief() {
  reliefField.hidden = !params.autoRelief;
  exagField.hidden = params.autoRelief;
  const top = grid && grid.peakExaggeration < grid.exaggeration - 0.05 ? ` → ×${grid.peakExaggeration.toFixed(1)} peaks` : '';
  const det = grid && grid.detailGain > 1.05 ? ` · detail ×${grid.detailGain.toFixed(1)}` : '';
  $('exag-readout').textContent = grid ? `${params.autoRelief ? '≈ ' : ''}×${grid.exaggeration.toFixed(1)}${top || ' exaggeration'}${det}` : '';
}
syncRelief();

// Plinth label: a cheap param; empty text = auto text (name, distance, D+).
{
  const box = $<HTMLInputElement>('label-on');
  const text = $<HTMLInputElement>('label-text');
  box.checked = params.label;
  box.addEventListener('change', () => {
    params.label = box.checked;
    text.disabled = !box.checked;
    scheduleRebuild();
  });
  text.addEventListener('input', () => {
    params.labelText = text.value.trim();
    scheduleRebuild();
  });
}

// ---------- filaments: colour mode, colour slots, and which slot each class / band prints with ----------

const LEGEND: (ClassId | 'base')[] = [0, 1, 2, 7, 3, 4, 5, 6, 'base'];
const slotOf = (id: ClassId | 'base') => (id === 'base' ? params.filaments.baseSlot : params.filaments.classSlot[id]);
let custom: Record<number, string> = {}; // slot index → colour the user picked; survives mapping resets
let lcCount = 4; // filament count for land-cover mode

{
  try {
    const saved = JSON.parse(store.get('filaments') ?? 'null');
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      if (saved.colorBy === 'elevation' || saved.colorBy === 'landcover') params.colorBy = saved.colorBy;
      if (saved.bandCount >= 2 && saved.bandCount <= 6) params.bandCount = saved.bandCount;
      if (saved.count >= 1 && saved.count <= MAX_FILAMENTS) lcCount = saved.count;
      for (const [i, c] of Object.entries(saved.custom ?? {}))
        if (/^#[0-9a-f]{6}$/i.test(String(c))) custom[Number(i)] = String(c);
    }
  } catch {
    /* corrupt entry: defaults */
  }
}

const countSelect = $<HTMLSelectElement>('filament-count');
for (let n = 1; n <= MAX_FILAMENTS; n++) countSelect.add(new Option(String(n), String(n)));
countSelect.addEventListener('change', () => setFilamentCount(Number(countSelect.value)));
const bandSelect = $<HTMLSelectElement>('band-count');
for (let n = 2; n <= 6; n++) bandSelect.add(new Option(String(n), String(n)));
bandSelect.addEventListener('change', () => {
  params.bandCount = Number(bandSelect.value);
  resetMapping();
});
for (const b of document.querySelectorAll<HTMLButtonElement>('#color-by button'))
  b.addEventListener('click', () => {
    params.colorBy = b.dataset.mode as ColorBy;
    resetMapping();
  });

/** Default mapping for the current mode, keeping the colours the user picked per slot index. */
function resetMapping() {
  const f = params.colorBy === 'elevation' ? defaultElevationFilaments(params.bandCount) : defaultFilaments(lcCount);
  params.filaments = { ...f, colors: f.colors.map((c, i) => custom[i] ?? c) };
  renderFilaments();
  saveFilaments();
  scheduleRebuild();
}

/** Land-cover mode with n filaments (the count select, and Minimise purge). */
function setFilamentCount(n: number) {
  lcCount = n;
  params.colorBy = 'landcover';
  resetMapping();
}

function saveFilaments() {
  store.set('filaments', JSON.stringify({ colorBy: params.colorBy, bandCount: params.bandCount, count: lcCount, custom }));
}

const HINTS: Record<ColorBy, string> = {
  elevation:
    'Bands follow altitude, so colours change only a few times during the print. Forest, rock, water and snow show as surface texture.',
  landcover: 'Classes sharing a filament stay distinguishable by texture.',
};

let bandChips: [HTMLElement, () => number][] = [];

function renderFilaments() {
  const { colors } = params.filaments;
  $('filaments').dataset.mode = params.colorBy;
  for (const b of document.querySelectorAll('#color-by button')) b.setAttribute('aria-pressed', String((b as HTMLElement).dataset.mode === params.colorBy));
  countSelect.value = String(colors.length);
  bandSelect.value = String(params.bandCount);
  $('filament-hint').textContent = HINTS[params.colorBy];
  $('slots').replaceChildren(
    ...colors.map((color, i) => {
      const li = document.createElement('li');
      li.innerHTML = `<span>${i + 1}</span><input type="color" aria-label="Filament ${i + 1} colour" value="${color}" />`;
      li.querySelector('input')!.addEventListener('input', (e) => {
        params.filaments.colors[i] = custom[i] = (e.target as HTMLInputElement).value;
        paintSlotChips();
        saveFilaments();
        scheduleRebuild(); // cheap: the parts pick their colour up from the slot
      });
      return li;
    }),
  );
  const options = () => colors.map((_, i) => new Option(String(i + 1), String(i)));
  for (const sel of document.querySelectorAll<HTMLSelectElement>('#legend select')) {
    sel.replaceChildren(...options());
    sel.value = String(slotOf(sel.dataset.id === 'base' ? 'base' : (Number(sel.dataset.id) as ClassId)));
  }
  renderBands();
  paintSlotChips();
  updateTextureNote();
}

/** Elevation mode rows: one per band (metre range once a model exists), then water, track and plinth. */
function renderBands() {
  const f = params.filaments;
  const edges = grid?.bandEdgesM ?? [];
  const m = (v: number) => group3(Math.round(v / 10) * 10 + 0); // + 0: no "-0"
  const rows: [string, () => number, (s: number) => void][] = [
    ...f.bandSlots.map((_, b): [string, () => number, (s: number) => void] => [
      edges.length > b + 1 ? `${m(edges[b])}–${m(edges[b + 1])} m` : `Band ${b + 1}${b ? '' : ' (lowest)'}`,
      () => f.bandSlots[b],
      (s) => (f.bandSlots[b] = s),
    ]).reverse(), // highest band on top, like a map legend
    ['Lakes & sea', () => f.classSlot[2], (s) => (f.classSlot[2] = f.classSlot[7] = s)],
    ['Track', () => f.classSlot[6], (s) => (f.classSlot[6] = s)],
    ['Plinth & label', () => f.baseSlot, (s) => (f.baseSlot = s)],
  ];
  bandChips = [];
  $('bands').replaceChildren(
    ...rows.map(([label, get, set]) => {
      const li = document.createElement('li');
      li.innerHTML = `<i class="chip" aria-hidden="true"></i><span class="name">${label}</span><select aria-label="${label} filament"></select>`;
      const sel = li.querySelector('select')!;
      sel.replaceChildren(...f.colors.map((_, i) => new Option(String(i + 1), String(i))));
      sel.value = String(get());
      sel.addEventListener('change', () => {
        set(Number(sel.value));
        paintSlotChips();
        scheduleRebuild();
      });
      bandChips.push([li, get]);
      return li;
    }),
  );
}

/** The coloured dot before each slot select. */
function paintSlotChips() {
  const { colors } = params.filaments;
  for (const li of document.querySelectorAll<HTMLElement>('#legend li')) {
    const id = li.dataset.id === 'base' ? 'base' : (Number(li.dataset.id) as ClassId);
    li.style.setProperty('--slot', colors[slotOf(id)]);
  }
  for (const [li, get] of bandChips) li.style.setProperty('--slot', colors[get()]);
}

/** Hide classes the model doesn't contain (ticked but absent: nothing to detect or colour); unticked ones stay to re-tick. */
function showPresentClasses() {
  const present = new Set(grid?.classes);
  for (const li of document.querySelectorAll<HTMLElement>('#legend li')) {
    const id = Number(li.dataset.id) as ClassId;
    li.hidden = !!grid && li.dataset.id !== 'base' && params.enabled[id] && !present.has(id);
  }
}

function updateTextureNote() {
  const used = LEGEND.filter((id): id is ClassId => id !== 'base' && params.enabled[id]).map(slotOf);
  $('texture-note').hidden =
    params.textures || (params.colorBy === 'landcover' && new Set(used).size === used.length);
}

for (const id of LEGEND) {
  const name = id === 'base' ? 'base' : CLASS_NAMES[id];
  const label = id === 'base' ? 'Plinth & label' : name[0].toUpperCase() + name.slice(1);
  const li = document.createElement('li');
  li.dataset.id = String(id);
  li.innerHTML =
    (id === 'base'
      ? '<span class="tick-spacer"></span>'
      : id === 0 ? '<input id="detect-0" type="checkbox" aria-label="Detect ground" checked disabled title="Ground is always included" />'
      : id === 7 ? '<input id="detect-7" type="checkbox" aria-label="Detect sea (untick to merge it into water)" title="Untick to merge into water" checked />'
      : `<input id="detect-${id}" type="checkbox" aria-label="Detect ${name}" checked />`) +
    (id === 'base' ? `<span class="name">${label}</span>` : `<label class="name" for="detect-${id}">${label}</label>`) +
    `<i class="chip" aria-hidden="true"></i><select data-id="${id}" aria-label="${label} filament"></select>`;
  li.querySelector<HTMLInputElement>('input[type=checkbox]:not([disabled])')?.addEventListener('change', (e) => {
    params.enabled[id as ClassId] = (e.target as HTMLInputElement).checked;
    li.classList.toggle('off', !params.enabled[id as ClassId]);
    updateTextureNote();
    scheduleRebuild();
  });
  li.querySelector('select')!.addEventListener('change', (e) => {
    const slot = Number((e.target as HTMLSelectElement).value);
    if (id === 'base') params.filaments.baseSlot = slot;
    else params.filaments.classSlot[id] = slot;
    paintSlotChips();
    updateTextureNote();
    scheduleRebuild();
  });
  $('legend').append(li);
}
{
  const f = params.colorBy === 'elevation' ? defaultElevationFilaments(params.bandCount) : defaultFilaments(lcCount);
  params.filaments = { ...f, colors: f.colors.map((c, i) => custom[i] ?? c) };
}
renderFilaments();

// ---------- status ----------

function setStatus(text: string, tone: 'busy' | 'ok' | 'error' = 'busy') {
  const s = $('status');
  s.textContent = text;
  s.dataset.tone = tone;
  if (tone !== 'busy') $('progress').hidden = true;
}

function setProgress(done: number, total: number) {
  const p = $<HTMLProgressElement>('progress');
  p.hidden = false;
  p.max = total;
  p.value = done;
}

function renderNotes() {
  $('notes').replaceChildren(
    ...(data?.notes ?? []).map((n) => Object.assign(document.createElement('li'), { textContent: n })),
  );
}

const READY = 'Model ready. Export it below; drag to orbit, scroll to zoom.';
const STALE = 'Area or size changed. Generate to fetch the new terrain.';
const isStale = () => $('generate').classList.contains('stale');

function updateStale() {
  const stale = !!track && fetchKey() !== genKey;
  if (stale === isStale()) return;
  $('generate').classList.toggle('stale', stale);
  syncGenerate();
  if (!fetching) setStatus(stale ? STALE : grid ? READY : 'Generate to build the model.', 'ok');
}

/** Exports only the model the fields describe; Generate steps back once that model is built. */
function syncGenerate() {
  const current = !!grid && !isStale();
  $('generate').classList.toggle('done', current);
  if (!fetching) setExportable(current);
}

function setExportable(on: boolean) {
  for (const id of ['export-3mf', 'export-stl']) $<HTMLButtonElement>(id).disabled = !on;
}

function clearModel() {
  stopDraw?.();
  stopDraw = null;
  $<HTMLButtonElement>('draw').disabled = true;
  data = grid = null;
  bodies = [];
  viewer.show([]);
  labelBody = null;
  $('stats').hidden = $('reset-view').hidden = $('bed-warning').hidden = $('export-warning').hidden = $('plan').hidden = $('label-note').hidden = true;
  setExportable(false);
  $('generate').classList.remove('done');
  renderNotes();
}

// ---------- footprint: land only, drawn boundary ----------

$<HTMLInputElement>('land-only').addEventListener('change', (e) => {
  params.landOnly = (e.target as HTMLInputElement).checked;
  scheduleRebuild();
});

$('draw').addEventListener('click', () => {
  if (!data || stopDraw) return;
  const { bbox, nx, ny, cellMm } = data.spec;
  $<HTMLButtonElement>('draw').disabled = true;
  setStatus('Click around the area to print, on or off the model. Click the first point, double-click or press Enter to close; Backspace undoes, Esc cancels.', 'ok');
  stopDraw = viewer.draw(params.baseMm, (pts) => {
    stopDraw = null;
    $<HTMLButtonElement>('draw').disabled = false;
    if (!pts) return setStatus(isStale() ? STALE : READY, 'ok');
    // model mm → lat/lon of the fetched grid (x east from its west edge, y north from its south edge)
    boundary = pts.map(([x, y]) => ({
      lon: bbox.west + (x / (nx * cellMm)) * (bbox.east - bbox.west),
      lat: bbox.south + (y / (ny * cellMm)) * (bbox.north - bbox.south),
    }));
    syncShape();
    generate();
  });
});

$('clear-boundary').addEventListener('click', () => {
  boundary = null;
  syncShape();
  updateStale();
});

// ---------- pipeline ----------

const fetchKey = () =>
  [track?.id, params.shape, params.shape === 'circle' ? 0 : params.rotationDeg, params.radiusKm, params.sizeMm, params.resolutionMm, JSON.stringify(boundary)].join('|');

function gridSpec(points: LatLon[]): { spec: GridSpec; note?: string } {
  const { bbox, outline } = boundary ? fitPolygon(boundary) : fitShape(points, params.radiusKm, params.shape, params.rotationDeg);
  const midLat = (((bbox.north + bbox.south) / 2) * Math.PI) / 180;
  const widthM = (bbox.east - bbox.west) * 111320 * Math.cos(midLat);
  const heightM = (bbox.north - bbox.south) * 111320; // same metres/degree as fitShape, so the outline isn't squashed
  const mmPerM = params.sizeMm / Math.max(widthM, heightM);
  const wMm = widthM * mmPerM;
  const hMm = heightM * mmPerM;
  let cellMm = params.resolutionMm;
  let note: string | undefined;
  if ((wMm / cellMm) * (hMm / cellMm) > MAX_CELLS) {
    cellMm = Math.ceil(Math.sqrt((wMm * hMm) / MAX_CELLS) * 20) / 20; // up to the field's 0.05 step
    note = `Cell size raised to ${cellMm.toFixed(2)} mm to keep the model under ${MAX_CELLS / 1000}k cells.`;
  }
  const nx = Math.max(2, Math.round(wMm / cellMm));
  const ny = Math.max(2, Math.round(hMm / cellMm));
  return { spec: { bbox, nx, ny, widthM, heightM, cellMm, outline }, note };
}

/** cheap: rebuild from the data already fetched (even for a stale area); a running fetch picks the edit up instead. */
async function generate(cheap = false) {
  if (!track || (cheap && (!data || fetching))) return;
  const id = ++run;
  const t = track;
  const gen = $<HTMLButtonElement>('generate');
  let fresh = false; // this run replaced data
  try {
    let key = fetchKey();
    if (!cheap) {
      genKey = key;
      gen.classList.remove('stale');
    }
    if (!cheap && (data?.key !== key || data.partial)) {
      fetching = true;
      gen.disabled = true;
      setExportable(false);
      const { spec, note } = gridSpec(t.points);
      if (spec.cellMm !== params.resolutionMm) {
        // show what the model uses, so the field and the export agree
        params.resolutionMm = spec.cellMm;
        document.querySelector<HTMLInputElement>('[data-key="resolutionMm"] input')!.valueAsNumber = spec.cellMm;
        genKey = key = fetchKey();
      }
      const notes = note ? [note] : [];
      let partial = false;
      setStatus(`Fetching elevation for ${spec.nx} × ${spec.ny} cells…`);
      const [elev, land] = await Promise.all([
        fetchElevation(spec.bbox, spec.nx + 1, spec.ny + 1, (done, total) => {
          if (id !== run) return;
          setProgress(done, total);
          setStatus(`Fetching elevation… ${done} of ${total}`);
        }).then((elev) => {
          if (id !== run) return elev;
          $('progress').removeAttribute('value'); // indeterminate: a full bar would read as done
          setStatus('Fetching land cover… small areas also query OpenStreetMap, which can take a minute.');
          return elev;
        }),
        fetchLandcover(spec.bbox, spec.nx, spec.ny).catch((e) => {
          console.warn(e);
          partial = true;
          notes.push(
            "Couldn't load land cover, so forests, lakes, rivers and towns are missing. Generate again to retry.",
          );
          return new Uint8Array(spec.nx * spec.ny);
        }),
      ]);
      if (id !== run) return;
      data = { key, spec, elev, land, notes, partial };
      fresh = true;
      renderNotes();
    }
    await rebuild(id, t.points);
  } catch (e) {
    if (id === run) {
      // A failed download keeps the last model on screen, marked stale; a failed build clears it.
      if (fetching && !fresh && data) {
        genKey = data.key;
        updateStale();
      } else clearModel();
      setStatus(`Couldn't build the model: ${errMsg(e)}. Generate to try again.`, 'error');
    }
  } finally {
    if (id === run) {
      fetching = false;
      gen.disabled = false;
      syncGenerate();
    }
  }
}

async function rebuild(id: number, points: LatLon[]) {
  const { spec, elev, land } = data!;
  setStatus('Shaping terrain…');
  await tick();
  if (id !== run) return;
  // track cells only where the whole cell sits under the wall: the wall body, not the cell staircase, draws the edge
  const path = rasterizePath(points, spec.bbox, spec.nx, spec.ny, params.pathWidthMm / spec.cellMm - Math.SQRT2);
  const r = params.pathWidthMm / 2;
  const trackDist = trackDistance(points, spec.bbox, spec.nx, spec.ny, spec.cellMm, r, Math.max(r, spec.cellMm));
  grid = { ...buildModelGrid(spec, elev, land, path, params), trackDist };
  setStatus('Building meshes…');
  await tick();
  if (id !== run) return;
  bodies = buildBodies(grid, params, 'multi');
  labelBody = makeLabel(grid);
  if (labelBody) bodies.push(labelBody);
  viewer.show(bodies);
  syncRelief();
  renderBands();
  paintSlotChips();
  $('reset-view').hidden = false;
  showStats(spec);
  updateBed();
  showPresentClasses();
  syncGenerate();
  $<HTMLButtonElement>('draw').disabled = !!stopDraw;
  setStatus(isStale() ? STALE : READY, 'ok');
}

let labelBody: Body | null = null;

/** The plinth label body (also used for the STL), or null; flags a label that doesn't fit. */
function makeLabel(g: ModelGrid): Body | null {
  const f = params.filaments;
  const text = params.labelText || (track ? autoLabelText(track.name, track.points) : '');
  // the coast has no straight wall to carry it
  const puzzle = params.puzzlePieces > 1;
  const body = params.label && text && !params.landOnly && !puzzle ? buildLabel(g.outline, params.baseMm, text, f.colors[f.baseSlot], f.baseSlot + 1) : null;
  $('label-note').textContent = params.landOnly
    ? 'No plinth label with Land only: the coast has no straight wall to carry it'
    : puzzle
      ? 'No plinth label on a puzzle: the cuts would split it'
      : 'Label too long for this plinth — shorten it or raise the plinth';
  $('label-note').hidden = !params.label || !text || !!body;
  return body;
}

let debounce = 0;
function scheduleRebuild() {
  clearTimeout(debounce);
  debounce = window.setTimeout(() => generate(true), 250);
}

function showStats(spec: GridSpec) {
  let tris = 0;
  let zMax = 0;
  for (const b of bodies) {
    tris += b.indices.length / 3;
    for (let i = 2; i < b.positions.length; i += 3) if (b.positions[i] > zMax) zMax = b.positions[i];
  }
  const inside = grid?.mask ? grid.mask.reduce((n, f) => n + +(f > 0), 0) / grid.mask.length : polygonArea(spec.outline);
  const km2 = (inside * spec.widthM * spec.heightM) / 1e6;
  const mPerMm = spec.widthM / (spec.nx * spec.cellMm); // ground metres per model mm
  const bar = scaleBar(mPerMm);
  const s = $('stats');
  s.hidden = false;
  s.innerHTML =
    `<span><b>${(spec.nx * spec.cellMm).toFixed(0)} × ${(spec.ny * spec.cellMm).toFixed(0)} × ${zMax.toFixed(1)}</b> mm</span>` +
    `<span><b>${(tris / 1e6).toFixed(2)}</b> M triangles</span>` +
    (bodies[0]?.piece !== undefined ? `<span><b>${new Set(bodies.map((b) => b.piece)).size}</b> pieces</span>` : '') +
    `<span><b>${km2.toLocaleString('en-US', { maximumFractionDigits: km2 < 100 ? 1 : 0 }).replace(/,/g, '\u202f')}</b> km²</span>` +
    `<span><b>1 : ${group3(Number((mPerMm * 1000).toPrecision(2)))}</b></span>` +
    `<span class="scalebar" title="${bar.label} at the model's scale"><i></i>${bar.label}</span>`;
  viewer.setScaleBar(s.querySelector('.scalebar i'), bar.mm);
}

const group3 = (n: number) => Math.round(n).toLocaleString('en-US').replace(/,/g, '\u202f'); // 43 000

/** A round ground length (1, 1.5, 2, 2.5, 3, 4, 5, 6, 8 × 10^k m) of at most 30 mm on the model. */
function scaleBar(mPerMm: number): { mm: number; label: string } {
  const max = 30 * mPerMm;
  const p = 10 ** Math.floor(Math.log10(max));
  const m = Math.max(...[1, 1.5, 2, 2.5, 3, 4, 5, 6, 8].map((k) => k * p).filter((v) => v <= max));
  return { mm: m / mPerMm, label: m >= 1000 ? `${m / 1000} km` : `${m} m` };
}

// ---------- view-only settings: size reference and print bed ----------

const refSelect = $<HTMLSelectElement>('reference');
const bedSelect = $<HTMLSelectElement>('bed');
for (const sel of [refSelect, bedSelect]) {
  const saved = store.get(sel.id);
  if (saved && [...sel.options].some((o) => o.value === saved)) sel.value = saved;
}

interface Bed {
  name: string;
  size: [number, number]; // usable area, mm
  x0: number; // bed x of the usable area's left edge
  nozzles: 1 | 2;
  towerMm: number; // kept free on the right for the prime tower (Bambu's default tower spot)
}

/** The selected printer: option values are "w×h" in mm, or an id with its own geometry. */
function bed(): Bed | null {
  const v = bedSelect.value;
  // H2D: the left nozzle reaches x 0–325, the right 25–350, so both reach x 25–325. Tower ≈60 mm + margin.
  if (v === 'h2d') return { name: 'H2D', size: [300, 320], x0: 25, nozzles: 2, towerMm: 70 };
  if (v === 'h2d-1') return { name: 'H2D', size: [325, 320], x0: 0, nozzles: 1, towerMm: 65 };
  const [w, h] = v.split('x').map(Number);
  if (!w || !h) return null;
  const name = bedSelect.selectedOptions[0].text.split(' · ')[0].replace(/^Bambu /, '');
  return { name, size: [w, h], x0: 0, nozzles: 1, towerMm: 65 };
}

/** Where the 3MF puts the model's centre (bed mm): centred, but shifted left so towerMm stays free on the
 *  right whenever the model allows it, and never past the usable area's left edge. Same orientation as exported. */
function placement(b: Bed) {
  const mw = grid ? grid.nx * grid.cellMm : 0, mh = grid ? grid.ny * grid.cellMm : 0;
  const [W, H] = b.size;
  const right = b.x0 + W;
  const cx = Math.max(b.x0 + mw / 2, Math.min(b.x0 + W / 2, right - b.towerMm - mw / 2));
  return {
    centre: [cx, H / 2] as [number, number],
    fits: mw <= W && mh <= H,
    towerRoom: cx + mw / 2 <= right - b.towerMm + 1e-6,
    offsetX: b.x0 + W / 2 - cx, // bed centre relative to the model centre
  };
}

function updateBed() {
  const b = bed();
  const pl = b && placement(b);
  const ok = !pl || (pl.fits && pl.towerRoom);
  viewer.setBed(b?.size ?? null, ok, pl?.offsetX ?? 0);
  $('bed-warning').textContent = pl && pl.fits
    ? `No room left for the prime tower: it needs ${b!.towerMm} mm free on the right`
    : 'Model is larger than the bed';
  $('bed-warning').hidden = ok || !grid;
  // Same warning where the user acts: next to the Export buttons.
  $('export-warning').textContent = $('bed-warning').textContent;
  $('export-warning').hidden = $('bed-warning').hidden;
  updatePlan();
}

// ---------- print plan: filament swaps on the selected printer ----------

const fmtH = (h: number) => (h < 1 ? `${Math.round(h * 60)} min` : `${h.toFixed(h < 10 ? 1 : 0)} h`);

function updatePlan() {
  const el = $('plan');
  el.hidden = !grid || !bodies.length;
  if (el.hidden) return;
  const b = bed();
  const nozzles = b?.nozzles ?? 1;
  const p = estimatePrint(bodies, 0.2, nozzles);
  const chips = (n: 'L' | 'R') =>
    [...p.nozzleOf].filter(([, m]) => m === n).sort(([a], [c]) => a - c)
      .map(([s]) => `<i class="dot" style="--c:${params.filaments.colors[s]}"></i>${s + 1}`).join(' ');
  const where = nozzles === 2 ? `<br>L: ${chips('L')} · R: ${chips('R') || '—'}` : '';
  $('plan-line').innerHTML = p.swaps
    ? `<b>${b?.name ?? 'Single nozzle'}</b> · ≈${p.swaps} filament swaps · ≈${Math.round(p.purgeG)} g purge · ≈+${fmtH(p.extraHours)}${where}`
    : `<b>${b?.name ?? 'Single nozzle'}</b> · Zero filament swaps${nozzles === 2 ? ' — nozzle switches only' : ''}.${where}`;
  const top = p.costliest[0];
  const saveH = top ? (top.swaps * p.extraHours) / p.swaps : 0;
  const f = params.filaments;
  const elev = params.colorBy === 'elevation';
  // Largest skin slot by triangles (not plinth/label): moving the whole land to the base filament reads oddly.
  const tris = new Map<number, number>();
  for (const bd of bodies)
    if (bd.name !== 'base' && bd.name !== 'label') tris.set((bd.extruder ?? 1) - 1, (tris.get((bd.extruder ?? 1) - 1) ?? 0) + bd.indices.length);
  const largest = [...tris].sort((a, c) => c[1] - a[1])[0]?.[0];
  const hint = $('plan-hint');
  hint.hidden =
    !top ||
    saveH < 0.5 || // only worth a line from half an hour on
    (elev && f.bandSlots.includes(top.slot)) || // bands are the point of elevation mode
    (nozzles === 1 && top.slot === largest);
  if (top)
    hint.textContent =
      elev && top.slot === f.classSlot[2]
        ? `Most purge: lakes (${top.layers} layers). Print lakes in their band colour to save ≈${fmtH(saveH)}.`
        : `Most purge: ${top.name} (${top.layers} layers). Put it on the base filament to save ≈${fmtH(saveH)}.`;
  $<HTMLButtonElement>('minimise-purge').hidden = !p.swaps;
}

/** H2D: 2 filaments, one per nozzle (plinth + path + water on one, land on the other). Single nozzle: 1, as any
 *  second filament swaps on most layers. The plan line then shows the result. */
$('minimise-purge').addEventListener('click', () => {
  const two = bed()?.nozzles === 2;
  setFilamentCount(two ? 2 : 1);
  if (!params.textures) $<HTMLInputElement>('textures').click(); // textures now carry the class detail
});

refSelect.addEventListener('change', () => {
  store.set('reference', refSelect.value);
  viewer.setReference(refSelect.value);
});
bedSelect.addEventListener('change', () => {
  store.set('bed', bedSelect.value);
  updateBed();
});
viewer.setReference(refSelect.value);

// ---------- track loading ----------

function dms(v: number, pos: string, neg: string) {
  const total = Math.round(Math.abs(v) * 60); // round total minutes first so 59.6′ carries into the degree
  return `${Math.floor(total / 60)}°${String(total % 60).padStart(2, '0')}′${v >= 0 ? pos : neg}`;
}

function loadError(text: string) {
  if (fetching) {
    // Abandon the running download so its progress can't overwrite this error; Generate resumes it.
    run++;
    fetching = false;
    genKey = '';
    $<HTMLButtonElement>('generate').disabled = false;
    updateStale();
    syncGenerate();
  }
  setStatus(text, 'error');
}

function loadTrack(xml: string, fileName: string) {
  try {
    const points = parseGpx(xml);
    if (points.length < 2) throw new Error('it has fewer than two track points');
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const name =
      doc.querySelector('trk > name, rte > name, metadata > name')?.textContent?.trim() ||
      fileName.replace(/\.gpx$/i, '');
    track = { id: ++trackCount, name, points };
    boundary = null;
    syncShape();
    $('track-name').textContent = `${name}, ${points.length.toLocaleString()} points`;
    const b: BBox = trackBBox(points, 0);
    $('map-title').textContent = name;
    $('map-coords').textContent = `${dms((b.north + b.south) / 2, 'N', 'S')}  ${dms((b.east + b.west) / 2, 'E', 'W')}`;
    $('cartouche').hidden = false;
    $('empty').hidden = true;
    $<HTMLInputElement>('label-text').placeholder = autoLabelText(name, points);
    clearModel();
    generate();
  } catch (e) {
    loadError(`Couldn't read ${fileName}: ${errMsg(e)}`);
  }
}

async function loadFile(file: File) {
  loadTrack(await file.text(), file.name);
}

// Sample presets: params not listed fall back to the defaults, so switching samples is repeatable.
const PRESET_KEYS = ['shape', 'rotationDeg', 'radiusKm', 'sizeMm', 'resolutionMm', 'reliefMm'] as const;
type Preset = { file: string; params: Partial<Pick<ModelParams, (typeof PRESET_KEYS)[number]>> };
// Every preset: Auto relief, elevation colours in 3 bands (defaultElevationFilaments(3)).
const SAMPLES: Record<string, Preset> = {
  'lac-blanc': { file: 'sample.gpx', params: { reliefMm: 30 } },
  // 69 km: smallest margin (rounded up) whose rectangle covers all of Corsica + ≥10 km of sea.
  gr20: { file: 'gr20.gpx', params: { shape: 'rectangle', rotationDeg: 0, sizeMm: 200, resolutionMm: 0.4, radiusKm: 69, reliefMm: 10 } },
};

function applyPreset(overrides: Preset['params']) {
  params.autoRelief = true;
  syncRelief();
  $<HTMLInputElement>('auto-relief').checked = true;
  params.colorBy = 'elevation';
  params.bandCount = 3;
  resetMapping();
  for (const k of PRESET_KEYS) {
    const v = overrides[k] ?? DEFAULT_PARAMS[k];
    if (k === 'shape') document.querySelector<HTMLButtonElement>(`[data-shape="${v}"]`)!.click();
    else {
      const input = document.querySelector<HTMLInputElement>(`[data-key="${k}"] input`)!;
      input.valueAsNumber = v as number;
      input.dispatchEvent(new Event('input'));
    }
  }
}

async function loadSample(id = 'lac-blanc') {
  const sample = SAMPLES[id];
  try {
    setStatus('Loading the sample track…');
    const res = await fetch(`${import.meta.env.BASE_URL}${sample.file}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xml = await res.text();
    applyPreset(sample.params);
    loadTrack(xml, sample.file);
  } catch (e) {
    loadError(`Couldn't load the sample track: ${errMsg(e)}`);
  }
}

$<HTMLInputElement>('file').addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  const f = input.files?.[0];
  input.value = ''; // so picking the same file again still fires change
  if (f) loadFile(f);
});
$<HTMLSelectElement>('sample').addEventListener('change', (e) => {
  const sel = e.target as HTMLSelectElement;
  loadSample(sel.value);
  sel.value = ''; // back to the "Load a sample" placeholder, so the same sample can be picked again
});
$('sample-2').addEventListener('click', () => loadSample());
$('generate').addEventListener('click', () => generate());
$('reset-view').addEventListener('click', () => viewer.reframe());

addEventListener('dragover', (e) => {
  e.preventDefault();
  document.body.classList.add('dragging');
});
addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) document.body.classList.remove('dragging');
});
addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('dragging');
  const f = e.dataTransfer?.files[0];
  if (f) loadFile(f);
});

// ---------- export ----------

function download(bytes: Uint8Array, ext: string, type: string): string {
  // Strip Latin accents and emoji variation selectors, keep any script's letters and digits (and their marks).
  const slug =
    (track?.name ?? '')
      .normalize('NFD')
      .replace(/[̀-ͯ︀-️]/g, '')
      .normalize('NFC')
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
      .replace(/^-|-$/g, '') || 'trail';
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: `${slug}.${ext}` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return a.download;
}

async function exportAs(kind: '3mf' | 'stl') {
  if (!grid) return;
  try {
    setStatus(kind === '3mf' ? 'Writing 3MF…' : 'Building single-colour mesh…');
    await tick();
    const b = bed();
    const name =
      kind === '3mf'
        ? download(export3MF(bodies, track?.name, b ? placement(b).centre : undefined), '3mf', 'model/3mf')
        : download(exportSTL([...buildBodies(grid, params, 'single'), ...(labelBody ? [labelBody] : [])]), 'stl', 'model/stl');
    setStatus(`Saved ${name} to your downloads.`, 'ok');
  } catch (e) {
    setStatus(`Export failed: ${errMsg(e)}`, 'error');
  }
}

$('export-3mf').addEventListener('click', () => exportAs('3mf'));
$('export-stl').addEventListener('click', () => exportAs('stl'));

// Name each panel section's controls after its heading, so "Width" is announced as part of "Track wall".
document.querySelectorAll<HTMLElement>('.panel .group').forEach((sec, i) => {
  const h = sec.querySelector('h2')!;
  h.id ||= `group-${i}`;
  sec.setAttribute('role', 'group');
  sec.setAttribute('aria-labelledby', h.id);
});

// ---------- contour motif ----------

for (const el of document.querySelectorAll<HTMLElement>('.contours')) {
  const seed = Number(el.dataset.seed);
  let d = '';
  for (let k = 1; k <= 16; k++) {
    let ring = '';
    for (let a = 0; a < 96; a++) {
      const t = (a / 96) * Math.PI * 2;
      // Scaled base shape + a wobble smaller than the ring spacing, so rings never cross.
      const r = k * 13 * (1 + 0.16 * Math.sin(3 * t + seed)) + 4.5 * Math.sin(5 * t - seed - k * 0.4);
      ring += `${a ? 'L' : 'M'}${(200 + r * Math.cos(t)).toFixed(1)},${(150 + r * 0.78 * Math.sin(t)).toFixed(1)}`;
    }
    d += ring + 'Z';
  }
  el.innerHTML = `<svg viewBox="0 0 400 300" preserveAspectRatio="xMidYMid slice"><path d="${d}"/></svg>`;
}
