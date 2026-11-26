# Playfield grid and snapping

The play field carries a fixed square lattice of 100-world-unit cells, and every
piece dropped on the table lands on its nearest free intersection. The lattice is
pure geometry (`GRID`, `gridLayout`, `gridPoints` in `core/state.js`), not a field
in the document: because it is fixed and symmetric about the play-field centre,
both players derive the same grid without syncing it. That avoids new merge,
reset and JSON-format rules for a personal reading aid.

Snapping is always on, applies to ships and stars, and never applies in the Bank.
A point holds at most one piece; a drop on a busy point slides to the nearest
free point, preferring horizontal neighbours before vertical ones (left before
right, top before bottom). Existing boards are not re-snapped on load — a piece
snaps the next time it is moved. Concurrent drops still resolve by per-piece
last-write-wins, so a transient stack may exist until the next move.

The lattice is drawn as a faint dot grid in both themes, below the pieces. While dragging, a local ring previews the landing point; the opponent
never sees it.

## Considered Options

- **Visible lines vs. dots.** Dots mark the intersections exactly and read more
  quietly than a full line grid.
- **Intersections vs. cell centres.** Intersections allow a ship and a star to
  sit on the same point when stacking is later wanted; cell centres would imply
  one piece per cell.
- **Toggle vs. always on.** Always on keeps the board predictable and avoids a
  second piece of shared state.
- **Synced grid vs. derived geometry.** Deriving it keeps the document small and
  avoids merge/reset rules; the lattice is identical for both players anyway.

## Consequences

- The grid is not part of the document, so a future adjustable cell size or a
  toggle would need a document field and sync rules.
- Snapping changes the meaning of "free drag": drops are no longer free. The
  spec's out-of-scope entry now covers true stacking/grouping only.
