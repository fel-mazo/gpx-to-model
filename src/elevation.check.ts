// Run: npx tsx src/elevation.check.ts — box sampling keeps means, peaks and pixel values.
import { boxSample } from './elevation';

function assert(ok: unknown, msg = 'assertion failed'): asserts ok {
  if (!ok) throw new Error(msg);
}
const near = (a: number, b: number, m: string) => assert(Math.abs(a - b) < 1e-4, `${m}: expected ${b}, got ${a}`);

// constant raster stays constant, whatever the boxes
const flat = new Float32Array(16).fill(7);
for (const v of boxSample(flat, 4, 4, [[0, 1.3], [0.2, 4]], [[1.5, 2.5], [0, 4]])) near(v, 7, 'constant');

// spike: one 100 m pixel inside a 2×2 px box averages to 25 (the old point sample could miss it entirely)
const spike = new Float32Array(16);
spike[1 * 4 + 1] = 100;
near(boxSample(spike, 4, 4, [[0, 2]], [[0, 2]])[0], 25, 'spike mean');

// 1 px boxes: centred on a pixel → its value; straddling two pixels → their mean (bilinear)
const ramp = Float32Array.from({ length: 16 }, (_, k) => (k % 4) * 10);
near(boxSample(ramp, 4, 4, [[2, 3]], [[0, 1]])[0], 20, 'pixel value');
near(boxSample(ramp, 4, 4, [[1.5, 2.5]], [[0, 1]])[0], 15, 'bilinear');

// boxes tiling the raster preserve its total
const rnd = Float32Array.from({ length: 36 }, (_, k) => (k * 37) % 11);
const tiles: [number, number][] = [[0, 2.5], [2.5, 6]];
const out = boxSample(rnd, 6, 6, tiles, tiles);
const total = out[0] * 2.5 * 2.5 + out[1] * 3.5 * 2.5 + out[2] * 2.5 * 3.5 + out[3] * 3.5 * 3.5;
near(total, rnd.reduce((a, b) => a + b, 0), 'total');
console.log('elevation checks ok');
