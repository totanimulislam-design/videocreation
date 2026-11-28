/**
 * Constraint resolution, grid calculation, alignment and distribution.
 *
 * Every assertion checks the resolved numbers, because a layout engine's only real
 * contract is "these coordinates, in this unit".
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  alignElements,
  baselinePositions,
  calculateGrid,
  clampAxis,
  distributeElements,
  fromGridConfiguration,
  gridArea,
  gridCell,
  mirrorWeights,
  nestedGrid,
  normalizeConstraints,
  proportionLines,
  resolveAnchor,
  resolvePositionConstraints,
  resolveSizeConstraints,
  snapToBaseline,
  uniformMargin,
  validateConstraints,
  validateGrid,
  type GridDefinition,
} from '../src/index.ts';
import { createGrid } from '../src/schema/factories.ts';

const codeOf = (diagnostics: readonly { code: string }[]): string[] => diagnostics.map((diagnostic) => diagnostic.code);

describe('constraint resolution', () => {
  it('uses a fixed size verbatim', () => {
    const result = resolveSizeConstraints({ constraints: { fixedWidth: 300, fixedHeight: 120 } });
    assert.equal(result.status, 'satisfied');
    assert.equal(result.width.value, 300);
    assert.equal(result.height.value, 120);
    assert.equal(result.width.source, 'fixed');
    assert.equal(result.diagnostics.length, 0);
  });

  it('clamps a preferred size to a required maximum', () => {
    const result = resolveSizeConstraints({ constraints: { preferredWidth: 500, maxWidth: 400 } });
    assert.equal(result.width.value, 400);
    assert.equal(result.width.source, 'clamped');
    assert.equal(result.status, 'satisfied', 'relaxing a *preferred* constraint is not a conflict');
    assert.equal(result.diagnostics.length, 0, 'relaxing a preference is free');
    assert.ok(result.applied.some((constraint) => constraint.kind === 'maxWidth'));
  });

  it('applies a required minimum and reports it as applied', () => {
    const result = resolveSizeConstraints({ constraints: { preferredWidth: 50, minWidth: 120 } });
    assert.equal(result.width.value, 120);
    assert.ok(result.applied.some((constraint) => constraint.kind === 'minWidth'));
  });

  it('derives height from width through an aspect ratio', () => {
    const result = resolveSizeConstraints({ constraints: { fixedWidth: 400, aspectRatio: 16 / 9 } });
    assert.equal(result.width.value, 400);
    assert.ok(Math.abs(result.height.value - 225) < 1e-9, `height ${result.height.value}`);
    assert.equal(result.height.source, 'aspect-ratio');
    assert.equal(result.aspectRatioApplied, true);
  });

  it('derives width from height when only the height is fixed', () => {
    const result = resolveSizeConstraints({ constraints: { fixedHeight: 100, aspectRatio: 2 } });
    assert.equal(result.height.value, 100);
    assert.equal(result.width.value, 200);
    assert.equal(result.width.source, 'aspect-ratio');
  });

  it('reports contradictory required constraints instead of inventing an answer', () => {
    const result = resolveSizeConstraints({ constraints: { minWidth: 300, maxWidth: 200 } });
    assert.equal(result.status, 'conflict');
    assert.equal(result.ok, false);
    assert.ok(codeOf(result.diagnostics).includes('LAYOUT_CONSTRAINT_CONFLICT'));
    assert.equal(result.width.value, 200, 'the resolved width follows the maximum, as documented');
  });

  it('reports a fixed size that contradicts an aspect ratio', () => {
    const result = resolveSizeConstraints({ constraints: { fixedWidth: 400, fixedHeight: 100, aspectRatio: 2 } });
    assert.equal(result.status, 'conflict');
    assert.equal(result.width.value, 400, 'the fixed size wins, because it is the hardest constraint');
    assert.equal(result.height.value, 100);
    assert.ok(result.violated.some((constraint) => constraint.kind === 'aspectRatio'));
  });

  it('relaxes an aspect ratio that a required bound forbids', () => {
    const result = resolveSizeConstraints({ constraints: { fixedWidth: 400, aspectRatio: 2, maxHeight: 100 } });
    assert.equal(result.status, 'satisfied');
    assert.equal(result.height.value, 100, 'maxHeight wins over the derived 200');
    assert.ok(codeOf(result.diagnostics).includes('LAYOUT_CONSTRAINT_UNSATISFIED'));
  });

  it('rejects an invalid aspect ratio and a negative size', () => {
    assert.equal(resolveSizeConstraints({ constraints: { aspectRatio: 0 } }).status, 'invalid');
    assert.equal(resolveSizeConstraints({ constraints: { aspectRatio: -2 } }).status, 'invalid');
    const negative = resolveSizeConstraints({ constraints: { fixedWidth: -10 } });
    assert.equal(negative.status, 'invalid');
    assert.ok(codeOf(negative.diagnostics).includes('LAYOUT_CONSTRAINT_UNSATISFIED'));
  });

  it('reports a non-finite constraint rather than silently ignoring it', () => {
    const result = resolveSizeConstraints({ constraints: { fixedWidth: Number.NaN } });
    assert.equal(result.status, 'invalid');
    assert.ok(codeOf(result.diagnostics).includes('LAYOUT_CONSTRAINT_UNSATISFIED'));
  });

  it('validates constraints separately from resolving them', () => {
    assert.deepEqual(validateConstraints({ fixedWidth: 10 }), []);
    const issues = validateConstraints({ fixedWidth: -1, aspectRatio: 0 });
    assert.equal(issues.length, 2);
    assert.ok(codeOf(issues).includes('LAYOUT_ASPECT_RATIO_INVALID'));
  });

  it('falls back to intrinsic content size, then to the container', () => {
    assert.equal(resolveSizeConstraints({ constraints: {}, intrinsic: { width: 77 } }).width.value, 77);
    assert.equal(resolveSizeConstraints({ constraints: {}, intrinsic: { width: 77 } }).width.source, 'intrinsic');
    const container = resolveSizeConstraints({ constraints: {}, container: { x: 0, y: 0, width: 500, height: 300 } });
    assert.equal(container.width.value, 500);
    assert.equal(container.height.value, 300);
    assert.equal(container.width.source, 'container');
  });

  it('orders constraints by strength then kind, independent of insertion order', () => {
    const a = normalizeConstraints({ maxWidth: 10, minWidth: 5, preferredWidth: 7 });
    const b = normalizeConstraints({ preferredWidth: 7, minWidth: 5, maxWidth: 10 });
    assert.deepEqual(a.map((entry) => `${entry.strength}:${entry.kind}`), b.map((entry) => `${entry.strength}:${entry.kind}`));
    // required before preferred
    const firstPreferred = a.findIndex((entry) => entry.strength === 'preferred');
    const lastRequired = a.map((entry) => entry.strength).lastIndexOf('required');
    assert.ok(lastRequired < firstPreferred);
  });

  it('clamps one axis and names what clamped it', () => {
    assert.deepEqual(clampAxis(50, 10, 100), { value: 50, clampedBy: undefined });
    assert.deepEqual(clampAxis(5, 10, 100), { value: 10, clampedBy: 'min' });
    assert.deepEqual(clampAxis(500, 10, 100), { value: 100, clampedBy: 'max' });
  });

  it('resolves a position from an anchor before an alignment', () => {
    const container = { x: 0, y: 0, width: 1000, height: 600 };
    const anchored = resolvePositionConstraints({ width: 100, height: 50 }, { preferredX: 5, anchor: { right: 40, top: 20 } }, container);
    assert.equal(anchored.x, 860, 'right:40 with width 100 on a 1000-wide container');
    assert.equal(anchored.y, 20);
    const aligned = resolvePositionConstraints({ width: 100, height: 50 }, { align: { horizontal: 'center', vertical: 'center' } }, container);
    assert.equal(aligned.x, 450);
    assert.equal(aligned.y, 275);
  });

  it('stretches an element anchored to both edges and reports a fixed size conflict', () => {
    const container = { x: 10, y: 20, width: 200, height: 100 };
    const stretched = resolveAnchor({ left: 20, right: 30, top: 0 }, { width: 50, height: 50 }, container);
    assert.equal(stretched.x, 30, 'container origin + left inset');
    assert.equal(stretched.width, 150, '200 - 20 - 30');
    assert.equal(stretched.y, 20);
    const conflict = resolveAnchor({ left: 10, right: 10, width: 300 }, { width: 50, height: 50 }, container);
    assert.ok(codeOf(conflict.diagnostics).includes('LAYOUT_RESPONSIVE_ANCHOR_INVALID'));
  });

  it('reports an anchor with no container instead of placing at zero', () => {
    const result = resolveAnchor({ left: 10 }, { width: 10, height: 10 }, undefined);
    assert.ok(codeOf(result.diagnostics).includes('LAYOUT_RESPONSIVE_UNRESOLVED'));
    assert.equal(result.x, undefined);
  });
});

describe('grid calculation', () => {
  const grid = (overrides: Partial<GridDefinition> = {}): GridDefinition => ({
    type: 'column',
    columns: 12,
    gutter: 20,
    margin: uniformMargin(40),
    enabled: true,
    container: { x: 0, y: 0, width: 1200, height: 800 },
    ...overrides,
  });

  it('derives column width from gaps and margins with no accumulated drift', () => {
    const calculation = calculateGrid(grid({ columns: 4, gutter: 20 }));
    assert.equal(calculation.ok, true);
    // content width 1200 - 80 = 1120; gaps 3 * 20 = 60; columns (1120 - 60) / 4 = 265
    assert.equal(calculation.columnWidth, 265);
    assert.equal(calculation.columns.length, 4);
    assert.equal(calculation.columns[0]?.start, 40);
    assert.equal(calculation.columns[0]?.end, 305);
    assert.equal(calculation.columns[1]?.start, 325);
    // The last column ends exactly on the content edge, not 1e-13 past it.
    assert.equal(calculation.columns[3]?.end, 1160);
    assert.equal(calculation.content.width, 1120);
  });

  it('computes rows and modular cells', () => {
    const calculation = calculateGrid(grid({ columns: 2, rows: 3, gutter: 10 }));
    assert.equal(calculation.rows.length, 3);
    assert.equal(calculation.cells.length, 6);
    // content height 800 - 80 = 720; gaps 2 * 10 = 20; (720 - 20) / 3 = 233.333…
    assert.ok(Math.abs((calculation.rowHeight ?? 0) - 700 / 3) < 1e-9);
    assert.equal(calculation.cells[0]?.column, 0);
    assert.equal(calculation.cells[0]?.row, 0);
    assert.equal(calculation.cells[1]?.column, 1);
    assert.equal(calculation.cells[2]?.row, 1);
  });

  it('separates row and column gaps when they differ', () => {
    const calculation = calculateGrid(grid({ columns: 2, rows: 2, columnGap: 100, rowGap: 40 }));
    assert.equal(calculation.columnGapTotal, 100);
    assert.equal(calculation.rowGapTotal, 40);
    // content width 1120, one gap of 100 → (1120 - 100) / 2 = 510 per column
    assert.equal(calculation.columns[0]?.size, 510);
    assert.equal(calculation.columns[1]?.start, 40 + 510 + 100);
  });

  it('places one cell and one spanned area', () => {
    const calculation = calculateGrid(grid({ columns: 4 }));
    const cell = gridCell(calculation, 2, 0);
    assert.ok('bounds' in cell);
    if ('bounds' in cell) assert.equal(cell.bounds.x, 40 + 2 * (265 + 20));
    const area = gridArea(calculation, { columnStart: 1, columnSpan: 2 });
    assert.ok('bounds' in area);
    if ('bounds' in area) {
      // A span covers the gutter between its columns: 265 * 2 + 20.
      assert.equal(area.bounds.width, 550);
      assert.equal(area.bounds.x, 325);
    }
  });

  it('reports an out-of-range cell rather than clamping it', () => {
    const calculation = calculateGrid(grid({ columns: 2 }));
    const missing = gridCell(calculation, 5, 0);
    assert.ok('diagnostic' in missing);
    if ('diagnostic' in missing) assert.equal(missing.diagnostic.code, 'LAYOUT_GRID_OVERFLOW');
  });

  it('supports asymmetric weights and mirror helpers', () => {
    const asymmetric = calculateGrid(grid({ type: 'asymmetric', columns: 3, columnWeights: [1, 2, 1] }));
    assert.equal(asymmetric.ok, true);
    // available 1120 - 40 = 1080 over weights 1,2,1 → 270, 540, 270
    assert.equal(asymmetric.columns[0]?.size, 270);
    assert.equal(asymmetric.columns[1]?.size, 540);
    assert.equal(asymmetric.columns[2]?.size, 270);
    assert.deepEqual(mirrorWeights(3), [1, 2, 1]);
    assert.deepEqual(mirrorWeights(5), [1, 2, 2, 2, 1]);
  });

  it('requires weights for an asymmetric grid', () => {
    const diagnostics = validateGrid(grid({ type: 'asymmetric', columns: 3 }));
    assert.ok(codeOf(diagnostics).includes('LAYOUT_GRID_INVALID'));
  });

  it('computes golden-ratio and thirds divisions', () => {
    const golden = calculateGrid(grid({ type: 'golden-ratio', columns: 2, gutter: 0, margin: uniformMargin(0) }));
    assert.ok(Math.abs((golden.columns[0]?.size ?? 0) - 1200 * 0.6180339887498949) < 1e-9);
    const thirds = calculateGrid(grid({ type: 'thirds', columns: 3, gutter: 0, margin: uniformMargin(0) }));
    assert.ok(Math.abs((thirds.columns[1]?.size ?? 0) - 400) < 1e-9);
    const lines = proportionLines({ x: 0, y: 0, width: 300, height: 100 }, [1, 1, 1]);
    assert.deepEqual(lines, [0, 100, 200, 300]);
  });

  it('produces baseline positions and snaps to them', () => {
    const definition = grid({ type: 'baseline', columns: 4, baseline: 24, margin: uniformMargin(0), container: { x: 0, y: 0, width: 400, height: 100 } });
    const calculation = calculateGrid(definition);
    const lines = baselinePositions(definition, calculation);
    assert.equal(lines[0], 0);
    assert.equal(lines[1], 24);
    assert.equal(lines.length, 5, '0,24,48,72,96');
    assert.equal(snapToBaseline(50, definition, calculation), 48);
    assert.equal(snapToBaseline(47.9, definition, calculation), 24, 'rounds down to the nearest baseline');
  });

  it('reverses column order for rtl flow', () => {
    const calculation = calculateGrid(grid({ columns: 3, direction: 'rtl' }));
    assert.equal(calculation.cells[0]?.column, 2);
    assert.equal(calculation.cells[2]?.column, 0);
  });

  it('rejects invalid configurations with specific diagnostics', () => {
    assert.ok(codeOf(validateGrid(grid({ columns: 0 }))).includes('LAYOUT_GRID_INVALID'));
    assert.ok(codeOf(validateGrid(grid({ columns: 2.5 }))).includes('LAYOUT_GRID_INVALID'));
    assert.ok(codeOf(validateGrid(grid({ gutter: -5 }))).includes('LAYOUT_GRID_INVALID'));
    assert.ok(codeOf(validateGrid(grid({ margin: { top: -1, right: 0, bottom: 0, left: 0 } }))).includes('LAYOUT_GRID_INVALID'));
    // Gaps that consume the whole width leave no positive column.
    assert.ok(codeOf(validateGrid(grid({ columns: 3, gutter: 2000 }))).includes('LAYOUT_GRID_INVALID'));
    assert.ok(codeOf(validateGrid(grid({ type: 'baseline', columns: 2 }))).includes('LAYOUT_GRID_INVALID'));
  });

  it('reports a margin that leaves no content, and then produces no cells', () => {
    const definition = grid({ margin: uniformMargin(700) });
    const diagnostics = validateGrid(definition);
    assert.ok(codeOf(diagnostics).includes('LAYOUT_GRID_INVALID'));
    const calculation = calculateGrid(definition);
    assert.equal(calculation.ok, false);
    assert.deepEqual(calculation.cells, []);
  });

  it('nests a grid inside a parent cell with cell-relative margins', () => {
    const parent = grid({ columns: 2, rows: 1, gutter: 0, margin: uniformMargin(0) });
    const child = nestedGrid(parent, { columnStart: 1, rowStart: 0 }, {
      type: 'column',
      columns: 2,
      gutter: 10,
      margin: uniformMargin(5),
      enabled: true,
    });
    assert.equal(child.ok, true);
    // Parent cell 1 starts at 600 (half of 1200); the child's margin adds 5.
    assert.equal(child.content.x, 605);
    // (600 - 10 gaps? content width 600 - 10 = 590; gaps 10; (590 - 10) / 2 = 290)
    assert.equal(child.content.width, 590);
    assert.ok(Math.abs((child.columnWidth ?? 0) - 290) < 1e-9);
  });

  it('converts a canonical GridConfiguration explicitly', () => {
    const canonical = createGrid({ columns: 6, gutter: 12, margin: { top: 0, right: 0, bottom: 0, left: 0 } });
    const definition = fromGridConfiguration(canonical, { x: 0, y: 0, width: 600, height: 600 });
    assert.equal(definition.columns, 6);
    assert.equal(definition.gutter, 12);
    const calculation = calculateGrid(definition);
    // (600 - 5*12) / 6 = 90
    assert.equal(calculation.columnWidth, 90);
  });
});

describe('alignment', () => {
  const reference = { x: 0, y: 0, width: 1000, height: 500 };
  const boxes = [
    { id: 'a', bounds: { x: 10, y: 10, width: 100, height: 40 } },
    { id: 'b', bounds: { x: 300, y: 200, width: 50, height: 100 } },
    { id: 'c', bounds: { x: 600, y: 20, width: 200, height: 60 } },
  ];

  it('aligns left edges to a page', () => {
    const result = alignElements(boxes, { kind: 'left', reference });
    assert.deepEqual(result.offsets.map((offset) => offset.bounds.x), [0, 0, 0]);
    assert.deepEqual(result.offsets.map((offset) => offset.dx), [-10, -300, -600]);
    // Dimensions are untouched.
    assert.deepEqual(result.offsets.map((offset) => offset.bounds.width), [100, 50, 200]);
  });

  it('aligns right edges to a container', () => {
    const result = alignElements(boxes, { kind: 'right', reference });
    assert.deepEqual(result.offsets.map((offset) => offset.bounds.x + offset.bounds.width), [1000, 1000, 1000]);
  });

  it('centres horizontally and vertically', () => {
    const centred = alignElements(boxes, { kind: 'center', reference });
    // centre x of each box must be the reference centre
    for (const offset of centred.offsets) {
      assert.ok(Math.abs(offset.bounds.x + offset.bounds.width / 2 - 500) < 1e-9);
    }
    const vertical = alignElements(boxes, { kind: 'center-vertical', reference });
    for (const offset of vertical.offsets) {
      assert.ok(Math.abs(offset.bounds.y + offset.bounds.height / 2 - 250) < 1e-9);
    }
  });

  it('aligns top and bottom edges', () => {
    const top = alignElements(boxes, { kind: 'top', reference });
    assert.deepEqual(top.offsets.map((offset) => offset.bounds.y), [0, 0, 0]);
    const bottom = alignElements(boxes, { kind: 'bottom', reference });
    assert.deepEqual(bottom.offsets.map((offset) => offset.bounds.y + offset.bounds.height), [500, 500, 500]);
  });

  it('stretches only when dimensions may change', () => {
    const kept = alignElements(boxes, { kind: 'stretch', reference, preserveDimensions: true });
    assert.deepEqual(kept.offsets.map((offset) => offset.bounds.width), [100, 50, 200]);
    assert.ok(codeOf(kept.diagnostics).includes('LAYOUT_CONSTRAINT_UNSATISFIED'), 'the contradiction is reported');

    const stretched = alignElements(boxes, { kind: 'stretch', reference, preserveDimensions: false });
    assert.deepEqual(stretched.offsets.map((offset) => offset.bounds.width), [1000, 1000, 1000]);
    assert.deepEqual(stretched.offsets.map((offset) => offset.bounds.height), [500, 500, 500]);
  });

  it('reports an empty selection instead of silently doing nothing', () => {
    const result = alignElements([], { kind: 'left', reference });
    assert.equal(result.ok, false);
    assert.equal(result.offsets.length, 0);
    assert.ok(codeOf(result.diagnostics).includes('LAYOUT_ALIGN_EMPTY_SELECTION'));
  });

  it('aligns a selection to its own bounds (no-op by definition) and to another element', () => {
    const toSelection = alignElements(boxes, { kind: 'left', reference: { x: 10, y: 10, width: 790, height: 290 } });
    assert.equal(toSelection.offsets[0]?.dx, 0, 'the leftmost box already sits on the selection edge');
    const toElement = alignElements(boxes.slice(0, 2), {
      kind: 'right',
      reference: { x: 600, y: 20, width: 200, height: 60 },
    });
    assert.deepEqual(toElement.offsets.map((offset) => offset.bounds.x + offset.bounds.width), [800, 800]);
  });
});

describe('distribution', () => {
  const range = { x: 0, y: 0, width: 1000, height: 400 };
  const boxes = [
    { id: 'a', bounds: { x: 10, y: 0, width: 100, height: 50 } },
    { id: 'b', bounds: { x: 300, y: 0, width: 200, height: 50 } },
    { id: 'c', bounds: { x: 700, y: 0, width: 100, height: 50 } },
  ];

  it('distributes equal spacing horizontally with flush ends', () => {
    const result = distributeElements(boxes, { mode: 'equal-spacing', axis: 'horizontal', range });
    // total 400, free 600, 2 gaps of 300
    assert.equal(result.gap, 300);
    assert.deepEqual(result.offsets.map((offset) => offset.bounds.x), [0, 400, 900]);
    // the last box's right edge lands exactly on the range end
    const last = result.offsets.at(-1);
    assert.ok(last);
    assert.equal((last?.bounds.x ?? 0) + (last?.bounds.width ?? 0), 1000);
  });

  it('distributes equal spacing vertically', () => {
    const vertical = [
      { id: 'a', bounds: { x: 0, y: 20, width: 50, height: 40 } },
      { id: 'b', bounds: { x: 0, y: 150, width: 50, height: 60 } },
    ];
    const result = distributeElements(vertical, { mode: 'equal-spacing', axis: 'vertical', range });
    // free = 400 - 100 = 300, one gap
    assert.equal(result.gap, 300);
    assert.deepEqual(result.offsets.map((offset) => offset.bounds.y), [0, 340]);
  });

  it('applies a fixed gap and preserves sizes', () => {
    const result = distributeElements(boxes, { mode: 'fixed-gap', axis: 'horizontal', range, gap: 50 });
    assert.deepEqual(result.offsets.map((offset) => offset.bounds.x), [0, 150, 400]);
    assert.deepEqual(result.offsets.map((offset) => offset.bounds.width), [100, 200, 100]);
  });

  it('anchors a fixed-gap run to the end when asked', () => {
    const result = distributeElements(boxes, { mode: 'fixed-gap', axis: 'horizontal', range, gap: 50, anchor: 'end' });
    const last = result.offsets.at(-1);
    assert.ok(last);
    assert.equal((last?.bounds.x ?? 0) + (last?.bounds.width ?? 0), 1000);
  });

  it('distinguishes space-between, space-around and space-evenly', () => {
    const between = distributeElements(boxes, { mode: 'space-between', axis: 'horizontal', range });
    const around = distributeElements(boxes, { mode: 'space-around', axis: 'horizontal', range });
    const evenly = distributeElements(boxes, { mode: 'space-evenly', axis: 'horizontal', range });
    // free = 600 with three boxes
    assert.equal(between.gap, 300);
    assert.equal(around.gap, 200);
    assert.equal(evenly.gap, 150);
    // space-around: half a 200-unit slot at each end → first box at 100; the
    // gap is a full slot (200), so the run is 100 → 400 → 800.
    assert.deepEqual(around.offsets.map((offset) => offset.bounds.x), [100, 400, 800]);
    // space-evenly: a 150-unit slot before, between and after every box:
    // 150 | 100 | 150 | 200 | 150 | 100 | 150 = 1000 exactly.
    assert.deepEqual(evenly.offsets.map((offset) => offset.bounds.x), [150, 400, 750]);
    assert.deepEqual(
      evenly.offsets.map((offset) => offset.bounds.x + offset.bounds.width),
      [250, 600, 850],
    );
  });

  it('equalises centre spacing', () => {
    const result = distributeElements(boxes, { mode: 'equal-centers', axis: 'horizontal', range });
    const centres = result.offsets.map((offset) => offset.bounds.x + offset.bounds.width / 2);
    const step = (centres[1] ?? 0) - (centres[0] ?? 0);
    const step2 = (centres[2] ?? 0) - (centres[1] ?? 0);
    assert.ok(Math.abs(step - step2) < 1e-9, 'centre spacing is uniform');
  });

  it('reports insufficient space and does not move elements outside the range', () => {
    const oversized = [
      { id: 'a', bounds: { x: 0, y: 0, width: 600, height: 50 } },
      { id: 'b', bounds: { x: 0, y: 0, width: 600, height: 50 } },
    ];
    const result = distributeElements(oversized, { mode: 'equal-spacing', axis: 'horizontal', range });
    assert.equal(result.ok, false);
    assert.ok(codeOf(result.diagnostics).includes('LAYOUT_DISTRIBUTION_INSUFFICIENT_SPACE'));
    // The computed gap is negative (−200), which *is* the overlap the diagnostic
    // describes. The positions are still deterministic and the first element stays
    // at the range origin; nothing is pushed outside the range to fabricate room.
    assert.equal(result.gap, -200);
    assert.equal(result.offsets[0]?.bounds.x, 0);
    for (const offset of result.offsets) {
      assert.ok(offset.bounds.x >= range.x, 'no element is moved before the range start');
    }
  });

  it('sorts by position, then by ID, so equal positions stay stable', () => {
    const unordered = [
      { id: 'z', bounds: { x: 100, y: 0, width: 10, height: 10 } },
      { id: 'y', bounds: { x: 0, y: 0, width: 10, height: 10 } },
      { id: 'x', bounds: { x: 0, y: 0, width: 10, height: 10 } },
    ];
    const result = distributeElements(unordered, { mode: 'equal-spacing', axis: 'horizontal', range: { x: 0, y: 0, width: 300, height: 100 } });
    assert.deepEqual(result.offsets.map((offset) => offset.id), ['x', 'y', 'z']);
  });

  it('reports a single-element distribution as having no gap', () => {
    const result = distributeElements([boxes[0] as (typeof boxes)[number]], { mode: 'equal-spacing', axis: 'horizontal', range });
    assert.equal(result.gap, 0);
    assert.equal(result.offsets.length, 1);
    assert.equal(result.ok, true);
  });

  it('reports a negative fixed gap', () => {
    const result = distributeElements(boxes, { mode: 'fixed-gap', axis: 'horizontal', range, gap: -10 });
    assert.equal(result.ok, false);
    assert.ok(codeOf(result.diagnostics).includes('LAYOUT_DISTRIBUTION_INSUFFICIENT_SPACE'));
  });
});
