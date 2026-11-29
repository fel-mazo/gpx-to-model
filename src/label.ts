// Raised text on the south-facing plinth wall, plus the auto label text (name · distance · D+).
import { ExtrudeGeometry, Path, Shape, ShapeUtils, Vector2 } from 'three';
import { Font, type FontData } from 'three/examples/jsm/loaders/FontLoader.js';
import fontJson from './fonts/helvetiker_bold.typeface.json';
import type { Body, LatLon } from './types';

const font = new Font(fontJson as unknown as FontData);
const glyphs = (fontJson as unknown as { glyphs: Record<string, unknown> }).glyphs;

const PROUD = 0.6; // mm the text stands off the wall
const SINK = 0.3; // mm buried in the wall so slicers union it with the plinth
const MARGIN = 1; // mm clear above and below the text
const MIN_CAP = 2.5; // mm: smaller text is not printable, give up
const FLAT_DEG = 30.5; // an edge whose outward normal is this close to -Y carries the text flat
const SEGMENTS = 4; // curve segments per glyph curve

/** Map characters missing from the font to safe ASCII. */
function sanitize(text: string): string {
  const map: Record<string, string> = { '→': '-', '·': '-', '—': '-', '–': '-', '‘': "'", '’': "'", '“': '"', '”': '"' };
  let out = '';
  for (const ch of text.normalize('NFD').replace(/[̀-ͯ]/g, '')) {
    if (ch === ' ' || ch in glyphs) out += ch;
    else out += map[ch] && map[ch] in glyphs ? map[ch] : '-';
  }
  return out.replace(/\s+/g, ' ').trim();
}

const capRatio = (() => {
  // cap height of 'H' per unit of font size
  const pts = font.generateShapes('H', 1)[0].getPoints();
  return Math.max(...pts.map((p) => p.y)) - Math.min(...pts.map((p) => p.y));
})();

/** Arc-length walker over a closed CCW polygon; outward normals rotate smoothly over a short zone at each corner. */
function perimeter(o: Float64Array) {
  const n = o.length / 2;
  const cum = [0];
  const ang: number[] = []; // outward normal angle of edge k (k → k+1)
  for (let k = 0; k < n; k++) {
    const dx = o[((k + 1) % n) * 2] - o[k * 2], dy = o[((k + 1) % n) * 2 + 1] - o[k * 2 + 1];
    cum.push(cum[k] + Math.hypot(dx, dy));
    ang.push(Math.atan2(-dx, dy));
  }
  const total = cum[n];
  const len = (k: number) => cum[k + 1] - cum[k];
  return {
    total,
    n,
    cum,
    ang,
    len,
    at(s: number) {
      s = ((s % total) + total) % total;
      let lo = 0, hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (cum[mid] <= s) lo = mid;
        else hi = mid - 1;
      }
      const k = lo, t = s - cum[k], L = len(k);
      const x = o[k * 2] + ((o[((k + 1) % n) * 2] - o[k * 2]) * t) / L;
      const y = o[k * 2 + 1] + ((o[((k + 1) % n) * 2 + 1] - o[k * 2 + 1]) * t) / L;
      // blend the normal towards the corner bisector within b of each end
      let a = ang[k];
      const kp = (k - 1 + n) % n, kn = (k + 1) % n;
      const turn = (from: number, to: number) => Math.atan2(Math.sin(to - from), Math.cos(to - from));
      const b0 = Math.min(1, 0.1 * Math.min(L, len(kp))), b1 = Math.min(1, 0.1 * Math.min(L, len(kn)));
      if (t < b0) a += turn(ang[k], ang[kp]) * 0.5 * (1 - t / b0);
      else if (L - t < b1) a += turn(ang[k], ang[kn]) * 0.5 * (1 - (L - t) / b1);
      return { x, y, nx: Math.cos(a), ny: Math.sin(a) };
    },
  };
}

/** Densify a contour so no straight run is longer than maxLen (keeps bent text hugging the wall). */
function densify(pts: Vector2[], maxLen: number): Vector2[] {
  const out: Vector2[] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const d = a.distanceTo(b), m = d > 1e-9 ? Math.max(1, Math.ceil(d / maxLen)) : 0;
    for (let j = 0; j < m; j++) out.push(new Vector2().lerpVectors(a, b, j / m));
  }
  return out;
}

/**
 * Raised label on the outside of the plinth wall, centred on the most south-facing part of the outline.
 * Returns null when the text would be under MIN_CAP mm tall.
 */
export function buildLabel(outline: Float64Array, baseMm: number, text: string, color: string, extruder: number): Body | null {
  text = sanitize(text);
  if (!text || outline.length < 6) return null;
  const P = perimeter(outline);

  // The most south-facing edge.
  let best = -1, bestDev = Infinity;
  for (let k = 0; k < P.n; k++) {
    const dev = Math.abs(Math.atan2(Math.sin(P.ang[k] + Math.PI / 2), Math.cos(P.ang[k] + Math.PI / 2)));
    if (dev < bestDev - 1e-9 || (Math.abs(dev - bestDev) < 1e-9 && P.len(k) > P.len(best))) (best = k), (bestDev = dev);
  }
  // Text extent at unit size.
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const sh of font.generateShapes(text, 1))
    for (const p of sh.getPoints(SEGMENTS)) (x0 = Math.min(x0, p.x)), (x1 = Math.max(x1, p.x)), (y0 = Math.min(y0, p.y)), (y1 = Math.max(y1, p.y));
  // Sizing: cap height ~ baseMm/2, shrunk to fit the room along the wall and the plinth height.
  const sizeFor = (room: number) => Math.min((0.5 * baseMm) / capRatio, room / (x1 - x0), (baseMm - 2 * MARGIN) / (y1 - y0));

  // Flat on that edge when it faces south enough and the text fits there; else bend around the southernmost point.
  let s0 = P.cum[best] + P.len(best) / 2;
  let size = sizeFor(0.8 * P.len(best));
  const flat = (bestDev * 180) / Math.PI <= FLAT_DEG && size * capRatio >= MIN_CAP;
  if (!flat) {
    let k = 0;
    for (let i = 1; i < P.n; i++) if (outline[i * 2 + 1] < outline[k * 2 + 1]) k = i;
    s0 = P.cum[k];
    const ny = outline[((k + 1) % P.n) * 2 + 1], py = outline[((k - 1 + P.n) % P.n) * 2 + 1];
    if (Math.abs(ny - outline[k * 2 + 1]) < 1e-6) s0 += P.len(k) / 2;
    else if (Math.abs(py - outline[k * 2 + 1]) < 1e-6) s0 -= P.len((k - 1 + P.n) % P.n) / 2;
    size = sizeFor(0.6 * P.total);
  }
  if (size * capRatio < MIN_CAP) return null;
  // centre the cap band in the plinth, then nudge so descenders / accents stay within the margins
  let zOff = (baseMm - size * capRatio) / 2;
  zOff = Math.min(Math.max(zOff, MARGIN - size * y0), baseMm - MARGIN - size * y1);
  const uMid = (size * (x0 + x1)) / 2;

  const positions: number[] = [];
  const indices: number[] = [];
  for (const shape of font.generateShapes(text, size)) {
    // bent text: densify straight runs so they follow the curve (densify also drops duplicate points)
    const ex = shape.extractPoints(SEGMENTS);
    const outer = densify(ex.shape, flat ? Infinity : 0.4);
    let holes = ex.holes.map((h) => densify(h, flat ? Infinity : 0.4));
    // earcut drops triangles when a hole edge is collinear with outer vertices ('#'): shrink holes a hair
    const want = outer.length + holes.reduce((a, h) => a + h.length + 2, 0) - 2;
    if (ShapeUtils.triangulateShape(outer, holes).length !== want)
      holes = holes.map((h) => {
        const c = h.reduce((a, p) => a.add(p), new Vector2()).divideScalar(h.length);
        return h.map((p) => p.clone().lerp(c, 0.002));
      });
    const src = new Shape(outer);
    src.holes = holes.map((h) => new Path(h));
    const g = new ExtrudeGeometry(src, { depth: SINK + PROUD, bevelEnabled: false, curveSegments: SEGMENTS });
    const pos = g.getAttribute('position');
    // weld per shape (each shape is its own closed shell), then map (u, v, w) onto the wall
    const weld = new Map<string, number>();
    const local: number[] = [];
    for (let i = 0; i < pos.count; i++) {
      const u = pos.getX(i), v = pos.getY(i), w = pos.getZ(i);
      const key = `${Math.round(u * 1e5)},${Math.round(v * 1e5)},${Math.round(w * 1e5)}`;
      let id = weld.get(key);
      if (id === undefined) {
        id = positions.length / 3;
        weld.set(key, id);
        const q = P.at(s0 + u - uMid), d = w - SINK;
        positions.push(q.x + q.nx * d, q.y + q.ny * d, zOff + v);
      }
      local.push(id);
    }
    g.dispose();
    for (let i = 0; i < local.length; i += 3) {
      const a = local[i], b = local[i + 1], c = local[i + 2];
      if (a !== b && b !== c && c !== a) indices.push(a, b, c); // collapsed quads cancel out, dropping them keeps it closed
    }
  }
  return { name: 'label', color, extruder, positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

/** e.g. "GR20 · 180 km · D+ 12 500 m". */
export function autoLabelText(name: string, points: LatLon[]): string {
  const R = 6371.0088, rad = Math.PI / 180, W = 2, HYST = 2; // ±W-point moving average, HYST m hysteresis
  let km = 0, gain = 0, hasEle = false;
  // split at gaps: no distance or climb across them
  const segs: LatLon[][] = [];
  for (const p of points) p.newSegment || !segs.length ? segs.push([p]) : segs[segs.length - 1].push(p);
  for (const seg of segs) {
    for (let i = 1; i < seg.length; i++) {
      const p = seg[i], q = seg[i - 1];
      const h = Math.sin(((p.lat - q.lat) * rad) / 2) ** 2 + Math.cos(q.lat * rad) * Math.cos(p.lat * rad) * Math.sin(((p.lon - q.lon) * rad) / 2) ** 2;
      km += 2 * R * Math.asin(Math.sqrt(h));
    }
    const ele = seg.flatMap((p) => (p.ele === undefined ? [] : [p.ele]));
    hasEle ||= ele.length > 0;
    let ref: number | undefined;
    for (let i = 0; i < ele.length; i++) {
      const win = ele.slice(Math.max(0, i - W), i + W + 1);
      const e = win.reduce((a, b) => a + b) / win.length;
      if (ref === undefined || ref - e >= HYST) ref = e;
      else if (e - ref >= HYST) (gain += e - ref), (ref = e);
    }
  }
  const group = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const parts = [name.split(/[—→]/)[0].trim()];
  if (km > 0) parts.push(`${km < 10 ? km.toFixed(1) : group(km)} km`);
  if (hasEle) parts.push(`D+ ${group(gain)} m`);
  return parts.filter(Boolean).join(' · ');
}
