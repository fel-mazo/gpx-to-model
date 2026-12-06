import { isConvex } from './shape';
import { CLASS_COUNT, TerrainClass as T, type ClassId, type GridSpec, type ModelGrid, type ModelParams } from './types';

const DETAIL_SCALES_MM = [0.8, 1.5, 3, 6]; // band edges (blur σ on the model): below 0.8 mm (~2 nozzle widths) can't print as shape
const MAX_BAND_GAIN = 3; // more would amplify DEM interpolation artefacts rather than real terrain
const LAKE_SPAN_M = 10; // a land-cover water patch spanning less than this in raw elevation is a lake, levelled flat

/**
 * ≈ Gaussian blur of a w×h grid (3 box passes per axis); sigma in cells. Edges are padded by odd reflection
 * (2·edge − mirror), so a uniform slope runs to the border unchanged instead of bending.
 */
function blur(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  const r = Math.max(1, Math.round((Math.sqrt(4 * sigma * sigma + 1) - 1) / 2));
  let a = Float32Array.from(src), b = new Float32Array(src.length);
  const pre = new Float64Array(Math.max(w, h) + 2 * r + 1);
  for (let pass = 0; pass < 6; pass++) {
    const horiz = pass % 2 === 0, len = horiz ? w : h, lines = horiz ? h : w, stride = horiz ? 1 : w;
    for (let l = 0; l < lines; l++) {
      const o = horiz ? l * w : l, at = (i: number) => a[o + i * stride];
      const first = at(0), last = at(len - 1);
      for (let t = 0; t < len + 2 * r; t++) {
        const i = t - r;
        const v = i < 0 ? 2 * first - at(Math.min(-i, len - 1)) : i >= len ? 2 * last - at(Math.max(2 * len - 2 - i, 0)) : at(i);
        pre[t + 1] = pre[t] + v;
      }
      for (let i = 0; i < len; i++) b[o + i * stride] = (pre[i + 2 * r + 1] - pre[i]) / (2 * r + 1);
    }
    [a, b] = [b, a];
  }
  return a;
}

/** Vertex heights (mm) + final per-cell classes from raw elevation, OSM land classes and the path mask. */
export function buildModelGrid(
  spec: GridSpec,
  elevM: Float32Array,
  land: Uint8Array,
  pathMask: Uint8Array,
  params: ModelParams,
): ModelGrid {
  const { nx, ny, cellMm } = spec;
  const vx = nx + 1;
  const nv = vx * (ny + 1);
  const dx = spec.widthM / nx;
  const dy = spec.heightM / ny;

  const n = nx * ny;
  const meanE = new Float32Array(n);
  for (let j = 0; j < ny; j++)
    for (let i = 0; i < nx; i++) {
      const v = j * vx + i;
      meanE[j * nx + i] = (elevM[v] + elevM[v + 1] + elevM[v + vx] + elevM[v + vx + 1]) / 4;
    }

  // Sea = cells ≤ 0.5 m 4-connected to clearly marine cells (< −10 m; Terrarium carries bathymetry),
  // so dry land below sea level (Dutch polders) stays land.
  // ponytail: an inland basin below −10 m (Death Valley) reads as water; the Dead Sea reading as water is correct anyway.
  const sea = new Uint8Array(n);
  const stack = new Int32Array(n); // each cell is pushed at most once
  let sp = 0;
  for (let k = 0; k < n; k++) if (meanE[k] < -10) { sea[k] = 1; stack[sp++] = k; }
  while (sp > 0) {
    const k = stack[--sp], i = k % nx;
    for (const m of [i > 0 ? k - 1 : -1, i < nx - 1 ? k + 1 : -1, k - nx, k + nx < n ? k + nx : -1]) {
      // also spread through low land-cover water (coastal shallows the DEM puts just above 0 m),
      // capped at 5 m so it doesn't climb up rivers
      if (m >= 0 && !sea[m] && (meanE[m] <= 0.5 || (land[m] === T.Water && meanE[m] <= 5))) { sea[m] = 1; stack[sp++] = m; }
    }
  }

  // Sea surface sits at 0 m: bathymetry must neither show nor drive minElev (it would squash the land).
  const elev = Float32Array.from(elevM);
  for (let k = 0; k < n; k++) {
    if (!sea[k]) continue;
    const v = Math.floor(k / nx) * vx + (k % nx);
    for (const w of [v, v + 1, v + vx, v + vx + 1]) if (elev[w] < 0) elev[w] = 0;
  }
  let minE = Infinity, maxE = -Infinity, landMin = Infinity, landMax = -Infinity;
  for (let k = 0; k < nv; k++) (minE = Math.min(minE, elev[k])), (maxE = Math.max(maxE, elev[k]));
  for (let k = 0; k < n; k++) {
    if (sea[k]) continue;
    const v = Math.floor(k / nx) * vx + (k % nx);
    for (const w of [v, v + 1, v + vx, v + vx + 1]) (landMin = Math.min(landMin, elev[w])), (landMax = Math.max(landMax, elev[w]));
  }
  if (landMin > landMax) (landMin = minE), (landMax = maxE); // no land at all

  // Relief shaping for the print, in metres before scaling. The terrain is split by width on the model into the broad
  // shape (> 6 mm), three detail bands (0.8–1.5, 1.5–3, 3–6 mm: gullies, ridges, valleys) and the fine rest
  // (< 0.8 mm, about two nozzle widths: can't print as shape, never boosted). The broad shape goes through the curve
  // h0·ln(1 + h/h0) (full exaggeration at the lowest point, fading as 1/(1 + h/h0) upward). Each detail band that
  // would print shallower than detailMm RMS is lifted toward it (at most ×MAX_BAND_GAIN, so missing DEM detail is
  // not invented), so small features span enough layers to read; bands already deep enough are left alone.
  const h0 = params.softenM;
  const curve = (e: number) => (h0 > 0 && e > minE ? h0 * Math.log1p((e - minE) / h0) : e - minE); // linear below minE (blur overshoot)
  const s = cellMm / dx; // horizontal model mm per ground metre
  const landV = new Uint8Array(nv);
  for (let k = 0; k < n; k++) {
    if (sea[k]) continue;
    const v = Math.floor(k / nx) * vx + (k % nx);
    landV[v] = landV[v + 1] = landV[v + vx] = landV[v + vx + 1] = 1;
  }
  let shaped: Float32Array, detailGain = 1;
  if (params.detailMm > 0) {
    const levels = DETAIL_SCALES_MM.map((q) => blur(elev, vx, ny + 1, q / cellMm)); // finest → broadest
    const nb = levels.length - 1;
    const broad = levels[nb], rest = new Float32Array(nv); // curved broad shape + fine rest
    for (let k = 0; k < nv; k++) rest[k] = curve(broad[k]) + elev[k] - levels[0][k];
    const bands = Array.from({ length: nb }, (_, b) => Float32Array.from(levels[b], (x, k) => x - levels[b + 1][k]));
    const rms = bands.map((d) => {
      let q = 0, c = 0;
      for (let k = 0; k < nv; k++) if (landV[k]) (q += d[k] * d[k]), c++;
      return Math.sqrt(q / Math.max(1, c));
    });
    // mm per shaped metre: fixed when manual; with auto relief it shrinks as the boost widens the land range,
    // so gains and scale are iterated to a fixed point (monotone, capped: a few rounds settle it)
    const mmPerM = (g: number[]) => {
      if (!params.autoRelief) return s * params.exaggeration;
      let lo = Infinity, hi = -Infinity;
      for (let k = 0; k < nv; k++) {
        if (!landV[k]) continue;
        let v = rest[k];
        for (let b = 0; b < nb; b++) v += g[b] * bands[b][k];
        (lo = Math.min(lo, v)), (hi = Math.max(hi, v));
      }
      return hi > lo ? s * Math.min(20, Math.max(0.25, params.reliefMm / ((hi - lo) * s))) : s * params.exaggeration;
    };
    let gains = bands.map(() => 1);
    for (let it = 0; it < 6; it++) {
      const mm = mmPerM(gains);
      gains = rms.map((r) => (r > 0 ? Math.min(MAX_BAND_GAIN, Math.max(1, params.detailMm / (r * mm))) : 1));
    }
    detailGain = Math.max(...gains);
    shaped = Float32Array.from(rest, (r, k) => bands.reduce((v, d, b) => v + gains[b] * d[k], r));
  } else shaped = Float32Array.from(elev, curve);
  // The detail can dip below the sea or tilt a lake: put the sea back at sea level, keep land at or above it
  // (except dry land that really is below it), and level each lake at its lowest vertex.
  let hasSea = false;
  const seaV = new Uint8Array(nv);
  for (let k = 0; k < n; k++) {
    if (!sea[k]) continue;
    hasSea = true;
    const v = Math.floor(k / nx) * vx + (k % nx);
    seaV[v] = seaV[v + 1] = seaV[v + vx] = seaV[v + vx + 1] = 1;
  }
  const seaLevel = curve(0);
  if (hasSea) for (let k = 0; k < nv; k++) shaped[k] = seaV[k] ? seaLevel : Math.max(shaped[k], Math.min(seaLevel, curve(elev[k])));
  {
    const seen = new Uint8Array(n);
    const verts: number[] = [];
    for (let k0 = 0; k0 < n; k0++) {
      if (land[k0] !== T.Water || sea[k0] || seen[k0]) continue;
      let lo = Infinity, hi = -Infinity, low = Infinity;
      verts.length = 0;
      seen[k0] = 1;
      sp = 0;
      stack[sp++] = k0;
      while (sp > 0) {
        const k = stack[--sp], i = k % nx, v = (k - i) / nx * vx + i;
        for (const w of [v, v + 1, v + vx, v + vx + 1]) verts.push(w), (lo = Math.min(lo, elev[w])), (hi = Math.max(hi, elev[w])), (low = Math.min(low, shaped[w]));
        for (const m of [i > 0 ? k - 1 : -1, i < nx - 1 ? k + 1 : -1, k - nx, k + nx < n ? k + nx : -1])
          if (m >= 0 && land[m] === T.Water && !sea[m] && !seen[m]) (seen[m] = 1), (stack[sp++] = m);
      }
      if (hi - lo <= LAKE_SPAN_M) for (const w of verts) shaped[w] = low; // streams descending the relief keep their slope
    }
  }
  let floor = Infinity, sLandMin = Infinity, sLandMax = -Infinity;
  for (let k = 0; k < nv; k++) floor = Math.min(floor, shaped[k]);
  for (let k = 0; k < nv; k++) if (landV[k]) (sLandMin = Math.min(sLandMin, shaped[k])), (sLandMax = Math.max(sLandMax, shaped[k]));
  if (sLandMin > sLandMax) (sLandMin = floor), (sLandMax = seaLevel); // no land at all

  // Auto relief: exaggeration that makes the land relief reliefMm tall.
  const autoEx = params.reliefMm / ((sLandMax - sLandMin) * s);
  const exaggeration = params.autoRelief && sLandMax - sLandMin > 1e-9 && landMax > landMin ? Math.min(20, Math.max(0.25, autoEx)) : params.exaggeration;
  const peakExaggeration = h0 > 0 ? exaggeration / (1 + (landMax - minE) / h0) : exaggeration;
  const z = new Float32Array(nv);
  const z0 = params.baseMm + params.minTerrainMm;
  for (let k = 0; k < nv; k++) z[k] = z0 + (shaped[k] - floor) * s * exaggeration;
  // Band planes: the height of ground at that elevation sitting on its own local mean (no detail).
  const zOf = (e: number) => z0 + (curve(e) - floor) * s * exaggeration;

  // Derived classes from real (unexaggerated) slope and elevation.
  const tanRock = Math.tan((params.rockSlopeDeg * Math.PI) / 180);
  const tan50 = Math.tan((50 * Math.PI) / 180);
  let cls = new Uint8Array(n);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const v = j * vx + i;
      const a = elev[v], b = elev[v + 1], c = elev[v + vx], d = elev[v + vx + 1];
      const mean = meanE[j * nx + i];
      const gx = (b + d - a - c) / (2 * dx);
      const gy = (c + d - a - b) / (2 * dy);
      const slope = Math.sqrt(gx * gx + gy * gy);
      let k = land[j * nx + i];
      if (sea[j * nx + i]) k = T.Sea; // includes land-cover Water inside the sea mask
      else if (slope > tanRock && k !== T.Water && k !== T.Urban) k = T.Rock;
      if (mean > params.snowlineM && slope < tan50 && (k === T.Ground || k === T.Rock)) k = T.Snow;
      cls[j * nx + i] = k;
    }
  }

  // 3×3 mode filter removes speckle narrower than ~2 nozzle widths; keeps current class on ties.
  const passes = Math.max(1, Math.round(0.8 / cellMm));
  const cnt = new Uint16Array(CLASS_COUNT);
  for (let p = 0; p < passes; p++) {
    const out = new Uint8Array(nx * ny);
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        cnt.fill(0);
        for (let jj = Math.max(0, j - 1); jj <= Math.min(ny - 1, j + 1); jj++)
          for (let ii = Math.max(0, i - 1); ii <= Math.min(nx - 1, i + 1); ii++) cnt[cls[jj * nx + ii]]++;
        let best = cls[j * nx + i];
        for (let c = 0; c < CLASS_COUNT; c++) if (cnt[c] > cnt[best]) best = c;
        out[j * nx + i] = best;
      }
    }
    cls = out;
  }

  for (let k = 0; k < nx * ny; k++) {
    if (pathMask[k]) cls[k] = T.Path;
    if (params.landOnly && cls[k] === T.Sea) cls[k] = T.Ground; // coast cells the cut keeps a sliver of: no sea-blue rim
    if (cls[k] === T.Sea && !params.enabled[T.Sea]) cls[k] = T.Water;
    if (params.enabled[cls[k] as ClassId] === false) cls[k] = T.Ground;
  }
  // Lakes from terrain tiles are already flat; recesses and waves come from mesh.ts offsets.
  const outline = Float64Array.from(spec.outline, (t, k) => t * (k % 2 ? ny : nx) * cellMm);
  const mask = params.landOnly || params.puzzlePieces > 1 || !isConvex(outline) ? footprintField(outline, nx, ny, cellMm, elevM, sea, pathMask, params.landOnly) : null;
  const { classSlot, bandSlots } = params.filaments;
  const slots = new Uint8Array(n);
  if (params.colorBy !== 'elevation') {
    for (let k = 0; k < n; k++) slots[k] = classSlot[cls[k] as ClassId];
    return { nx, ny, cellMm, z, classes: cls, outline, mask, slots, exaggeration, peakExaggeration, detailGain, bandEdgesM: [], bandEdgesZ: [] };
  }

  // Hypsometric bands: equal intervals over the land range, inner edges rounded to a nice step.
  const nb = Math.max(1, Math.round(params.bandCount));
  const step = (landMax - landMin) / nb;
  const unit = [500, 250, 100, 50, 10, 1].find((u) => u <= step / 4); // rounding moves an edge ≤ step/8
  const bandEdgesM = Array.from({ length: nb + 1 }, (_, b) => {
    const e = landMin + b * step;
    return b === 0 ? landMin : b === nb ? landMax : unit ? Math.round(e / unit) * unit : e;
  });
  let band = new Uint8Array(n);
  for (let j = 0; j < ny; j++)
    for (let i = 0; i < nx; i++) {
      const v = j * vx + i, k = j * nx + i;
      const mean = (elev[v] + elev[v + 1] + elev[v + vx] + elev[v + vx + 1]) / 4;
      let b = 0;
      while (b < nb - 1 && mean >= bandEdgesM[b + 1]) b++;
      band[k] = b;
    }
  // One light 3×3 majority pass (land cells vote) so band boundaries read as clean contours.
  const votes = new Uint16Array(nb);
  const out = new Uint8Array(n);
  for (let j = 0; j < ny; j++)
    for (let i = 0; i < nx; i++) {
      votes.fill(0);
      for (let jj = Math.max(0, j - 1); jj <= Math.min(ny - 1, j + 1); jj++)
        for (let ii = Math.max(0, i - 1); ii <= Math.min(nx - 1, i + 1); ii++) if (!sea[jj * nx + ii]) votes[band[jj * nx + ii]]++;
      let best = band[j * nx + i];
      for (let b = 0; b < nb; b++) if (votes[b] > votes[best]) best = b;
      out[j * nx + i] = best;
    }
  band = out;

  // Water keeps the water slot only for real lakes: 4-connected components whose surface spans ≤ 0.6 mm
  // (3 layers) and that are ≥ 3 mm across both ways. Streams descending the relief and small pond/stream
  // fragments print in their band, keeping the water texture.
  const comp = new Int32Array(n).fill(-1);
  const flat: boolean[] = [];
  for (let k0 = 0; k0 < n; k0++) {
    if (cls[k0] !== T.Water || comp[k0] >= 0) continue;
    const id = flat.length;
    let lo = Infinity, hi = -Infinity, i0 = nx, i1 = 0, j0 = ny, j1 = 0;
    comp[k0] = id;
    sp = 0;
    stack[sp++] = k0;
    while (sp > 0) {
      const k = stack[--sp], i = k % nx, j = (k - i) / nx, v = j * vx + i;
      (i0 = Math.min(i0, i)), (i1 = Math.max(i1, i)), (j0 = Math.min(j0, j)), (j1 = Math.max(j1, j));
      for (const w of [v, v + 1, v + vx, v + vx + 1]) (lo = Math.min(lo, z[w])), (hi = Math.max(hi, z[w]));
      for (const m of [i > 0 ? k - 1 : -1, i < nx - 1 ? k + 1 : -1, k - nx, k + nx < n ? k + nx : -1])
        if (m >= 0 && cls[m] === T.Water && comp[m] < 0) (comp[m] = id), (stack[sp++] = m);
    }
    flat.push(hi - lo <= 0.6 && (i1 - i0 + 1) * cellMm >= 3 && (j1 - j0 + 1) * cellMm >= 3);
  }
  for (let k = 0; k < n; k++) {
    const c = cls[k];
    slots[k] =
      c === T.Path || c === T.Sea || (c === T.Water && flat[comp[k]])
        ? classSlot[c as ClassId]
        : (bandSlots[Math.min(band[k], bandSlots.length - 1)] ?? classSlot[T.Ground]);
  }
  const bandEdgesZ = bandEdgesM.map(zOf);
  return { nx, ny, cellMm, z, classes: cls, outline, mask, slots, exaggeration, peakExaggeration, detailGain, bandEdgesM, bandEdgesZ };
}

/**
 * Footprint field for mesh.ts's marching squares (mm, > 0 inside, never 0) where the convex clip can't do: signed
 * distance to a concave outline, and with landOnly also the 0.5 m coast contour of the raw DEM (so the coast sits
 * between samples), forced to agree with the sea mask away from the coast. Keeps the pieces the track touches (else
 * the largest) and fills holes, so the print is one solid.
 */
function footprintField(
  outline: Float64Array,
  nx: number,
  ny: number,
  c: number,
  elevM: Float32Array,
  sea: Uint8Array,
  pathMask: Uint8Array,
  landOnly: boolean,
): Float32Array {
  const vx = nx + 1, nv = vx * (ny + 1), no = outline.length;
  const f = new Float32Array(nv);
  // Inside by crossing parity along each grid row, then distance (clamped to ±c) near each edge.
  const xs: number[] = [];
  for (let j = 0; j <= ny; j++) {
    const y = (ny - j) * c;
    xs.length = 0;
    for (let k = 0; k < no; k += 2) {
      const ax = outline[k], ay = outline[k + 1], bx = outline[(k + 2) % no], by = outline[(k + 3) % no];
      if (ay <= y !== by <= y) xs.push(ax + ((y - ay) * (bx - ax)) / (by - ay));
    }
    xs.sort((a, b) => a - b);
    for (let i = 0, q = 0; i <= nx; i++) {
      while (q < xs.length && xs[q] < i * c) q++;
      f[j * vx + i] = q % 2 ? c : -c;
    }
  }
  for (let k = 0; k < no; k += 2) {
    const ax = outline[k], ay = outline[k + 1], dx = outline[(k + 2) % no] - ax, dy = outline[(k + 3) % no] - ay;
    const L2 = dx * dx + dy * dy || 1;
    const i0 = Math.max(0, Math.floor(Math.min(ax, ax + dx) / c) - 1), i1 = Math.min(nx, Math.ceil(Math.max(ax, ax + dx) / c) + 1);
    const j0 = Math.max(0, ny - Math.ceil(Math.max(ay, ay + dy) / c) - 1), j1 = Math.min(ny, ny - Math.floor(Math.min(ay, ay + dy) / c) + 1);
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const px = i * c - ax, py = (ny - j) * c - ay, v = j * vx + i;
        const t = Math.max(0, Math.min(1, (px * dx + py * dy) / L2));
        const d = Math.hypot(px - t * dx, py - t * dy);
        if (d < Math.abs(f[v])) f[v] = f[v] > 0 ? d : -d;
      }
  }
  if (landOnly)
    for (let j = 0; j <= ny; j++)
      for (let i = 0; i <= nx; i++) {
        let s = 0, l = 0;
        for (const [ci, cj] of [[i - 1, j - 1], [i, j - 1], [i - 1, j], [i, j]])
          if (ci >= 0 && cj >= 0 && ci < nx && cj < ny) sea[cj * nx + ci] ? s++ : l++;
        const v = j * vx + i;
        let e = elevM[v] - 0.5; // the sea mask's threshold
        if (!l) e = Math.min(e, -0.1);
        else if (!s) e = Math.max(e, 0.1);
        f[v] = Math.min(f[v], Math.max(-c, Math.min(c, (e * c) / 10)));
      }
  const tiny = 1e-3 * c; // keeps every crossing strictly inside its cell side
  for (let v = 0; v < nv; v++) if (Math.abs(f[v]) < tiny) f[v] = f[v] > 0 ? tiny : -tiny;

  // Pieces: inside vertices 8-connected (mesh.ts keeps a saddle cell's two inside corners in one ring).
  const comp = new Int32Array(nv).fill(-1), stack = new Int32Array(nv), sizes: number[] = [];
  for (let v0 = 0; v0 < nv; v0++) {
    if (f[v0] <= 0 || comp[v0] >= 0) continue;
    const id = sizes.length;
    let sp = 0, size = 0;
    comp[v0] = id;
    stack[sp++] = v0;
    while (sp > 0) {
      const v = stack[--sp], i = v % vx, j = (v - i) / vx;
      size++;
      for (let jj = Math.max(0, j - 1); jj <= Math.min(ny, j + 1); jj++)
        for (let ii = Math.max(0, i - 1); ii <= Math.min(nx, i + 1); ii++) {
          const w = jj * vx + ii;
          if (f[w] > 0 && comp[w] < 0) (comp[w] = id), (stack[sp++] = w);
        }
    }
    sizes.push(size);
  }
  if (!sizes.length) return landOnly ? footprintField(outline, nx, ny, c, elevM, sea, pathMask, false) : f; // no land at all
  const keep = new Uint8Array(sizes.length);
  for (let k = 0; k < nx * ny; k++) {
    if (!pathMask[k]) continue;
    const v = ((k - (k % nx)) / nx) * vx + (k % nx);
    for (const w of [v, v + 1, v + vx, v + vx + 1]) if (comp[w] >= 0) keep[comp[w]] = 1;
  }
  if (!keep.includes(1)) keep[sizes.reduce((b, s, k) => (s > sizes[b] ? k : b), 0)] = 1;
  for (let v = 0; v < nv; v++) if (f[v] > 0 && !keep[comp[v]]) f[v] = -c;

  // Holes: outside vertices (4-connected, the complement of the 8-connected inside) not reaching the border.
  const out = new Uint8Array(nv);
  let sp = 0;
  for (let v = 0; v < nv; v++) {
    const i = v % vx, j = (v - i) / vx;
    if (f[v] <= 0 && (i === 0 || j === 0 || i === nx || j === ny)) (out[v] = 1), (stack[sp++] = v);
  }
  while (sp > 0) {
    const v = stack[--sp], i = v % vx;
    for (const w of [i > 0 ? v - 1 : -1, i < nx ? v + 1 : -1, v - vx, v + vx < nv ? v + vx : -1])
      if (w >= 0 && f[w] <= 0 && !out[w]) (out[w] = 1), (stack[sp++] = w);
  }
  for (let v = 0; v < nv; v++) if (f[v] <= 0 && !out[v]) f[v] = c;
  return f;
}
