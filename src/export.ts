import { strToU8, zipSync } from 'fflate';
import type { Body } from './types';

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`;

const RELS = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`;

const esc = (s: string) =>
  s.replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[ch]!);
const num = (v: number) => Math.round(v * 1000) / 1000;

/**
 * 3MF with one mesh object per body, grouped into one assembly per puzzle piece (just one without a puzzle) so slicers
 * load one object with coloured parts per piece. bedCentre: place the model's XY bbox centre there (bed mm); otherwise it stays at the origin.
 */
export function export3MF(bodies: Body[], name = 'terrain', bedCentre?: [number, number]): Uint8Array {
  const out: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n',
    `<metadata name="Title">${esc(name)}</metadata>\n<resources>\n<basematerials id="1">\n`,
  ];
  for (const b of bodies) out.push(`<base name="${esc(b.name)}" displaycolor="${b.color.toUpperCase()}FF"/>\n`);
  out.push('</basematerials>\n');

  bodies.forEach((b, m) => {
    const p = b.positions, t = b.indices;
    const s: string[] = [`<object id="${m + 2}" type="model" pid="1" pindex="${m}" name="${esc(b.name)}"><mesh><vertices>\n`];
    for (let i = 0; i < p.length; i += 3) s.push(`<vertex x="${num(p[i])}" y="${num(p[i + 1])}" z="${num(p[i + 2])}"/>\n`);
    s.push('</vertices><triangles>\n');
    for (let i = 0; i < t.length; i += 3) s.push(`<triangle v1="${t[i]}" v2="${t[i + 1]}" v3="${t[i + 2]}"/>\n`);
    s.push('</triangles></mesh></object>\n');
    out.push(s.join(''));
  });

  const pieces = new Map<number, number[]>(); // piece → its bodies
  bodies.forEach((b, m) => pieces.set(b.piece ?? 0, [...(pieces.get(b.piece ?? 0) ?? []), m]));
  const groups = [...pieces.values()];
  const objName = (g: number) => (groups.length > 1 ? `${name} · piece ${g + 1}` : name);
  groups.forEach((ms, g) => {
    out.push(`<object id="${bodies.length + 2 + g}" type="model" name="${esc(objName(g))}"><components>\n`);
    for (const m of ms) out.push(`<component objectid="${m + 2}"/>\n`);
    out.push('</components></object>\n');
  });
  let transform = '';
  if (bedCentre) {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const { positions: p } of bodies)
      for (let i = 0; i < p.length; i += 3) {
        x0 = Math.min(x0, p[i]), x1 = Math.max(x1, p[i]);
        y0 = Math.min(y0, p[i + 1]), y1 = Math.max(y1, p[i + 1]);
      }
    transform = ` transform="1 0 0 0 1 0 0 0 1 ${num(bedCentre[0] - (x0 + x1) / 2)} ${num(bedCentre[1] - (y0 + y1) / 2)} 0"`;
  }
  out.push(`</resources>\n<build>${groups.map((_, g) => `<item objectid="${bodies.length + 2 + g}"${transform}/>`).join('')}</build>\n</model>\n`);

  // Bambu Studio / OrcaSlicer extension: keep part names and pre-assign each part's extruder. Flushing into the
  // object's infill hides purge inside the core: −20% purge on an H2D test print. (A project_settings.config
  // would be ignored: Bambu only reads it from 3MFs that Bambu Studio wrote.)
  const settings = ['<?xml version="1.0" encoding="UTF-8"?>\n<config>\n'];
  groups.forEach((ms, g) => {
    settings.push(`<object id="${bodies.length + 2 + g}">\n<metadata key="name" value="${esc(objName(g))}"/>\n<metadata key="extruder" value="1"/>\n<metadata key="flush_into_infill" value="1"/>\n`);
    for (const m of ms) {
      const b = bodies[m];
      settings.push(`<part id="${m + 2}" subtype="normal_part">\n<metadata key="name" value="${esc(b.name)}"/>\n<metadata key="extruder" value="${b.extruder ?? m + 1}"/>\n</part>\n`);
    }
    settings.push('</object>\n');
  });
  settings.push('</config>\n');

  return zipSync({
    '[Content_Types].xml': strToU8(CONTENT_TYPES),
    '_rels/.rels': strToU8(RELS),
    '3D/3dmodel.model': strToU8(out.join('')),
    'Metadata/model_settings.config': strToU8(settings.join('')),
  });
}

/** Binary STL of all bodies concatenated, with computed face normals. */
export function exportSTL(bodies: Body[]): Uint8Array {
  const tris = bodies.reduce((n, b) => n + b.indices.length / 3, 0);
  const buf = new Uint8Array(84 + 50 * tris);
  const dv = new DataView(buf.buffer);
  dv.setUint32(80, tris, true);
  let o = 84;
  for (const { positions: p, indices: t } of bodies) {
    for (let i = 0; i < t.length; i += 3) {
      const a = t[i] * 3, b = t[i + 1] * 3, c = t[i + 2] * 3;
      const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
      const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len, ny /= len, nz /= len;
      dv.setFloat32(o, nx, true);
      dv.setFloat32(o + 4, ny, true);
      dv.setFloat32(o + 8, nz, true);
      o += 12;
      for (const v of [a, b, c]) {
        dv.setFloat32(o, p[v], true);
        dv.setFloat32(o + 4, p[v + 1], true);
        dv.setFloat32(o + 8, p[v + 2], true);
        o += 12;
      }
      o += 2; // attribute byte count = 0
    }
  }
  return buf;
}
