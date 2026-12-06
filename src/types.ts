// Shared contract between modules. Keep this file the single source of truth.
//
// Coordinate conventions
// - Geographic grid over a BBox. Cells: nx columns (west→east) × ny rows (north→south),
//   row-major index = j * nx + i, j = 0 is the NORTHERN row.
// - Vertex grid: (nx+1) × (ny+1), same orientation, index = j * (nx+1) + i.
//   Vertex (i, j) sits at lon = west + i/nx*(east-west), lat = north - j/ny*(north-south).
// - Model space (mesh output): millimetres, X = east, Y = north, Z = up, origin at the
//   south-west bottom corner of the model. Vertex (i, j) → x = i*cellMm, y = (ny-j)*cellMm.

export interface LatLon {
  lat: number;
  lon: number;
  ele?: number;
  /** True on the first point of every trkseg/trk after the first: the path is not drawn from the previous point. */
  newSegment?: boolean;
}

export interface BBox {
  south: number;
  west: number;
  north: number;
  east: number;
}

export const TerrainClass = {
  Ground: 0, // meadow / farmland / default
  Forest: 1,
  Water: 2,
  Rock: 3, // bare rock, scree, cliffs, steep slopes
  Snow: 4, // glaciers, permanent snow, high altitude
  Urban: 5, // buildings / residential / industrial
  Path: 6, // the GPX track
  Sea: 7, // open sea (connected to deep bathymetry); surface flattened to 0 m, wave texture
} as const;
export type ClassId = (typeof TerrainClass)[keyof typeof TerrainClass];
export const CLASS_COUNT = 8;
export const CLASS_NAMES: Record<ClassId, string> = {
  0: 'ground',
  1: 'forest',
  2: 'water',
  3: 'rock',
  4: 'snow',
  5: 'urban',
  6: 'track',
  7: 'sea',
};

/**
 * Filament setup for the multi-colour print. The filament count is a soft choice, not a limit:
 * classes that share a slot are printed as one part and stay distinguishable by their surface texture.
 * Slot i prints as extruder i+1. Colours are '#rrggbb'.
 */
export interface FilamentSetup {
  colors: string[]; // one per filament slot, length 1..MAX_FILAMENTS
  classSlot: Record<ClassId, number>; // terrain class → slot index
  baseSlot: number; // plinth + core (and the plinth label) → slot index
  /** colorBy 'elevation': slot per elevation band, low → high (length = ModelParams.bandCount). */
  bandSlots: number[];
}
export const MAX_FILAMENTS = 9;

const C = {
  charcoal: '#2b2b30',
  sage: '#9bb07a',
  vermilion: '#e8452c',
  blue: '#2a6199', // deep enough to read as sea, still fine for lakes
  forest: '#2f5a3a',
  granite: '#8c8680',
  snow: '#f3f5f7',
  sand: '#c8b597',
  sea: '#1d4f7a',
};

/**
 * Sensible default mapping for n filaments (1..9). Filaments are introduced in order of visual value:
 * charcoal (plinth, and water/sea while there is no blue) → sage land → vermilion track → blue water →
 * forest → rock → snow → urban → separate deep-sea blue.
 */
export function defaultFilaments(n: number): FilamentSetup {
  n = Math.max(1, Math.min(MAX_FILAMENTS, Math.round(n)));
  const colors = [C.charcoal, C.sage, C.vermilion, C.blue, C.forest, C.granite, C.snow, C.sand, C.sea].slice(0, n);
  const at = (want: number, fallback: number) => (want < n ? want : fallback);
  const land = at(1, 0);
  const water = at(3, 0);
  const rock = at(5, land);
  const classSlot: Record<ClassId, number> = {
    0: land, // ground
    1: at(4, land), // forest
    2: water, // water
    3: rock, // rock
    4: at(6, rock), // snow
    5: at(7, land), // urban
    6: at(2, 0), // path: charcoal ridge on sage land when there's no vermilion
    7: at(8, water), // sea
  };
  return { colors, classSlot, baseSlot: 0, bandSlots: [] };
}

/** Hypsometric band tints, low → high, for 2..6 bands. */
export const BAND_TINTS: Record<number, string[]> = {
  2: ['#9bb07a', '#ecebe6'],
  3: ['#9bb07a', '#c9b98a', '#ecebe6'],
  4: ['#9bb07a', '#c9b98a', '#9a948c', '#ecebe6'],
  5: ['#7f9e64', '#a9b37a', '#c9b98a', '#9a948c', '#ecebe6'],
  6: ['#6f8f5a', '#9bb07a', '#c2b583', '#ad9f86', '#9a948c', '#ecebe6'],
};

/**
 * Default for colorBy 'elevation' (the aesthetic + low-purge default): charcoal plinth, label and track
 * (slot 1), blue for flat water and sea (slot 2), then one slot per band. Bands occupy contiguous layer
 * ranges, so on a dual-nozzle printer (plinth nozzle / everything else) there are almost no filament swaps.
 */
export function defaultElevationFilaments(bandCount: number): FilamentSetup {
  const n = Math.max(2, Math.min(6, Math.round(bandCount)));
  const tints = BAND_TINTS[n];
  const colors = [C.charcoal, C.blue, ...tints];
  const bandSlots = tints.map((_, i) => i + 2);
  // only Path / Water / Sea are read in elevation mode; the rest point at the lowest band
  const classSlot: Record<ClassId, number> = { 0: 2, 1: 2, 2: 1, 3: 2, 4: 2, 5: 2, 6: 0, 7: 1 };
  return { colors, classSlot, baseSlot: 0, bandSlots };
}

/** Footprint of the print. All are convex; polygons can be rotated via ModelParams.rotationDeg. */
export type MapShape = 'rectangle' | 'square' | 'circle' | 'hexagon' | 'octagon';
export const MAP_SHAPES: MapShape[] = ['rectangle', 'square', 'circle', 'hexagon', 'octagon'];

/** What drives filament colour: hypsometric elevation bands (land cover shown by texture), or land cover classes. */
export type ColorBy = 'elevation' | 'landcover';

export interface ModelParams {
  shape: MapShape; // default 'rectangle'
  rotationDeg: number; // shape rotation, CCW from north-up, degrees (default 0; ignored for circle)
  radiusKm: number; // margin added around the track bbox (default 1.5)
  /** Footprint keeps only land (the sea is trimmed at the coast) touched by the track, else the largest piece (default false). */
  landOnly: boolean;
  sizeMm: number; // longest horizontal side of the print (default 150)
  resolutionMm: number; // grid cell size (default 0.4)
  exaggeration: number; // vertical exaggeration, used when autoRelief is false (default 1.5)
  /** Derive the exaggeration so the land relief (lowest to highest land) is reliefMm tall (default true). */
  autoRelief: boolean;
  reliefMm: number; // target relief height in mm when autoRelief (default 25); effective exaggeration clamped to 0.25..20
  /** Relief curve knee in metres above the lowest point: exaggeration there is halved, and keeps fading as 1/(1 + h/softenM). 0 = linear. */
  softenM: number;
  /** Minimum RMS depth (mm) for each terrain detail band 0.8–1.5 / 1.5–3 / 3–6 mm wide on land; shallower bands are lifted (≤ ×3). 0 = no boost. */
  detailMm: number;
  colorBy: ColorBy; // default 'elevation'
  bandCount: number; // elevation bands 2..6 (default 3)
  /** Cut the print into about this many interlocking jigsaw pieces, each its own object (0 or 1 = one solid print). */
  puzzlePieces: number;
  puzzleGapMm: number; // clearance between neighbouring pieces (default 0.3)
  /** Raised label on the south-facing plinth wall, in the plinth filament (default true). */
  label: boolean;
  labelText: string; // empty = auto from the track: name, distance km, D+ m
  baseMm: number; // solid plinth thickness below lowest terrain (default 3)
  minTerrainMm: number; // terrain thickness above plinth at the lowest point (default 1)
  /** Multi-body mode: thickness of the coloured class skin over the charcoal core (default 1; thinner skins print faster). */
  skinMm: number;
  pathWidthMm: number; // default 1.6
  pathRaiseMm: number; // track wall height above terrain (default 0.8)
  textures: boolean; // per-class surface relief (default true)
  snowlineM: number; // above this elevation non-steep cells become Snow (default 3000)
  rockSlopeDeg: number; // steeper than this → Rock unless Water/Urban (default 40)
  /** Class detection: a disabled class is not detected at all (collapses into Ground; Sea into Water). */
  enabled: Record<ClassId, boolean>;
  /** Filament slots for the multi-colour export and the preview colours (default: 4 filaments). */
  filaments: FilamentSetup;
}

export const DEFAULT_PARAMS: ModelParams = {
  shape: 'rectangle',
  rotationDeg: 0,
  radiusKm: 1.5,
  landOnly: false,
  sizeMm: 150,
  resolutionMm: 0.4,
  exaggeration: 1.5,
  autoRelief: true,
  reliefMm: 25,
  softenM: 1500,
  detailMm: 0.6,
  colorBy: 'elevation',
  bandCount: 3,
  puzzlePieces: 0,
  puzzleGapMm: 0.3,
  label: true,
  labelText: '',
  baseMm: 6,
  minTerrainMm: 1,
  skinMm: 1,
  pathWidthMm: 1.6,
  pathRaiseMm: 0.8,
  textures: true,
  snowlineM: 3000,
  rockSlopeDeg: 40,
  enabled: { 0: true, 1: true, 2: true, 3: true, 4: true, 5: true, 6: true, 7: true },
  filaments: defaultElevationFilaments(3),
};

/** Geographic sampling grid, computed by main from the bbox and params. */
export interface GridSpec {
  bbox: BBox;
  nx: number; // cells
  ny: number;
  widthM: number; // ground metres west→east
  heightM: number; // ground metres north→south
  cellMm: number; // model mm per cell (same in x and y)
  /**
   * Print footprint: convex polygon, counter-clockwise, flat [u0,v0,u1,v1,...] in fractions of the
   * grid extent — u: 0 = west edge … 1 = east edge, v: 0 = SOUTH edge … 1 = north edge.
   * The polygon's bounding box spans the full grid (touches all four sides).
   * Rectangle at rotation 0 = [0,0, 1,0, 1,1, 0,1]. A drawn boundary may be concave.
   */
  outline: number[];
}

/** Output of model.buildModelGrid: everything needed to mesh. */
export interface ModelGrid {
  nx: number;
  ny: number;
  cellMm: number;
  /** (nx+1)*(ny+1) vertex surface heights in mm (includes plinth), before class offsets/textures. */
  z: Float32Array;
  /** nx*ny final cell classes (ClassId), after derived classes, path and cleanup. */
  classes: Uint8Array;
  /** Print footprint in model mm (x east, y north), CCW, flat [x0,y0,x1,y1,...]; convex unless drawn. */
  outline: Float64Array;
  /**
   * (nx+1)*(ny+1) footprint field, mm, > 0 inside, never 0: set when the outline alone can't describe the footprint
   * (concave outline, landOnly, puzzle); mesh.ts clips along its zero contour. null: the convex outline is the footprint.
   */
  mask: Float32Array | null;
  /** nx*ny filament slot per cell (from colorBy + params.filaments); mesh groups skin bodies by this. */
  slots: Uint8Array;
  /** Exaggeration actually used (autoRelief or params.exaggeration), at the lowest point. */
  exaggeration: number;
  /** Exaggeration left at the highest land point after the relief curve (= exaggeration when linear). */
  peakExaggeration: number;
  /** Largest multiplier a detail band got to reach params.detailMm (1 = none). */
  detailGain: number;
  /** colorBy 'elevation': band edges in metres, length bandCount+1 (low to high); [] otherwise. */
  bandEdgesM: number[];
  /** Model z (mm) of each band edge, same mapping as `z` (elevation mode); [] otherwise. */
  bandEdgesZ: number[];
  /** (nx+1)*(ny+1) vertex distance (mm) to the smoothed track line, capped; mesh.ts builds the track wall from it. */
  trackDist?: Float32Array;
}

/** A closed, watertight triangle mesh in model mm, CCW outward winding. */
export interface Body {
  name: string; // e.g. 'forest', 'base', or 'terrain' for single-body
  color: string; // '#rrggbb'
  positions: Float32Array; // xyz triplets
  indices: Uint32Array;
  extruder?: number; // 1-based slicer extruder / filament (multi: slot + 1)
  piece?: number; // puzzle piece (0-based); bodies of one piece export as one object
}
