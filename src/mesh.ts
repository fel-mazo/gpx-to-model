import { puzzleMasks } from './puzzle';
import { CLASS_NAMES, TerrainClass as T, type Body, type ClassId, type ModelGrid, type ModelParams } from './types';

type OffsetFn = (c: number, x: number, y: number) => number;

/** Deterministic integer hash → [0, 1). */
function hash(x: number, y: number, s: number): number {
  let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(s, 0x9e3779b9);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smooth bilinear value noise in [0, 1), lattice pitch 1. */
function valueNoise(x: number, y: number, s: number): number {
  const ix = Math.floor(x), iy = Math.floor(y);
  let fx = x - ix, fy = y - iy;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  const a = hash(ix, iy, s), b = hash(ix + 1, iy, s), c = hash(ix, iy + 1, s), d = hash(ix + 1, iy + 1, s);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

const TAU = 2 * Math.PI;

/** Per-class surface offset (mm) at model position (x, y). Track cells stay flat: the wall body sits on them. */
function offsetFn(params: ModelParams): OffsetFn {
  if (!params.textures) return (c) => (c === T.Water || c === T.Sea ? -0.3 : 0);
  return (c, x, y) => {
    switch (c) {
      case T.Water: // gently wavy parallel ripples, period 1.6mm
        return -0.5 + 0.12 * Math.sin((y + 0.3 * Math.sin(x * 0.7)) * (TAU / 1.6));
      case T.Sea: {
        // swell: long crests ~3mm apart travelling at 25°, meandering via a ~12mm domain warp,
        // Stokes-sharpened crests (sin − 0.3·cos2φ) plus faint chop; mean −0.4mm below the coast
        const w = 1.6 * (valueNoise(x / 12, y / 12, 7) - 0.5) + 0.8 * (valueNoise(x / 5, y / 5, 8) - 0.5);
        const phi = (x * 0.906 + y * 0.423 + w) * (TAU / 3);
        const chop = 0.06 * (valueNoise(x / 0.8, y / 0.8, 9) - 0.5);
        return -0.4 + 0.22 * (Math.sin(phi) - 0.3 * Math.cos(2 * phi)) + chop;
      }
      case T.Forest: {
        // one jittered dome (r 0.55mm) per 1.4mm lattice cell, ~80% of cells
        const P = 1.4, r = 0.55;
        const ix = Math.floor(x / P), iy = Math.floor(y / P);
        if (hash(ix, iy, 1) < 0.2) return 0;
        const dx = x - (ix * P + r + 0.3 * hash(ix, iy, 2));
        const dy = y - (iy * P + r + 0.3 * hash(ix, iy, 3));
        const t = 1 - (dx * dx + dy * dy) / (r * r);
        return t > 0 ? 0.35 * t * (0.7 + 0.3 * hash(ix, iy, 4)) : 0;
      }
      case T.Rock: // two octaves of value noise, ~0.9mm and ~0.45mm features
        return 0.25 * (0.65 * valueNoise(x / 0.9, y / 0.9, 5) + 0.35 * valueNoise(x / 0.45, y / 0.45, 6));
      case T.Urban: {
        // orthogonal hatch, period 1.2mm, sharpened cosine ridges
        const m = Math.max(0.5 + 0.5 * Math.cos((x * TAU) / 1.2), 0.5 + 0.5 * Math.cos((y * TAU) / 1.2));
        return 0.2 * m * m;
      }
      default:
        return 0;
    }
  };
}


export function buildBodies(grid: ModelGrid, params: ModelParams, mode: 'multi' | 'single'): Body[] {
  if (params.puzzlePieces > 1 && grid.mask)
    return puzzleMasks(grid, params.puzzlePieces, params.puzzleGapMm).flatMap((mask, piece) => pieceBodies({ ...grid, mask }, params, mode).map((b) => ({ ...b, piece })));
  return pieceBodies(grid, params, mode);
}

function pieceBodies(grid: ModelGrid, params: ModelParams, mode: 'multi' | 'single'): Body[] {
  const off = offsetFn(params);
  const cut = cutGrid(grid);
  const bodies =
    mode === 'single' ? [singleBody(grid, cut, params, off)]
    : params.colorBy === 'elevation' && grid.bandEdgesZ.length > 1 ? slabBodies(grid, cut, params, off)
    : multiBodies(grid, cut, params, off);
  const wall = wallBody(grid, params);
  return wall ? [...bodies, wall] : bodies; // last: slicers give overlapping parts to the later one
}

/** Box blur over ±b in x then y, run twice (≈ Gaussian), of a w×h field; edges average what they have. */
function blur(src: Float32Array, w: number, h: number, b: number): Float32Array {
  let a = src;
  for (let pass = 0; pass < 4; pass++) {
    const out = new Float32Array(a.length), along = pass % 2 === 0, n = along ? w : h, m = along ? h : w;
    for (let line = 0; line < m; line++) {
      const at = (q: number) => (along ? line * w + q : q * w + line);
      let s = 0, c = 0;
      for (let q = 0; q < Math.min(b, n); q++) (s += a[at(q)]), c++;
      for (let q = 0; q < n; q++) {
        if (q + b < n) (s += a[at(q + b)]), c++;
        if (q - b - 1 >= 0) (s -= a[at(q - b - 1)]), c--;
        out[at(q)] = s / c;
      }
    }
    a = out;
  }
  return a;
}

/**
 * The track as its own solid, so its edge is smooth instead of following the cell staircase: outline = marching
 * squares on pathWidthMm/2 − distance to the smoothed track (clipped to the footprint field), from skinMm under the
 * terrain to pathRaiseMm over the blurred terrain, so its top rolls with the land without copying every bump. It
 * overlaps the terrain skins below.
 */
function wallBody(grid: ModelGrid, params: ModelParams): Body | null {
  const d = grid.trackDist, r = params.pathWidthMm / 2;
  if (!d || params.pathRaiseMm <= 0 || params.enabled[T.Path] === false) return null;
  const f = new Float32Array(d.length);
  for (let k = 0; k < d.length; k++) f[k] = Math.min(r - d[k], grid.mask ? grid.mask[k] : Infinity) || -1e-6; // never 0
  if (!f.some((v) => v > 0)) return null;
  const cut = maskCut(grid, f);
  // same field → same points: the second cut interpolates the blurred terrain instead
  const zb = maskCut({ ...grid, z: blur(grid.z, grid.nx + 1, grid.ny + 1, Math.max(1, Math.round(r / grid.cellMm))) }, f).zs;
  const h = params.pathRaiseMm, k = h / 2;
  const lo = new Float32Array(cut.nPts), hi = new Float32Array(cut.nPts);
  for (let p = 0; p < cut.nPts; p++) {
    const zs = cut.zs[p], a = zb[p] + h, b = zs + h / 2;
    lo[p] = Math.max(Math.min(zs, zb[p]) - params.skinMm, params.baseMm);
    hi[p] = Math.max((a + b + Math.hypot(a - b, k)) / 2, lo[p] + 0.4); // smooth max: draped over the blurred land, never sunk below half height
  }
  const slot = params.filaments.classSlot[T.Path];
  return { ...solidBody(grid, cut, hi, 'track wall', params.filaments.colors[slot], lo), extruder: slot + 1 };
}

// ---------- footprint clipping ----------

const EPS = 1e-6; // mm: outline corners and line crossings this close to a grid line snap onto it
const S = 0, E = 1, N = 2, W = 3, OUT = 4; // ring edge lies on the cell's S/E/N/W side, or on the outline
const DI = [0, 1, 0, -1], DJ = [1, 0, -1, 0]; // neighbour across S/E/N/W (j grows southward)

interface Cut {
  nPts: number; // grid vertices (ids < (nx+1)(ny+1)) + extra boundary/centre points
  px: Float64Array;
  py: Float64Array;
  zs: Float32Array; // surface z per point; bilinear in its cell for non-grid points
  kept: Uint8Array; // per cell: 0 outside the shape, 1 whole cell (fast path), 2 clipped
  rings: Map<number, { ids: Int32Array; side: Uint8Array; centre: number }>; // clipped cells, CCW
  cx: number; // outline vertex mean: centre of the bottom fans
  cy: number;
  convex: boolean; // false: the footprint may be concave, so floors are laid per cell instead of fanned from (cx, cy)
}

/**
 * Clip every cell against the convex outline. Shared cell sides must produce identical points in
 * both cells, so side points come from per-grid-line intervals (line ∩ outline) computed once:
 * horizontal sides from the horizontal line's interval, vertical sides from the vertical line's
 * crossings, and grid corners are in iff inside their horizontal line's interval.
 */
function cutGrid(grid: ModelGrid): Cut {
  if (grid.mask) return maskCut(grid, grid.mask);
  const { nx, ny, cellMm: c, z } = grid;
  const vx = nx + 1, nv = vx * (ny + 1);
  const snap = (t: number) => {
    const g = Math.round(t / c) * c;
    return Math.abs(t - g) < EPS ? g : t;
  };
  const ox: number[] = [], oy: number[] = [];
  for (let k = 0; k < grid.outline.length; k += 2) ox.push(snap(grid.outline[k])), oy.push(snap(grid.outline[k + 1]));
  for (let k = 0; ox.length > 3 && k < ox.length; ) {
    const n = ox.length, a = (k + n - 1) % n, b = (k + 1) % n; // drop duplicate / collinear corners
    if (Math.abs((ox[k] - ox[a]) * (oy[b] - oy[a]) - (oy[k] - oy[a]) * (ox[b] - ox[a])) < 1e-12) ox.splice(k, 1), oy.splice(k, 1);
    else k++;
  }
  const n = ox.length;

  // [lo, hi] of the outline along the line acr = L (corners on the line are taken exactly).
  const interval = (L: number, acr: number[], alg: number[], out: Float64Array, o: number) => {
    let lo = Infinity, hi = -Infinity;
    for (let k = 0; k < n; k++) {
      const k1 = k + 1 === n ? 0 : k + 1, a = acr[k], b = acr[k1];
      let t: number;
      if (a === L) t = alg[k];
      else if ((a < L && b > L) || (a > L && b < L)) t = snap(alg[k] + ((L - a) * (alg[k1] - alg[k])) / (b - a));
      else continue;
      if (t < lo) lo = t;
      if (t > hi) hi = t;
    }
    out[o] = lo;
    out[o + 1] = hi;
  };
  const hI = new Float64Array(2 * (ny + 1)); // per horizontal line j (y = (ny-j)c): x range
  for (let j = 0; j <= ny; j++) interval((ny - j) * c, oy, ox, hI, 2 * j);
  const vI = new Float64Array(2 * (nx + 1)); // per vertical line i (x = ic): y range
  for (let i = 0; i <= nx; i++) interval(i * c, ox, oy, vI, 2 * i);
  const inside = (vi: number, vj: number) => hI[2 * vj] <= vi * c && vi * c <= hI[2 * vj + 1];

  // Outline corners bucketed by every cell whose closed square contains them (corners sitting on a
  // grid vertex need no special care: the line intervals already carry them exactly).
  const isGrid = (t: number) => t === Math.round(t / c) * c;
  const cornerCells = new Map<number, number[]>();
  const span = (t: number, max: number): number[] => {
    const g = Math.round(t / c);
    return (t === g * c ? [g - 1, g] : [Math.floor(t / c)]).filter((q) => q >= 0 && q < max);
  };
  for (let k = 0; k < n; k++)
    if (!isGrid(ox[k]) || !isGrid(oy[k]))
    for (const i of span(ox[k], nx))
      for (const r of span(oy[k], ny)) {
        const cell = (ny - 1 - r) * nx + i;
        const l = cornerCells.get(cell);
        if (l) l.push(k);
        else cornerCells.set(cell, [k]);
      }

  const ex: number[] = [], ey: number[] = [], ez: number[] = [];
  const keyed = new Map<string, number>();
  const extra = (x: number, y: number, i: number, j: number) => {
    const fx = (x - i * c) / c, fy = ((ny - j) * c - y) / c, v = j * vx + i;
    const top = z[v] + (z[v + 1] - z[v]) * fx, bot = z[v + vx] + (z[v + vx + 1] - z[v + vx]) * fx;
    ex.push(x), ey.push(y), ez.push(top + (bot - top) * fy);
    return nv + ex.length - 1;
  };
  const pid = (x: number, y: number, i: number, j: number): number => {
    if (isGrid(x) && isGrid(y)) return (ny - Math.round(y / c)) * vx + Math.round(x / c);
    const key = x + ',' + y;
    let id = keyed.get(key);
    if (id === undefined) keyed.set(key, (id = extra(x, y, i, j)));
    return id;
  };

  const kept = new Uint8Array(nx * ny);
  const rings: Cut['rings'] = new Map();
  const cand: number[] = [], cxs: number[] = [], cys: number[] = [];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      const x0 = i * c, x1 = (i + 1) * c, y0 = (ny - j - 1) * c, y1 = (ny - j) * c;
      const corners = cornerCells.get(k);
      const between = (t: number) => y0 < t && t < y1;
      const clean = (vi: number) => !between(vI[2 * vi]) && !between(vI[2 * vi + 1]);
      if (!corners && inside(i, j) && inside(i + 1, j) && inside(i, j + 1) && inside(i + 1, j + 1) && clean(i) && clean(i + 1)) {
        kept[k] = 1;
        continue;
      }
      cand.length = 0;
      const add = (x: number, y: number) => {
        const id = pid(x, y, i, j);
        if (!cand.includes(id)) cand.push(id), cxs.push(x), cys.push(y);
      };
      cxs.length = cys.length = 0;
      for (const [vj, Y] of [[j + 1, y0], [j, y1]]) {
        const lo = Math.max(x0, hI[2 * vj]), hi = Math.min(x1, hI[2 * vj + 1]);
        if (lo <= hi) add(lo, Y), add(hi, Y);
      }
      for (const [vi, X] of [[i, x0], [i + 1, x1]]) {
        if (inside(vi, j + 1)) add(X, y0);
        if (inside(vi, j)) add(X, y1);
        if (between(vI[2 * vi])) add(X, vI[2 * vi]);
        if (between(vI[2 * vi + 1])) add(X, vI[2 * vi + 1]);
      }
      if (corners) for (const q of corners) if (x0 < ox[q] && ox[q] < x1 && y0 < oy[q] && oy[q] < y1) add(ox[q], oy[q]);
      const m = cand.length;
      if (m < 3) continue;

      let mx = 0, my = 0;
      for (let q = 0; q < m; q++) (mx += cxs[q]), (my += cys[q]);
      mx /= m;
      my /= m;
      const order = Array.from({ length: m }, (_, q) => q);
      const ang = order.map((q) => Math.atan2(cys[q] - my, cxs[q] - mx));
      order.sort((a, b) => ang[a] - ang[b]);
      let area = 0;
      for (let q = 0; q < m; q++) {
        const a = order[q], b = order[(q + 1) % m];
        area += cxs[a] * cys[b] - cxs[b] * cys[a];
      }
      if (area < 1e-9 * c * c) continue; // empty or degenerate sliver: treated as outside

      const ids = new Int32Array(m), side = new Uint8Array(m);
      for (let q = 0; q < m; q++) {
        const a = order[q], b = order[(q + 1) % m];
        const ax = cxs[a], ay = cys[a], bx = cxs[b], by = cys[b];
        ids[q] = cand[a];
        side[q] = ay === y0 && by === y0 ? S : ax === x1 && bx === x1 ? E : ay === y1 && by === y1 ? N : ax === x0 && bx === x0 ? W : OUT;
      }
      kept[k] = 2;
      rings.set(k, { ids, side, centre: extra(mx, my, i, j) });
    }
  }

  const nPts = nv + ex.length;
  const px = new Float64Array(nPts), py = new Float64Array(nPts), zs = new Float32Array(nPts);
  for (let vj = 0, v = 0; vj <= ny; vj++)
    for (let vi = 0; vi <= nx; vi++, v++) (px[v] = vi * c), (py[v] = (ny - vj) * c), (zs[v] = z[v]);
  px.set(ex, nv);
  py.set(ey, nv);
  zs.set(ez, nv);
  let cx = 0, cy = 0;
  for (let k = 0; k < n; k++) (cx += ox[k]), (cy += oy[k]);
  return { nPts, px, py, zs, kept, rings, cx: cx / n, cy: cy / n, convex: true };
}

/**
 * Marching squares on the footprint field (> 0 inside, never 0): each cell's ring walks its corners SW, SE, NE, NW,
 * taking the inside ones and the zero crossing on every side whose ends differ. A crossing depends only on its side's
 * two end values, so neighbouring cells share it exactly; a saddle keeps both inside corners in one hexagon. Every
 * ring is convex, so the centre fan works as for the outline clip.
 */
function maskCut(grid: ModelGrid, f: Float32Array): Cut {
  const { nx, ny, cellMm: c, z } = grid;
  const vx = nx + 1, nv = vx * (ny + 1);
  const ex: number[] = [], ey: number[] = [], ez: number[] = [];
  const vxy = (v: number) => [(v % vx) * c, (ny - Math.floor(v / vx)) * c];
  const crossings = new Map<number, number>();
  const cross = (a: number, b: number) => {
    const key = Math.min(a, b) * 2 + +(Math.abs(a - b) !== 1);
    let id = crossings.get(key);
    if (id === undefined) {
      const t = f[a] / (f[a] - f[b]), [ax, ay] = vxy(a), [bx, by] = vxy(b);
      ex.push(ax + t * (bx - ax)), ey.push(ay + t * (by - ay)), ez.push(z[a] + t * (z[b] - z[a]));
      crossings.set(key, (id = nv + ex.length - 1));
    }
    return id;
  };
  const kept = new Uint8Array(nx * ny);
  const rings: Cut['rings'] = new Map();
  const ids: number[] = [], on: number[] = []; // ring point, bitmask of the cell sides it lies on
  const SIDE_AFTER = [S, E, N, W]; // side from corner q to corner q+1
  const CORNER_ON = [(1 << W) | (1 << S), (1 << S) | (1 << E), (1 << E) | (1 << N), (1 << N) | (1 << W)];
  for (let j = 0, k = 0; j < ny; j++)
    for (let i = 0; i < nx; i++, k++) {
      const v = j * vx + i, corner = [v + vx, v + vx + 1, v + 1, v]; // SW SE NE NW
      const inside = corner.map((p) => f[p] > 0);
      const n = inside.filter(Boolean).length;
      if (n === 4) kept[k] = 1;
      if (n === 0 || n === 4) continue;
      ids.length = on.length = 0;
      for (let q = 0; q < 4; q++) {
        if (inside[q]) ids.push(corner[q]), on.push(CORNER_ON[q]);
        if (inside[q] !== inside[(q + 1) % 4]) ids.push(cross(corner[q], corner[(q + 1) % 4])), on.push(1 << SIDE_AFTER[q]);
      }
      const m = ids.length, side = new Uint8Array(m);
      let mx = 0, my = 0;
      for (let q = 0; q < m; q++) {
        const common = on[q] & on[(q + 1) % m];
        side[q] = common ? Math.log2(common) : OUT;
        const p = ids[q];
        if (p < nv) {
          const [x, y] = vxy(p);
          (mx += x), (my += y);
        } else (mx += ex[p - nv]), (my += ey[p - nv]);
      }
      (mx /= m), (my /= m);
      const fx = (mx - i * c) / c, fy = ((ny - j) * c - my) / c; // bilinear z, as the outline clip's extra points
      const top = z[v] + (z[v + 1] - z[v]) * fx, bot = z[v + vx] + (z[v + vx + 1] - z[v + vx]) * fx;
      ex.push(mx), ey.push(my), ez.push(top + (bot - top) * fy);
      kept[k] = 2;
      rings.set(k, { ids: Int32Array.from(ids), side, centre: nv + ex.length - 1 });
    }
  const nPts = nv + ex.length;
  const px = new Float64Array(nPts), py = new Float64Array(nPts), zs = new Float32Array(nPts);
  for (let p = 0; p < nv; p++) [px[p], py[p]] = vxy(p), (zs[p] = z[p]);
  px.set(ex, nv);
  py.set(ey, nv);
  zs.set(ez, nv);
  return { nPts, px, py, zs, kept, rings, cx: 0, cy: 0, convex: false };
}

/** Faces over every in-shape cell on the points P(p), facing up or down: the floor of a concave footprint. */
function cellFaces(grid: ModelGrid, cut: Cut, m: Mesh, P: (p: number) => number, up: boolean) {
  // ponytail: 2 triangles per cell, where the convex fan needs one per perimeter edge; a constrained triangulation
  // of the boundary loops (keeping their collinear points) would cut this if file size matters.
  const tri = up ? (a: number, b: number, d: number) => m.tri(a, b, d) : (a: number, b: number, d: number) => m.tri(a, d, b);
  eachCell(grid, cut, (_i, _j, ring, _side, centre) => {
    const n = ring.length;
    if (centre < 0) tri(P(ring[0]), P(ring[1]), P(ring[2])), tri(P(ring[0]), P(ring[2]), P(ring[3]));
    else for (let e = 0; e < n; e++) tri(P(centre), P(ring[e]), P(ring[e + 1 === n ? 0 : e + 1]));
  });
}

/** Calls fn for every in-shape cell with its CCW ring (fast cells: SW, SE, NE, NW; centre = -1). */
function eachCell(
  grid: ModelGrid,
  cut: Cut,
  fn: (i: number, j: number, ring: ArrayLike<number>, side: ArrayLike<number>, centre: number) => void,
) {
  const { nx, ny } = grid, vx = nx + 1;
  const ring4 = new Int32Array(4), side4 = Uint8Array.of(S, E, N, W);
  for (let j = 0, k = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++, k++) {
      if (cut.kept[k] === 1) {
        const v = j * vx + i;
        (ring4[0] = v + vx), (ring4[1] = v + vx + 1), (ring4[2] = v + 1), (ring4[3] = v);
        fn(i, j, ring4, side4, -1);
      } else if (cut.kept[k] === 2) {
        const r = cut.rings.get(k)!;
        fn(i, j, r.ids, r.side, r.centre);
      }
    }
  }
}

/** Growable indexed triangle mesh. */
class Mesh {
  pos = new Float32Array(3 << 12);
  idx = new Uint32Array(3 << 12);
  np = 0;
  ni = 0;
  vert(x: number, y: number, z: number): number {
    if (this.np * 3 + 3 > this.pos.length) this.pos = grow(this.pos, new Float32Array(this.pos.length * 2));
    this.pos[this.np * 3] = x;
    this.pos[this.np * 3 + 1] = y;
    this.pos[this.np * 3 + 2] = z;
    return this.np++;
  }
  tri(a: number, b: number, d: number) {
    if (this.ni + 3 > this.idx.length) this.idx = grow(this.idx, new Uint32Array(this.idx.length * 2));
    this.idx[this.ni++] = a;
    this.idx[this.ni++] = b;
    this.idx[this.ni++] = d;
  }
  /** Outward wall under top edge p→q (shape on the left of p→q seen from above). */
  wall(pb: number, qb: number, qt: number, pt: number) {
    this.tri(pb, qb, qt);
    this.tri(pb, qt, pt);
  }
  body(name: string, color: string): Body {
    return { name, color, positions: this.pos.slice(0, this.np * 3), indices: this.idx.slice(0, this.ni) };
  }
}
function grow<A extends Float32Array | Uint32Array>(old: A, next: A): A {
  next.set(old);
  return next;
}

// ---------- bodies ----------

/** Cells grouped by grid.slots: slot → classes present. */
function slotClassesOf(grid: ModelGrid, cut: Cut): Map<number, Set<number>> {
  const out = new Map<number, Set<number>>();
  eachCell(grid, cut, (i, j) => {
    const k = j * grid.nx + i;
    const set = out.get(grid.slots[k]) ?? new Set<number>();
    out.set(grid.slots[k], set.add(grid.classes[k]));
  });
  return out;
}

/** Land-cover colouring: charcoal core up to skinMm below the terrain, one skin body per slot on top. */
function multiBodies(grid: ModelGrid, cut: Cut, params: ModelParams, off: OffsetFn): Body[] {
  const core = new Float32Array(cut.nPts);
  for (let p = 0; p < cut.nPts; p++) core[p] = Math.max(cut.zs[p] - params.skinMm, params.baseMm);
  const { colors, baseSlot } = params.filaments;
  const bodies: Body[] = [{ ...solidBody(grid, cut, core, 'base', colors[baseSlot]), extruder: baseSlot + 1 }];
  const slotClasses = slotClassesOf(grid, cut);
  for (const c of [...slotClasses.keys()].sort((a, b) => a - b)) bodies.push(skinBody(grid, cut, params, off, c, core, slotClasses.get(c)!));
  return bodies;
}

/**
 * One filament's skin: the union of the cells with grid.slots === c, from `bottom` up to the textured
 * surface (≥ bottom + 0.4mm), walled where the neighbour is another slot or outside the shape. Classes
 * sharing the slot keep their own textures.
 */
function skinBody(grid: ModelGrid, cut: Cut, params: ModelParams, off: OffsetFn, c: number, bottom: Float32Array, classes: Set<number>): Body {
  const { nx, ny, slots } = grid;
  const vx = nx + 1, nv = vx * (ny + 1);
  const { px, py, zs } = cut;
  const at = (i: number, j: number) => (i < 0 || j < 0 || i >= nx || j >= ny || !cut.kept[j * nx + i] ? 255 : slots[j * nx + i]);
  const best = bestClass(grid, cut, (k) => slots[k] === c);
  const topId = new Int32Array(cut.nPts).fill(-1), botId = new Int32Array(cut.nPts).fill(-1);
  const tv: number[] = [], bv: number[] = [];
  const pinchId = new Map<number, number>();
  const m = new Mesh();
  const emit = (p: number, top: boolean) =>
    m.vert(px[p], py[p], top ? Math.max(zs[p] + off(best[p], px[p], py[p]), bottom[p] + 0.4) : bottom[p]); // skin ≥ 0.4mm
  // A grid vertex where slot c touches itself only diagonally would make the boundary edges
  // there non-manifold; the cell east of such a vertex gets its own copy of it.
  const vert = (p: number, ci: number, top: boolean): number => {
    if (p < nv && p % vx === ci) {
      const vi = ci, vj = (p - vi) / vx;
      const nw = at(vi - 1, vj - 1) === c, ne = at(vi, vj - 1) === c;
      const sw = at(vi - 1, vj) === c, se = at(vi, vj) === c;
      if (nw === se && ne === sw && nw !== ne) {
        const key = p * 2 + +top;
        let id = pinchId.get(key);
        if (id === undefined) pinchId.set(key, (id = emit(p, top)));
        return id;
      }
    }
    const map = top ? topId : botId;
    let id = map[p];
    if (id < 0) id = map[p] = emit(p, top);
    return id;
  };

  eachCell(grid, cut, (i, j, ring, side, centre) => {
    if (slots[j * nx + i] !== c) return;
    const n = ring.length;
    tv.length = bv.length = 0;
    for (let e = 0; e < n; e++) tv.push(vert(ring[e], i, true)), bv.push(vert(ring[e], i, false));
    if (centre < 0) {
      m.tri(tv[0], tv[1], tv[2]);
      m.tri(tv[0], tv[2], tv[3]);
      m.tri(bv[0], bv[2], bv[1]);
      m.tri(bv[0], bv[3], bv[2]);
    } else {
      const tc = vert(centre, i, true), bc = vert(centre, i, false);
      for (let e = 0; e < n; e++) {
        const f = e + 1 === n ? 0 : e + 1;
        m.tri(tc, tv[e], tv[f]);
        m.tri(bc, bv[f], bv[e]);
      }
    }
    for (let e = 0; e < n; e++) {
      const s = side[e], f = e + 1 === n ? 0 : e + 1;
      if (s === OUT || at(i + DI[s], j + DJ[s]) !== c) m.wall(bv[e], bv[f], tv[f], tv[e]);
    }
  });
  return { ...m.body(bodyName(grid, params, c, classes), params.filaments.colors[c]), extruder: c + 1 };
}

/**
 * Elevation colouring: the terrain solid above the plinth is cut into horizontal slabs [E_k, E_k+1), one
 * body per band, so every print layer carries exactly one band colour and band boundaries are true contour
 * lines. Special cells (track, lakes, sea: slot not a band slot) keep a skin column of their own; the band
 * solid under them stops at that skin's bottom S, with a vertical step wall where it meets normal cells.
 *
 * Vertex identity (per band body) is canonical so neighbouring polygons and the cap/floor shared by bands
 * k and k+1 match exactly: surface vertex (point, group), plane vertex (point, plane), and crossing
 * (edge with lower id first, group, plane) where the group's surface H crosses a plane.
 */
function slabBodies(grid: ModelGrid, cut: Cut, params: ModelParams, off: OffsetFn): Body[] {
  const { nx, ny } = grid;
  const { px, py, zs, nPts } = cut;
  const { colors, baseSlot, bandSlots } = params.filaments;
  const base = params.baseMm;
  const bandSet = new Set(bandSlots);

  // Group per cell: 0 band (normal), 1 special skin, 255 outside the shape.
  const slots = Uint8Array.from(grid.slots);
  const group = new Uint8Array(nx * ny);
  for (let k = 0; k < nx * ny; k++) group[k] = !cut.kept[k] ? 255 : bandSet.has(slots[k]) ? 0 : 1;
  // A group touching itself only diagonally at a grid vertex would make the vertical edge there
  // non-manifold: turn one special cell of that vertex into a band cell (it keeps its texture).
  for (let changed = true; changed; ) {
    changed = false;
    for (let vj = 1; vj < ny; vj++)
      for (let vi = 1; vi < nx; vi++) {
        const c = [(vj - 1) * nx + vi - 1, (vj - 1) * nx + vi, vj * nx + vi, vj * nx + vi - 1]; // NW NE SE SW
        const g = c.map((k) => group[k]);
        const diag = (G: number) => (g[0] === G && g[2] === G && g[1] !== G && g[3] !== G) || (g[1] === G && g[3] === G && g[0] !== G && g[2] !== G);
        const k = c[g.indexOf(1)];
        if ((diag(0) || diag(1)) && k !== undefined) (group[k] = 0), (slots[k] = bandSlots[0]), (changed = true);
      }
  }
  const sgrid = { ...grid, slots };

  // Band-solid top per group: normal → textured surface Hn; special → skin bottom S, kept ≥ 0.2mm below
  // Hn where the two meet so the step wall between them is never degenerate.
  const bestN = bestClass(grid, cut, (k) => group[k] === 0);
  const H = [new Float32Array(nPts), new Float32Array(nPts)];
  const [Hn, S] = H;
  for (let p = 0; p < nPts; p++) {
    if (bestN[p] >= 0) Hn[p] = Math.max(zs[p] + off(bestN[p], px[p], py[p]), base + 0.4);
    S[p] = Math.max(Math.min(zs[p] - params.skinMm, bestN[p] >= 0 ? Hn[p] - 0.2 : Infinity), base + 0.2);
  }
  const keptAt = (i: number, j: number) => i >= 0 && j >= 0 && i < nx && j < ny && cut.kept[j * nx + i] > 0;
  const stepPt = new Uint8Array(nPts); // endpoints of normal|special step edges
  eachCell(grid, cut, (i, j, ring, side) => {
    if (group[j * nx + i] !== 0) return;
    for (let e = 0, n = ring.length; e < n; e++) {
      const s = side[e];
      if (s !== OUT && group[(j + DJ[s]) * nx + i + DI[s]] === 1 && keptAt(i + DI[s], j + DJ[s])) stepPt[ring[e]] = stepPt[ring[(e + 1) % n]] = 1;
    }
  });

  // Planes: E[0] = plinth top, then the inner band edges, nudged off float32 values so no surface
  // height sits exactly on a plane (every crossing is then strictly inside its edge).
  const nb = grid.bandEdgesZ.length - 1;
  const E = [base, ...grid.bandEdgesZ.slice(1, nb).map((e) => (Math.fround(e) === e ? e + 1e-9 : e))];

  const bodies: { slot: number; body: Body }[] = [];
  const poly: number[] = [];
  const v3 = [0, 0, 0];
  for (let k = 0; k < nb; k++) {
    const lo = k === 0 ? -Infinity : E[k], hi = k === nb - 1 ? Infinity : E[k + 1];
    const zP = [E[k], hi]; // plane z: 0 = floor, 1 = cap
    const m = new Mesh();
    const surfId = [new Int32Array(nPts).fill(-1), new Int32Array(nPts).fill(-1)];
    const planeId = [new Int32Array(nPts).fill(-1), new Int32Array(nPts).fill(-1)];
    const crossId = new Map<number, number>();
    const surf = (p: number, g: number) => {
      const a = surfId[g];
      return a[p] >= 0 ? a[p] : (a[p] = m.vert(px[p], py[p], H[g][p]));
    };
    const plane = (p: number, w: number) => {
      const a = planeId[w];
      return a[p] >= 0 ? a[p] : (a[p] = m.vert(px[p], py[p], zP[w]));
    };
    const cross = (p: number, q: number, g: number, w: number) => {
      const a = p < q ? p : q, b = p < q ? q : p;
      const key = ((a * nPts + b) * 2 + g) * 2 + w;
      let id = crossId.get(key);
      if (id === undefined) {
        const ha = H[g][a], t = (zP[w] - ha) / (H[g][b] - ha);
        crossId.set(key, (id = m.vert(px[a] + t * (px[b] - px[a]), py[a] + t * (py[b] - py[a]), zP[w])));
      }
      return id;
    };
    const fan = (flip: boolean) => {
      for (let i = 1; i + 1 < poly.length; i++) flip ? m.tri(poly[0], poly[i + 1], poly[i]) : m.tri(poly[0], poly[i], poly[i + 1]);
      poly.length = 0;
    };

    // Top-surface triangle (a, b, d) of group g, CCW: its piece inside the slab, the cap above it (at
    // E_k+1, where H > hi) and the floor below it (at E_k, where H > lo; band 0 uses one fan instead).
    // stepMask bit e: edge e is a normal|special step, so caps/floors there also carry S's crossing.
    const triangle = (a: number, b: number, d: number, g: number, stepMask: number) => {
      const h = H[g], ha = h[a], hb = h[b], hd = h[d];
      const hmin = Math.min(ha, hb, hd), hmax = Math.max(ha, hb, hd);
      if (hmax <= lo) return;
      (v3[0] = a), (v3[1] = b), (v3[2] = d);
      if (hmin <= hi) {
        if (hmin > lo && hmax <= hi) m.tri(surf(a, g), surf(b, g), surf(d, g));
        else {
          for (let e = 0; e < 3; e++) {
            const p = v3[e], q = v3[(e + 1) % 3], hp = h[p], hq = h[q];
            if (hp > lo && hp <= hi) poly.push(surf(p, g));
            const cl = hp > lo !== hq > lo, ch = hp > hi !== hq > hi;
            if (hp < hq) {
              if (cl) poly.push(cross(p, q, g, 0));
              if (ch) poly.push(cross(p, q, g, 1));
            } else {
              if (ch) poly.push(cross(p, q, g, 1));
              if (cl) poly.push(cross(p, q, g, 0));
            }
          }
          fan(false);
        }
      }
      for (let w = k === 0 ? 1 : 0; w < (k === nb - 1 ? 1 : 2); w++) {
        const lim = w ? hi : lo;
        if (hmax <= lim) continue;
        if (hmin > lim && !stepMask) {
          w ? m.tri(plane(a, 1), plane(b, 1), plane(d, 1)) : m.tri(plane(a, 0), plane(d, 0), plane(b, 0));
          continue;
        }
        for (let e = 0; e < 3; e++) {
          const p = v3[e], q = v3[(e + 1) % 3];
          const inP = h[p] > lim, ch = inP !== h[q] > lim;
          const cs = (stepMask >> e) & 1 && S[p] > lim !== S[q] > lim; // S < Hn: its crossing lies inside
          if (inP) {
            poly.push(plane(p, w));
            if (cs) poly.push(cross(p, q, 1, w));
            if (ch) poly.push(cross(p, q, g, w));
          } else {
            if (ch) poly.push(cross(p, q, g, w));
            if (cs) poly.push(cross(p, q, 1, w));
          }
        }
        fan(w === 0); // floor faces down
      }
    };

    // Vertical wall under top edge p→q (solid on its left), clipped to the slab. Perimeter: from the
    // plinth top to group g's surface; step (normal cell beside a special one): from S up to Hn.
    const zc = [0, 0, 0, 0];
    const wall = (p: number, q: number, g: number, step: boolean) => {
      (zc[0] = step ? S[p] : base), (zc[1] = step ? S[q] : base), (zc[2] = H[g][q]), (zc[3] = H[g][p]);
      // where a step meets the perimeter, the normal perimeter wall's vertical edge carries S's vertex too
      const mid = (r: number) => (!step && g === 0 && stepPt[r] && S[r] > lo && S[r] <= hi ? surf(r, 1) : -1);
      for (let e = 0; e < 4; e++) {
        const za = zc[e], zb = zc[(e + 1) % 4];
        if (za > lo && za <= hi)
          poly.push(e === 0 ? (step ? surf(p, 1) : plane(p, 0)) : e === 1 ? (step ? surf(q, 1) : plane(q, 0)) : e === 2 ? surf(q, g) : surf(p, g));
        const cl = za > lo !== zb > lo, ch = za > hi !== zb > hi;
        const mk = (w: number) => (e === 0 ? cross(p, q, 1, w) : e === 1 ? plane(q, w) : e === 2 ? cross(q, p, g, w) : plane(p, w));
        const x = e === 1 ? mid(q) : e === 3 ? mid(p) : -1;
        if (za < zb) {
          if (cl) poly.push(mk(0));
          if (x >= 0) poly.push(x);
          if (ch) poly.push(mk(1));
        } else {
          if (ch) poly.push(mk(1));
          if (x >= 0) poly.push(x);
          if (cl) poly.push(mk(0));
        }
      }
      fan(false);
    };

    const ctr = k === 0 && cut.convex ? m.vert(cut.cx, cut.cy, base) : -1;
    if (k === 0 && !cut.convex) cellFaces(grid, cut, m, (p) => plane(p, 0), false);
    eachCell(grid, cut, (i, j, ring, side, centre) => {
      const g = group[j * nx + i], n = ring.length;
      let mask = 0; // ring edges that are normal|special steps (only matter for normal cells)
      for (let e = 0; e < n; e++) {
        const s = side[e], p = ring[e], q = ring[e + 1 === n ? 0 : e + 1];
        if (s === OUT || !keptAt(i + DI[s], j + DJ[s])) {
          wall(p, q, g, false);
          if (k === 0 && cut.convex) m.tri(ctr, plane(q, 0), plane(p, 0)); // band 0 floor: one fan over the perimeter
        } else if (g === 0 && group[(j + DJ[s]) * nx + i + DI[s]] === 1) {
          wall(p, q, 0, true);
          if (e < 31) mask |= 1 << e;
        }
      }
      if (centre < 0) {
        triangle(ring[0], ring[1], ring[2], g, mask & 3);
        triangle(ring[0], ring[2], ring[3], g, (mask >> 1) & 6);
      } else for (let e = 0; e < n; e++) triangle(centre, ring[e], ring[e + 1 === n ? 0 : e + 1], g, e < 31 ? ((mask >> e) & 1) << 1 : 0);
    });
    if (!m.ni) continue;
    const e = grid.bandEdgesM;
    const name = `band ${k + 1} (${Math.round(e[k])}–${Math.round(e[k + 1])} m)`;
    bodies.push({ slot: bandSlots[k], body: { ...m.body(name, colors[bandSlots[k]]), extruder: bandSlots[k] + 1 } });
  }

  for (const [c, cls] of slotClassesOf(sgrid, cut)) if (!bandSet.has(c)) bodies.push({ slot: c, body: skinBody(sgrid, cut, params, off, c, S, cls) });
  bodies.sort((a, b) => a.slot - b.slot);
  return [{ ...plinthBody(grid, cut, base, colors[baseSlot]), extruder: baseSlot + 1 }, ...bodies.map((b) => b.body)];
}

/** Flat plinth from z=0 to zTop over the shape: perimeter walls and top/bottom fans. */
function plinthBody(grid: ModelGrid, cut: Cut, zTop: number, color: string): Body {
  const { nx, ny } = grid;
  const m = new Mesh();
  const top = new Int32Array(cut.nPts).fill(-1), bot = new Int32Array(cut.nPts).fill(-1);
  const T = (p: number) => (top[p] >= 0 ? top[p] : (top[p] = m.vert(cut.px[p], cut.py[p], zTop)));
  const B = (p: number) => (bot[p] >= 0 ? bot[p] : (bot[p] = m.vert(cut.px[p], cut.py[p], 0)));
  const ct = cut.convex ? m.vert(cut.cx, cut.cy, zTop) : -1, cb = cut.convex ? m.vert(cut.cx, cut.cy, 0) : -1;
  if (!cut.convex) cellFaces(grid, cut, m, T, true), cellFaces(grid, cut, m, B, false);
  const keptAt = (i: number, j: number) => i >= 0 && j >= 0 && i < nx && j < ny && cut.kept[j * nx + i] > 0;
  eachCell(grid, cut, (i, j, ring, side) => {
    for (let e = 0, n = ring.length; e < n; e++) {
      const s = side[e];
      if (s !== OUT && keptAt(i + DI[s], j + DJ[s])) continue;
      const p = ring[e], q = ring[e + 1 === n ? 0 : e + 1];
      m.wall(B(p), B(q), T(q), T(p));
      if (!cut.convex) continue;
      m.tri(ct, T(p), T(q));
      m.tri(cb, B(q), B(p));
    }
  });
  return m.body('base', color);
}

/** 'ground+forest' (landcover) or 'band 1 (1050–1500 m)+track' (elevation). */
function bodyName(grid: ModelGrid, params: ModelParams, slot: number, classes: Set<number>): string {
  const cls = [...classes].sort((a, b) => a - b);
  if (params.colorBy !== 'elevation') return cls.map((k) => CLASS_NAMES[k as ClassId]).join('+');
  const { bandSlots, classSlot } = params.filaments, e = grid.bandEdgesM;
  const parts = bandSlots.flatMap((s, b) => (s === slot && e.length > b + 1 ? [`band ${b + 1} (${Math.round(e[b])}–${Math.round(e[b + 1])} m)`] : []));
  if (classes.has(T.Path) && classSlot[T.Path] === slot) parts.push('track');
  if (classes.has(T.Water) && classSlot[T.Water] === slot) parts.push('water');
  if (classes.has(T.Sea) && classSlot[T.Sea] === slot) parts.push('sea');
  return parts.length ? parts.join('+') : cls.map((k) => CLASS_NAMES[k as ClassId]).join('+');
}

// Within a body (single terrain, or one filament's skin) each point takes the offset of the
// highest-priority body cell containing it (Path > Water > Sea > Urban > Rock > Forest > Snow > Ground).
const PRIORITY = [0, 2, 6, 3, 1, 4, 7, 5]; // indexed by ClassId

function bestClass(grid: ModelGrid, cut: Cut, inBody: (k: number) => boolean): Int8Array {
  const { nx, classes } = grid;
  const best = new Int8Array(cut.nPts).fill(-1);
  const take = (p: number, c: number) => {
    if (best[p] < 0 || PRIORITY[c] > PRIORITY[best[p]]) best[p] = c;
  };
  eachCell(grid, cut, (i, j, ring, _side, centre) => {
    const k = j * nx + i;
    if (!inBody(k)) return;
    for (let e = 0; e < ring.length; e++) take(ring[e], classes[k]);
    if (centre >= 0) take(centre, classes[k]);
  });
  return best;
}

function singleBody(grid: ModelGrid, cut: Cut, params: ModelParams, off: OffsetFn): Body {
  const best = bestClass(grid, cut, () => true);
  const floor = params.baseMm + 0.4;
  const h = new Float32Array(cut.nPts);
  for (let p = 0; p < cut.nPts; p++) if (best[p] >= 0) h[p] = Math.max(cut.zs[p] + off(best[p], cut.px[p], cut.py[p]), floor);
  const slot = params.filaments.classSlot[T.Ground];
  return { ...solidBody(grid, cut, h, 'terrain', params.filaments.colors[slot]), extruder: slot + 1 };
}

/** Closed solid from z=0 (or per-point lo, on a mask cut) up to per-point heights h over the shape: top, perimeter walls, bottom. */
function solidBody(grid: ModelGrid, cut: Cut, h: Float32Array, name: string, color: string, lo?: Float32Array): Body {
  const { nx, ny } = grid;
  const { px, py } = cut;
  const m = new Mesh();
  const top = new Int32Array(cut.nPts).fill(-1), bot = new Int32Array(cut.nPts).fill(-1);
  const T = (p: number) => (top[p] >= 0 ? top[p] : (top[p] = m.vert(px[p], py[p], h[p])));
  const B = (p: number) => (bot[p] >= 0 ? bot[p] : (bot[p] = m.vert(px[p], py[p], lo ? lo[p] : 0)));
  const ctr = cut.convex ? m.vert(cut.cx, cut.cy, 0) : -1;
  const keptAt = (i: number, j: number) => i >= 0 && j >= 0 && i < nx && j < ny && cut.kept[j * nx + i] > 0;
  if (!cut.convex) cellFaces(grid, cut, m, B, false);

  eachCell(grid, cut, (i, j, ring, side, centre) => {
    const n = ring.length;
    if (centre < 0) {
      m.tri(T(ring[0]), T(ring[1]), T(ring[2]));
      m.tri(T(ring[0]), T(ring[2]), T(ring[3]));
    } else {
      const tc = T(centre);
      for (let e = 0; e < n; e++) m.tri(tc, T(ring[e]), T(ring[e + 1 === n ? 0 : e + 1]));
    }
    for (let e = 0; e < n; e++) {
      const s = side[e];
      if (s !== OUT && keptAt(i + DI[s], j + DJ[s])) continue;
      const p = ring[e], q = ring[e + 1 === n ? 0 : e + 1];
      m.wall(B(p), B(q), T(q), T(p));
      if (cut.convex) m.tri(ctr, B(q), B(p)); // bottom fan over the perimeter loop
    }
  });
  return m.body(name, color);
}
