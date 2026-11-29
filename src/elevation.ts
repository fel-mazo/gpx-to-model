import type { BBox } from './types';
import { ctx2d } from './landcover';

const TILE = 256;
const MAX_ZOOM = 15;
const MAX_TILES = 100;
const CONCURRENCY = 8;
const tileUrl = (z: number, x: number, y: number) =>
  `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;

// Web-Mercator global pixel coordinates at zoom z.
const lonToPx = (lon: number, z: number) => ((lon + 180) / 360) * TILE * 2 ** z;
const latToPx = (lat: number, z: number) => {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * TILE * 2 ** z;
};

/** Zoom + tile range covering bbox: finest zoom ≤ 15 whose pixels are no coarser than the grid, capped at ~100 tiles. */
export function tileRange(bbox: BBox, vx: number, vy: number) {
  const { south, west, north, east } = bbox;
  const cosLat = Math.cos((((south + north) / 2) * Math.PI) / 180);
  const dLon = (east - west) / (vx - 1);
  const dLat = (north - south) / (vy - 1);
  // pixel size in degrees at zoom z: 360/(256·2^z) in lon, ×cos(lat) in lat
  const need = Math.max(Math.log2(360 / (TILE * dLon)), Math.log2((360 * cosLat) / (TILE * dLat)));
  // inverted/degenerate bbox → need = NaN, which would never hit the exit test below; ±Infinity clamps fine
  let z = Number.isNaN(need) ? 0 : Math.min(MAX_ZOOM, Math.max(0, Math.ceil(need)));
  for (;;) {
    const n = 2 ** z - 1;
    // ±1 px margin so bilinear neighbours at the edges are inside the mosaic
    const x0 = Math.max(0, Math.floor((lonToPx(west, z) - 1) / TILE));
    const x1 = Math.min(n, Math.floor((lonToPx(east, z) + 1) / TILE));
    const y0 = Math.max(0, Math.floor((latToPx(north, z) - 1) / TILE));
    const y1 = Math.min(n, Math.floor((latToPx(south, z) + 1) / TILE));
    if ((x1 - x0 + 1) * (y1 - y0 + 1) <= MAX_TILES || z <= 0) return { z, x0, x1, y0, y1 };
    z--;
  }
}

async function loadTile(z: number, x: number, y: number): Promise<Uint8ClampedArray> {
  const url = tileUrl(z, x, y);
  let res: Response;
  try {
    res = await fetch(url);
  } catch {
    throw new Error(`Elevation tile ${z}/${x}/${y} could not be downloaded (network error)`);
  }
  if (!res.ok) throw new Error(`Elevation tile ${z}/${x}/${y} missing (HTTP ${res.status})`);
  // no colour management: Terrarium RGB encodes metres, any conversion corrupts heights
  const bmp = await createImageBitmap(await res.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const ctx = ctx2d(TILE, TILE);
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  return ctx.getImageData(0, 0, TILE, TILE).data;
}

/** Terrarium RGB → metres. */
export const terrarium = (r: number, g: number, b: number) => r * 256 + g + b / 256 - 32768;

export async function fetchElevation(
  bbox: BBox,
  vx: number,
  vy: number,
  onProgress?: (done: number, total: number) => void,
): Promise<Float32Array> {
  const { z, x0, x1, y0, y1 } = tileRange(bbox, vx, vy);
  const W = (x1 - x0 + 1) * TILE;
  const H = (y1 - y0 + 1) * TILE;
  const mosaic = new Float32Array(W * H);

  const jobs: [number, number][] = [];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) jobs.push([x, y]);
  let next = 0, done = 0;
  onProgress?.(0, jobs.length);
  const worker = async () => {
    while (next < jobs.length) {
      const [x, y] = jobs[next++];
      const px = await loadTile(z, x, y);
      const ox = (x - x0) * TILE, oy = (y - y0) * TILE;
      for (let r = 0; r < TILE; r++)
        for (let c = 0; c < TILE; c++) {
          const k = (r * TILE + c) * 4;
          mosaic[(oy + r) * W + ox + c] = terrarium(px[k], px[k + 1], px[k + 2]);
        }
      onProgress?.(++done, jobs.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, worker));

  // Each vertex = mean elevation over its own cell footprint, integrated exactly over the mosaic pixels.
  // Point sampling + a blur shaved 100–300 m off sharp summits (Corsica: Rotondo came out taller than Cinto).
  // Mercator is separable, so the footprint is an x span per column and a y span per row.
  const { south, west, north, east } = bbox;
  const dLon = (east - west) / (vx - 1), dLat = (north - south) / (vy - 1);
  const xs = Array.from({ length: vx }, (_, i) =>
    footprint(lonToPx(west + (i - 0.5) * dLon, z) - x0 * TILE, lonToPx(west + (i + 0.5) * dLon, z) - x0 * TILE, W));
  const ys = Array.from({ length: vy }, (_, j) =>
    footprint(latToPx(north - (j - 0.5) * dLat, z) - y0 * TILE, latToPx(north - (j + 0.5) * dLat, z) - y0 * TILE, H));
  return boxSample(mosaic, W, H, xs, ys);
}

/** Pixel span [a, b] widened to ≥ 1 px (→ bilinear when the grid is finer than the DEM), kept inside [0, n]. */
function footprint(a: number, b: number, n: number): [number, number] {
  const c = (a + b) / 2, h = Math.max(0.5, (b - a) / 2);
  const lo = Math.max(0, Math.min(n - 1, c - h));
  return [lo, Math.min(n, Math.max(lo + 1, c + h))];
}

/** Mean of a piecewise-constant raster (pixel i covers [i, i+1]) over each xs[i] × ys[j] box. */
export function boxSample(src: Float32Array, W: number, H: number, xs: [number, number][], ys: [number, number][]): Float32Array {
  const integ = (P: Float64Array, t: number) => {
    const k = Math.min(Math.floor(t), P.length - 2);
    return P[k] + (P[k + 1] - P[k]) * (t - k);
  };
  const vx = xs.length, vy = ys.length;
  const buf = new Float64Array(Math.max(W, H) + 1); // prefix sums, buf[0] stays 0
  const rowMean = new Float64Array(H * vx); // x-mean of every mosaic row, per vertex column
  const Pw = buf.subarray(0, W + 1), Ph = buf.subarray(0, H + 1);
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) Pw[c + 1] = Pw[c] + src[r * W + c];
    for (let i = 0; i < vx; i++) rowMean[r * vx + i] = (integ(Pw, xs[i][1]) - integ(Pw, xs[i][0])) / (xs[i][1] - xs[i][0]);
  }
  const out = new Float32Array(vx * vy);
  for (let i = 0; i < vx; i++) {
    for (let r = 0; r < H; r++) Ph[r + 1] = Ph[r] + rowMean[r * vx + i];
    for (let j = 0; j < vy; j++) out[j * vx + i] = (integ(Ph, ys[j][1]) - integ(Ph, ys[j][0])) / (ys[j][1] - ys[j][0]);
  }
  return out;
}
