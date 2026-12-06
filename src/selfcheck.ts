// Run: npx tsx src/selfcheck.ts — synthetic terrain → bodies → 3MF/STL, asserting watertight meshes.
import { strFromU8, unzipSync } from 'fflate';
import { export3MF, exportSTL } from './export';
import { trackDistance } from './gpx';
import { buildBodies } from './mesh';
import { buildModelGrid } from './model';
import { estimatePrint } from './printplan';
import { puzzleMasks } from './puzzle';
import { CLASS_NAMES, DEFAULT_PARAMS, defaultFilaments, TerrainClass as T, type Body, type ClassId, type GridSpec, type ModelGrid, type ModelParams } from './types';

// Local assert: node:assert has no types here (no @types/node installed).
function assert(ok: unknown, msg = 'assertion failed'): asserts ok {
  if (!ok) throw new Error(msg);
}
assert.equal = (a: unknown, b: unknown) => assert(a === b, `expected ${b}, got ${a}`);

/** Convex CCW outline in grid fractions: rotate pts, then stretch to touch all four grid sides. */
function outline(pts: number[][], rotDeg: number): number[] {
  const r = (rotDeg * Math.PI) / 180;
  const q = pts.map(([x, y]) => [x * Math.cos(r) - y * Math.sin(r), x * Math.sin(r) + y * Math.cos(r)]);
  const lo = [0, 1].map((a) => Math.min(...q.map((p) => p[a]))), hi = [0, 1].map((a) => Math.max(...q.map((p) => p[a])));
  return q.flatMap((p) => [0, 1].map((a) => (p[a] - lo[a]) / (hi[a] - lo[a])));
}
const ngon = (k: number, rot: number) => outline(Array.from({ length: k }, (_, q) => [Math.cos((2 * Math.PI * q) / k), Math.sin((2 * Math.PI * q) / k)]), rot);
const SHAPES: Record<string, number[]> = {
  circle: ngon(360, 0),
  hex17: ngon(6, 17),
  octagon: ngon(8, 22.5), // axis-aligned flats lie on the grid border
  rect30: outline([[-1.5, -1], [1.5, -1], [1.5, 1], [-1.5, 1]], 30),
  diamond: ngon(4, 0), // edges pass exactly through grid vertices
};

function synth(nx: number, ny: number, shape = [0, 0, 1, 0, 1, 1, 0, 1]) {
  const s = 60 / nx; // keep features the same relative size at any resolution
  const spec: GridSpec = { bbox: { south: 46, west: 7, north: 46.01, east: 7.015 }, nx, ny, widthM: nx * 100 * s, heightM: ny * 100 * s, cellMm: 0.4, outline: shape };
  const elev = new Float32Array((nx + 1) * (ny + 1));
  for (let j = 0; j <= ny; j++) {
    for (let i = 0; i <= nx; i++) {
      const u = i * s, v = j * s;
      let e = 1500 + 1500 * Math.exp(-((u - 20) ** 2 + (v - 20) ** 2) / 450); // hill above snowline
      if ((u - 48) ** 2 + (v - 30) ** 2 < 40) e = -30; // sea basin (deep enough to seed the sea flood fill)
      if (u > 38 && u < 46 && v < 15) e += (u - 38) * 150; // cliff
      elev[j * (nx + 1) + i] = e;
    }
  }
  const land = new Uint8Array(nx * ny), path = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const u = i * s, v = j * s, k = j * nx + i;
      land[k] = v < 10 && u < 30 ? T.Forest : u > 4 && u < 10 && v > 30 && v < 36 ? T.Water : u > 50 && v < 12 ? T.Urban : (i * 7 + j * 13) % 29 === 0 ? T.Forest : T.Ground;
      path[k] = +(Math.abs(u - v * 1.5) < 1.2);
    }
  }
  return { spec, elev, land, path };
}

function checkBody(b: Body): number {
  const p = b.positions, t = b.indices, n = p.length / 3;
  assert.equal(t.length % 3, 0);
  for (let i = 0; i < p.length; i++) assert(Number.isFinite(p[i]), `${b.name}: NaN`);
  for (let i = 2; i < p.length; i += 3) assert(p[i] >= 0, `${b.name}: z < 0`);
  const edges = new Set<number>();
  let vol = 0;
  for (let f = 0; f < t.length; f += 3) {
    const a = t[f], c = t[f + 1], d = t[f + 2];
    assert(a < n && c < n && d < n && a !== c && c !== d && a !== d, `${b.name}: bad tri ${f / 3}`);
    for (const [u, v] of [[a, c], [c, d], [d, a]]) {
      assert(!edges.has(u * n + v), `${b.name}: directed edge ${u}->${v} repeated`);
      edges.add(u * n + v);
    }
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = [p[a * 3], p[a * 3 + 1], p[a * 3 + 2], p[c * 3], p[c * 3 + 1], p[c * 3 + 2], p[d * 3], p[d * 3 + 1], p[d * 3 + 2]];
    vol += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
  }
  for (const e of edges) assert(edges.has((e % n) * n + Math.floor(e / n)), `${b.name}: open/inconsistent edge`);
  assert(vol > 0, `${b.name}: volume ${vol}`);
  return vol;
}

function checkExports(bodies: Body[]) {
  const tris = bodies.reduce((s, b) => s + b.indices.length / 3, 0);
  const files = unzipSync(export3MF(bodies, 'selfcheck'));
  assert(files['[Content_Types].xml'] && files['_rels/.rels']);
  const xml = strFromU8(files['3D/3dmodel.model']);
  assert.equal(xml.split('<object ').length - 1, bodies.length + 1);
  assert.equal(xml.split('<component ').length - 1, bodies.length);
  assert.equal(xml.split('<triangle ').length - 1, tris);
  assert.equal(exportSTL(bodies).length, 84 + 50 * tris);
  const ext = [...strFromU8(files['Metadata/model_settings.config']).matchAll(/<part [^]*?key="extruder" value="(\d+)"/g)].map((m) => +m[1]);
  assert.equal(ext.join(), bodies.map((b, m) => b.extruder ?? m + 1).join());
}

// Multi: every skin vertex is either on the core top (bottom) or ≥ 0.4mm above it (top).
function checkSkins(bodies: Body[]) {
  const [core, ...skins] = bodies;
  assert.equal(core.name, 'base');
  const coreTop = new Map<string, number>();
  for (let k = 0; k < core.positions.length; k += 3)
    if (core.positions[k + 2] > 0) coreTop.set(core.positions[k] + ',' + core.positions[k + 1], core.positions[k + 2]);
  for (const b of skins) {
    let bottoms = 0;
    for (let k = 0; k < b.positions.length; k += 3) {
      const cz = coreTop.get(b.positions[k] + ',' + b.positions[k + 1]), sz = b.positions[k + 2];
      assert(cz !== undefined, `${b.name}: vertex not over the core`);
      if (sz === cz) bottoms++;
      else assert(sz >= cz + 0.4 - 1e-4, `${b.name}: skin ${sz - cz}mm thick`);
    }
    assert(bottoms * 2 === b.positions.length / 3, `${b.name}: bottom verts don't match core`);
  }
}

// Footprint: no vertex outside the outline (1e-6 + float32 rounding), bottom area = polygon area.
// Footprint: no vertex outside the outline (1e-6 + float32 rounding), bottom area = polygon area
// (skins: summed; height slabs: band faces lying on the plinth top).
// Masked (concave / land-only) footprints: no outline to test against, so skins / band floors must match the base.
function checkFootprint(grid: ModelGrid, bodies: Body[], slabBase?: number) {
  const o = grid.outline, n = o.length / 2;
  let A = 0;
  for (let k = 0; k < n; k++) A += (o[2 * k] * o[(2 * k + 3) % (2 * n)] - o[(2 * k + 2) % (2 * n)] * o[2 * k + 1]) / 2;
  const down = (b: Body) => {
    let s = 0;
    const p = b.positions, t = b.indices;
    for (let f = 0; f < t.length; f += 3) {
      const [a, c, d] = [t[f] * 3, t[f + 1] * 3, t[f + 2] * 3];
      if (slabBase !== undefined && b.name !== 'base' && ![a, c, d].every((v) => Math.abs(p[v + 2] - slabBase) < 1e-5)) continue;
      s += Math.max(0, -((p[c] - p[a]) * (p[d + 1] - p[a + 1]) - (p[d] - p[a]) * (p[c + 1] - p[a + 1])) / 2);
    }
    return s;
  };
  if (grid.mask) A = down(bodies[0]);
  for (const b of grid.mask ? [] : bodies) {
    for (let v = 0; v < b.positions.length; v += 3) {
      const x = b.positions[v], y = b.positions[v + 1], tol = 1e-6 + 6e-8 * (Math.abs(x) + Math.abs(y));
      for (let k = 0; k < n; k++) {
        const ax = o[2 * k], ay = o[2 * k + 1], bx = o[(2 * k + 2) % (2 * n)], by = o[(2 * k + 3) % (2 * n)];
        assert(((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / Math.hypot(bx - ax, by - ay) >= -tol, `${b.name}: vertex (${x},${y}) outside outline`);
      }
    }
  }
  const near = (a: number) => Math.abs(a - A) < 1e-4 * A;
  assert(near(down(bodies[0])), `${bodies[0].name}: bottom area ${down(bodies[0])} vs outline ${A}`);
  if (bodies.length > 1) assert(near(bodies.slice(1).reduce((s, b) => s + down(b), 0)), 'skin footprints != outline area');
}

// Height slabs: band k's vertices lie in [E_k, E_k+1]; on each inner plane, band k's cap (up) and
// band k+1's floor (down) have equal area and opposite orientation.
function checkSlabs(grid: ModelGrid, params: ModelParams, bodies: Body[]) {
  const E = [params.baseMm, ...grid.bandEdgesZ.slice(1, -1), Infinity];
  const band = new Map(bodies.filter((b) => b.name.startsWith('band ')).map((b) => [+b.name.split(' ')[1] - 1, b]));
  assert.equal(band.size, E.length - 1);
  const planeArea = (b: Body, z: number) => {
    let s = 0;
    const p = b.positions, t = b.indices;
    for (let f = 0; f < t.length; f += 3) {
      const [a, c, d] = [t[f] * 3, t[f + 1] * 3, t[f + 2] * 3];
      if ([a, c, d].every((v) => Math.abs(p[v + 2] - z) < 1e-5)) s += ((p[c] - p[a]) * (p[d + 1] - p[a + 1]) - (p[d] - p[a]) * (p[c + 1] - p[a + 1])) / 2;
    }
    return s;
  };
  for (const [k, b] of band) {
    for (let i = 2; i < b.positions.length; i += 3) {
      const z = b.positions[i], tol = 1e-6 + 6e-8 * z;
      assert(z >= E[k] - tol && z <= E[k + 1] + tol, `${b.name}: z ${z} outside slab [${E[k]}, ${E[k + 1]}]`);
    }
    if (k + 1 < band.size) {
      const up = planeArea(b, E[k + 1]), down = planeArea(band.get(k + 1)!, E[k + 1]);
      assert(up > 0 && Math.abs(up + down) < 1e-4 * up, `plane ${k + 1}: cap ${up} vs floor ${down}`);
    }
  }
}

function run(label: string, grid: ModelGrid, params: ModelParams, mode: 'multi' | 'single') {
  const all = buildBodies(grid, params, mode);
  const bodies = all.filter((b) => b.name !== 'track wall'); // the wall overlaps the tiling bodies: checked alone
  if (mode === 'single') assert.equal(bodies.length, 1);
  for (const b of all) {
    const vol = checkBody(b);
    console.log(`${label.padEnd(16)} ${b.name.padEnd(8)} verts=${b.positions.length / 3} tris=${b.indices.length / 3} vol=${vol.toFixed(1)}mm³`);
  }
  const slab = mode === 'multi' && params.colorBy === 'elevation' && grid.bandEdgesZ.length > 1;
  if (mode === 'multi' && !slab) checkSkins(bodies);
  if (slab) checkSlabs(grid, params, bodies);
  checkFootprint(grid, bodies, slab ? params.baseMm : undefined);
  checkExports(all);
  return all;
}

const { spec, elev, land, path } = synth(60, 40);
// Land-cover colouring with a fixed, linear exaggeration: the legacy checks below rely on both.
const params: ModelParams = { ...DEFAULT_PARAMS, colorBy: 'landcover', autoRelief: false, softenM: 0, detailMm: 0, snowlineM: 2500, filaments: defaultFilaments(4) };
const grid = buildModelGrid(spec, elev, land, path, params);
const present = new Set(grid.classes);
for (const c of [T.Ground, T.Forest, T.Water, T.Rock, T.Snow, T.Urban, T.Path, T.Sea]) assert(present.has(c), `class ${c} missing`);
for (const textures of [true, false]) {
  const p = { ...params, textures };
  for (const mode of ['multi', 'single'] as const) run(`${mode}/tex=${textures}`, grid, p, mode);
}
for (const skinMm of [0.4, 20]) run(`multi/skin=${skinMm}`, grid, { ...params, skinMm }, 'multi'); // thin skin; core flat at plinth

for (const [name, shape] of Object.entries(SHAPES)) {
  const g = buildModelGrid({ ...spec, outline: shape }, elev, land, path, params);
  for (const mode of ['multi', 'single'] as const) run(`${name}/${mode}`, g, params, mode);
}

// Filament slots: base + one skin per used slot, extruder = slot + 1, colour/name follow the slot.
const custom = defaultFilaments(9);
custom.classSlot[T.Rock] = custom.classSlot[T.Snow] = custom.classSlot[T.Forest]; // forest+rock+snow share
const classId = (name: string) => +Object.entries(CLASS_NAMES).find(([, v]) => v === name)![0] as ClassId;
for (const [label, fil] of [['fil1', defaultFilaments(1)], ['fil2', defaultFilaments(2)], ['fil4', defaultFilaments(4)], ['fil9', defaultFilaments(9)], ['custom', custom]] as const) {
  const p = { ...params, filaments: fil };
  const bodies = run(label, buildModelGrid(spec, elev, land, path, p), p, 'multi');
  assert.equal(bodies.length, new Set([...grid.classes].map((c) => fil.classSlot[c as ClassId])).size + 1);
  assert.equal(bodies[0].extruder, fil.baseSlot + 1);
  for (const b of bodies.slice(1)) {
    const slots = new Set(b.name.split('+').map((n) => fil.classSlot[classId(n)]));
    assert(slots.size === 1 && b.extruder === [...slots][0] + 1 && b.color === fil.colors[b.extruder - 1], `${label}: ${b.name} slot/extruder/colour`);
  }
}

// Textures survive merging: in the shared sage body, forest vertices move by ~the forest bump amplitude
// when textures toggle, plain ground vertices don't move.
{
  const fil = defaultFilaments(4), slot = fil.classSlot[T.Forest];
  assert.equal(slot, fil.classSlot[T.Ground]);
  const pick = (textures: boolean) => buildBodies(grid, { ...params, filaments: fil, textures }, 'multi').find((b) => b.extruder === slot + 1)!;
  const on = pick(true), flat = pick(false), { nx, ny, cellMm: c } = grid;
  assert.equal(on.positions.length, flat.positions.length);
  const maxDiff = { [T.Ground]: 0, [T.Forest]: 0 } as Record<number, number>;
  for (let k = 0; k < on.positions.length; k += 3) {
    const vi = Math.round(on.positions[k] / c), vj = ny - Math.round(on.positions[k + 1] / c);
    if (vi < 1 || vj < 1 || vi >= nx || vj >= ny) continue;
    const cl = [grid.classes[(vj - 1) * nx + vi - 1], grid.classes[(vj - 1) * nx + vi], grid.classes[vj * nx + vi - 1], grid.classes[vj * nx + vi]];
    if (cl.some((x) => x !== cl[0]) || !(cl[0] in maxDiff)) continue;
    maxDiff[cl[0]] = Math.max(maxDiff[cl[0]], Math.abs(on.positions[k + 2] - flat.positions[k + 2]));
  }
  assert(maxDiff[T.Forest] > 0.2 && maxDiff[T.Ground] < 1e-6, `texture diff forest ${maxDiff[T.Forest]} ground ${maxDiff[T.Ground]}`);
  console.log(`shared body ${on.name}: forest texture Δ ${maxDiff[T.Forest].toFixed(3)}mm, ground Δ ${maxDiff[T.Ground]}`);
}

// Disabled classes collapse into Ground.
const noForest = buildModelGrid(spec, elev, land, path, { ...params, enabled: { ...params.enabled, 1: false, 6: false } });
assert(!noForest.classes.includes(T.Forest) && !noForest.classes.includes(T.Path));

// Disabled Sea merges into Water, or Ground when Water is off too.
{
  const seaCells = [...grid.classes.keys()].filter((k) => grid.classes[k] === T.Sea);
  const g1 = buildModelGrid(spec, elev, land, path, { ...params, enabled: { ...params.enabled, 7: false } });
  assert(seaCells.every((k) => g1.classes[k] === T.Water), 'disabled sea != water');
  const g2 = buildModelGrid(spec, elev, land, path, { ...params, enabled: { ...params.enabled, 2: false, 7: false } });
  assert(seaCells.every((k) => g2.classes[k] === T.Ground), 'disabled sea+water != ground');
}

// Sea clamp: −2000 m bathymetry must not lower minElev; the coast stays at ≈ base + minTerrain.
{
  const nx = 20, ny = 10;
  const se = new Float32Array((nx + 1) * (ny + 1)).map((_, k) => { const i = k % (nx + 1); return i <= 9 ? -2000 : 10 * (i - 9); });
  const g = buildModelGrid({ ...spec, nx, ny, widthM: nx * 100, heightM: ny * 100, cellMm: 1 }, se, new Uint8Array(nx * ny), new Uint8Array(nx * ny), params);
  const z0 = params.baseMm + params.minTerrainMm, s = (1 / 100) * params.exaggeration;
  assert.equal(g.classes[0], T.Sea);
  assert(Math.abs(g.z[0] - z0) < 1e-5, `sea z ${g.z[0]} != ${z0}`);
  assert(Math.abs(g.z[10] - z0) < 1e-5, `shore z ${g.z[10]} not at sea level`); // the sea is flat up to its shore
  assert(Math.abs(g.z[11] - (z0 + 20 * s)) < 1e-5, `coast z ${g.z[11]} not ≈ base+minTerrain`);
}

// Sea vs polder (QA-02): polder −5 m | dike +3 m | 0 m fringe | sea −30 m, left to right.
{
  const nx = 20, ny = 10;
  const pe = new Float32Array((nx + 1) * (ny + 1)).map((_, k) => { const i = k % (nx + 1); return i <= 8 ? -5 : i <= 11 ? 3 : i <= 15 ? 0 : -30; });
  const ps: GridSpec = { ...spec, nx, ny, widthM: nx * 100, heightM: ny * 100, cellMm: 1 };
  const g = buildModelGrid(ps, pe, new Uint8Array(nx * ny), new Uint8Array(nx * ny), params);
  for (let k = 0; k < nx * ny; k++) {
    const i = k % nx;
    if (i <= 7) assert(g.classes[k] !== T.Water && g.classes[k] !== T.Sea, `polder cell ${i} is water`);
    if (i >= 13) assert.equal(g.classes[k], T.Sea);
  }
}

// Checkerboard: every interior vertex is a diagonal-only pinch.
{
  const fil = defaultFilaments(9); // ground and forest on their own slots, so pinches occur
  const classes = new Uint8Array(30).map((_, k) => ((k % 6) + Math.floor(k / 6)) % 2);
  const slots = classes.map((c) => fil.classSlot[c as ClassId]);
  const cb: ModelGrid = { nx: 6, ny: 5, cellMm: 0.4, z: new Float32Array(42).fill(8), classes, slots, exaggeration: 1, peakExaggeration: 1, detailGain: 1, bandEdgesM: [], bandEdgesZ: [], outline: Float64Array.of(0, 0, 2.4, 0, 2.4, 2, 0, 2), mask: null };
  run('checkerboard', cb, { ...params, filaments: fil }, 'multi');
}

// Elevation colouring (the default): one body per used slot; land cells follow their band.
{
  const E: ModelParams = { ...DEFAULT_PARAMS, snowlineM: 2500 };
  const g = buildModelGrid(spec, elev, land, path, E);
  const { bandSlots } = E.filaments, e = g.bandEdgesM;
  for (const mode of ['multi', 'single'] as const) {
    const bodies = run(`elev/${mode}`, g, E, mode);
    if (mode === 'multi') assert.equal(bodies.length, new Set(g.slots).size + 1);
  }
  run('elev/circle', buildModelGrid({ ...spec, outline: SHAPES.circle }, elev, land, path, E), E, 'multi');
  let n = 0, hit = 0;
  for (let j = 0; j < spec.ny; j++)
    for (let i = 0; i < spec.nx; i++) {
      const k = j * spec.nx + i, c = g.classes[k], v = j * (spec.nx + 1) + i;
      if (c === T.Path || c === T.Water || c === T.Sea) continue;
      const mean = (elev[v] + elev[v + 1] + elev[v + spec.nx + 1] + elev[v + spec.nx + 2]) / 4;
      let b = 0;
      while (b < e.length - 2 && mean >= e[b + 1]) b++;
      n++, (hit += +(g.slots[k] === bandSlots[b]));
    }
  assert(hit / n > 0.95, `only ${hit}/${n} land cells in their band`);
  for (let b = 1; b < e.length; b++) assert(e[b] > e[b - 1], `band edges not increasing: ${e}`);
  for (const x of e.slice(1, -1)) assert(x % 50 === 0, `inner band edge ${x} not rounded`);
}

// Track wall (the synth path runs corner to corner): watertight in every mode and puzzle piece, last body; its top
// never under half height over the land along the line, ≈ full height on the smooth hill; GPS jitter smoothed out.
{
  const { bbox, nx, ny, cellMm } = spec, vx = nx + 1, c = 20 * vx + 30; // (30, 20) lies on the line
  const line = (n: number, jitter: number) =>
    Array.from({ length: n + 1 }, (_, k) => ({ lat: bbox.north - ((bbox.north - bbox.south) * k) / n, lon: bbox.west + ((bbox.east - bbox.west) * k) / n + jitter * (k % 2 ? 1 : -1) }));
  const dist = trackDistance(line(1, 0), bbox, nx, ny, cellMm, 0.8, 0.8);
  assert(dist[c] < 1e-6 && dist[0] < 1e-6 && dist[nx] === Math.fround(0.8 + 2 * cellMm), 'track distance field');
  const jag = trackDistance(line(240, ((bbox.east - bbox.west) / nx) * 0.3), bbox, nx, ny, cellMm, 0.8, 0.8); // ±0.12 mm zigzag every 0.1 mm
  assert(jag[c] < 0.03, `jitter not smoothed: ${jag[c]} mm off the line`);
  const withTrack = (g: ModelGrid) => ({ ...g, trackDist: dist });
  const pz = { ...DEFAULT_PARAMS, puzzlePieces: 4 }, walls = buildBodies(withTrack(buildModelGrid(spec, elev, land, path, pz)), pz, 'multi').filter((b) => b.name === 'track wall');
  assert(walls.length > 1 && walls.every((b) => checkBody(b) > 0), 'puzzle: one closed wall per piece the track crosses');
  for (const P of [params, { ...DEFAULT_PARAMS, snowlineM: 2500 }]) {
    const g = withTrack(buildModelGrid(spec, elev, land, path, P));
    for (const mode of ['multi', 'single'] as const) {
      const bodies = run(`wall/${P.colorBy}/${mode}`, g, P, mode);
      const wall = bodies.at(-1)!, q = wall.positions, top = new Map<string, number>();
      assert(wall.name === 'track wall' && wall.extruder === P.filaments.classSlot[T.Path] + 1, 'wall body last, track slot');
      for (let k = 0; k < q.length; k += 3) {
        const key = Math.round(q[k] / cellMm) + ',' + Math.round(ny - q[k + 1] / cellMm);
        if (Math.abs(q[k] / cellMm - Math.round(q[k] / cellMm)) < 1e-4) top.set(key, Math.max(top.get(key) ?? -Infinity, q[k + 2]));
      }
      for (let jj = 0; jj <= ny; jj += 2) {
        const v = jj * vx + 1.5 * jj, t = top.get(1.5 * jj + ',' + jj)!;
        assert(t >= g.z[v] + P.pathRaiseMm / 2 - 1e-3, `wall top ${t - g.z[v]} mm over the land at (${1.5 * jj}, ${jj})`);
      }
      assert(Math.abs(top.get('30,20')! - g.z[c] - P.pathRaiseMm) < 0.15, `wall top ${top.get('30,20')! - g.z[c]} mm over the hill`);
    }
  }
}

// Stream vs lake, auto relief and band edges on a 1000→1800 m ramp.
{
  const nx = 40, ny = 24, vx = nx + 1;
  const ramp = new Float32Array(vx * (ny + 1)).map((_, k) => {
    const i = k % vx, j = (k - i) / vx;
    if (i >= 25 && i <= 36 && j >= 8 && j <= 20) return 1500; // flat lake basin, 4 × 4.4 mm
    if (i >= 5 && i <= 10 && j >= 12 && j <= 17) return 1100; // flat pond, 1.6 mm: too small for blue
    return 1000 + 20 * i;
  });
  const rl = new Uint8Array(nx * ny).map((_, k) => {
    const i = k % nx, j = (k - i) / nx;
    const lake = i >= 26 && i <= 35 && j >= 9 && j <= 19, pond = i >= 6 && i <= 9 && j >= 13 && j <= 16;
    return j === 2 || j === 3 || lake || pond ? T.Water : T.Ground;
  });
  const rs: GridSpec = { ...spec, nx, ny, widthM: nx * 30, heightM: ny * 30, cellMm: 0.4, outline: [0, 0, 1, 0, 1, 1, 0, 1] };
  const E: ModelParams = { ...DEFAULT_PARAMS };
  const g = buildModelGrid(rs, ramp, rl, new Uint8Array(nx * ny), E);
  const { classSlot, bandSlots } = E.filaments;
  for (let i = 0; i < nx; i++) assert(g.classes[2 * nx + i] === T.Water && bandSlots.includes(g.slots[2 * nx + i]), `stream cell ${i} not in a band slot`);
  let lake = 0, pond = 0; // cleanup rounds corners off; count what remains
  for (let j = 9; j <= 19; j++)
    for (let i = 26; i <= 35; i++) if (g.classes[j * nx + i] === T.Water) lake++, assert.equal(g.slots[j * nx + i], classSlot[T.Water]);
  for (let j = 13; j <= 16; j++)
    for (let i = 6; i <= 9; i++) if (g.classes[j * nx + i] === T.Water) pond++, assert(bandSlots.includes(g.slots[j * nx + i]), 'tiny pond got the water slot');
  assert(lake >= 80 && pond >= 4, `lake ${lake} / pond ${pond} cells`);
  const zr = Math.max(...g.z) - Math.min(...g.z);
  assert(Math.abs(zr - E.reliefMm) <= 0.05, `auto relief ${zr} mm, want ${E.reliefMm}`);
  // relief curve: the even ramp rises steeper at the bottom than at the top, by 1 + 800/softenM; 0 = linear
  const rise = (gg: typeof g, i: number) => gg.z[i + 1] - gg.z[i]; // row 0, outside lake and pond
  const cv = buildModelGrid(rs, ramp, rl, new Uint8Array(nx * ny), { ...E, detailMm: 0 });
  assert(Math.abs(rise(cv, 0) / rise(cv, nx - 1) - (1 + 800 / E.softenM)) < 0.05, 'relief curve slope ratio');
  const lin = buildModelGrid(rs, ramp, rl, new Uint8Array(nx * ny), { ...E, softenM: 0, detailMm: 0 });
  assert(Math.abs(rise(lin, 0) - rise(lin, nx - 1)) < 1e-4 && lin.peakExaggeration === lin.exaggeration, 'softenM 0 not linear');
  assert.equal(g.bandEdgesM.join(), '1000,1250,1550,1800');
  run('ramp/elev', g, E, 'multi');
  const flatish = buildModelGrid(rs, ramp.map((_, k) => 1000 + 0.001 * (k % vx)), rl, new Uint8Array(nx * ny), E);
  assert.equal(flatish.exaggeration, 20);
  assert.equal(buildModelGrid(rs, ramp.map(() => 500), rl, new Uint8Array(nx * ny), E).exaggeration, E.exaggeration);
}

// Detail depth: on a ramp with shallow (~0.2 mm RMS) 4 mm ridges and 1.2 mm ripples, the ridges (printable detail) get
// lifted toward detailMm, more for a deeper target, while the ripples (finer than ~2 nozzle widths) are not.
{
  const nx = 120, ny = 40, vx = nx + 1, cellMm = 0.4;
  const e = new Float32Array(vx * (ny + 1)).map((_, k) => {
    const i = k % vx;
    return 1000 + 3 * i + 12 * Math.sin((2 * Math.PI * i) / 10) + 3 * Math.sin((2 * Math.PI * i) / 3);
  });
  const ds: GridSpec = { ...spec, nx, ny, widthM: nx * 30, heightM: ny * 30, cellMm, outline: [0, 0, 1, 0, 1, 1, 0, 1] };
  const none = new Uint8Array(nx * ny);
  const amp = (g: ModelGrid, period: number) => { // amplitude of one sinusoid in row 20, from first differences over 60 cells
    let re = 0, im = 0;
    for (let i = 30; i < 90; i++) {
      const d = g.z[20 * vx + i + 1] - g.z[20 * vx + i], w = (2 * Math.PI * i) / period;
      (re += d * Math.cos(w)), (im += d * Math.sin(w));
    }
    return Math.hypot(re, im) / 30 / (2 * Math.sin(Math.PI / period));
  };
  const flat = buildModelGrid(ds, e, none, none, { ...DEFAULT_PARAMS, detailMm: 0 });
  const deep = buildModelGrid(ds, e, none, none, DEFAULT_PARAMS);
  const less = buildModelGrid(ds, e, none, none, { ...DEFAULT_PARAMS, detailMm: 0.3 });
  const r0 = amp(flat, 10), r1 = amp(less, 10), r2 = amp(deep, 10);
  assert(flat.detailGain === 1 && r1 > 1.3 * r0 && r2 > 1.1 * r1, `ridge depth ${r0} → ${r1} → ${r2} mm`);
  assert(Math.abs(amp(deep, 3) / amp(flat, 3) - 1) < 0.15, `ripples changed ${amp(flat, 3)} → ${amp(deep, 3)} mm`);
}

// Concave drawn boundary (5-point star): marching-squares clip, per-cell floors, watertight, area ≈ the polygon's.
{
  const star = Array.from({ length: 10 }, (_, q) => {
    const a = Math.PI / 2 + (q * Math.PI) / 5, r = q % 2 ? 0.4 : 1;
    return [0.5 + 0.5 * r * Math.cos(a), 0.5 + 0.5 * r * Math.sin(a)];
  });
  const lo = [0, 1].map((a) => Math.min(...star.map((p) => p[a]))), hi = [0, 1].map((a) => Math.max(...star.map((p) => p[a])));
  const shape = star.flatMap((p) => [0, 1].map((a) => (p[a] - lo[a]) / (hi[a] - lo[a])));
  const E: ModelParams = { ...DEFAULT_PARAMS, snowlineM: 2500 };
  for (const [tag, P] of [['star/lc', params], ['star/elev', E]] as const) {
    const g = buildModelGrid({ ...spec, outline: shape }, elev, land, path, P);
    assert(g.mask, 'concave outline without a mask');
    for (const mode of ['multi', 'single'] as const) {
      const b = run(`${tag}/${mode}`, g, P, mode)[0];
      let A = 0, o = g.outline;
      for (let k = 0; k < o.length; k += 2) A += (o[k] * o[(k + 3) % o.length] - o[(k + 2) % o.length] * o[k + 1]) / 2;
      let down = 0;
      for (let f = 0; f < b.indices.length; f += 3) {
        const [a, c, d] = [b.indices[f] * 3, b.indices[f + 1] * 3, b.indices[f + 2] * 3], p = b.positions;
        if (p[a + 2] === 0 && p[c + 2] === 0 && p[d + 2] === 0) down -= ((p[c] - p[a]) * (p[d + 1] - p[a + 1]) - (p[d] - p[a]) * (p[c + 1] - p[a + 1])) / 2;
      }
      assert(Math.abs(down - A) < 0.02 * A, `${tag}: star footprint ${down} vs polygon ${A}`);
    }
  }
}

// Land only: an island (with a deep enclosed lagoon) the track crosses, an islet it doesn't, open sea around.
{
  const nx = 80, ny = 60, vx = nx + 1;
  const e = new Float32Array(vx * (ny + 1)).map((_, k) => {
    const i = k % vx, j = (k - i) / vx;
    const island = 400 - 12 * Math.hypot(i - 30, j - 30), islet = 50 - 20 * Math.hypot(i - 68, j - 12);
    if (Math.hypot(i - 26, j - 30) < 4) return -40; // lagoon, deeper than −10 m: sea-like, but enclosed
    return Math.max(island, islet, -50);
  });
  const none = new Uint8Array(nx * ny), trk = new Uint8Array(nx * ny).map((_, k) => +(Math.floor(k / nx) === 30 && k % nx > 15 && k % nx < 45));
  const ls: GridSpec = { ...spec, nx, ny, widthM: nx * 100, heightM: ny * 100, cellMm: 0.4, outline: [0, 0, 1, 0, 1, 1, 0, 1] };
  const at = (g: ModelGrid, i: number, j: number) => g.mask![j * vx + i];
  for (const [tag, P] of [['land/lc', { ...params, landOnly: true }], ['land/elev', { ...DEFAULT_PARAMS, landOnly: true }]] as const) {
    const g = buildModelGrid(ls, e, none, trk, P);
    assert(at(g, 30, 30) > 0 && at(g, 26, 30) > 0, 'island or its lagoon dropped');
    assert(at(g, 68, 12) < 0 && at(g, 2, 2) < 0, 'islet or sea kept');
    assert(!g.classes.includes(T.Sea), 'land only left sea cells');
    for (const mode of ['multi', 'single'] as const) run(`${tag}/${mode}`, g, P, mode);
  }
  const g = buildModelGrid(ls, e, none, none, { ...params, landOnly: true }); // no track: the largest piece
  assert(at(g, 30, 30) > 0 && at(g, 68, 12) < 0, 'no-track land only did not keep the largest piece');
  assert(buildModelGrid(ls, e, none, trk, params).mask === null, 'rectangle without land only got a mask');
}

// Puzzle: cut from whatever the footprint leaves (rectangle, circle, concave star, a land-only island), about as many
// pieces as asked, each one connected solid; watertight, never sharing a grid vertex, the gap between them, one 3MF
// object per piece.
{
  const s = synth(120, 80);
  const star = Array.from({ length: 10 }, (_, q) => {
    const a = Math.PI / 2 + (q * Math.PI) / 5, r = q % 2 ? 0.45 : 1;
    return [0.5 + 0.5 * r * Math.cos(a), 0.5 + 0.5 * r * Math.sin(a)];
  });
  const lo = [0, 1].map((a) => Math.min(...star.map((p) => p[a]))), hi = [0, 1].map((a) => Math.max(...star.map((p) => p[a])));
  const starShape = star.flatMap((p) => [0, 1].map((a) => (p[a] - lo[a]) / (hi[a] - lo[a])));
  // an island (off-centre, a bay cut into it) in open sea, crossed by the track
  const inx = 200, iny = 150, ivx = inx + 1;
  const isle = {
    spec: { ...s.spec, nx: inx, ny: iny, widthM: inx * 100, heightM: iny * 100, outline: [0, 0, 1, 0, 1, 1, 0, 1] },
    elev: new Float32Array(ivx * (iny + 1)).map((_, k) => {
      const i = k % ivx, j = (k - i) / ivx;
      return Math.hypot(i - 130, j - 60) < 18 ? -50 : Math.max(-50, 300 - 6 * Math.hypot(i - 110, j - 80));
    }),
    land: new Uint8Array(inx * iny),
    path: new Uint8Array(inx * iny).map((_, k) => +(Math.floor(k / inx) === 80 && k % inx > 80 && k % inx < 140)),
  };
  const cases = [
    ['puzzle/rect/elev', s, s.spec, { ...DEFAULT_PARAMS, puzzlePieces: 6 }, 0],
    ['puzzle/rect/lc', s, s.spec, { ...params, puzzlePieces: 6 }, 0],
    ['puzzle/circle', s, { ...s.spec, outline: SHAPES.circle }, { ...DEFAULT_PARAMS, puzzlePieces: 9 }, 2],
    ['puzzle/star', s, { ...s.spec, outline: starShape }, { ...DEFAULT_PARAMS, puzzlePieces: 8 }, 2],
    ['puzzle/island', isle, isle.spec, { ...DEFAULT_PARAMS, landOnly: true, puzzlePieces: 8 }, 2],
  ] as const;
  for (const [tag, src, sp, P, slack] of cases) {
    const g = buildModelGrid(sp, src.elev, src.land, src.path, P);
    const masks = puzzleMasks(g, P.puzzlePieces, P.puzzleGapMm);
    assert(Math.abs(masks.length - P.puzzlePieces) <= slack, `${tag}: ${masks.length} pieces for ${P.puzzlePieces}`);
    const vx = g.nx + 1;
    masks.forEach((f, k) => {
      // one 8-connected solid per piece
      const seen = new Uint8Array(f.length);
      let parts = 0;
      const sizes: number[] = [];
      for (let v0 = 0; v0 < f.length; v0++) {
        if (f[v0] <= 0 || seen[v0]) continue;
        parts++;
        sizes.push(0);
        const st = [v0];
        seen[v0] = 1;
        while (st.length) {
          const v = st.pop()!, i = v % vx, j = (v - i) / vx;
          sizes[sizes.length - 1]++;
          for (let dj = -1; dj <= 1; dj++)
            for (let di = -1; di <= 1; di++) {
              const ii = i + di, jj = j + dj, u = jj * vx + ii;
              if (ii >= 0 && jj >= 0 && ii <= g.nx && jj <= g.ny && f[u] > 0 && !seen[u]) (seen[u] = 1), st.push(u);
            }
        }
      }
      assert(parts === 1, `${tag}: piece ${k} in ${parts} parts (${sizes})`);
    });
    for (let v = 0; v < g.mask!.length; v++) assert(masks.filter((f) => f[v] > 0).length <= (g.mask![v] > 0 ? 1 : 0), `${tag}: vertex ${v} in two pieces or outside`);
    const full = run(`${tag}/whole`, g, { ...P, puzzlePieces: 0 }, 'multi');
    for (const mode of ['multi', 'single'] as const) {
      const bodies = buildBodies(g, P, mode);
      const pieces = new Set(bodies.map((b) => b.piece));
      assert.equal(pieces.size, masks.length);
      let vol = 0;
      for (const b of bodies) vol += checkBody(b);
      if (mode === 'multi') {
        const whole = full.reduce((t, b) => t + checkBody(b), 0);
        assert(vol < whole && vol > 0.85 * whole, `${tag}: pieces hold ${vol} of ${whole} mm³`);
        // together the pieces reach the uncut model's outer edges (the cut must not shrink the footprint)
        const box = (bs: Body[]) => bs.reduce((q, b) => { for (let i = 0; i < b.positions.length; i += 3) (q[0] = Math.min(q[0], b.positions[i])), (q[1] = Math.max(q[1], b.positions[i])), (q[2] = Math.min(q[2], b.positions[i + 1])), (q[3] = Math.max(q[3], b.positions[i + 1])); return q; }, [Infinity, -Infinity, Infinity, -Infinity]);
        const [bw, bp] = [box(full), box(bodies)];
        const tol = tag === 'puzzle/star' ? g.cellMm : 0.02; // a star tip beside a cut may lose a sub-nozzle sliver
        assert(bw.every((x, k) => Math.abs(x - bp[k]) < tol), `${tag}: pieces span ${bp} vs ${bw}`);
        // nearest vertices of two different pieces' plinths at least ~the gap apart
        const bases = bodies.filter((b) => b.name === 'base');
        const cellOf = new Map<string, [number, number, number][]>();
        bases.forEach((b, k) => {
          for (let i = 0; i < b.positions.length; i += 3) {
            const x = b.positions[i], y = b.positions[i + 1], key = `${Math.floor(x)},${Math.floor(y)}`;
            cellOf.set(key, [...(cellOf.get(key) ?? []), [x, y, k]]);
          }
        });
        let gap = Infinity;
        for (const [key, pts] of cellOf) {
          const [cx, cy] = key.split(',').map(Number);
          for (const [x, y, k] of pts)
            for (let dx = -1; dx <= 1; dx++)
              for (let dy = -1; dy <= 1; dy++)
                for (const [x2, y2, k2] of cellOf.get(`${cx + dx},${cy + dy}`) ?? []) if (k2 !== k) gap = Math.min(gap, Math.hypot(x - x2, y - y2));
        }
        assert(gap > 0.8 * P.puzzleGapMm, `${tag}: pieces only ${gap} mm apart`);
        console.log(`${tag.padEnd(16)} ${pieces.size} pieces, ${(vol / whole * 100).toFixed(1)}% of the volume, min gap ${gap.toFixed(3)} mm`);
      }
      const xml = strFromU8(unzipSync(export3MF(bodies, 'puzzle'))['3D/3dmodel.model']);
      assert.equal(xml.split('<object ').length - 1, bodies.length + pieces.size);
      assert.equal(xml.split('<item ').length - 1, pieces.size);
    }
  }
}

// Timing on a 400×400 circle.
const big = synth(400, 400, SHAPES.circle);
let t0 = performance.now();
const bigGrid = buildModelGrid(big.spec, big.elev, big.land, big.path, params);
console.log(`400x400 buildModelGrid ${(performance.now() - t0).toFixed(0)}ms`);
t0 = performance.now();
const bigBodies = buildBodies(bigGrid, params, 'multi');
const tMesh = performance.now() - t0;
t0 = performance.now();
const bytes = export3MF(bigBodies).length;
console.log(`400x400 circle multi: buildBodies ${tMesh.toFixed(0)}ms, ${bigBodies.reduce((s, b) => s + b.indices.length / 3, 0)} tris; export3MF ${(performance.now() - t0).toFixed(0)}ms, ${(bytes / 1e6).toFixed(1)}MB`);

t0 = performance.now();
const landGrid = buildModelGrid(big.spec, big.elev, big.land, big.path, { ...params, landOnly: true });
const tField = performance.now() - t0;
t0 = performance.now();
const landTris = buildBodies(landGrid, { ...params, landOnly: true }, 'multi').reduce((s, b) => s + b.indices.length / 3, 0);
console.log(`400x400 circle land only: buildModelGrid ${tField.toFixed(0)}ms, buildBodies ${(performance.now() - t0).toFixed(0)}ms, ${landTris} tris`);

// Purge estimate on 2 nozzles: elevation bands vs land cover with 4 filaments (same auto relief).
for (const [tag, P] of [['elevation', DEFAULT_PARAMS], ['landcover-4', { ...DEFAULT_PARAMS, colorBy: 'landcover', filaments: defaultFilaments(4) }]] as const) {
  const g = buildModelGrid(big.spec, big.elev, big.land, big.path, P);
  const t = performance.now(), bodies = buildBodies(g, P, 'multi'), ms = performance.now() - t;
  const plan = estimatePrint(bodies, 0.2, 2);
  console.log(`400x400 circle ${tag}: buildBodies ${ms.toFixed(0)}ms ${bodies.reduce((s, b) => s + b.indices.length / 3, 0)} tris, ${plan.swaps} swaps ≈${plan.purgeG.toFixed(0)} g ≈+${plan.extraHours.toFixed(1)} h (exaggeration ${g.exaggeration.toFixed(2)})`);
}
console.log('selfcheck OK');
