import type { ModelGrid } from './types';

const MERGE_BELOW = 0.4; // a bit of footprint under this share of a full piece (clipped by a circle, the coast…) joins a neighbour

/** Deterministic [0, 1) per integer, so the same settings always cut the same puzzle. */
const rnd = (k: number) => {
  const x = Math.sin(k * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
};

function inPolygon(p: number[], x: number, y: number): boolean {
  let inside = false;
  for (let a = 0, n = p.length, b = n - 2; a < n; b = a, a += 2)
    if (p[a + 1] > y !== p[b + 1] > y && x < p[a] + ((y - p[a + 1]) * (p[b] - p[a])) / (p[b + 1] - p[a + 1])) inside = !inside;
  return inside;
}

/**
 * Jigsaw cut of whatever the footprint leaves (grid.mask > 0: shape, drawn boundary, coast) into about `pieces` pieces,
 * returned as one field per piece for mesh.ts's marching squares: > 0 inside both the piece and the footprint, never 0.
 * A columns × rows grid with one round tab per inner edge (side chosen at random) is laid over the footprint's bounding
 * box, sized so that about `pieces` of its cells are mostly filled. Each cell's footprint splits into its connected bits;
 * a bit under MERGE_BELOW of a full piece joins the neighbouring bit it shares the most edge with (an island alone stays
 * a piece). Different pieces are gapMm apart.
 */
export function puzzleMasks(grid: ModelGrid, pieces: number, gapMm: number): Float32Array[] {
  const { nx, ny, cellMm: c, mask } = grid;
  if (!mask) throw new Error('puzzle needs the footprint field (grid.mask)');
  const vx = nx + 1, nv = vx * (ny + 1);

  // Bounding box of the inside vertices, and a prefix sum to count them per candidate cell.
  let imin = nx, imax = 0, jmin = ny, jmax = 0;
  const pre = new Int32Array((vx + 1) * (ny + 2)), pw1 = vx + 1;
  for (let j = 0; j <= ny; j++)
    for (let i = 0; i <= nx; i++) {
      const inside = mask[j * vx + i] > 0;
      if (inside) (imin = Math.min(imin, i)), (imax = Math.max(imax, i)), (jmin = Math.min(jmin, j)), (jmax = Math.max(jmax, j));
      pre[(j + 1) * pw1 + i + 1] = +inside + pre[j * pw1 + i + 1] + pre[(j + 1) * pw1 + i] - pre[j * pw1 + i];
    }
  if (imax <= imin || jmax <= jmin) return [mask];
  const x0 = imin * c, yS = (ny - jmax) * c, W = (imax - imin) * c, H = (jmax - jmin) * c;
  const count = (ia: number, ib: number, ja: number, jb: number) => pre[(jb + 1) * pw1 + ib + 1] - pre[ja * pw1 + ib + 1] - pre[(jb + 1) * pw1 + ia] + pre[ja * pw1 + ia];

  // Layout: near-square cells (aspect ≤ 1.5), as many mostly-filled cells as asked, then the squarest.
  let cols = 1, rows = 1, bestScore = Infinity;
  for (let co = 1; co <= 2 * pieces + 2; co++) {
    const pw = W / co;
    if (pw < 4 * c) break;
    for (let ro = Math.max(1, Math.floor(H / (pw * 1.5))); ro <= Math.ceil((H * 1.5) / pw); ro++) {
      const ph = H / ro, aspect = Math.max(pw / ph, ph / pw);
      if (aspect > 1.5 || ph < 4 * c) continue;
      let kept = 0;
      for (let col = 0; col < co; col++) {
        const ia = imin + Math.ceil((col * pw) / c - 1e-9), ib = col === co - 1 ? imax : imin + Math.ceil(((col + 1) * pw) / c - 1e-9) - 1;
        for (let row = 0; row < ro; row++) {
          const Ja = Math.ceil((row * ph) / c - 1e-9), Jb = row === ro - 1 ? jmax - jmin : Math.ceil(((row + 1) * ph) / c - 1e-9) - 1;
          const ja = jmax - Jb, jb = jmax - Ja;
          if (ib >= ia && jb >= ja && count(ia, ib, ja, jb) >= MERGE_BELOW * (ib - ia + 1) * (jb - ja + 1)) kept++;
        }
      }
      const score = Math.abs(kept - pieces) + 0.1 * Math.log(aspect);
      if (score < bestScore) (bestScore = score), (cols = co), (rows = ro);
    }
  }
  if (cols * rows < 2) return [mask];
  const pw = W / cols, ph = H / rows, scale = Math.min(pw, ph);
  const id = (col: number, row: number) => row * cols + col;

  // Edge polylines (straight, with a knob: neck half-width w, circle radius r centred h off the edge, in `scale`
  // units) and the knob as a closed polygon, protruding into piece `into`.
  const w = 0.1, r = 0.14, h = 0.2;
  const edges: { a: number; b: number; into: number; line: number[]; tab: number[] }[] = [];
  const cellEdges: number[][] = Array.from({ length: cols * rows }, () => []);
  const addEdge = (ax: number, ay: number, bx: number, by: number, left: number, right: number) => {
    const k = edges.length, L = Math.hypot(bx - ax, by - ay), ux = (bx - ax) / L, uy = (by - ay) / L;
    const s = rnd(k) < 0.5 ? 1 : -1; // +1: knob on the left of a→b
    const t0 = (L * (0.46 + 0.08 * rnd(k + 1000))) / scale; // knob centre along the edge
    const at = (t: number, n: number) => [ax + (t * ux - s * n * uy) * scale, ay + (t * uy + s * n * ux) * scale];
    const neck = Math.sqrt(r * r - w * w), f0 = Math.atan2(-neck, -w), f1 = Math.atan2(-neck, w) - 2 * Math.PI;
    const tab = [...at(t0 - w, 0), ...at(t0 - w, h - neck)];
    for (let q = 1; q < 24; q++) {
      const f = f0 + ((f1 - f0) * q) / 24;
      tab.push(...at(t0 + r * Math.cos(f), h + r * Math.sin(f)));
    }
    tab.push(...at(t0 + w, h - neck), ...at(t0 + w, 0));
    edges.push({ a: left, b: right, into: s > 0 ? left : right, line: [ax, ay, ...tab, bx, by], tab });
    cellEdges[left].push(k), cellEdges[right].push(k);
  };
  for (let col = 1; col < cols; col++)
    for (let row = 0; row < rows; row++) addEdge(x0 + col * pw, yS + row * ph, x0 + col * pw, yS + (row + 1) * ph, id(col - 1, row), id(col, row)); // northward: left = west
  for (let row = 1; row < rows; row++)
    for (let col = 0; col < cols; col++) addEdge(x0 + (col + 1) * pw, yS + row * ph, x0 + col * pw, yS + row * ph, id(col, row - 1), id(col, row)); // westward: left = south

  // Cell of every inside vertex: its grid cell, unless it sits in a neighbour's knob.
  const label = new Int32Array(nv).fill(-1);
  for (let j = jmin; j <= jmax; j++)
    for (let i = imin; i <= imax; i++) {
      if (mask[j * vx + i] <= 0) continue;
      const x = i * c, y = (ny - j) * c;
      let p = id(Math.min(cols - 1, Math.floor((x - x0) / pw)), Math.min(rows - 1, Math.floor((y - yS) / ph)));
      for (const k of cellEdges[p]) {
        const e = edges[k];
        if (e.into === p && inPolygon(e.tab, x, y)) {
          p = e.a === p ? e.b : e.a;
          break;
        }
      }
      label[j * vx + i] = p;
    }

  // Bits: inside vertices of one cell, 8-connected (mesh.ts keeps a saddle cell's two inside corners in one ring).
  const bit = new Int32Array(nv).fill(-1), stack = new Int32Array(nv), area: number[] = [];
  for (let v0 = 0; v0 < nv; v0++) {
    if (label[v0] < 0 || bit[v0] >= 0) continue;
    const b = area.length;
    let sp = 0, n = 0;
    bit[v0] = b;
    stack[sp++] = v0;
    while (sp > 0) {
      const v = stack[--sp], i = v % vx, j = (v - i) / vx;
      n++;
      for (let jj = Math.max(0, j - 1); jj <= Math.min(ny, j + 1); jj++)
        for (let ii = Math.max(0, i - 1); ii <= Math.min(nx, i + 1); ii++) {
          const u = jj * vx + ii;
          if (bit[u] < 0 && label[u] === label[v0]) (bit[u] = b), (stack[sp++] = u);
        }
    }
    area.push(n);
  }

  // Merge bits that are too small, smallest first, into the neighbour sharing the most grid sides with them.
  const root = area.map((_, b) => b);
  const find = (b: number): number => (root[b] === b ? b : (root[b] = find(root[b])));
  const full = (pw * ph) / (c * c);
  for (;;) {
    let p = -1;
    for (let q = 0; q < area.length; q++) if (find(q) === q && area[q] < MERGE_BELOW * full && (p < 0 || area[q] < area[p])) p = q;
    if (p < 0) break;
    const shared = new Map<number, number>();
    for (let v = 0; v < nv; v++) {
      if (bit[v] < 0 || find(bit[v]) !== p) continue;
      for (const u of [v % vx < nx ? v + 1 : -1, v + vx < nv ? v + vx : -1, v % vx > 0 ? v - 1 : -1, v - vx]) {
        if (u < 0 || bit[u] < 0) continue;
        const q = find(bit[u]);
        if (q !== p) shared.set(q, (shared.get(q) ?? 0) + 1);
      }
    }
    const into = [...shared].sort((x, y) => y[1] - x[1])[0]?.[0];
    if (into === undefined) {
      area[p] = Infinity; // an island of its own: keep it as a piece
      continue;
    }
    root[p] = into;
    area[into] += area[p];
  }
  const pieceOf = (v: number) => (bit[v] < 0 ? -1 : find(bit[v]));

  // Distance to the nearest cut between two different pieces (clamped: only the zero contour matters). Cut lines are
  // walked in steps ≤ c/2; a step whose two sides (one cell off, nearest vertex) are inside the same piece is no cut.
  const D = c + gapMm;
  const dist = new Float32Array(nv).fill(D);
  const near = (x: number, y: number) => {
    const i = Math.round(x / c), j = Math.round(ny - y / c);
    return i < 0 || j < 0 || i > nx || j > ny ? -1 : pieceOf(j * vx + i);
  };
  for (const e of edges) {
    const L = e.line;
    for (let q = 0; q + 3 < L.length; q += 2) {
      const n = Math.max(1, Math.ceil(Math.hypot(L[q + 2] - L[q], L[q + 3] - L[q + 1]) / (c / 2)));
      const sx = (L[q + 2] - L[q]) / n, sy = (L[q + 3] - L[q + 1]) / n, sl = Math.hypot(sx, sy) || 1;
      for (let st = 0; st < n; st++) {
        const ax = L[q] + st * sx, ay = L[q + 1] + st * sy, mx = ax + sx / 2, my = ay + sy / 2;
        const nxm = (-sy / sl) * c, nym = (sx / sl) * c;
        const pl = near(mx + nxm, my + nym), pr = near(mx - nxm, my - nym);
        if (pl >= 0 && pl === pr) continue;
        const L2 = sx * sx + sy * sy || 1;
        const i0 = Math.max(0, Math.floor((Math.min(ax, ax + sx) - D) / c)), i1 = Math.min(nx, Math.ceil((Math.max(ax, ax + sx) + D) / c));
        const j0 = Math.max(0, Math.floor(ny - (Math.max(ay, ay + sy) + D) / c)), j1 = Math.min(ny, Math.ceil(ny - (Math.min(ay, ay + sy) - D) / c));
        for (let j = j0; j <= j1; j++)
          for (let i = i0; i <= i1; i++) {
            const px = i * c - ax, py = (ny - j) * c - ay, t = Math.max(0, Math.min(1, (px * sx + py * sy) / L2));
            const d = Math.hypot(px - t * sx, py - t * sy), v = j * vx + i;
            if (d < dist[v]) dist[v] = d;
          }
      }
    }
  }

  const tiny = 1e-3 * c;
  const out: Float32Array[] = [];
  for (let p = 0; p < area.length; p++) {
    if (find(p) !== p) continue;
    const f = new Float32Array(nv);
    for (let v = 0; v < nv; v++) {
      // outside the footprint keep its own value, so the outer edge stays where the footprint puts it
      const g = mask[v] <= 0 ? mask[v] : Math.min(mask[v], (pieceOf(v) === p ? dist[v] : -dist[v]) - gapMm / 2);
      f[v] = Math.abs(g) < tiny ? (g > 0 ? tiny : -tiny) : g;
    }
    // The gap can sever a sliver (a vertex or two, too thin to print) where a cut runs along the outline: keep the largest part.
    const part = new Int32Array(nv).fill(-1), sizes: number[] = [];
    for (let v0 = 0; v0 < nv; v0++) {
      if (f[v0] <= 0 || part[v0] >= 0) continue;
      let sp = 0, n = 0;
      part[v0] = sizes.length;
      stack[sp++] = v0;
      while (sp > 0) {
        const v = stack[--sp], i = v % vx, j = (v - i) / vx;
        n++;
        for (let jj = Math.max(0, j - 1); jj <= Math.min(ny, j + 1); jj++)
          for (let ii = Math.max(0, i - 1); ii <= Math.min(nx, i + 1); ii++) {
            const u = jj * vx + ii;
            if (f[u] > 0 && part[u] < 0) (part[u] = sizes.length), (stack[sp++] = u);
          }
      }
      sizes.push(n);
    }
    const keep = sizes.indexOf(Math.max(...sizes));
    for (let v = 0; v < nv; v++) if (part[v] >= 0 && part[v] !== keep) f[v] = -c;
    out.push(f);
  }
  return out;
}
