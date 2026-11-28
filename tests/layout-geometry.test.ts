/**
 * Geometry primitives: rects, transforms, coordinate spaces, units.
 *
 * These tests assert *numbers*, not merely that a function returned something. A
 * geometry library that returns a plausible object with the wrong coordinates is
 * worse than one that throws, because the error surfaces in a rendered design.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  IDENTITY_MATRIX,
  boundsOfRects,
  centerOf,
  composeMatrices,
  containsRect,
  convertLength,
  convertPoint,
  convertRect,
  decomposeMatrix,
  gapBetween,
  insetRect,
  intersection,
  inverseVector,
  invertMatrix,
  isEmptyRect,
  isFiniteLength,
  isValidRect,
  matrixFromTransform,
  multiplyMatrices,
  rect,
  rectCorners,
  rectsEqual,
  rotationAbout,
  rotationMatrix,
  rotationOf,
  scaleMatrix,
  scaleRect,
  transformCorners,
  transformGeometry,
  transformPoint,
  translationMatrix,
  union,
  untransformPoint,
  area,
  distance,
  edges,
  expandRect,
} from '../src/index.ts';

describe('rect primitives', () => {
  it('reports edges, centre and area', () => {
    const box = rect(10, 20, 100, 50);
    assert.deepEqual(edges(box), { left: 10, top: 20, right: 110, bottom: 70 });
    assert.deepEqual(centerOf(box), { x: 60, y: 45 });
    assert.equal(area(box), 5000);
  });

  it('validates extents and finiteness', () => {
    assert.equal(isValidRect(rect(0, 0, 10, 10)), true);
    assert.equal(isValidRect(rect(0, 0, -10, 10)), false, 'negative width is invalid');
    assert.equal(isValidRect(rect(0, 0, 10, 10)), true);
    assert.equal(isValidRect({ x: Number.NaN, y: 0, width: 1, height: 1 }), false);
    assert.equal(isFiniteLength(Number.POSITIVE_INFINITY), false);
  });

  it('treats zero width or height as empty, not as a point-sized rect', () => {
    assert.equal(isEmptyRect(rect(0, 0, 0, 10)), true);
    assert.equal(isEmptyRect(rect(0, 0, 10, 0)), true);
    assert.equal(isEmptyRect(rect(0, 0, 10, 10)), false);
  });

  it('computes the union as the smallest covering rect', () => {
    const a = rect(0, 0, 10, 10);
    const b = rect(20, 5, 10, 10);
    assert.deepEqual(union(a, b), { x: 0, y: 0, width: 30, height: 15 });
    // Union with a contained rect is the outer rect.
    assert.deepEqual(union(a, rect(2, 2, 3, 3)), { x: 0, y: 0, width: 10, height: 10 });
  });

  it('unions a list and rejects an empty list', () => {
    assert.equal(boundsOfRects([]), undefined);
    const combined = boundsOfRects([rect(0, 0, 5, 5), rect(100, 100, 5, 5), rect(-5, 0, 1, 1)]);
    assert.deepEqual(combined, { x: -5, y: 0, width: 110, height: 105 });
  });

  it('computes intersections and refuses degenerate ones', () => {
    const a = rect(0, 0, 100, 100);
    assert.deepEqual(intersection(a, rect(50, 50, 100, 100)), { x: 50, y: 50, width: 50, height: 50 });
    assert.equal(intersection(a, rect(100, 0, 10, 10)), undefined, 'touching edges do not intersect');
    assert.equal(intersection(a, rect(200, 200, 10, 10)), undefined);
  });

  it('tests containment including coincident edges', () => {
    const outer = rect(0, 0, 100, 100);
    assert.equal(containsRect(outer, rect(10, 10, 20, 20)), true);
    assert.equal(containsRect(outer, rect(0, 0, 100, 100)), true, 'identical rects contain each other');
    assert.equal(containsRect(outer, rect(0, 0, 101, 100)), false);
    assert.equal(containsRect(outer, rect(-1, 0, 10, 10)), false);
  });

  it('insets and expands symmetrically', () => {
    const box = rect(0, 0, 100, 50);
    const inner = insetRect(box, { top: 5, right: 10, bottom: 5, left: 10 });
    assert.deepEqual(inner, { x: 10, y: 5, width: 80, height: 40 });
    // Outsetting with the same insets restores the original box exactly.
    assert.deepEqual(
      {
        x: inner.x - 10,
        y: inner.y - 5,
        width: inner.width + 10 + 10,
        height: inner.height + 5 + 5,
      },
      rect(0, 0, 100, 50),
    );
    // A uniform expansion moves every edge outward by the same amount.
    assert.deepEqual(expandRect(rect(10, 10, 20, 20), 5), rect(5, 5, 30, 30));
  });

  it('clamps an over-padded box to empty instead of inverting it', () => {
    const inner = insetRect(rect(0, 0, 10, 10), { top: 8, right: 8, bottom: 8, left: 8 });
    assert.equal(inner.width, 0);
    assert.equal(inner.height, 0);
  });

  it('measures distance and gaps', () => {
    assert.equal(distance({ x: 0, y: 0 }, { x: 3, y: 4 }), 5);
    assert.equal(gapBetween(rect(0, 0, 10, 10), rect(10, 0, 10, 10)), 0, 'touching boxes have no gap');
    assert.equal(gapBetween(rect(0, 0, 10, 10), rect(15, 0, 10, 10)), 5);
    assert.equal(gapBetween(rect(0, 0, 10, 10), rect(13, 14, 10, 10)), 5, '3-4-5 diagonal gap');
  });

  it('compares rects with and without tolerance', () => {
    assert.equal(rectsEqual(rect(0, 0, 10, 10), rect(0, 0, 10, 10)), true);
    assert.equal(rectsEqual(rect(0, 0, 10, 10), rect(0, 0, 10, 10.0000000001)), true, 'within 1e-9');
    assert.equal(rectsEqual(rect(0, 0, 10, 10), rect(0, 0, 10, 10.001)), false);
  });

  it('lists corners clockwise from the top-left', () => {
    assert.deepEqual(rectCorners(rect(1, 2, 3, 4)), [
      { x: 1, y: 2 },
      { x: 4, y: 2 },
      { x: 4, y: 6 },
      { x: 1, y: 6 },
    ]);
  });
});

describe('coordinate transforms', () => {
  it('translates a point', () => {
    assert.deepEqual(transformPoint(translationMatrix(10, -5), { x: 0, y: 0 }), { x: 10, y: -5 });
  });

  it('scales about the given origin and normalises mirrored rects', () => {
    const box = rect(0, 0, 10, 10);
    const scaled = scaleRect(box, 2, 3);
    assert.deepEqual(scaled, rect(0, 0, 20, 30), 'default origin is the rect top-left');
    const mirrored = scaleRect(box, -1, 1);
    assert.deepEqual(mirrored, rect(-10, 0, 10, 10), 'mirroring keeps extents positive');
  });

  it('rotates 90° clockwise on a y-down screen', () => {
    // (1, 0) rotated 90° clockwise in a y-down basis is (0, 1).
    const rotated = transformPoint(rotationMatrix(90), { x: 1, y: 0 });
    assert.ok(Math.abs(rotated.x) < 1e-12);
    assert.ok(Math.abs(rotated.y - 1) < 1e-12);
  });

  it('rotates about an explicit pivot', () => {
    const pivot = { x: 10, y: 10 };
    const result = transformPoint(rotationAbout(180, pivot), { x: 20, y: 10 });
    assert.ok(Math.abs(result.x - 0) < 1e-9);
    assert.ok(Math.abs(result.y - 10) < 1e-9);
  });

  it('computes the AABB of a rotated rect, not the rect itself', () => {
    const box = rect(0, 0, 100, 0);
    void box;
    const square = rect(0, 0, 10, 10);
    const bounds = transformGeometry(rotationMatrix(45), square);
    const diagonal = Math.SQRT2 * 10;
    assert.ok(Math.abs(bounds.width - diagonal) < 1e-9, `width ${bounds.width} should be ${diagonal}`);
    assert.ok(Math.abs(bounds.height - diagonal) < 1e-9);
  });

  it('composes left-to-right: translate then rotate differs from rotate then translate', () => {
    const translate = translationMatrix(100, 0);
    const rotate = rotationMatrix(90);
    const translateThenRotate = composeMatrices(translate, rotate);
    const rotateThenTranslate = composeMatrices(rotate, translate);
    const p = { x: 0, y: 0 };
    // translate(100,0) then rotate 90° cw → (0, 100)
    const first = transformPoint(translateThenRotate, p);
    assert.ok(Math.abs(first.x) < 1e-9 && Math.abs(first.y - 100) < 1e-9);
    // rotate then translate → (100, 0)
    const second = transformPoint(rotateThenTranslate, p);
    assert.ok(Math.abs(second.x - 100) < 1e-9 && Math.abs(second.y) < 1e-9);
  });

  it('matches the documented SceneTransform order: translate · rotate · scale', () => {
    const matrix = matrixFromTransform({ x: 50, y: 10, scaleX: 2, scaleY: 2, rotation: 90 });
    // local (1,0) → scale → (2,0) → rotate 90cw → (0,2) → translate → (50,12)
    const result = transformPoint(matrix, { x: 1, y: 0 });
    assert.ok(Math.abs(result.x - 50) < 1e-9, `x ${result.x}`);
    assert.ok(Math.abs(result.y - 12) < 1e-9, `y ${result.y}`);
  });

  it('inverts a matrix and round-trips a point', () => {
    const matrix = matrixFromTransform({ x: 13, y: -7, scaleX: 2, scaleY: 0.5, rotation: 33 });
    const inverse = invertMatrix(matrix);
    assert.ok(inverse);
    const point = { x: 11, y: 22 };
    const there = transformPoint(matrix, point);
    const back = transformPoint(inverse, there);
    assert.ok(Math.abs(back.x - point.x) < 1e-9);
    assert.ok(Math.abs(back.y - point.y) < 1e-9);
    assert.deepEqual(untransformPoint(matrix, there), back);
  });

  it('refuses to invert a singular matrix instead of returning garbage', () => {
    assert.equal(invertMatrix(scaleMatrix(0, 1)), undefined);
  });

  it('converts a world displacement to a local displacement without translation', () => {
    const parent = matrixFromTransform({ x: 1000, y: 500, scaleX: 2, scaleY: 2, rotation: 0 });
    // A world delta of (10, 4) is a local delta of (5, 2) under a 2× scale —
    // the parent's origin must have no effect on a delta.
    const local = inverseVector(parent, { x: 10, y: 4 });
    assert.ok(local);
    assert.ok(Math.abs(local.x - 5) < 1e-9);
    assert.ok(Math.abs(local.y - 2) < 1e-9);
  });

  it('decomposes a transform matrix back to its inputs', () => {
    const original = { x: 30, y: 40, scaleX: 1.5, scaleY: 2.5, rotation: 45 };
    const decomposed = decomposeMatrix(matrixFromTransform(original));
    assert.ok(decomposed);
    assert.ok(Math.abs(decomposed.x - 30) < 1e-9);
    assert.ok(Math.abs(decomposed.y - 40) < 1e-9);
    assert.ok(Math.abs(decomposed.scaleX - 1.5) < 1e-9);
    assert.ok(Math.abs(decomposed.scaleY - 2.5) < 1e-9);
    assert.ok(Math.abs(decomposed.rotation - 45) < 1e-9);
  });

  it('refuses to decompose a sheared matrix', () => {
    const sheared = { a: 1, b: 0, c: 0.5, d: 1, e: 0, f: 0 };
    assert.equal(decomposeMatrix(sheared), undefined);
    assert.equal(rotationOf(sheared), undefined, 'a shear has no single rotation');
  });

  it('multiplies in the documented order (apply first, then second)', () => {
    const first = translationMatrix(10, 0);
    const second = scaleMatrix(2, 2);
    const combined = multiplyMatrices(first, second);
    // (0,0) → translate → (10,0) → scale → (20,0)
    assert.deepEqual(transformPoint(combined, { x: 0, y: 0 }), { x: 20, y: 0 });
    assert.deepEqual(transformPoint(IDENTITY_MATRIX, { x: 7, y: 9 }), { x: 7, y: 9 });
  });

  it('transforms all four corners, preserving their order', () => {
    const corners = transformCorners(translationMatrix(5, 5), rect(0, 0, 10, 10));
    assert.deepEqual(corners[0], { x: 5, y: 5 });
    assert.deepEqual(corners[2], { x: 15, y: 15 });
  });
});

/** Floating-point comparison for measured lengths. */
function close(actual: number | undefined, expected: number, tolerance = 1e-9): boolean {
  return actual !== undefined && Math.abs(actual - expected) <= tolerance;
}

describe('unit conversion', () => {
  it('converts between physical units', () => {
    assert.ok(close(convertLength(1, 'in', 'mm'), 25.4));
    assert.equal(convertLength(10, 'cm', 'mm'), 100, 'cm→mm is an exact power of ten');
    assert.ok(close(convertLength(25.4, 'mm', 'in'), 1), 'round-tripping in→mm→in returns the input');
  });

  it('returns identity for identical units', () => {
    assert.equal(convertLength(123.456, 'px', 'px'), 123.456);
  });

  it('refuses to relate px to millimetres without an explicit DPI', () => {
    assert.equal(convertLength(100, 'px', 'mm'), undefined);
    assert.ok(close(convertLength(100, 'px', 'mm', { dpi: 300 }), 100 * (25.4 / 300)));
    assert.ok(close(convertLength(96, 'px', 'in', { dpi: 96 }), 1));
  });

  it('converts rects and points in one call', () => {
    assert.deepEqual(convertRect(rect(0, 0, 10, 10), 'cm', 'mm'), rect(0, 0, 100, 100));
    const point = convertPoint({ x: 1, y: 1 }, 'in', 'mm');
    assert.ok(point !== undefined && close(point.x, 25.4) && close(point.y, 25.4));
  });

  it('never invents a factor for unusable input', () => {
    assert.equal(convertLength(Number.NaN, 'mm', 'cm'), undefined);
  });
});
