// Run: npx tsx src/label.check.ts
// @ts-expect-error no @types/node in this project; this file only runs under tsx
import { readFileSync } from 'node:fs';
import { autoLabelText, buildLabel } from './label';
import type { Body, LatLon } from './types';

const ok = (cond: boolean, msg: string) => {
  if (!cond) throw new Error(msg);
};
const EPS = 1e-3;

const poly = (pts: [number, number][]) => new Float64Array(pts.flat());
const rect = (w: number, h: number, deg = 0) => {
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  return poly([[0, 0], [w, 0], [w, h], [0, h]].map(([x, y]) => [x * c - y * s + 200, x * s + y * c + 50]));
};
const ngon = (n: number, r: number, phase = 0) =>
  poly(Array.from({ length: n }, (_, k) => [75 + r * Math.cos(phase + (2 * Math.PI * k) / n), 75 + r * Math.sin(phase + (2 * Math.PI * k) / n)]));

/** Signed distance to a convex CCW polygon (positive outside). */
function sdist(o: Float64Array, x: number, y: number): number {
  const n = o.length / 2;
  let inside = -Infinity, near = Infinity;
  for (let k = 0; k < n; k++) {
    const ax = o[k * 2], ay = o[k * 2 + 1], bx = o[((k + 1) % n) * 2], by = o[((k + 1) % n) * 2 + 1];
    const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
    inside = Math.max(inside, (dy * (x - ax) - dx * (y - ay)) / L);
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (L * L)));
    near = Math.min(near, Math.hypot(x - ax - t * dx, y - ay - t * dy));
  }
  return inside <= 0 ? inside : near;
}

function checkBody(tag: string, b: Body, outline: Float64Array, baseMm: number) {
  const P = b.positions, I = b.indices;
  ok(I.length > 0 && I.length % 3 === 0, `${tag}: empty`);
  // shells = connected components
  const parent = Array.from({ length: P.length / 3 }, (_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let t = 0; t < I.length; t += 3) (parent[find(I[t + 1])] = find(I[t])), (parent[find(I[t + 2])] = find(I[t]));
  const edges = new Map<string, number>();
  const vol = new Map<number, number>();
  for (let t = 0; t < I.length; t += 3) {
    const [a, b2, c] = [I[t], I[t + 1], I[t + 2]];
    for (const [u, v] of [[a, b2], [b2, c], [c, a]]) edges.set(`${u},${v}`, (edges.get(`${u},${v}`) ?? 0) + 1);
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = [a, b2, c].flatMap((i) => [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]);
    const r = find(a);
    vol.set(r, (vol.get(r) ?? 0) + (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6);
  }
  for (const [e, cnt] of edges) {
    const [u, v] = e.split(',');
    ok(cnt === 1 && edges.get(`${v},${u}`) === 1, `${tag}: edge ${e} x${cnt}, reverse x${edges.get(`${v},${u}`) ?? 0}`);
  }
  for (const [r, v] of vol) ok(v > 0, `${tag}: shell ${r} inside-out (vol ${v})`);
  let dMin = Infinity, dMax = -Infinity, zMin = Infinity, zMax = -Infinity;
  for (let i = 0; i < P.length; i += 3) {
    const d = sdist(outline, P[i], P[i + 1]);
    (dMin = Math.min(dMin, d)), (dMax = Math.max(dMax, d)), (zMin = Math.min(zMin, P[i + 2])), (zMax = Math.max(zMax, P[i + 2]));
  }
  ok(dMin >= -0.3 - EPS && dMax <= 0.6 + EPS, `${tag}: wall offset ${dMin}..${dMax}`);
  ok(zMin >= 1 - EPS && zMax <= baseMm - 1 + EPS, `${tag}: z ${zMin}..${zMax}`);
  console.log(`${tag}: ${vol.size} shells, ${I.length / 3} tris, offset ${dMin.toFixed(2)}..${dMax.toFixed(2)} mm, z ${zMin.toFixed(2)}..${zMax.toFixed(2)}`);
}

const text = 'GR20 · 180 km · D+ 12 500 m';
const base = 6;
const cases: [string, Float64Array][] = [
  ['rectangle', rect(150, 100)],
  ['circle360', ngon(360, 75)],
  ['hexagon', ngon(6, 75)],
  ['rect@30', rect(150, 100, 30)],
  ['rect@45', rect(150, 100, 45)],
  ['octagon', ngon(8, 75, Math.PI / 8)],
];
for (const [tag, o] of cases) {
  const b = buildLabel(o, base, text, '#2b2b30', 1);
  ok(b !== null, `${tag}: null`);
  checkBody(tag, b!, o, base);
}
// every printable glyph must close into watertight shells, accents and arrows sanitized
const all = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('') + 'Éèçàü→·—';
checkBody('charset', buildLabel(rect(4000, 100), base, all, '#000000', 1)!, rect(4000, 100), base);
checkBody('charset-bent', buildLabel(ngon(360, 1000), base, all, '#000000', 1)!, ngon(360, 1000), base);

ok(buildLabel(rect(20, 20), base, 'An absurdly long label '.repeat(20), '#000000', 1) === null, 'long text on tiny plinth should be null');
ok(buildLabel(rect(150, 100), 3, 'GR20', '#000000', 1) === null, '3 mm plinth is too thin for 2.5 mm caps');

// autoLabelText on the GR20 fixture (regex parse: no DOMParser in node)
const xml = readFileSync(new URL('../public/gr20.gpx', import.meta.url), 'utf8');
const pts: LatLon[] = [];
for (const seg of xml.split(/<trkseg>/).slice(1)) {
  let first = pts.length > 0;
  for (const m of seg.matchAll(/<trkpt lat="([^"]+)" lon="([^"]+)">\s*(?:<ele>([^<]+)<\/ele>)?/g)) {
    pts.push({ lat: +m[1], lon: +m[2], ...(m[3] ? { ele: +m[3] } : {}), ...(first ? { newSegment: true } : {}) });
    first = false;
  }
}
const name = /<name>([^<]*)<\/name>/.exec(xml)![1];
const label = autoLabelText(name, pts);
console.log(`gr20 (${pts.length} pts): "${label}"`);
const m = /^GR20 · (\d+) km · D\+ ([\d ]+) m$/.exec(label);
ok(!!m, 'gr20 label format');
ok(+m![1] > 160 && +m![1] < 200, 'gr20 distance');
const dplus = +m![2].replace(/ /g, '');
ok(dplus > 12000 && dplus < 13500, 'gr20 D+');
ok(autoLabelText('Loop', [{ lat: 45, lon: 6 }, { lat: 45.01, lon: 6 }]) === 'Loop · 1.1 km', 'no ele: no D+');
console.log('label checks ok');
