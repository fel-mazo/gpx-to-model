# Trail relief — GPX → 3D-printable terrain

Browser app (TypeScript + Vite + three.js). Drop a GPX file and it fetches the surrounding terrain and land cover, then exports a print-ready model.

```sh
npm install
npm run dev        # http://localhost:5173
npx tsx src/selfcheck.ts     # watertightness / export / sea / shape checks
npx tsx src/shape.check.ts   # shape fitting checks
npx tsx src/printplan.check.ts  # purge estimate vs measured H2D slice
npx tsx src/label.check.ts      # plinth label meshes + auto text
npx tsx src/elevation.check.ts  # DEM box sampling (means, peaks)
```

## Data (free, no API keys)
- Elevation: AWS Terrarium tiles (zoom picked to match the print resolution). Sea surface flattened to 0 m (bathymetry never squashes the land).
- Land cover: Esri / Impact Observatory Sentinel-2 10 m land cover for every area, with OpenStreetMap (Overpass) detail layered on top for areas up to 600 km² (lakes, streams, glaciers, cliffs, buildings). Responses are cached in the browser's Cache API.
- Sea: low ground connected to deep bathymetry becomes its own class with a swell texture. Dry land below sea level (polders) stays land.
- Derived classes: slopes steeper than *Rock above* become rock, ground above *Snowline* becomes snow, and anything at or below 0 m becomes water.

## Shape, size check
- Footprint: rectangle, square, circle, hexagon, octagon, rotatable. Each shape is fitted so the track keeps the margin on every side, and every part is clipped exactly to the outline.
- Size check: real-size reference objects (credit card, 1 € coin, AA battery, smartphone, soda can), printer bed outlines with a "too large" warning, and the map scale (1 : N plus a scale bar).
- Samples: Lac Blanc (Chamonix), and the GR20 across all of Corsica with the surrounding sea (`public/gr20.gpx`, from OSM relation 12484370, ODbL).

## Look & print time
- **Colour by elevation** (default): hypsometric bands cut as horizontal slabs, so colour boundaries are true contour lines on layer lines and each layer prints one band colour. Land cover (forest, rock, streams, snow…) shows as surface texture; only lakes ≥ 3 mm across and the sea print blue. "Colour by land cover" is still available.
- **Footprint**: a shape around the track, or **Draw boundary** on the generated model (top-down; click points, on or off the model, then click the first point / double-click / Enter) to print just that area, refetched and scaled to the print size. **Land only** trims the sea at the coast (the 0.5 m contour) and keeps only the land the track touches (else the largest piece), so a boundary drawn roughly through the sea is cut precisely by the coast. Concave footprints are clipped by marching squares on a per-vertex field (about +30 % triangles); no plinth label with Land only.
- **Auto relief**: set the relief height in mm; the exaggeration follows (0.25–20×).
- **Relief shaping for print**: the terrain is split by width on the model: broad shape (> 6 mm), three detail bands (0.8–1.5, 1.5–3, 3–6 mm) and the rest (< 0.8 mm, about 2 nozzle widths, too fine to print as shape: never boosted). The broad shape goes through `h0·ln(1 + h/h0)` (*Soften above*, default 1500 m: exaggeration halves h0 above the lowest point). Each detail band shallower than *Detail depth* (RMS on land, default 0.6 mm = 3 layers at 0.2 mm) is lifted toward it, at most ×3 so missing DEM detail isn't invented. The sea and lakes are levelled flat again afterwards. *Soften above* 0 and *Detail depth* 0 give plain linear scaling.
- **Puzzle**: *Pieces* cuts whatever the footprint leaves (shape, drawn boundary, Land only coast) into about that many interlocking jigsaw pieces, *Gap* apart (default 0.3 mm). The piece grid is fitted to that area, not the fetched rectangle: about *Pieces* of its cells are mostly filled. Each cell's share splits into its connected bits; a bit under 40 % of a full piece joins the neighbour it shares the most edge with, an island on its own stays a piece. One round tab per edge, side picked at random but stable. Every piece is clipped like a drawn boundary, so it is watertight in all modes; the 3MF holds one object per piece, printed in place (Arrange in the slicer spreads them). No plinth label on a puzzle.
- **Plinth label**: raised text on the south wall, in the plinth filament (bends around circles). Auto text: name · distance · D+.
- Measured on the H2D (Bambu Studio CLI, 0.20 mm PLA): Lac Blanc, 5 colours by elevation: 5.7 h, 16 g waste, 19 swaps. Land cover with 4 filaments: 11.8 h, 101 g, 245 swaps. 2 filaments: 5.6 h. GR20 by elevation: 4.6 h, 10 g waste, 3 swaps.

## Filaments & Bambu H2D
- Filament count is a soft choice (1–9). Each terrain class maps to a filament slot; classes sharing a filament keep their own surface texture (forest stipple, rock grain, sea swell…), so nothing is lost by using fewer colours.
- Print plan: a live estimate of filament swaps, purge grams and extra hours, with a nozzle split for the dual-nozzle H2D and the costliest class. Purge scales with how many *layers* a colour spans, not its area: a thin red track spanning the whole relief costs more than a big flat lake. "Minimise purge" switches to 2 filaments (one per H2D nozzle → zero swaps).
- 3MF: parts pre-assigned to extruders, flush-into-infill on, and the model centred on the selected bed (H2D: centre of the area both nozzles reach). Calibrated against Bambu Studio CLI slices (H2D 0.4, 0.20 mm, PLA): 4 filaments ≈ 11 h / 99 g waste vs 2 filaments ≈ 6.8 h / 25 g.

## Exports
- **3MF, multi-colour**: one object made of named parts. A charcoal core plus plinth sits under a thin coloured skin per terrain class (ground, forest, water, rock, snow, urban, track). Bambu Studio and OrcaSlicer load the parts already assigned to filaments 1…N; in PrusaSlicer, assign them per part yourself. With fewer filaments, untick classes to merge them into ground.
- **STL, single colour**: one watertight terrain body plus the track wall, a second closed shell sunk into it (slicers merge them). Terrain classes are told apart by surface texture: forest stipple, recessed rippled water, rough rock, hatched urban.

## Layout
`src/gpx.ts` parse · `src/elevation.ts` DEM tiles · `src/landcover.ts` OSM + rasterising · `src/model.ts` heights + classes · `src/mesh.ts` watertight bodies · `src/puzzle.ts` jigsaw cuts · `src/export.ts` 3MF/STL · `src/viewer.ts` three.js preview · `src/main.ts` UI
