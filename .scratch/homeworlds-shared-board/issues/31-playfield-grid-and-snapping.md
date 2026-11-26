# 31: Add a playfield grid and snap dropped pieces to it

**What to build:** The play field carries a fixed square lattice of 100-world-unit
cells. Every piece dropped on the table lands on the nearest free grid point, so
formations stay tidy and two pieces never share a point. The lattice is visible as
a faint dot grid in both themes and is identical for host and guest.

**Status:** resolved

- [x] `GRID` (100-unit cell) and `gridLayout()` in `core/state.js`; the lattice is centred on the play field and inset by the piece radius, giving 31 × 21 = 651 points at 100…3100 by 100…2100
- [x] `gridPoints()`, `nearestGridPoint()`, `gridPointKey()`, `occupiedGridPoints()` and `nearestFreeGridPoint()` are pure, cached where useful, and covered by `node --test`
- [x] A busy point is skipped: a drop slides to the nearest free point, preferring horizontal neighbours before vertical ones (left before right, top before bottom)
- [x] One piece per point, ships and stars alike; the Bank has no lattice and never snaps
- [x] Snapping happens on release, not during the drag; a local ring previews the landing point and is not shared with the opponent
- [x] Existing boards are not re-snapped on load; a piece snaps on its next move
- [x] The grid is drawn as a theme-aware dot pattern below the pieces and zooms/pans with the camera
- [x] The grid is not a document field: both peers derive it, so no merge/reset/JSON changes
- [x] Spec, `GLOSSARY.md` and `docs/adr/0001-playfield-grid-and-snapping.md` updated

## Comments

The lattice lives in `core/state.js` as pure geometry so the renderer and the
snap helper share one definition. `render/svg.js` draws it as an SVG pattern on
the board layer only and keeps the landing-point ring in a local layer; the ring
is cleared on release and on any gesture that ends the drag. The final drop is
emitted as the snapped position, so the existing per-piece LWW sync carries the
result without new message types. Concurrent drops can still land on the same
point for a moment; the next move resolves it, as before.

The tie-break is horizontal first, then vertical: among equally distant free
points, the smaller vertical offset wins, then the smaller x, then the smaller y
(the row-major order gives top before bottom). This keeps a drop from jumping
over a neighbour when a sideways point is just as close.
