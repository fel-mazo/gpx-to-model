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
