# Homeworlds shared board

A serverless, two-player tabletop for Homeworlds. The same document is edited by
both players and synced peer-to-peer; the UI is German, the code and docs are
English.

## Language

**World**:
The full 3730 × 2200 coordinate space. It contains the play field and the Bank
strip. All positions are stored and synced in world coordinates.

**Play field**:
The 3200 × 2200 area players see as the table. The Bank sits outside it, in its
own panel. The guest sees the play field turned by 180°; the host sees it
unmirrored. German UI: *Spielfläche*.
_Avoid_: board, table

**Bank**:
The fixed 4 colour rows × 3 size columns strip at the right edge of the world
that holds the 36 pieces before they are played. It has its own panel and is
never mirrored. German UI: *Bank*.
_Avoid_: tray, reserve

**Playfield grid**:
The fixed square lattice of 100-world-unit cells on the play field. It is pure
geometry, not part of the document, so both players derive the same lattice
without syncing it. German UI: *Raster*.
_Avoid_: mesh, background grid

**Grid point**:
An intersection of the playfield grid where a piece may land. There are
31 × 21 = 651 points, at 100…3100 by 100…2100. German UI: *Rasterpunkt*.
_Avoid_: cell, node, vertex

**Snapping**:
Landing a dropped piece on the nearest free grid point. It is always on, applies
to ships and stars alike, and never applies to a drop in the Bank. German UI:
*Einrasten*.
_Avoid_: magnet, alignment, grid lock

**Occupied point**:
A grid point within `GRID_EPSILON` of a piece's centre. A point holds at most one
piece, so a ship and a star cannot share a point. German UI: *besetzter Punkt*.
_Avoid_: stack, pile

**Piece**:
One of the 36 ships or stars, identified by colour, size and copy index. German
UI: *Stein*.
_Avoid_: token, figure

**Ship**:
A triangular piece that points away from its owner. German UI: *Schiff*.

**Star**:
A square piece with no owner; it is shared by both players. German UI: *Stern*.

**Owner**:
The player who last moved a piece: `host`, `guest`, or `null` (neutral). It is not
a stored rotation; the direction is derived per viewer. German UI: *Besitzer*.

**Host**:
The player who created the game. The host sees the play field unmirrored.

**Guest**:
The player who joined via an invite. The guest sees the play field turned by
180°.
