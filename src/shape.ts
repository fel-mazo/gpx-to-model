import type { BBox, LatLon, MapShape } from './types';

const M_PER_DEG = 111320; // same constant as trackBBox, so a 0° rectangle reproduces it exactly
const CIRCLE_VERTICES = 360;

/**
 * Smallest-within-reason footprint of `shape` that keeps every track point at least `marginKm` from
 * its edge. Returns the polygon's lat/lon bounding box and the polygon itself as a CCW
 * [u0,v0,u1,v1,...] outline in fractions of that box (u west→east, v south→north).
 */
export function fitShape(points: LatLon[], marginKm: number, shape: MapShape, rotationDeg: number): { bbox: BBox; outline: number[] } {
  if (!points.length) throw new Error('Empty track');
  // Local equirectangular frame centred on the track's extent: x east, y north, metres.
  let south = Infinity, north = -Infinity, west = Infinity, east = -Infinity;
  for (const p of points) {
    south = Math.min(south, p.lat);
    north = Math.max(north, p.lat);
    west = Math.min(west, p.lon);
    east = Math.max(east, p.lon);
  }
  const lat0 = (south + north) / 2;
  const lon0 = (west + east) / 2;
  const kx = M_PER_DEG * Math.cos((lat0 * Math.PI) / 180);
  const xy = points.map((p) => [(p.lon - lon0) * kx, (p.lat - lat0) * M_PER_DEG]);
  const margin = marginKm * 1000;
  const rot = shape === 'circle' ? 0 : (rotationDeg * Math.PI) / 180;
  const poly: number[][] = [];

  if (shape === 'rectangle' || shape === 'square') {
    // Bounds in the frame rotated by −rotation, then the corners rotated back.
    const c = Math.cos(rot), s = Math.sin(rot);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const [x, y] of xy) {
      const rx = c * x + s * y, ry = -s * x + c * y;
      x0 = Math.min(x0, rx); x1 = Math.max(x1, rx);
      y0 = Math.min(y0, ry); y1 = Math.max(y1, ry);
    }
    let hw = (x1 - x0) / 2 + margin, hh = (y1 - y0) / 2 + margin;
    if (shape === 'square') hw = hh = Math.max(hw, hh);
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    for (const [qx, qy] of [[cx - hw, cy - hh], [cx + hw, cy - hh], [cx + hw, cy + hh], [cx - hw, cy + hh]])
      poly.push([c * qx - s * qy, s * qx + c * qy]);
  } else {
    // Regular N-gon with edge normals at offset + k·360/N + rotation; flat-top hexagon / axis-aligned octagon at 0°.
    // Circle = 360-gon around the extent midpoint, circumscribing radius+margin.
    // ponytail: least-squares centre, not the optimal one; a few % larger than minimal at worst.
    const n = shape === 'hexagon' ? 6 : shape === 'octagon' ? 8 : CIRCLE_VERTICES;
    const normals = Array.from({ length: n }, (_, k) => {
      const a = (shape === 'hexagon' ? Math.PI / 6 : 0) + (k * 2 * Math.PI) / n + rot;
      return [Math.cos(a), Math.sin(a), a];
    });
    // Centre: the normals are symmetric, so least squares of n_k·c = midpoint of extremes is c = 2/N Σ n_k m_k.
    let cx = 0, cy = 0;
    if (shape !== 'circle') {
      for (const [nx, ny] of normals) {
        let lo = Infinity, hi = -Infinity;
        for (const [x, y] of xy) {
          const d = nx * x + ny * y;
          lo = Math.min(lo, d); hi = Math.max(hi, d);
        }
        cx += (nx * (lo + hi)) / n;
        cy += (ny * (lo + hi)) / n;
      }
    }
    let off = 0;
    for (const [nx, ny] of normals) for (const [x, y] of xy) off = Math.max(off, nx * (x - cx) + ny * (y - cy));
    const r = (off + margin) / Math.cos(Math.PI / n); // edge lines at off+margin → vertices at this radius
    for (const [, , a] of normals) {
      const va = a + Math.PI / n;
      poly.push([cx + r * Math.cos(va), cy + r * Math.sin(va)]);
    }
  }

  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const [x, y] of poly) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  const bbox: BBox = {
    south: lat0 + y0 / M_PER_DEG,
    north: lat0 + y1 / M_PER_DEG,
    west: lon0 + x0 / kx,
    east: lon0 + x1 / kx,
  };
  const outline = poly.flatMap(([x, y]) => [(x - x0) / (x1 - x0), (y - y0) / (y1 - y0)]);
  return { bbox, outline };
}

/** A drawn boundary as the footprint: its lat/lon box and the polygon as a CCW outline in fractions of that box. */
export function fitPolygon(points: LatLon[]): { bbox: BBox; outline: number[] } {
  const lat = points.map((p) => p.lat), lon = points.map((p) => p.lon);
  const bbox: BBox = { south: Math.min(...lat), north: Math.max(...lat), west: Math.min(...lon), east: Math.max(...lon) };
  const u = (p: LatLon) => [(p.lon - bbox.west) / (bbox.east - bbox.west), (p.lat - bbox.south) / (bbox.north - bbox.south)];
  const outline = points.flatMap(u);
  return { bbox, outline: polygonArea(outline) < 0 ? [...points].reverse().flatMap(u) : outline };
}

/** True when a CCW flat [x0,y0,...] polygon has no reflex corner. */
export function isConvex(p: ArrayLike<number>): boolean {
  const n = p.length / 2;
  for (let k = 0; k < n; k++) {
    const a = 2 * k, b = (2 * k + 2) % p.length, c = (2 * k + 4) % p.length;
    const cross = (p[b] - p[a]) * (p[c + 1] - p[b + 1]) - (p[b + 1] - p[a + 1]) * (p[c] - p[b]);
    if (cross < -1e-9 * (Math.abs(p[a]) + Math.abs(p[a + 1]) + 1) ** 2) return false;
  }
  return true;
}

/** Shoelace area of a flat [x0,y0,...] polygon (positive when CCW). */
export function polygonArea(p: ArrayLike<number>): number {
  let a = 0;
  for (let i = 0, n = p.length; i < n; i += 2) {
    const j = (i + 2) % n;
    a += p[i] * p[j + 1] - p[j] * p[i + 1];
  }
  return a / 2;
}
