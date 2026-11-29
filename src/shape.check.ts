// Run: npx tsx src/shape.check.ts
import { fitShape, polygonArea } from './shape';
import { trackBBox } from './gpx';
import { MAP_SHAPES, type LatLon } from './types';

const ok = (cond: boolean, msg: string) => {
  if (!cond) throw new Error(msg);
};

// A wiggly 6 × 3 km track near Chamonix.
const pts: LatLon[] = Array.from({ length: 200 }, (_, i) => ({
  lat: 45.95 + 0.027 * (i / 199) + 0.004 * Math.sin(i / 7),
  lon: 6.85 + 0.077 * (i / 199) ** 1.5,
}));
const marginKm = 1.5;

for (const shape of MAP_SHAPES)
  for (const rot of [0, 30, 45, 117]) {
    const { bbox, outline } = fitShape(pts, marginKm, shape, rot);
    const tag = `${shape}@${rot}°`;
    // Outline → metres in the bbox, same projection as main's gridSpec.
    const kx = 111320 * Math.cos((((bbox.south + bbox.north) / 2) * Math.PI) / 180);
    const W = (bbox.east - bbox.west) * kx, H = (bbox.north - bbox.south) * 111320;
    const P = outline.map((v, i) => (i % 2 ? v * H : v * W));
    const n = P.length / 2;
    ok(polygonArea(P) > 0, `${tag}: not CCW`);
    for (const [k, want] of [[0, 0], [0, 1], [1, 0], [1, 1]]) {
      const vals = outline.filter((_, i) => i % 2 === k);
      ok(Math.abs((want ? Math.max(...vals) : Math.min(...vals)) - want) < 1e-9, `${tag}: doesn't touch bbox side`);
    }
    for (let e = 0; e < n; e++) {
      const [ax, ay, bx, by] = [P[2 * e], P[2 * e + 1], P[(2 * e + 2) % P.length], P[(2 * e + 3) % P.length]];
      const [cx, cy] = [P[(2 * e + 4) % P.length], P[(2 * e + 5) % P.length]];
      ok((bx - ax) * (cy - by) - (by - ay) * (cx - bx) > -1e-6, `${tag}: not convex at ${e}`);
      const len = Math.hypot(bx - ax, by - ay);
      for (const p of pts) {
        const x = (p.lon - bbox.west) * kx, y = (p.lat - bbox.south) * 111320;
        // Signed distance to the left of edge a→b (inside for CCW) must be ≥ margin.
        const d = ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / len;
        ok(d >= marginKm * 1000 - 1, `${tag}: point within margin of edge ${e} (${d.toFixed(1)} m)`);
      }
    }
  }

const r = fitShape(pts, marginKm, 'rectangle', 0);
const t = trackBBox(pts, marginKm);
for (const k of ['south', 'west', 'north', 'east'] as const) ok(Math.abs(r.bbox[k] - t[k]) < 1e-9, `rectangle bbox ${k} differs`);
ok(r.outline.every((v, i) => Math.abs(v - [0, 0, 1, 0, 1, 1, 0, 1][i]) < 1e-12) && r.outline.length === 8, 'rectangle outline');

console.log('shape check: ok');
