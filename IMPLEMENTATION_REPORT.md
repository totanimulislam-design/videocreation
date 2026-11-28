# Implementation Report — Task 05: Deterministic Layout & Geometry Engine

> **Read this first.** Everything below was produced by running the commands shown, in this
> repository, on the checkout described in §1. Test and typecheck results are copied from actual
> output. Where something is not implemented, or is implemented only in part, it says so instead of
> implying otherwise.

---

## 1. What was actually verified

| Command | Result |
|---|---|
| `npm install` | 3 packages, 0 vulnerabilities |
| `npm run typecheck` (`tsc --noEmit`, `strict` + `noUncheckedIndexedAccess` + `erasableSyntaxOnly` + `verbatimModuleSyntax`) | **clean, no output** |
| `npm test` (`node --experimental-strip-types --test "tests/**/*.test.ts"`) | **643 tests, 643 pass, 0 fail, 98 suites**, ~9.0 s |
| Baseline before this task | **442 tests, 0 fail, 77 suites** (re-measured, not assumed) |
| New tests added by this task | **201** in 6 files |
| Pre-existing tests modified or deleted | **0** (verified with `git diff --stat tests/`) |
| New runtime dependencies | **0** |
| `npm run example` | passes (exit 0) |

Environment: Node v22.22.3, npm 10.9.8, Linux. The repository's declared floor is Node ≥ 22.18.

### Test counts by file

| File | Tests |
|---|---|
| `tests/layout-geometry.test.ts` | 31 |
| `tests/layout-constraints-grid.test.ts` | 48 |
| `tests/layout-groups-collision.test.ts` | 38 |
| `tests/layout-text.test.ts` | 21 |
| `tests/layout-pipeline.test.ts` | 42 |
| `tests/layout-regression.test.ts` | 21 |
| **New total** | **201** |
| Pre-existing (unchanged) | 442 |
| **Suite total** | **642** |

---

## 2. Repository audit before writing code

The task asked for a layout engine. The repository already contained (verified by inspection and by
running its suite):

- `src/schema/types.ts` — the canonical contract, including `SceneNode` with
  `transform {x, y, scaleX, scaleY, rotation}`, `geometry {width, height}`, `children` and
  `metadata`, and `CompositionConstraints.allowedOverlapPairs`.
- `src/core/diagnostics.ts` — `DiagnosticBag`, `CODES`, severity and formatting.
- `src/typography/` (Task 04) — a **working** shaping and measurement engine with `layoutText`,
  `wrapText`, `fitText`, `layoutSceneText`, `detectTextOverflow`.
- `src/validation/` — the admission gate, which already validates `CompositionPlan.grid` as intent.

Consequences that shaped the design:

1. **Measurement already existed.** Writing a second measurer would have violated the "no duplicate
   typography measurement" rule and produced two sources of truth for text width. The layout layer
   therefore *requires* a `TypographyEngine` for any text node and copies its diagnostics verbatim.
2. **`CompositionPlan.grid` is a configuration, not a computation.** `GridConfiguration` has no
   container and no row/column split, so `src/layout/grid.ts` *extends* it rather than replacing it,
   and `fromGridConfiguration()` is the single conversion point. The schema is unchanged.
3. **Constraint data has nowhere to live in the schema.** The canonical `SceneNode` has no
   `minWidth`/`aspectRatio` fields — and adding them would be a breaking contract change. Element
   policy is therefore passed at call time (`constraints`) or via the already-supported `metadata`
   escape hatch, whose extension keys are documented in `docs/LAYOUT.md`. The schema was **not**
   modified.
4. **No competing scene graph.** `LayoutReport` is a flat, immutable *projection* of the input
   document: it holds ids, rects, matrices and text boxes, never copies of nodes, and solving never
   mutates the input (asserted in `layout-regression.test.ts`).

---

## 3. What was built

### 3.1 `src/geometry/` — pure primitives (new, no dependencies)

| File | Contents |
|---|---|
| `rect.ts` | `point`, `size`, `rect`, `rectFromEdges`, `rectCenter`, `rectRight/Bottom`, `width/height`, `area`, `isEmptyRect`, `normalizeRect`, `intersects`, `intersection`, `union`, `containsPoint`, `containsRect`, `insetRect`, `outsetRect`, `expandRect`, `shiftRect`, `scaleRect`, `gapBetween`, `distanceBetween`, `boundsOfRects`, `rectFromPoints`, `clampPoint`, `rectCorners`, `roundRect`, `rectsEqual`, `GEOMETRY_EPSILON` |
| `transform.ts` | `Matrix`, `IDENTITY`, `multiply`, `compose`, `matrixFromTransform`, `transformFromMatrix`, `invert`, `isInvertible`, `transformPoint`, `transformVector`, `inverseVector`, `rotationAbout`, `scaleAbout`, `translateMatrix`, `scaleMatrix`, `rotationMatrix`, `transformRect`, `transformCorners`, `decomposeMatrix`, `matrixEquals`, `isFiniteMatrix` |
| `units.ts` | `unitConversion`, `convertLength`, `convertPoint`, `convertRect`, `convertTransform` — all returning `undefined` when a DPI is required but absent |

### 3.2 `src/layout/` — the engine

| File | Responsibility |
|---|---|
| `constraints.ts` | `resolveSizeConstraints` (strength-aware clamp sequence), `resolvePositionConstraints`, `checkConstraints`, `mergeConstraints` |
| `grid.ts` | `calculateGrid`, `fromGridConfiguration`, `gridArea`, `gridCellAt`, `gridColumnAt`, `gridRowAt`, `gridLines`, `baselinePositions`, `snapToBaseline`, `mirrorWeights`, `validateGridDefinition` |
| `alignment.ts` | `alignElements`, `distributeElements`, `orderBoxes`, `resolveAlignmentReference` |
| `groups.ts` | `localMatrix`, `worldMatrix`, `worldBounds`, `calculateGroupBounds`, `nodeBounds`, `translateGroup`, `scaleGroup`, `rotateGroup`, `reparentPreservingWorld`, `groupBoundsEqual` |
| `collision.ts` | `classifyOverlap`, `collisionSeverity`, `isBlockingCollision`, `detectCollisions`, `measureOverflow`, `minimumGap`, `resolveOverlapIntent`, `pairKey`, `boundsContain` |
| `text-geometry.ts` | `measureTextGeometry` (the only caller of `engine.layoutText` from this layer), `measureIntrinsicTextWidth`, `horizontalOffset`, `verticalOffset`, `resolveTextPadding`, `resolveVerticalAlign` |
| `solve.ts` | `solveLayout` — the 14-stage pipeline — plus `parseGridMetadata`, `applyGridPlacement`, `applyLayoutOverrides`, `applyResponsive`, `composeWorld`, `LayoutReport` types |
| `index.ts` | `calculateLayout`, `validateLayout`, `gridGeometry`, `layoutExtent`, re-exports of the focused operations, result types |

### 3.3 Diagnostics (additive only)

25 new `LAYOUT_*` codes in `src/core/diagnostics.ts`. No existing code changed meaning. A regression
test pins the list so removing or renaming one fails loudly.

---

## 4. Architecture decisions

| # | Decision | Why | Cost |
|---|---|---|---|
| 1 | `geometry/` is a dependency-free leaf | Renderer, editor snapping and the quality engine will need the same semantics; a leaf cannot drag the pipeline in | None |
| 2 | One world space; parent-local storage | Preserves the schema's meaning and keeps moves reversible | Requires an explicit inverse write-back in stage 9–10 |
| 3 | `compose()` applies left-to-right in *application* order | A matrix at position 0 is the outermost transform, which is how the pipeline composes | The order is easy to get wrong — pinned by tests (it *was* wrong twice) |
| 4 | Ordered clamp sequence instead of a solver | Deterministic, debuggable, no dependency; every canonical constraint is expressible | Sibling-coupled constraints unsupported |
| 5 | Required constraints produce `conflict` + error, never a silent violation | Explicitly required by the task | A solver would find *a* solution; this reports no solution |
| 6 | Text policy here, measurement in Task 04 | No duplicate measurement | A `TypographyEngine` is required for text nodes |
| 7 | Intent-aware collision severity | Not every overlap is an error, and declaring one must be able to clear it | Severity is a policy table that must be maintained |
| 8 | Non-throwing, diagnostic-first API | A renderer must not crash on a bad document | Callers must read `ok`/`diagnostics` |
| 9 | Policy in `metadata`, not new schema fields | Backward compatibility | Undiscoverable without docs — hence `docs/LAYOUT.md` |

---

## 5. Geometry and coordinate semantics (summary)

Full reference: `docs/LAYOUT.md` §2.

- **One unit** — the canvas unit; no field carries its own unit; `calculateLayout({unit})` refuses a
  mismatch rather than rescaling.
- **Origin top-left, y down, degrees clockwise.**
- **Rect** = top-left + positive extents. A negative extent is not silently normalised; it is an
  invalid geometry error.
- **Transform** = `T · R · S` about local `(0,0)`; parent applied after child.
- **Rotation origin** is the element's local top-left; centre rotation is `rotationAbout`.
- **Tolerance** `1e-9`; rounding only via explicit `roundRect`/`roundTo` at consumer boundaries.

---

## 6. Constraint strategy (summary)

Strengths are explicit. `required` never degrades silently — it yields `status: 'conflict'` and a
`LAYOUT_CONSTRAINT_CONFLICT` error naming both constraints. `preferred` degrades with a
`LAYOUT_CONSTRAINT_UNSATISFIED` warning that records the requested and achieved values. `optional`
never fails.

Base-size priority: `fixed` → preferred → intrinsic → container → max/min → 0, then clamp, then
aspect ratio on the non-fixed axis, then re-clamp. Deliberate limit: this is not a general solver;
see `docs/LAYOUT.md` §4.4.

---

## 7. Typography integration

`measureTextGeometry` chooses the measuring box (content / fixed-width / fixed-height / fixed) and
delegates every number to `TypographyEngine.layoutText`, or to `fitText` for `shrink`. Tests assert
equality to 1e-9 rather than approximate closeness, for Latin, Bengali, Arabic, Urdu and mixed
scripts. All engine diagnostics survive, re-pathed to `elements[i].text`. A failed measurement is
`status: 'unmeasured'` with a zero box and `LAYOUT_TEXT_UNMEASURED` — never a guess.

Measured examples from the real engine (used in tests):

| Case | Result |
|---|---|
| Two-word Latin headline at 96 px in a 920 px column | 2 lines, 727.50 × 211.20 |
| Bengali conjunct `ক্ষ` | shaped to 1 cluster; line count matches engine exactly |
| Arabic RTL paragraph | run order reversed relative to logical order |
| Urdu Nastaliq | face recorded; `fontFamily` resolution reported |
| Mixed Latin + Bengali in one paragraph | per-line segments preserve each script's metrics |

---

## 8. Collision approach (summary)

Geometry only. Classification: none / edge-touching / corner-touching / partial / full /
contains / contained-by, on a broad phase that sorts by x (exact pruning, `O(n log n + k)`).
Intent comes from `allowedOverlapPairs`, declared containment, group nesting and metadata. Severity
is a table; only text-over-text reaches `critical` and blocks. Report entries carry both ids, the
intersection rect, overlap type, intent, severity, a stable code, per-edge overflow distances and a
suggested resolution.

---

## 9. Bugs found by the new tests and fixed

Recorded in full in `docs/LAYOUT.md` §15. The three that mattered:

1. **`matrixFromTransform` composed in matrix order** (`compose(T,R,S)` applies T first) — fixed to
   `compose(S,R,T)`.
2. **Group composition used `parent · child`** in `worldMatrix`, `worldBounds` and the solver, which
   divides child offsets by the parent's scale. Fixed to child-first application; a regression test
   pins a 25-unit offset under a 4× parent landing at 100.
3. **The solver built matrices from the declared `transform.x/y`** instead of the resolved local
   position, so grid placement changed the reported `bounds` but not the matrix. Fixed; the
   end-to-end grid test was the only thing that caught it.

Two more found while writing the regression file:

4. `validateLayout` treated a *resolved* zero-size element and an *unresolvable* element the same
   way. Now: negative → error + unresolved; zero → warning + resolved; unresolved → `LAYOUT_UNRESOLVED`
   from validation, because a renderer would have to guess.
5. `validateLayout` did not flag unresolved elements at all, so a report could be "validated" with
   unrenderable geometry.
6. `validateLayout` compared the flattened report length with `document.elements.length`, so **every
   document containing a group was reported as unresolved**. The report is a depth-first projection;
   the comparison now counts the whole tree (a regression test pins a 2-group/2-shape document).
7. Children declared on a non-group node were **silently dropped** by the solver: no diagnostic, no
   entry in the report. The schema forbids the nesting and the validator rejects it, but
   `calculateLayout` accepts unvalidated documents on purpose, so it now reports
   `LAYOUT_DOCUMENT_INVALID` and lays the subtree out anyway.

Bugs 6 and 7 were found only when the documented public-API example was executed as written — a
reminder that examples in documentation need to be run, not proofread.

---

## 10. Limitations — stated, not implied

**Not implemented**

| Area | Limit |
|---|---|
| Rendering | No SVG/Canvas/PDF/glyph outlines; geometry only |
| Scene composition | Pattern/zones/hierarchy → scene nodes is still future work; `CompositionPlan.zones` is intent only |
| Percentage / `em` sizing | Absolute canvas units only; responsive = uniform scale or anchors |
| Breakpoints | One layout per viewport; no responsive cascade |
| Sibling-coupled constraints | "Equal widths" needs a real solver |
| Justified text | Measured natural advances + warning |
| Vertical writing modes, hyphenation | Inherited limits from Task 04 |
| Path-precise collision | Path nodes use their bounding box |
| Image `contain`/`cover` inner rect | Frame only; letterboxing is the renderer's |
| Incremental layout | Whole document per call |

**Behaviour worth stating**

- Grid placement is authoritative for opted-in nodes and resizes them to the cell, which can
  over- or under-fit a text frame (warned).
- `equal-spacing` with insufficient room yields a negative gap and an error; no element moves before
  the range start.
- Collision severity for undeclared overlaps defaults to `unknown`/warning, matching the validator's
  existing "undeclared is a warning" policy.

---

## 11. Performance and numerical notes

- 2000 elements, 40 × 50 grid of shapes: full solve **10.5 ms** (three warm-up runs, then a measured
  run; the test asserts < 5 s as a regression guard, not as the expected cost).
- Collision broad phase is an x-sorted sweep with exact pruning. Measured and asserted: 200
  disjoint boxes in a row test ≤ 200 candidate pairs (a naive pass would test 19 900), while 30
  coincident boxes correctly test all 435 pairs — the sweep prunes only where pruning is sound.
  Asserting the unprunable worst case too is deliberate: it documents that the broad phase is an
  optimisation, not a filter that could drop a real collision.
- A degenerate layout can produce more collisions than are useful to report. The report is capped
  (default 200) and **says so** with a `LAYOUT_OVERLAP_DETECTED` warning; `maxReported` is
  configurable and detection itself is not capped.
- No premature rounding anywhere in the pipeline; `1e-9` tolerance; repeated solves produce
  byte-identical JSON (asserted over 5 runs) and are insensitive to element declaration order for
  per-element geometry.
- Text measurement is the dominant cost and is cached by the Task 04 engine, not re-implemented here.

---

## 12. Files added or changed

**Added**

```
src/geometry/rect.ts
src/geometry/transform.ts
src/geometry/units.ts
src/layout/constraints.ts
src/layout/grid.ts
src/layout/alignment.ts
src/layout/groups.ts
src/layout/collision.ts
src/layout/text-geometry.ts
src/layout/solve.ts
src/layout/index.ts
tests/layout-geometry.test.ts
tests/layout-constraints-grid.test.ts
tests/layout-groups-collision.test.ts
tests/layout-text.test.ts
tests/layout-pipeline.test.ts
tests/layout-regression.test.ts
docs/LAYOUT.md
```

**Changed**

```
src/core/diagnostics.ts        +25 LAYOUT_* codes (additive)
src/index.ts                   export the geometry + layout public surface
README.md                      implementation status, capability table, limits, test count
docs/ARCHITECTURE.md           layer map, dependency rules, §8.2, limitations, next steps
DESIGN_ENGINE_SPEC.md          §7 status block, Phase 2 status table
IMPLEMENTATION_REPORT.md       this file
```

**Not changed:** `src/schema/**`, `src/validation/**`, `src/typography/**`, `src/ai/**`,
`src/knowledge/**`, `src/brief/**`, `.github/workflows/ci.yml`, and every pre-existing test.

---

## 13. Recommended next task

**Task 06 — Scene Composition (deterministic).** The layout engine solves a `DesignDocument`; what
does not exist is the step that *builds* one from a pattern + `CompositionPlan` + `DesignBrief`:
mapping `zones` onto grid areas, translating `HierarchyItem` ranks into sizes and spacing, applying
`focalPoint`, and emitting scene nodes for the layout engine to solve. It is the missing half of
Phase 2 and the natural consumer of this task's API. A renderer before that would have nothing stable
to draw.

Runner-up: **path-precise collision and responsive breakpoints**, both of which are scoped
extensions of shipped code rather than new subsystems.
