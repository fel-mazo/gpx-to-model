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

  // Bilinear sample at vertex positions; mercator is separable so x per column, y per row.
  const { south, west, north, east } = bbox;
  const col = (lon: number) => Math.min(W - 1.001, Math.max(0, lonToPx(lon, z) - x0 * TILE - 0.5));
  const row = (lat: number) => Math.min(H - 1.001, Math.max(0, latToPx(lat, z) - y0 * TILE - 0.5));
  const fx = Float64Array.from({ length: vx }, (_, i) => col(west + (i / (vx - 1)) * (east - west)));
  const out = new Float32Array(vx * vy);
  for (let j = 0; j < vy; j++) {
    const fy = row(north - (j / (vy - 1)) * (north - south));
    const y = Math.floor(fy), ty = fy - y;
    for (let i = 0; i < vx; i++) {
      const x = Math.floor(fx[i]), tx = fx[i] - x;
      const a = y * W + x, b = a + W;
      out[j * vx + i] =
        (mosaic[a] * (1 - tx) + mosaic[a + 1] * tx) * (1 - ty) + (mosaic[b] * (1 - tx) + mosaic[b + 1] * tx) * ty;
    }
  }
  return blur121(out, vx, vy);
}

/** One separable [1,2,1]/4 pass, edges clamped. */
function blur121(src: Float32Array, w: number, h: number): Float32Array {
  const tmp = new Float32Array(src.length);
  const dst = new Float32Array(src.length);
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      const k = j * w + i;
      tmp[k] = (src[k - (i > 0 ? 1 : 0)] + 2 * src[k] + src[k + (i < w - 1 ? 1 : 0)]) / 4;
    }
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      const k = j * w + i;
      dst[k] = (tmp[k - (j > 0 ? w : 0)] + 2 * tmp[k] + tmp[k + (j < h - 1 ? w : 0)]) / 4;
    }
  return dst;
}
