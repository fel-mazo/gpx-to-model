import { CLASS_COUNT, TerrainClass as T, type ClassId, type GridSpec, type ModelGrid, type ModelParams } from './types';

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

  // Auto relief: exaggeration that makes the land relief reliefMm tall.
  const s = cellMm / dx; // horizontal model mm per ground metre
  const autoEx = params.reliefMm / ((landMax - landMin) * s);
  const exaggeration = params.autoRelief && landMax > landMin ? Math.min(20, Math.max(0.25, autoEx)) : params.exaggeration;
  const z = new Float32Array(nv);
  const z0 = params.baseMm + params.minTerrainMm;
  for (let k = 0; k < nv; k++) z[k] = z0 + (elev[k] - minE) * s * exaggeration;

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
    if (cls[k] === T.Sea && !params.enabled[T.Sea]) cls[k] = T.Water;
    if (params.enabled[cls[k] as ClassId] === false) cls[k] = T.Ground;
  }
  // Lakes from terrain tiles are already flat; recesses and waves come from mesh.ts offsets.
  const outline = Float64Array.from(spec.outline, (t, k) => t * (k % 2 ? ny : nx) * cellMm);
  const { classSlot, bandSlots } = params.filaments;
  const slots = new Uint8Array(n);
  if (params.colorBy !== 'elevation') {
    for (let k = 0; k < n; k++) slots[k] = classSlot[cls[k] as ClassId];
    return { nx, ny, cellMm, z, classes: cls, outline, slots, exaggeration, bandEdgesM: [], bandEdgesZ: [] };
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
  const bandEdgesZ = bandEdgesM.map((e) => z0 + (e - minE) * s * exaggeration);
  return { nx, ny, cellMm, z, classes: cls, outline, slots, exaggeration, bandEdgesM, bandEdgesZ };
}
