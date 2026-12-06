// Run: npx tsx src/printplan.check.ts
// Reproduces the Bambu Studio H2D measurement behind printplan.ts: a 150 × 120 mm synthetic alpine terrain
// (flat lake, climbing track) sliced at 0.20 mm gave 138 swaps with 4 filaments, 132 with 3 and 0 with 2.
import { buildModelGrid } from './model';
import { buildBodies } from './mesh';
import { estimatePrint } from './printplan';
import { DEFAULT_PARAMS, defaultFilaments } from './types';

const ok = (cond: boolean, msg: string) => {
  if (!cond) throw new Error(msg);
};

const nx = 375, ny = 300, vx = nx + 1;
const spec = { bbox: { south: 45.9, west: 6.9, north: 45.95, east: 6.97 }, nx, ny, widthM: 6000, heightM: 4800, cellMm: 0.4, outline: [0, 0, 1, 0, 1, 1, 0, 1] };
const elev = new Float32Array(vx * (ny + 1));
const peaks = [[0.3, 0.35, 1700, 0.12], [0.7, 0.6, 1500, 0.1], [0.55, 0.25, 900, 0.08], [0.15, 0.8, 600, 0.1]];
for (let j = 0; j <= ny; j++)
  for (let i = 0; i <= nx; i++) {
    const u = i / nx, v = j / ny;
    let e = 1500 + 200 * Math.sin(u * 13) * Math.cos(v * 11) + 60 * Math.sin(u * 47 + v * 31);
    for (const [px, py, h, s] of peaks) e += h * Math.exp(-((u - px) ** 2 + (v - py) ** 2) / (2 * s * s));
    elev[j * vx + i] = e;
  }
const lakeE = elev[Math.round(0.2 * ny) * vx + Math.round(0.8 * nx)];
for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) if ((i / nx - 0.8) ** 2 + (j / ny - 0.2) ** 2 < 0.007) elev[j * vx + i] = lakeE;
const land = new Uint8Array(nx * ny), path = new Uint8Array(nx * ny);
for (let j = 0; j < ny; j++)
  for (let i = 0; i < nx; i++) {
    const u = i / nx, v = j / ny, k = j * nx + i;
    if ((u - 0.8) ** 2 + (v - 0.2) ** 2 < 0.006) land[k] = 2;
    else if (Math.sin(u * 23) * Math.cos(v * 19) > 0.35 && elev[j * vx + i] < 2300) land[k] = 1;
    else if ((u - 0.1) ** 2 + (v - 0.15) ** 2 < 0.004) land[k] = 5;
    if (u > 0.05 && u < 0.95 && Math.abs(v - (0.5 + 0.25 * Math.sin(u * 7))) * ny * 0.4 < 0.8) path[k] = 1;
  }

const plan = (n: number, nozzles: 1 | 2) => {
  // conditions as measured: land-cover colouring, fixed linear 1.5× exaggeration, 3 mm plinth, 1.6 mm skin
  const params = { ...DEFAULT_PARAMS, colorBy: 'landcover' as const, autoRelief: false, softenM: 0, detailMm: 0, baseMm: 3, skinMm: 1.6, filaments: defaultFilaments(n) };
  const g = buildModelGrid(spec, elev, land, path, params);
  return estimatePrint(buildBodies(g, params, 'multi'), 0.2, nozzles);
};

const near = (got: number, want: number, tag: string) =>
  ok(Math.abs(got - want) <= want * 0.1, `${tag}: ${got} swaps, measured ${want} (±10%)`);

const p4 = plan(4, 2);
near(p4.swaps, 138, '4 filaments');
ok(p4.nozzleOf.get(0) !== p4.nozzleOf.get(1), '4 filaments: base and land must be on different nozzles');
ok(p4.costliest[0]?.name === 'track', `4 filaments: track should cost most, got ${p4.costliest[0]?.name}`);
near(plan(3, 2).swaps, 132, '3 filaments');
ok(plan(2, 2).swaps === 0, '2 filaments on 2 nozzles: no swaps');
ok(plan(2, 1).swaps > 300, '2 filaments on 1 nozzle: core and skin swap on most layers');
ok(plan(1, 1).swaps === 0, '1 filament: no swaps');
console.log(`printplan ok: 4 fil ${p4.swaps} swaps ≈${p4.purgeG.toFixed(0)} g ≈+${p4.extraHours.toFixed(1)} h`);
