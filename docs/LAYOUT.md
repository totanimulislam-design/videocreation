# Layout & Geometry Engine (Task 05)

> **Scope.** `src/geometry/` and `src/layout/` calculate the geometry of a design
> document: positions, sizes, bounding boxes, grids, group bounds, collision reports
> and text boxes measured by the Task 04 typography engine. They do **not** render,
> rasterise, edit or export anything, and they do **not** call a model. Geometry is
> deterministic and unit-aware; a future renderer consumes the result.
>
> - Status: implemented and tested on Node ≥ 22.18 (verified on Node 22.22.3).
> - Tests added: **201** in 6 files. Suite total: **643 tests / 98 suites**
>   (442 pre-existing tests unchanged and still passing).
> - New runtime dependencies: **none**. Text measurement reuses `harfbuzzjs` (Task 04).

---

## 1. Where this layer sits

```
brief ──► composition plan ──► design document ──► [ LAYOUT ENGINE ] ──► renderer (future)
                                                          │
                                        ┌─────────────────┴─────────────────┐
                                        │                                   │
                                   src/geometry/                       src/layout/
                                (pure primitives)                   (solving pipeline)
                                        │                                   │
                                        └──────────► typography engine ◄─────┘
                                                     (measurement only)
```

`src/geometry/` is a **leaf**: points, rects, matrices, units. It imports only
`src/schema/types.ts` (for `Rect`/`BoxInset`/`Unit`) and nothing else, so it can be
reused by the renderer, the editor's snapping and the quality engine without dragging
the pipeline in.

`src/layout/` owns policy: which box a text is measured in, how constraints resolve,
where groups sit, what counts as a collision. It reads the scene graph and calls the
typography engine for every text measurement.

### Dependency direction (unchanged rules, extended)

```
core ← schema ← geometry ← layout → typography (types + engine)
```

No module in `layout/` imports `validation/`, `brief/`, `knowledge/` or `ai/`. The
engine accepts a `DesignDocument` *value*; whether it passed validation is the caller's
business (and the pipeline reports structural problems itself).

---

## 2. Coordinate system

This is the authoritative statement. Every other document defers to it.

### 2.1 Spaces

| Space | Origin | Used by |
|---|---|---|
| **Page** | top-left of the canvas | final `bounds`, page/safe-area alignment, collision reference |
| **Element-local** | top-left of the element's own geometry | `localBounds`, text line boxes, grid cells inside a nested grid |
| **Parent-local** | top-left of the parent's content box | a node's stored `transform.x/y` |

### 2.2 Axis directions

`x` grows **right**, `y` grows **down**. This matches the canonical schema, SVG and CSS,
and it is why a positive `rotation` is **clockwise on screen**.

### 2.3 Units

Every length is in the document's `CanvasConfig.unit` (`px`, `mm`, `cm`, `in`). Geometry
never mixes units.

- `convertLength` / `convertRect` / `unitConversion` perform explicit conversion.
- A conversion involving `px` **requires** a `dpi`; without one it returns `undefined`
  rather than assuming 96 or 300. `DEFAULT_DPI` in `schema/units.ts` exists for
  *authoring* convenience and is never applied implicitly here.
- `calculateLayout({ unit })` refuses a unit that differs from `canvas.unit`
  (`LAYOUT_UNIT_MISMATCH`) instead of rescaling silently.

### 2.4 Transform order

A `SceneTransform` is applied to local geometry as:

```
world = parentWorld · translate(x, y) · rotate(rotation°) · scale(scaleX, scaleY) · local
```

In words: **scale first, then rotate, then translate**, and the parent's transform is
applied after the child's. `matrixFromTransform()` builds exactly this, and
`compose(A, B, C)` applies `A`, then `B`, then `C` (so arguments are in *application*
order, not matrix order).

Being precise about this matters: composing as `parent · child` instead of
`child · parent` divides every child offset by the parent's scale — geometry that looks
plausible and is wrong. Both orders are pinned by regression tests.

### 2.5 Rotation origin

The element's own local `(0, 0)` — its top-left corner. There is **no hidden centre
pivot**. Centre rotation is available explicitly through `rotationAbout(degrees, pivot)`.

### 2.6 Nested transforms

A group's `transform.x/y` is the group's position inside *its* parent; children are
positioned relative to the group. `worldBounds()` and `solveLayout()` compose the chain
outermost-last, so a change to a group moves all descendants by the same delta without
rewriting their stored coordinates.

### 2.7 Rounding

Intermediate geometry is **never rounded**. `roundTo`/`roundRect` are explicit helpers
for consumers that must emit fixed decimals (SVG attributes, JSON diffs). Tolerance for
comparison is `GEOMETRY_EPSILON = 1e-9`, roughly six orders of magnitude below a device
pixel at 300 dpi.

---

## 3. Geometry contracts

`src/geometry/rect.ts`:

| Operation | Contract |
|---|---|
| `rect`, `point`, `size` | frozen value constructors |
| `intersects(a, b)` | true only when the rects share **interior area**; touching is not intersecting |
| `intersection(a, b)` | intersection rect, or `undefined` when empty |
| `union(a, b)` | smallest covering rect |
| `containsRect(outer, inner)` | coincident edges count; empty `inner` is always contained |
| `insetRect` / `outsetRect` / `expandRect` | over-padding clamps to zero, never inverts |
| `gapBetween` | shortest separation, `0` when touching or overlapping |
| `boundsOfRects` | union of a list; `undefined` for an empty list |
| `roundRect` | explicit consumer-facing rounding |

`src/geometry/transform.ts`:

| Operation | Contract |
|---|---|
| `matrixFromTransform` | `T · R · S` (see §2.4) |
| `compose(A, B, C)` | apply left to right |
| `multiply(first, second)` | `second · first` — named to prevent swapping |
| `transformRect` | tight AABB of the four transformed corners |
| `invert` | `undefined` for a singular matrix; never a fabricated inverse |
| `inverseVector` | converts a **displacement** (no translation applied) |
| `decomposeMatrix` | inverse of `matrixFromTransform`; `undefined` for shear or mirroring |

A rect cannot be rotated, so a rotated element's `bounds` is always its envelope while
the exact outline is available from `transformCorners`.

---

## 4. Constraint model

### 4.1 Strengths

| Strength | Behaviour when unsatisfiable |
|---|---|
| `required` | never silently violated: a `LAYOUT_CONSTRAINT_CONFLICT` **error** names the two constraints that disagree, and the result is marked `conflict` |
| `preferred` | relaxed to satisfy a required bound; `LAYOUT_CONSTRAINT_UNSATISFIED` **warning** records both values |
| `optional` | placement hints; never cause a failure |

### 4.2 Supported constraints

`fixedWidth`, `fixedHeight`, `minWidth`, `maxWidth`, `minHeight`, `maxHeight`,
`aspectRatio`, `minSpacing`, `maxSpacing`, `parentRelative`, `align`, `anchor`,
`containIn`, plus `preferredWidth/Height/X/Y` as *intent*.

### 4.3 Resolution order (deterministic)

1. Reject invalid input (non-finite, negative, ratio ≤ 0) → `invalid`.
2. Base size: `fixed` → `preferred` → `intrinsic` → `container` → `max`/`min` → `0`.
3. Clamp by required min/max, recording what clamped.
4. Apply the aspect ratio to whichever axis is **not** fixed; never both.
5. Re-clamp, so the ratio cannot violate a required bound. If both bounds are required
   and incompatible → `conflict`.
6. Apply `containIn` (shrinks, never grows).

### 4.4 Deliberately scoped

This is **not** a general constraint solver (no Cassowary, no simplex, no annealing).
That is a documented decision, not an omission:

- every constraint the canonical contract expresses is solvable by this fixed sequence;
- an optimisation solver's answer can depend on variable ordering, which is *less*
  deterministic than an ordered clamp;
- the repository forbids adding an optimisation dependency without a concrete need.

**Not supported** (reported as `LAYOUT_CONSTRAINT_UNSUPPORTED`/absent, never guessed):
multi-variable constraints that couple siblings (e.g. "these two must be equal width"),
soft weight distributions, and inequality solving over more than two values per axis.

---

## 5. Grid calculations

`GridDefinition` extends the canonical `GridConfiguration` with an explicit container,
separate row/column gaps and optional column weights. `fromGridConfiguration()` is the
only conversion between the two shapes.

| `type` | Geometry |
|---|---|
| `column` | equal tracks |
| `modular` | equal columns × equal rows |
| `baseline` | equal columns + a baseline rhythm (`baselinePositions`, `snapToBaseline`) |
| `asymmetric` | tracks from `columnWeights` (required) |
| `thirds` | three equal tracks |
| `golden-ratio` | 0.618 / 0.382 split |
| `custom` | equal tracks with caller gaps/margins |

Symmetric grids come from symmetric weights (`mirrorWeights(3) → [1, 2, 1]`).

**Float behaviour:** track sizes are derived once; the **last** track ends exactly at the
content edge (`end === start + total`), so cells laid end to end never drift.

**Validation** rejects non-integer counts, negative gaps/margins, gaps that consume the
whole content box, missing weights for `asymmetric`, and a baseline grid without a
baseline. Out-of-range indices report `LAYOUT_GRID_OVERFLOW` instead of clamping.

---

## 6. Solving pipeline

`solveLayout()` runs these stages, in this order:

| # | Stage | Depends on |
|---|---|---|
| 1 | Validate document input (canvas, unit, node identity) | — |
| 2 | Resolve page and safe-area rects | 1 |
| 3 | Build the element tree (DFS, declaration order, parent links) | 1 |
| 4 | Resolve element sizes (frame / intrinsic / asset / constraints) | 3 |
| 5 | Measure text (typography engine) | 4 — the frame is the measuring box |
| 6 | Resolve local positions (declared transforms) | 3 |
| 7 | Apply the document grid to opted-in nodes | 6 — grid writes local positions |
| 8 | Compose world matrices and bounds | 5, 7 — a content-sized text must exist first |
| 9 | Apply alignment/distribution overrides | 8 — they are world-space |
| 10 | Recompose after overrides | 9 |
| 11 | Apply responsive adaptation | 10 |
| 12 | Detect collisions and out-of-bounds | 11 — test what a viewer sees |
| 13 | Validate final geometry (finite, non-negative, resolvable) | 12 |
| 14 | Produce the frozen result | 13 |

Why the ordering cannot be reversed where it matters:

- **5 before 8**: a text node with a content height *is* its measurement; the box must
  exist before a matrix can place it.
- **7 before 8**: grid placement writes `x`/`y`; composing first would then use stale
  coordinates.
- **9–10**: an override moves world boxes, but the scene stores parent-local transforms.
  The world delta is converted to the parent's space (`inverseVector`, which correctly
  ignores translation), written back, and the tree is recomposed — so `matrix` and
  `bounds` can never disagree.

### 6.1 Determinism

Traversal is depth-first in declaration order. Every sort uses a total comparator (never
`Array.sort` on a partial key). There is no clock, no randomness and no dependence on
object property order. Four identical solves produce byte-identical JSON (asserted).

---

## 7. Typography integration

`measureTextGeometry()` owns **policy only**; every number comes from
`TypographyEngine.layoutText` (and `fitText` for shrink policies).

| Policy | Width | Height |
|---|---|---|
| `auto` | intrinsic (unwrapped) | content |
| `fixed-width` | frame width | content |
| `fixed-height` | frame or intrinsic | frame height (overflow reported) |
| `fixed` | frame width | frame height |

- `textWidth`/`textHeight` are the **measured** text extents; `box.width`/`box.height`
  are the **container**. They are separate because "the frame is 400 wide" and "the text
  is 312 wide" are different facts.
- Per-line geometry (`box`, `baseline`, `paragraphIndex`, `visualRunOrder`) is preserved.
- Horizontal alignment comes from `typography.textAlign`; `justify` is **not**
  implemented and says so (`LAYOUT_TEXT_UNMEASURED` warning) rather than pretending.
- Vertical alignment is `top` by default, or `metadata.textVerticalAlign`.
- Padding comes from `metadata.padding` or per-side keys.
- Shrink-to-fit delegates to the engine's measured bisection; the reported font size is
  the measured size.
- **Every** engine diagnostic is preserved and re-pathed, so a caller reading only the
  layout report still sees `FONT_FALLBACK_APPLIED`, `TEXT_OVERFLOW_VERTICAL`, etc.
- A failed measurement yields `status: 'unmeasured'`, a zero box and
  `LAYOUT_TEXT_UNMEASURED` — never a heuristic size.

Multilingual coverage is verified against real fonts: Bengali (conjuncts, wrapping),
Arabic (RTL base direction, run order), Urdu (Nastaliq face recorded), and mixed-script
runs within one paragraph.

---

## 8. Groups

- `bounds` of a group = `union` of its children's transformed world boxes.
- An empty or fully-invisible group has **no** bounds (`LAYOUT_GROUP_EMPTY`), rather than
  a fabricated box at its origin.
- `translateGroup` / `scaleGroup` / `rotateGroup` return a **new** transform; they never
  rewrite a child's stored coordinates, which is what keeps a move reversible.
- `reparentPreservingWorld` is the one operation that rewrites a child transform; it uses
  explicit inverse matrices and refuses (`LAYOUT_TRANSFORM_DEGENERATE`) when the result
  would need a shear that `SceneTransform` cannot represent.

---

## 9. Collision semantics

Geometry only: no pixel inspection, no visual-weight heuristics.

### 9.1 Classification

`none`, `edge-touching`, `corner-touching`, `partial-overlap`, `full-overlap`,
`contains`, `contained-by`. A zero-area rect never collides.

### 9.2 Intent

| Intent | Source |
|---|---|
| `intentional` | `composition.constraints.allowedOverlapPairs`, `metadata.allowOverlapWith`, `metadata.intentionalOverlap`/`glass` |
| `required` | a **declared** container relationship (`metadata.container`), or a group containing a child |
| `unintended` | the document declares `allowOverlap: false` |
| `unknown` | nothing declared |

`unknown` is **not** an error. It is a warning, matching the validator's existing
"undeclared is a warning, declared is fine" policy.

### 9.3 Severity

| Finding | Severity |
|---|---|
| declared/required overlap, touching, containment | `info` |
| partial overlap between shapes | `low`–`medium` |
| any undeclared overlap involving text | `medium`–`high` |
| two text boxes overlapping | `critical` → **error** |

Only the last case blocks. Geometry alone cannot prove that layering is wrong; it *can*
prove that two text blocks occupy the same space, and `DESIGN_QUALITY_METRICS.md` §4
treats unreadable essential text as a hard failure.

### 9.4 Out-of-bounds and containment

Reported as per-edge distances (`left`/`top`/`right`/`bottom`), because "sticks out on
both sides" is not one rect. Declared containment violations are errors; page overflow
is a warning (bleed is a legitimate design tool).

A node declares its container with `metadata.container`, using another node's id, a
**group** id (a card group containing its own children is the ordinary case), or one of the
two reserved names:

| Name | Resolves to |
|---|---|
| `page` | the page rect |
| `safe-area` | the safe area, when the canvas declares one |

A name that resolves to nothing is reported as missing geometry (`LAYOUT_CONTAINMENT_VIOLATION`
warning) rather than silently ignored — a typo in a container id must not quietly disable the
containment contract.

### 9.5 Performance

Broad phase is an x-sorted sweep: `O(n log n + k)` candidate tests, exact (it only prunes
pairs whose x-intervals cannot overlap). Measured: a 2000-element solve takes ~10 ms; 200
disjoint boxes in a row test at most 200 candidate pairs (a naive pass would test 19 900),
while 30 coincident boxes correctly test all 435 — the sweep prunes only where pruning is
sound, and the unprunable worst case is asserted too so the optimisation cannot silently
drop a real collision. Reports are capped at 200 entries by default and say so when
truncated (`maxReported` raises the cap; detection itself is never capped).

---

## 10. Responsive constraints

Two modes, both deterministic:

- **`scale`** — one uniform factor (`contain` / `cover`) or independent axes (`stretch`)
  applied to every resolved rect. **Text is scaled, not re-measured**, and
  `responsive.scaledText` says so.
- **`anchor`** — each node re-derives its rect from `metadata.anchor`
  (`"left:40,right:40,bottom:0,height:100"`). Pinning both edges *and* a fixed size on one
  axis is reported (`LAYOUT_RESPONSIVE_ANCHOR_INVALID`).

Percentage-based sizing and min/max responsive breakpoints are **not** implemented; see
§12.

---

## 11. Public API

```ts
import { calculateLayout, validateLayout, createTypographyEngine } from '../src/index.ts';

const typography = await createTypographyEngine({ fonts: [/* … */] });

const { report, ok, diagnostics } = calculateLayout(document, {
  typography,                                  // required for text nodes
  constraints: { 'el-headline': { maxWidth: 900 } },
  overrides: [
    { kind: 'align', ids: ['a', 'b'], align: 'left', target: 'page' },
    { kind: 'distribute', ids: ['a', 'b', 'c'], axis: 'horizontal', mode: 'space-between' },
  ],
  responsive: { viewport: { width: 1080, height: 1080 }, fit: 'contain' },
});

report.page;            // { x, y, width, height }
report.elements;        // bounds, localBounds, matrix, text, groupBounds, order, unresolved
report.groups;          // union boxes + child IDs
report.grid;            // tracks, cells, baselines
report.collisions;      // pair, type, intent, severity, intersection
report.diagnostics;     // structured, coded, non-throwing
report.summary;         // counts

validateLayout(document, report);   // → { ok, diagnostics }
```

Focused operations, all exported from the package root:

```ts
calculateGrid(definition)              // tracks, cells, baselines
alignElements(boxes, { kind, reference })
distributeElements(boxes, { mode, axis, range, gap })
calculateGroupBounds(group)
transformGeometry(matrix, rect)
detectCollisions(boxes, { policy, reference })
resolveSizeConstraints({ constraints, intrinsic, container })
```

Every name in the two snippets above was verified by importing `src/index.ts` and checking
it resolves (28 names checked; 279 total exports).

Every function is **pure and non-throwing** for input problems: bad documents, impossible
constraints, missing fonts and malformed numbers become diagnostics.

`calculateLayout` accepts an unvalidated document deliberately: a partially-valid document
still yields geometry for the elements that resolve, plus the reasons the rest did not.
`validateDesignPlan` remains the admission gate before *rendering*.

---

## 12. Limitations (explicit, not implied)

**Not implemented:**

- **No renderer.** No SVG, Canvas, glyph outlines or draw calls. Output is geometry.
- **No percentage or `em`/`rem` sizing.** Lengths are absolute in the canvas unit;
  responsive adaptation is the two modes in §10.
- **No breakpoint system.** A viewport yields one layout, not a responsive cascade.
- **No sibling-coupled constraints.** "These two panels must be equal width" needs a real
  solver and is not attempted (§4.4).
- **No justified text.** `textAlign: 'justify'` measures natural advances and warns.
- **No vertical writing modes**, no hyphenation (inherited from Task 04).
- **No polygon/path precise collision.** Path nodes use their bounding box; the exact
  outline of a `pathData` is not parsed in this task.
- **No image `contain`/`cover` inner-rect maths.** The *frame* is laid out; the rendered
  content rect inside it (letterboxing) belongs to the renderer.
- **No incremental layout.** Each call solves the whole document. The caches that make
  repeat calls cheap are the typography engine's, not the layout layer's.

**Behaviour worth knowing:**

- Grid placement is authoritative for opted-in nodes and resizes them to the cell; a text
  node is therefore measured against its *own* frame first, which can over- or under-fit
  the cell (a warning is emitted).
- `equal-spacing` distribution with insufficient space produces a negative gap; the error
  says so, and no element is moved before the range start.
- `corner-touching` is checked after `edge-touching`, so a box that touches along an edge
  *and* a corner is reported once, as `edge-touching`.

---

## 13. Renderer integration (future)

The report is designed so a renderer needs no layout math:

1. Iterate `report.order` (already depth-first and stable).
2. Use `element.matrix` for the transform and `element.localBounds` for the local box.
3. For text, use `element.text.lines[*].box` and `.baseline`, plus
   `element.text.measurement.runs[*].glyphs` for shaped glyph IDs and advances.
4. Clip against `report.page` / `report.safeArea`; consult `report.collisions` for
   warnings rather than re-deriving them.

`report.orderMap` gives an `id → index` lookup for hit-testing that matches the render
order exactly.

---

## 14. Tests

| File | Tests | Covers |
|---|---|---|
| `tests/layout-geometry.test.ts` | 31 | rect ops, intersection/containment/union, transforms, rotation, composition order, unit conversion |
| `tests/layout-constraints-grid.test.ts` | 48 | constraint strengths, conflicts, aspect ratio, anchors, grid tracks/cells/baselines/nesting, alignment, distribution modes |
| `tests/layout-groups-collision.test.ts` | 38 | group bounds, nesting, translation/scaling/rotation, reparenting, overlap classification, intent, severity, broad phase |
| `tests/layout-text.test.ts` | 21 | engine-matching widths/heights, wrapping, fixed/content sizing, overflow, alignment, padding, shrink, Bengali/Arabic/Urdu/mixed |
| `tests/layout-pipeline.test.ts` | 42 | end-to-end positions, groups in documents, grid placement, overrides, responsive, collisions, determinism, validation |
| `tests/layout-regression.test.ts` | 21 | existing plans unchanged, code catalogue, no DOM/AI imports, non-throwing robustness, grouped-document validation, illegal nesting, broad-phase pruning, 2000-element performance |

Run:

```bash
npm run typecheck   # tsc --noEmit
npm test            # 643 tests
```

---

## 15. Known correctness bugs found and fixed during this task

Recorded because they are the kind of bug that produces plausible-but-wrong geometry:

1. **`matrixFromTransform` composed in matrix order.** `compose(translate, rotate, scale)`
   applies translation *first*; the correct argument order is scale, rotate, translate.
   Caught by a test asserting `translate(50) · rotate(90) · scale(2)` maps `(1,0)` to
   `(50,12)`.
2. **`rotationAbout` composed its pivot translations backwards**, rotating about the
   wrong point. Caught by an exact 180° pivot test.
3. **Group composition used `parent · child`** in `worldMatrix`, `worldBounds` and the
   solver, which divides every child offset by the parent's scale. Caught by a test
   asserting a 25-unit offset under a 4× parent lands at 100.
4. **The solver composed matrices from the declared `transform.x/y`** instead of the
   resolved local position, so grid placement changed the reported bounds but not the
   matrix. Caught by an end-to-end grid test.
5. **`outsidePart` produced a nonsense rect** for elements exceeding two opposite edges;
   replaced with per-edge `measureOverflow`.
6. **Containment was classified as an error.** A page background contains every element;
   reporting that as a defect on every layout is useless. Now `info`, with only declared
   containment treated as `required`.
7. **Zero-area rects "collided"** with everything along a shared edge.
8. **`validateLayout` compared the flattened report against the top-level element count**, so every
   document containing a group was reported as unresolved. Caught by validating a grouped document.
9. **Children on a non-group node were silently dropped** — reported by neither the engine nor the
   report, so the subtree vanished. Now an explicit `LAYOUT_DOCUMENT_INVALID` error, and the subtree
   is still laid out (the schema forbids the nesting; the engine must not also lose the geometry).

Each fix has a regression test in the files above.
