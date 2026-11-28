/**
 * Coordinate transforms.
 *
 * A transform is stored as a **closed** value (an affine 2D matrix written as the
 * six SVG/CSS components `a b c d e f`), never as a live matrix object, so that
 * the same input always serialises to the same value and two transforms can be
 * compared for equality without tolerance games.
 *
 * ## Composition order (authoritative)
 *
 * The canonical `SceneTransform` is read as:
 *
 * ```
 *   x' = T(x, y) · R(rotation) · S(scaleX, scaleY) · local
 * ```
 *
 * i.e. a child point is **first scaled, then rotated, then translated**. With a
 * column-vector convention (`p' = M · p`) that means `M = T · R · S`, and the
 * position (`transform.x/y`) is the location of the element's local origin *after*
 * rotation. This is the convention a rotation about the top-left corner implies,
 * and it is what the layout engine documents for group composition: a group's
 * transform applies to each child's local geometry, then the child's own transform
 * applies — parents first, children innermost last.
 *
 * **Rotation origin** is the element's local `(0, 0)` — the top-left of its own
 * geometry — not the centre. Centre rotation is available explicitly via
 * `rotationAbout`, and the layout engine uses the declared-origin form so no
 * hidden pivot exists.
 *
 * Two transforms compose as `A.then(B)` = "apply `A`, then `B`" = `B · A` in
 * column-vector terms, which is the order the scene graph needs: child-local →
 * parent → grandparent → page.
 */

import type { Point } from './rect.ts';
import { GEOMETRY_EPSILON, normalizeAngle, point, rect, toRadians, type Size } from './rect.ts';
import type { Rect } from '../schema/types.ts';

/** Affine matrix in SVG order: `[a b c d e f]` maps `(x,y)` to `(ax+cy+e, bx+dy+f)`. */
export interface Matrix {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
}

/** Identity matrix. */
export const IDENTITY: Matrix = Object.freeze({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });

/** Translation matrix. */
export function translation(tx: number, ty: number): Matrix {
  return Object.freeze({ a: 1, b: 0, c: 0, d: 1, e: tx, f: ty });
}

/** Scale matrix about the local origin. */
export function scaling(sx: number, sy: number = sx): Matrix {
  return Object.freeze({ a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 });
}

/** Rotation matrix in degrees, clockwise on screen (y-down), about the local origin. */
export function rotation(degrees: number): Matrix {
  const radians = toRadians(degrees);
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  // y grows downward, so a positive angle rotates clockwise on screen:
  // (cos  -sin) with a y-down basis is the SVG/CSS convention.
  return Object.freeze({ a: cos, b: sin, c: -sin, d: cos, e: 0, f: 0 });
}

/**
 * Rotation about an explicit pivot point: `T(pivot) · R · T(-pivot)`.
 *
 * Written through `compose`, which applies its arguments left to right, so the
 * translation to the origin comes first and the translation back comes last.
 */
export function rotationAbout(degrees: number, pivot: Point): Matrix {
  const rotationMatrix = rotation(degrees);
  return compose(translation(-pivot.x, -pivot.y), rotationMatrix, translation(pivot.x, pivot.y));
}

/**
 * Composes transforms left-to-right: `compose(A, B, C)` applies `A` first, then
 * `B`, then `C`. Returns `IDENTITY` for an empty list.
 */
export function compose(...matrices: readonly Matrix[]): Matrix {
  let out: Matrix = IDENTITY;
  for (const next of matrices) {
    out = multiply(out, next);
  }
  return out;
}

/**
 * Matrix product `second · first` — i.e. apply `first` then `second` to a point.
 *
 * Named explicitly instead of overloading `*` because an accidentally swapped
 * order is invisible in code review and produces plausible-looking geometry.
 */
export function multiply(first: Matrix, second: Matrix): Matrix {
  return Object.freeze({
    a: second.a * first.a + second.c * first.b,
    b: second.b * first.a + second.d * first.b,
    c: second.a * first.c + second.c * first.d,
    d: second.b * first.c + second.d * first.d,
    e: second.a * first.e + second.c * first.f + second.e,
    f: second.b * first.e + second.d * first.f + second.f,
  });
}

/** Applies a matrix to a point. */
export function transformPoint(matrix: Matrix, p: Point): Point {
  return point(matrix.a * p.x + matrix.c * p.y + matrix.e, matrix.b * p.x + matrix.d * p.y + matrix.f);
}

/** Applies a matrix to a vector (ignores translation). */
export function transformVector(matrix: Matrix, p: Point): Point {
  return point(matrix.a * p.x + matrix.c * p.y, matrix.b * p.x + matrix.d * p.y);
}

/**
 * The axis-aligned bounding box of a transformed rect.
 *
 * A rotated rect is not itself axis-aligned, so the result is the tight AABB that
 * contains the four transformed corners. That is the value the renderer clips
 * against and the value collision detection reports; the *oriented* outline is
 * available from `transformCorners`.
 */
export function transformRect(matrix: Matrix, value: Rect): Rect {
  const corners = transformCorners(matrix, value);
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const corner of corners) {
    if (corner.x < minX) minX = corner.x;
    if (corner.y < minY) minY = corner.y;
    if (corner.x > maxX) maxX = corner.x;
    if (corner.y > maxY) maxY = corner.y;
  }
  return rect(minX, minY, maxX - minX, maxY - minY);
}

/** The four transformed corners of a rect, clockwise from the transformed top-left. */
export function transformCorners(matrix: Matrix, value: Rect): readonly Point[] {
  return Object.freeze([
    transformPoint(matrix, point(value.x, value.y)),
    transformPoint(matrix, point(value.x + value.width, value.y)),
    transformPoint(matrix, point(value.x + value.width, value.y + value.height)),
    transformPoint(matrix, point(value.x, value.y + value.height)),
  ]);
}

/** Determinant; zero means the map collapses an axis and is not invertible. */
export function determinant(matrix: Matrix): number {
  return matrix.a * matrix.d - matrix.b * matrix.c;
}

/**
 * Inverse of an affine matrix, or `undefined` for a singular map.
 *
 * A singular map cannot be inverted without inventing a direction, and the layout
 * engine reports that as an invalid transform rather than guessing. Zero scale is
 * already rejected by the schema validator (`SCALE_ZERO`), so this path is a
 * defence in depth.
 */
export function invert(matrix: Matrix): Matrix | undefined {
  const det = determinant(matrix);
  if (!Number.isFinite(det) || Math.abs(det) <= Number.EPSILON) return undefined;
  const { a, b, c, d, e, f } = matrix;
  return Object.freeze({
    a: d / det,
    b: -b / det,
    c: -c / det,
    d: a / det,
    e: (c * f - d * e) / det,
    f: (b * e - a * f) / det,
  });
}

/** Applies the *inverse* map to a point (world → local). `undefined` when singular. */
export function untransformPoint(matrix: Matrix, p: Point): Point | undefined {
  const inverse = invert(matrix);
  return inverse ? transformPoint(inverse, p) : undefined;
}

/**
 * Converts a **world-space displacement** into a parent-local displacement.
 *
 * A delta is a vector, not a position, so translation must not be applied — using
 * `untransformPoint` here would corrupt every moved element by the parent's origin.
 * This is the helper the override stage needs, and the distinction is the reason it
 * has its own name.
 */
export function inverseVector(matrix: Matrix, delta: Point): Point | undefined {
  const inverse = invert(matrix);
  if (!inverse) return undefined;
  return transformVector(inverse, delta);
}

/** True when two matrices agree within `tolerance` on every component. */
export function matricesEqual(a: Matrix, b: Matrix, tolerance = GEOMETRY_EPSILON): boolean {
  return (
    Math.abs(a.a - b.a) <= tolerance &&
    Math.abs(a.b - b.b) <= tolerance &&
    Math.abs(a.c - b.c) <= tolerance &&
    Math.abs(a.d - b.d) <= tolerance &&
    Math.abs(a.e - b.e) <= tolerance &&
    Math.abs(a.f - b.f) <= tolerance
  );
}

/** True when the matrix is finite and non-singular. */
export function isInvertible(matrix: Matrix): boolean {
  const values = [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f];
  if (!values.every((value) => Number.isFinite(value))) return false;
  return Math.abs(determinant(matrix)) > Number.EPSILON;
}

/** The uniform/axis scale factors implied by a matrix (length of each basis vector). */
export function scaleOf(matrix: Matrix): Size {
  return Object.freeze({
    width: Math.hypot(matrix.a, matrix.b),
    height: Math.hypot(matrix.c, matrix.d),
  });
}

/**
 * The rotation implied by a matrix, in degrees normalised to `[0, 360)`, or
 * `undefined` when the map shears (a shear has no single rotation).
 */
export function rotationOf(matrix: Matrix, tolerance = 1e-9): number | undefined {
  const scale = scaleOf(matrix);
  if (scale.width <= tolerance || scale.height <= tolerance) return undefined;
  // A shear makes the basis vectors non-orthogonal.
  const dot = (matrix.a * matrix.c + matrix.b * matrix.d) / (scale.width * scale.height);
  if (Math.abs(dot) > 1e-9) return undefined;
  return normalizeAngle((Math.atan2(matrix.b, matrix.a) * 180) / Math.PI);
}

/**
 * Builds the canonical transform matrix for a `SceneTransform`-shaped value.
 *
 * Kept here as a structural input (not an import of `SceneTransform`) so geometry
 * stays a leaf module: the layout layer passes its validated transform fields.
 */
export interface TransformLike {
  readonly x: number;
  readonly y: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotation: number;
}

/**
 * Builds `translate(x,y) · rotate(r) · scale(sx,sy)`.
 *
 * `compose` applies its arguments left to right, so the arguments are written in
 * *application* order — scale first, then rotate, then translate — which produces
 * the matrix `T · R · S`. Writing them in matrix order here would silently apply the
 * translation first and move every rotated element to the wrong place; that is
 * exactly the bug the `matrixFromTransform` test pins down.
 */
export function matrixFromTransform(transform: TransformLike): Matrix {
  return compose(
    scaling(transform.scaleX, transform.scaleY),
    rotation(transform.rotation),
    translation(transform.x, transform.y),
  );
}

/**
 * Decomposes a transform matrix back into `x, y, scaleX, scaleY, rotation`.
 *
 * Returns `undefined` for a sheared or singular matrix: those cannot be
 * represented by the canonical `SceneTransform`, and inventing a decomposition
 * would silently change the geometry. Translation and rotation of a composed
 * group transform therefore round-trip exactly, which the group tests assert.
 */
export function decomposeMatrix(matrix: Matrix): TransformLike | undefined {
  const det = determinant(matrix);
  if (!isInvertible(matrix) || det < 0) return undefined;
  const angle = rotationOf(matrix);
  if (angle === undefined) return undefined;
  return Object.freeze({
    x: matrix.e,
    y: matrix.f,
    scaleX: scaleOf(matrix).width,
    scaleY: scaleOf(matrix).height,
    rotation: angle,
  });
}
