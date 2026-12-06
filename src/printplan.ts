import type { Body } from './types';

// Fitted on a Bambu Lab H2D (0.4 nozzle, 0.20 mm Standard, PLA Basic, colour-based flush volumes, flush into
// infill as exported) by slicing app exports in Bambu Studio 02.09 (Lac Blanc and GR20, elevation and land cover)
// plus a synthetic alpine terrain: each swap within a nozzle cost 0.28–0.47 g of purge and 84–97 s.
// ponytail: one constant pair for all colours (purge ±30%: dark→light flushes cost twice light→dark); per-pair
// flush volumes from the colours if that matters.
export const PURGE_G_PER_SWAP = 0.35;
export const SECONDS_PER_SWAP = 90;
const MAX_PER_NOZZLE = 4; // one AMS per nozzle
export const MIN_AREA_MM2 = 0.25; // calibrated: slivers below this are dropped by the slicer

export type Nozzle = 'L' | 'R';
export interface PrintPlan {
  swaps: number;
  purgeG: number;
  extraHours: number;
  /** extruder slot (0-based) → nozzle. */
  nozzleOf: Map<number, Nozzle>;
  /** Non-primary slots that cause swaps, most first. name = the slot's part names (base = 'plinth'). */
  costliest: { slot: number; name: string; layers: number; swaps: number }[];
}

/**
 * Estimates filament swaps for a layer-by-layer print of the multi-colour bodies.
 * Each extruder's cross-section area per layer comes from its closed meshes: a vertical line meets material
 * at height z once per upward surface above z minus once per downward surface above z, so
 * area(z) = Σ signed projected triangle area × (share of the triangle above z), with the share taken as
 * linear in z. Two difference arrays make it O(triangles + layers). A layer counts as printed with that
 * filament only from minAreaMm2 on: the slicer drops the slivers where a skin just touches a layer.
 * Each nozzle prints its filaments once per layer, ordered so the last one carries over: k filaments on a
 * nozzle in a layer cost k − 1 swaps. Switching nozzles is not counted (no purge, a little prime tower).
 */
export function estimatePrint(bodies: Body[], layerMm = 0.2, nozzles: 1 | 2 = 2, minAreaMm2 = MIN_AREA_MM2): PrintPlan {
  let zMax = 0;
  for (const b of bodies) for (let i = 2; i < b.positions.length; i += 3) zMax = Math.max(zMax, b.positions[i]);
  const nL = Math.ceil(zMax / layerMm) + 1;

  // per slot: area(k) = c0[k] + c1[k]·k, accumulated as range adds; and the names of its parts
  const acc = new Map<number, { c0: Float64Array; c1: Float64Array }>();
  const names = new Map<number, Set<string>>();
  let baseSlot = -1;
  for (const b of bodies) {
    const slot = (b.extruder ?? 1) - 1;
    if (b.name === 'base') baseSlot = slot;
    names.set(slot, (names.get(slot) ?? new Set()).add(b.name === 'base' ? 'plinth' : b.name)); // puzzle pieces repeat names
    let ac = acc.get(slot);
    if (!ac) acc.set(slot, (ac = { c0: new Float64Array(nL + 1), c1: new Float64Array(nL + 1) }));
    const { c0, c1 } = ac;
    const p = b.positions, t = b.indices;
    for (let i = 0; i < t.length; i += 3) {
      const A = t[i] * 3, B = t[i + 1] * 3, C = t[i + 2] * 3;
      const s = ((p[B] - p[A]) * (p[C + 1] - p[A + 1]) - (p[B + 1] - p[A + 1]) * (p[C] - p[A])) / 2; // signed xy area
      if (!s) continue;
      const z0 = Math.min(p[A + 2], p[B + 2], p[C + 2]), z1 = Math.max(p[A + 2], p[B + 2], p[C + 2]);
      const lo = Math.min(nL, Math.max(0, Math.ceil(z0 / layerMm - 0.5))); // first layer at or above z0
      const hi = Math.min(nL - 1, Math.floor(z1 / layerMm - 0.5));
      c0[0] += s, c0[lo] -= s; // layers below the triangle: all of it is above
      if (hi >= lo && z1 > z0) {
        // share above layer k = (z1 − (k + ½)·h) / (z1 − z0)
        const k0 = (s * (z1 - 0.5 * layerMm)) / (z1 - z0), k1 = (-s * layerMm) / (z1 - z0);
        c0[lo] += k0, c0[hi + 1] -= k0;
        c1[lo] += k1, c1[hi + 1] -= k1;
      }
    }
  }
  const occ = new Map<number, Uint8Array>();
  for (const [slot, { c0, c1 }] of acc) {
    const o = new Uint8Array(nL);
    for (let k = 0, a0 = 0, a1 = 0; k < nL; k++) if ((a0 += c0[k]) + (a1 += c1[k]) * k >= minAreaMm2) o[k] = 1;
    occ.set(slot, o);
  }
  const count = (o: Uint8Array) => o.reduce((s, v) => s + v, 0);

  // Group by exhaustive search (≤ 2^8 assignments): base fixed on L, at most 4 slots per nozzle (one AMS
  // each; dropped when there are more slots than that allows), fewest swaps wins.
  const slots = [...occ.keys()].sort((a, b) => count(occ.get(b)!) - count(occ.get(a)!));
  if (!occ.has(baseSlot)) baseSlot = slots[0] ?? 0;
  const others = slots.filter((s) => s !== baseSlot);
  const cap = others.length + 1 <= 2 * MAX_PER_NOZZLE ? MAX_PER_NOZZLE : Infinity;
  const loadL = new Uint8Array(nL), loadR = new Uint8Array(nL);
  const swapsOf = (mask: number) => {
    loadL.set(occ.get(baseSlot) ?? loadL.fill(0));
    loadR.fill(0);
    others.forEach((s, i) => {
      const o = occ.get(s)!, l = mask & (1 << i) ? loadR : loadL;
      for (let k = 0; k < nL; k++) l[k] += o[k];
    });
    let n = 0;
    for (let k = 0; k < nL; k++) n += Math.max(0, loadL[k] - 1) + Math.max(0, loadR[k] - 1);
    return n;
  };
  const popcount = (m: number) => m.toString(2).replace(/0/g, '').length;
  let best = 0, swaps = swapsOf(0);
  if (nozzles === 2)
    for (let mask = 1; mask < 1 << others.length; mask++) {
      const r = popcount(mask);
      if (r > cap || others.length + 1 - r > cap) continue;
      const n = swapsOf(mask);
      if (n < swaps) (swaps = n), (best = mask);
    }
  const nozzleOf = new Map<number, Nozzle>([[baseSlot, 'L']]);
  others.forEach((s, i) => nozzleOf.set(s, best & (1 << i) ? 'R' : 'L'));
  swapsOf(best); // leave the winning loads in loadL / loadR

  // Charge each layer's k − 1 swaps on a nozzle to its filaments other than the one printing on most layers.
  const charged = new Map<number, number>();
  for (const [n, load] of [['L', loadL], ['R', loadR]] as const) {
    const mine = slots.filter((s) => nozzleOf.get(s) === n); // most layers first
    for (let k = 0; k < nL; k++) {
      if (load[k] < 2) continue;
      const here = mine.filter((s) => occ.get(s)![k]);
      for (const s of here.slice(1)) charged.set(s, (charged.get(s) ?? 0) + 1);
    }
  }
  const costliest = [...charged]
    .map(([s, sw]) => ({ slot: s, name: [...names.get(s)!].filter((x) => x !== 'plinth').join(', ') || 'plinth', layers: count(occ.get(s)!), swaps: sw }))
    .sort((a, b) => b.swaps - a.swaps);

  return { swaps, purgeG: swaps * PURGE_G_PER_SWAP, extraHours: (swaps * SECONDS_PER_SWAP) / 3600, nozzleOf, costliest };
}
