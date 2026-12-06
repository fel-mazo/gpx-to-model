import type { BBox, LatLon } from './types';

const MAX_LAT = 85.05; // Web Mercator limit: elevation tiles end here

export function parseGpx(xml: string): LatLon[] {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('Invalid GPX: XML parse error');
  for (const tag of ['trkpt', 'rtept', 'wpt']) {
    const pts: LatLon[] = [];
    let seg: Element | null = null;
    for (const el of doc.getElementsByTagNameNS('*', tag)) {
      const lat = parseFloat(el.getAttribute('lat') ?? '');
      const lon = parseFloat(el.getAttribute('lon') ?? '');
      const where = `${tag} #${pts.length + 1}`;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error(`Invalid GPX: ${where} has a missing or non-numeric lat/lon`);
      if (Math.abs(lat) > MAX_LAT) throw new Error(`Invalid GPX: ${where} latitude ${lat} out of range (±${MAX_LAT}°)`);
      if (Math.abs(lon) > 180) throw new Error(`Invalid GPX: ${where} longitude ${lon} out of range (±180°)`);
      const ele = parseFloat(el.getElementsByTagNameNS('*', 'ele')[0]?.textContent ?? '');
      const p: LatLon = Number.isFinite(ele) ? { lat, lon, ele } : { lat, lon };
      // each trkseg is its own parent element, so a parent change = new segment or new track
      if (tag === 'trkpt' && seg && el.parentElement !== seg) p.newSegment = true;
      if (tag === 'trkpt') seg = el.parentElement;
      pts.push(p);
    }
    if (pts.length) return pts;
  }
  throw new Error('GPX contains no track, route or waypoint coordinates');
}

/** Track bounding box grown by radiusKm on every side. */
export function trackBBox(points: LatLon[], radiusKm: number): BBox {
  if (!points.length) throw new Error('Empty track');
  let south = Infinity, north = -Infinity, west = Infinity, east = -Infinity;
  for (const p of points) {
    south = Math.min(south, p.lat);
    north = Math.max(north, p.lat);
    west = Math.min(west, p.lon);
    east = Math.max(east, p.lon);
  }
  const dLat = radiusKm / 111.32;
  const dLon = dLat / Math.cos((((south + north) / 2) * Math.PI) / 180);
  return { south: south - dLat, north: north + dLat, west: west - dLon, east: east + dLon };
}

/** Moving average over ±w samples, the window shrinking at the ends so they stay put. */
function smooth(a: number[], w: number): number[] {
  return a.map((_, k) => {
    const h = Math.min(w, k, a.length - 1 - k);
    let s = 0;
    for (let q = k - h; q <= k + h; q++) s += a[q];
    return s / (2 * h + 1);
  });
}

/**
 * Distance (mm) from each grid vertex ((nx+1)*(ny+1), row 0 = north, same projection as rasterizePath) to the track
 * line, capped at halfWidthMm + 2 cells. The line is resampled every half cell and box-smoothed twice over ±smoothMm
 * (≈ Gaussian): GPS jitter gone, corners rounded.
 */
export function trackDistance(points: LatLon[], bbox: BBox, nx: number, ny: number, cellMm: number, halfWidthMm: number, smoothMm: number) {
  const vx = nx + 1, step = 0.5, maxMm = halfWidthMm + 2 * cellMm;
  const dist = new Float32Array(vx * (ny + 1)).fill(maxMm);
  const r = maxMm / cellMm, w = Math.max(1, Math.round(smoothMm / cellMm / step));
  const chains: [number, number][][] = [];
  for (const p of points) {
    const xy: [number, number] = [((p.lon - bbox.west) / (bbox.east - bbox.west)) * nx, ((bbox.north - p.lat) / (bbox.north - bbox.south)) * ny];
    if (p.newSegment || !chains.length) chains.push([xy]);
    else chains[chains.length - 1].push(xy);
  }
  for (const chain of chains) {
    const xs: number[] = [chain[0][0]], ys: number[] = [chain[0][1]];
    for (let k = 1; k < chain.length; k++) {
      const [ax, ay] = chain[k - 1], [bx, by] = chain[k], n = Math.ceil(Math.hypot(bx - ax, by - ay) / step);
      for (let q = 1; q <= n; q++) xs.push(ax + ((bx - ax) * q) / n), ys.push(ay + ((by - ay) * q) / n);
    }
    const X = smooth(smooth(xs, w), w), Y = smooth(smooth(ys, w), w);
    for (let k = 0; k < X.length; k++) {
      const a = k ? k - 1 : 0, ax = X[a], ay = Y[a], dx = X[k] - ax, dy = Y[k] - ay, L2 = dx * dx + dy * dy;
      const i0 = Math.max(0, Math.ceil(Math.min(ax, X[k]) - r)), i1 = Math.min(nx, Math.floor(Math.max(ax, X[k]) + r));
      const j0 = Math.max(0, Math.ceil(Math.min(ay, Y[k]) - r)), j1 = Math.min(ny, Math.floor(Math.max(ay, Y[k]) + r));
      for (let j = j0; j <= j1; j++)
        for (let i = i0; i <= i1; i++) {
          const t = L2 ? Math.min(1, Math.max(0, ((i - ax) * dx + (j - ay) * dy) / L2)) : 0;
          const d = Math.hypot(i - ax - t * dx, j - ay - t * dy) * cellMm, v = j * vx + i;
          if (d < dist[v]) dist[v] = d;
        }
    }
  }
  return dist;
}
