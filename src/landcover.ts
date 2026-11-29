import osmtogeojson from 'osmtogeojson';
import type { Position } from 'geojson';
import { TerrainClass, type BBox, type ClassId, type LatLon } from './types';

// Tried in order; any non-OK status (429/502/503/504…) or timeout moves straight to the next one.
const ENDPOINTS = ['https://overpass-api.de/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
const TIMEOUT_S = 45; // per endpoint: slow-but-OK queries take ~40 s; worst case all-fail ≈ 90 s
const BUILDINGS_MAX_KM2 = 100;
const OSM_MAX_KM2 = 600; // larger areas: raster only (Overpass can't serve forests/landuse for a whole island)

// Esri / Impact Observatory Sentinel-2 10 m land cover: public, CORS, raw class codes as greyscale U8 PNG.
const RASTER_URL = 'https://ic.imagery1.arcgis.com/arcgis/rest/services/Sentinel2_10m_LandCover/ImageServer/exportImage';
const RASTER_MAX_PX = 4000; // service maxImageWidth/Height
// ponytail: pinned to the 2025 map (latest in the service as of 2026-11); bump when a newer year lands
const RASTER_TIME = '1735689600000,1767225599000';
const RASTER_CLASSES: Partial<Record<number, ClassId>> = {
  1: TerrainClass.Water,
  2: TerrainClass.Forest,
  7: TerrainClass.Urban,
  8: TerrainClass.Rock,
  9: TerrainClass.Snow,
}; // 4 flooded veg, 5 crops, 10 clouds, 11 rangeland, 253 nodata (open sea) → Ground
const STREAMS_MAX_CELL_M = 30; // coarser cells → streams would be ≥45 m wide blobs, skip them (client-side, so the cached query doesn't depend on cell size)

/** 2D context on an OffscreenCanvas, or a DOM canvas where OffscreenCanvas is missing. */
export function ctx2d(w: number, h: number): CanvasRenderingContext2D {
  const opts = { willReadFrequently: true };
  if (typeof OffscreenCanvas !== 'undefined')
    return new OffscreenCanvas(w, h).getContext('2d', opts) as unknown as CanvasRenderingContext2D;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c.getContext('2d', opts) as CanvasRenderingContext2D;
}

/** Clear, draw opaque white, then set out[k] = value where alpha ≥ 128 (cell centre covered). */
function paint(ctx: CanvasRenderingContext2D, out: Uint8Array, value: number, draw: () => void) {
  const { width, height } = ctx.canvas;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = ctx.strokeStyle = '#fff';
  ctx.lineCap = ctx.lineJoin = 'round';
  draw();
  const a = ctx.getImageData(0, 0, width, height).data;
  for (let k = 0; k < out.length; k++) if (a[k * 4 + 3] >= 128) out[k] = value;
}

function projector(bbox: BBox, nx: number, ny: number) {
  const { south, west, north, east } = bbox;
  return (ctx: CanvasRenderingContext2D, line: Position[]) =>
    line.forEach(([lon, lat], k) => {
      const x = ((lon - west) / (east - west)) * nx;
      const y = ((north - lat) / (north - south)) * ny;
      if (k) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    });
}

export function rasterizePath(points: LatLon[], bbox: BBox, nx: number, ny: number, widthCells: number): Uint8Array {
  const out = new Uint8Array(nx * ny);
  const ctx = ctx2d(nx, ny);
  const trace = projector(bbox, nx, ny);
  paint(ctx, out, 1, () => {
    ctx.lineWidth = Math.max(1, widthCells);
    ctx.beginPath();
    // one subpath per trkseg/trk so gaps between segments aren't bridged
    let line: Position[] = [];
    const flush = () => {
      if (line.length) trace(ctx, line.length === 1 ? [line[0], line[0]] : line);
      line = [];
    };
    for (const p of points) {
      if (p.newSegment) flush();
      line.push([p.lon, p.lat]);
    }
    flush();
    ctx.stroke();
  });
  return out;
}

/** Overpass is slow (30 s+); memoise responses in the Cache API, keyed by a hash of the query. */
async function overpass(query: string): Promise<unknown> {
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(query)))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const key = `/__overpass-cache/${hash}`;
  const cache = await caches?.open('overpass-v1').catch(() => undefined);
  const hit = await cache?.match(key);
  if (hit) return hit.json();

  const errors: string[] = [];
  for (const url of ENDPOINTS) {
    try {
      const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }), signal: AbortSignal.timeout(TIMEOUT_S * 1000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const json = JSON.parse(text);
      // Overpass reports timeouts / OOM as 200 + partial data + remark
      if (typeof json.remark === 'string' && /error/i.test(json.remark)) throw new Error(json.remark);
      await cache?.put(key, new Response(text, { headers: { 'content-type': 'application/json' } })).catch(() => {});
      return json;
    } catch (e) {
      errors.push(`${new URL(url).host}: ${e instanceof Error ? e.message : e}`);
    }
  }
  throw new Error(errors.join('; '));
}

/** One exportImage request in EPSG:4326; bbox must have square-degree pixels (w/h = dLon/dLat) or the service pads it. Cached. */
async function rasterTile(bbox: BBox, w: number, h: number): Promise<Uint8ClampedArray> {
  const url =
    `${RASTER_URL}?bbox=${bbox.west},${bbox.south},${bbox.east},${bbox.north}&bboxSR=4326&imageSR=4326&size=${w},${h}` +
    `&format=png&pixelType=U8&interpolation=RSP_NearestNeighbor&time=${RASTER_TIME}` +
    `&renderingRule=${encodeURIComponent('{"rasterFunction":"None"}')}&f=image`;
  const cache = await caches?.open('landcover-raster-v1').catch(() => undefined);
  let res = await cache?.match(url);
  if (!res) {
    res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    // errors come back as 200 + JSON, so check the type too
    if (!res.ok || !res.headers.get('content-type')?.startsWith('image/'))
      throw new Error(`HTTP ${res.status} ${res.headers.get('content-type') ?? ''}`.trim());
    await cache?.put(url, res.clone()).catch(() => {});
  }
  // no colour management: the grey level is the class code
  const bmp = await createImageBitmap(await res.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const ctx = ctx2d(w, h);
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  return ctx.getImageData(0, 0, w, h).data;
}

/**
 * Sentinel-2 land cover resampled (nearest) to the nx×ny cell grid, as ClassIds.
 * exportImage keeps pixels square in degrees (it grows the extent otherwise), while our cells are square
 * in metres, so fetch square-degree pixels at the finer cell pitch and pick the pixel under each cell centre.
 */
async function fetchRaster(bbox: BBox, nx: number, ny: number): Promise<Uint8Array> {
  const dLon = bbox.east - bbox.west, dLat = bbox.north - bbox.south;
  const px = Math.min(dLon / nx, dLat / ny);
  const W = Math.ceil(dLon / px), H = Math.ceil(dLat / px);
  const codes = new Uint8Array(W * H);
  const jobs: Promise<void>[] = [];
  for (let y0 = 0; y0 < H; y0 += RASTER_MAX_PX)
    for (let x0 = 0; x0 < W; x0 += RASTER_MAX_PX) {
      const w = Math.min(RASTER_MAX_PX, W - x0), h = Math.min(RASTER_MAX_PX, H - y0);
      const sub = { west: bbox.west + x0 * px, east: bbox.west + (x0 + w) * px, north: bbox.north - y0 * px, south: bbox.north - (y0 + h) * px };
      jobs.push(
        rasterTile(sub, w, h).then((rgba) => {
          for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) codes[(y0 + y) * W + x0 + x] = rgba[(y * w + x) * 4];
        }),
      );
    }
  await Promise.all(jobs);
  const out = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    const y = Math.min(H - 1, Math.floor((((j + 0.5) / ny) * dLat) / px));
    for (let i = 0; i < nx; i++) {
      const x = Math.min(W - 1, Math.floor((((i + 0.5) / nx) * dLon) / px));
      out[j * nx + i] = RASTER_CLASSES[codes[y * W + x]] ?? TerrainClass.Ground;
    }
  }
  return out;
}

type Layer = { polys: Position[][][]; lines: { line: Position[]; width: number }[] };

/** Sentinel-2 raster as the base everywhere; crisper OSM features painted on top when the area is ≤ OSM_MAX_KM2. */
export async function fetchLandcover(bbox: BBox, nx: number, ny: number): Promise<Uint8Array> {
  const cellM = ((bbox.east - bbox.west) * 111320 * Math.cos((((bbox.south + bbox.north) / 2) * Math.PI) / 180)) / nx;
  // Query a bbox snapped outward to a 0.02° grid, so small margin/shape/rotation changes share one
  // cached response. Rasterising below still uses the real bbox.
  const snap = (v: number, f: (x: number) => number) => (f(v / 0.02) * 0.02).toFixed(2);
  const [south, west] = [snap(bbox.south, Math.floor), snap(bbox.west, Math.floor)];
  const [north, east] = [snap(bbox.north, Math.ceil), snap(bbox.east, Math.ceil)];
  const widthKm = (+east - +west) * 111.32 * Math.cos((((+south + +north) / 2) * Math.PI) / 180);
  const heightKm = (+north - +south) * 111.32;
  const query = `[out:json][timeout:${TIMEOUT_S}][bbox:${south},${west},${north},${east}];
(
  wr[natural~"^(water|wood|glacier|bare_rock|scree|cliff|shingle)$"];
  wr[landuse~"^(reservoir|basin|forest|residential|commercial|industrial|retail)$"];
  wr[waterway=riverbank];
  way[waterway~"^(river|canal|stream)$"];
  ${widthKm * heightKm <= BUILDINGS_MAX_KM2 ? 'way[building];' : ''}
);
out body; >; out skel qt;`;
  const useOsm = widthKm * heightKm <= OSM_MAX_KM2;
  const [raster, osm] = await Promise.allSettled([
    fetchRaster(bbox, nx, ny),
    useOsm ? overpass(query) : Promise.reject(new Error(`skipped, area > ${OSM_MAX_KM2} km²`)),
  ]);
  if (raster.status === 'rejected' && osm.status === 'rejected') {
    const why = (r: PromiseSettledResult<unknown>) => (r.status === 'rejected' ? (r.reason instanceof Error ? r.reason.message : r.reason) : 'ok');
    throw new Error(`Land cover unavailable (Sentinel-2: ${why(raster)}; OpenStreetMap: ${why(osm)})`);
  }
  const out = raster.status === 'fulfilled' ? raster.value : new Uint8Array(nx * ny); // Ground = 0
  if (osm.status === 'rejected') return out;
  const geo = osmtogeojson(osm.value);

  const layers = new Map<ClassId, Layer>();
  for (const f of geo.features) {
    const t = (f.properties ?? {}) as Record<string, string>;
    const cls = classify(t);
    if (cls === undefined || (t.waterway === 'stream' && cellM > STREAMS_MAX_CELL_M)) continue;
    const layer = layers.get(cls) ?? { polys: [], lines: [] };
    layers.set(cls, layer);
    const g = f.geometry;
    if (g.type === 'Polygon') layer.polys.push(g.coordinates);
    else if (g.type === 'MultiPolygon') layer.polys.push(...g.coordinates);
    else if (g.type === 'LineString') {
      // waterway widths in cells: rivers ≥3 (or ~25 m), canals 2, streams 1.5; cliffs 1.5
      const width =
        t.waterway === 'river' ? Math.max(3, 25 / cellM)
        : t.waterway === 'canal' ? 2
        : t.waterway === 'stream' || t.natural === 'cliff' ? 1.5
        : 0; // unclosed area ways (broken data): ignore
      if (width) layer.lines.push({ line: g.coordinates, width });
    }
  }

  const ctx = ctx2d(nx, ny);
  const trace = projector(bbox, nx, ny);
  for (const cls of [TerrainClass.Forest, TerrainClass.Urban, TerrainClass.Rock, TerrainClass.Snow, TerrainClass.Water]) {
    const layer = layers.get(cls);
    if (!layer) continue;
    paint(ctx, out, cls, () => {
      for (const rings of layer.polys) {
        ctx.beginPath();
        for (const ring of rings) trace(ctx, ring);
        ctx.fill('evenodd');
      }
      for (const { line, width } of layer.lines) {
        ctx.lineWidth = width;
        ctx.beginPath();
        trace(ctx, line);
        ctx.stroke();
      }
    });
  }
  return out;
}

function classify(t: Record<string, string>): ClassId | undefined {
  const { natural: n, landuse: l, waterway: w } = t;
  if (n === 'water' || w === 'riverbank' || l === 'reservoir' || l === 'basin') return TerrainClass.Water;
  if (w === 'river' || w === 'stream' || w === 'canal') return TerrainClass.Water;
  if (n === 'glacier') return TerrainClass.Snow;
  if (n === 'bare_rock' || n === 'scree' || n === 'cliff' || n === 'shingle') return TerrainClass.Rock;
  if (n === 'wood' || l === 'forest') return TerrainClass.Forest;
  if (t.building || l === 'residential' || l === 'commercial' || l === 'industrial' || l === 'retail')
    return TerrainClass.Urban;
  return undefined;
}
