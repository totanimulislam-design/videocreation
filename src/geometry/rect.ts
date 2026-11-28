/**
 * Geometry primitives — the mathematical floor of the layout engine (Task 05).
 *
 * Everything here is a pure function over immutable values. No module in this
 * directory imports the layout engine, a renderer, a typography engine or the
 * scene graph: geometry is a leaf library so it can be tested in isolation and
 * reused by the future renderer, the editor's snapping logic and the quality
 * engine without dragging a dependency in.
 *
 * ## Coordinate semantics (authoritative summary; full text in `docs/LAYOUT.md`)
 *
 * - **One space.** Every length is expressed in the design document's canvas unit
 *   (`CanvasConfig.unit`: `px`, `mm`, `cm` or `in`). Geometry never mixes units
 *   and never converts implicitly. A `Rect` produced from a `px` document is a
 *   `px` rect; nothing here assumes pixels.
 * - **Origin** is the top-left corner of the page. `x` grows to the right, `y`
 *   grows downward. Angles are degrees, positive = clockwise on screen (the
 *   convention of `SceneTransform.rotation` and of SVG/CSS).
 * - **Direction of a rect.** A rect is its top-left corner plus a *positive*
 *   width and height. Negative extents are not representable; they are rejected
 *   by `isValidRect` and reported by the layout engine as invalid geometry rather
 *   than silently normalised.
 * - **Empty vs. degenerate.** A rect with zero width *or* zero height has zero
 *   area. `intersects` treats it as non-intersecting (an edge or a point is not
 *   an overlap), which is what collision classification needs to distinguish
 *   "touching" from "overlapping".
 *
 * ## Tolerance
 *
 * Floating-point results of transforms are compared with `GEOMETRY_EPSILON`
 * (1e-9). That is ~6 orders of magnitude below a device pixel at 300 dpi and ~3
 * orders below the smallest meaningful print measurement, so it absorbs
 * accumulated float error without ever hiding a real difference. Intermediate
 * geometry is **not** rounded; see `roundRect` for the single, explicit rounding
 * boundary used by renderer-facing consumers.
 */

import type { BoxInset, Rect } from '../schema/types.ts';

/**
 * Insets are structurally identical to the canonical `BoxInset`; the alias keeps
 * geometry self-documenting (`Insets` for a generic inset, `BoxInset` on the
 * schema boundary) without declaring a second shape.
 */
export type Insets = BoxInset;

/** Comparison tolerance for geometry results. See the header for rationale. */
export const GEOMETRY_EPSILON = 1e-9;

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

/** The four axis-aligned edges of a rect. */
export interface Edges {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** True for a finite JS number (NaN and ±Infinity are not geometry). */
export function isFiniteLength(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Builds a point. */
export function point(x: number, y: number): Point {
  return Object.freeze({ x, y });
}

/** Builds a size. */
export function size(width: number, height: number): Size {
  return Object.freeze({ width, height });
}

/** Builds a rect. Callers are responsible for non-negative extents (`isValidRect`). */
export function rect(x: number, y: number, width: number, height: number): Rect {
  return Object.freeze({ x, y, width, height });
}

/** The empty rect at the origin; the identity element of `union`. */
export function zeroRect(): Rect {
  return ZERO_RECT;
}

const ZERO_RECT: Rect = Object.freeze({ x: 0, y: 0, width: 0, height: 0 });

/** True when width, height and origin are finite and extents are non-negative. */
export function isValidRect(value: Rect): boolean {
  return (
    isFiniteLength(value.x) &&
    isFiniteLength(value.y) &&
    isFiniteLength(value.width) &&
    isFiniteLength(value.height) &&
    value.width >= 0 &&
    value.height >= 0
  );
}

/** True when the rect encloses no area (zero width or zero height). */
export function isEmptyRect(value: Rect): boolean {
  return value.width <= GEOMETRY_EPSILON || value.height <= GEOMETRY_EPSILON;
}

/** Area in square canvas units. */
export function area(value: Rect): number {
  return Math.max(0, value.width) * Math.max(0, value.height);
}

/** Four edges of a rect. */
export function edges(value: Rect): Edges {
  return Object.freeze({
    left: value.x,
    top: value.y,
    right: value.x + value.width,
    bottom: value.y + value.height,
  });
}

/** Center point of a rect. */
export function centerOf(value: Rect): Point {
  return point(value.x + value.width / 2, value.y + value.height / 2);
}

/** Right edge (`x + width`). */
export function right(value: Rect): number {
  return value.x + value.width;
}

/** Bottom edge (`y + height`). */
export function bottom(value: Rect): number {
  return value.y + value.height;
}

/** Builds a rect from two opposite corners, normalising the order. */
export function rectFromPoints(a: Point, b: Point): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return rect(x, y, Math.abs(b.x - a.x), Math.abs(b.y - a.y));
}

/** Smallest axis-aligned rect covering every point. `undefined` for no points. */
export function boundsOfPoints(points: readonly Point[]): Rect | undefined {
  if (points.length === 0) return undefined;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const p of points) {
    if (!isFiniteLength(p.x) || !isFiniteLength(p.y)) continue;
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return undefined;
  return rect(minX, minY, maxX - minX, maxY - minY);
}

/** Smallest rect covering all inputs. `undefined` for an empty list. */
export function boundsOfRects(rects: readonly Rect[]): Rect | undefined {
  if (rects.length === 0) return undefined;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const r of rects) {
    if (!isFiniteLength(r.x) || !isFiniteLength(r.y) || !isFiniteLength(r.width) || !isFiniteLength(r.height)) continue;
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
    if (r.x + r.width > maxX) maxX = r.x + r.width;
    if (r.y + r.height > maxY) maxY = r.y + r.height;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return undefined;
  return rect(minX, minY, maxX - minX, maxY - minY);
}

/** True when two lengths agree within `tolerance`. */
export function nearlyEqual(a: number, b: number, tolerance = GEOMETRY_EPSILON): boolean {
  return Math.abs(a - b) <= tolerance;
}

/** True when two points agree within `tolerance`. */
export function pointsEqual(a: Point, b: Point, tolerance = GEOMETRY_EPSILON): boolean {
  return nearlyEqual(a.x, b.x, tolerance) && nearlyEqual(a.y, b.y, tolerance);
}

/** True when two rects agree on origin and extents within `tolerance`. */
export function rectsEqual(a: Rect, b: Rect, tolerance = GEOMETRY_EPSILON): boolean {
  return (
    nearlyEqual(a.x, b.x, tolerance) &&
    nearlyEqual(a.y, b.y, tolerance) &&
    nearlyEqual(a.width, b.width, tolerance) &&
    nearlyEqual(a.height, b.height, tolerance)
  );
}

/** True when the point lies inside (or on the edge of) the rect. */
export function containsPoint(container: Rect, p: Point, tolerance = GEOMETRY_EPSILON): boolean {
  return (
    p.x >= container.x - tolerance &&
    p.x <= container.x + container.width + tolerance &&
    p.y >= container.y - tolerance &&
    p.y <= container.y + container.height + tolerance
  );
}

/**
 * True when `inner` is fully inside `outer` (edges may coincide within
 * `tolerance`). An empty `inner` is always contained, which matches set
 * semantics for the empty rectangle.
 */
export function containsRect(outer: Rect, inner: Rect, tolerance = GEOMETRY_EPSILON): boolean {
  if (isEmptyRect(inner)) return true;
  return (
    inner.x >= outer.x - tolerance &&
    inner.y >= outer.y - tolerance &&
    inner.x + inner.width <= outer.x + outer.width + tolerance &&
    inner.y + inner.height <= outer.y + outer.height + tolerance
  );
}

/**
 * True when two rects share interior area. Rectangles that merely touch along an
 * edge or corner are **not** intersecting: collision classification reports those
 * as `touching`, and treating them as overlap would make every flush layout
 * "colliding".
 */
export function intersects(a: Rect, b: Rect, tolerance = GEOMETRY_EPSILON): boolean {
  const width = Math.min(right(a), right(b)) - Math.max(a.x, b.x);
  const height = Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y);
  return width > tolerance && height > tolerance;
}

/** Intersection rect, or `undefined` when the rects share no interior area. */
export function intersection(a: Rect, b: Rect, tolerance = GEOMETRY_EPSILON): Rect | undefined {
  if (!intersects(a, b, tolerance)) return undefined;
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(right(a), right(b)) - x;
  const height = Math.min(bottom(a), bottom(b)) - y;
  return rect(x, y, width, height);
}

/** Smallest rect covering both inputs (the identity element is the other rect). */
export function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const rightEdge = Math.max(right(a), right(b));
  const bottomEdge = Math.max(bottom(a), bottom(b));
  return rect(x, y, rightEdge - x, bottomEdge - y);
}

/** Translates a rect by `(dx, dy)`. */
export function translateRect(value: Rect, dx: number, dy: number): Rect {
  return rect(value.x + dx, value.y + dy, value.width, value.height);
}

/**
 * Scales a rect about `origin` (default: the rect's own top-left).
 *
 * A negative scale mirrors the rect; the returned rect is normalised so extents
 * stay positive, which is why the origin corner may move.
 */
export function scaleRect(value: Rect, scaleX: number, scaleY: number, origin?: Point): Rect {
  const anchor = origin ?? point(value.x, value.y);
  const corners = rectCorners(value).map((corner) =>
    point(anchor.x + (corner.x - anchor.x) * scaleX, anchor.y + (corner.y - anchor.y) * scaleY),
  );
  return boundsOfPoints(corners) ?? zeroRect();
}

/** Four corners in clockwise order starting top-left. */
export function rectCorners(value: Rect): readonly Point[] {
  return Object.freeze([
    point(value.x, value.y),
    point(value.x + value.width, value.y),
    point(value.x + value.width, value.y + value.height),
    point(value.x, value.y + value.height),
  ]);
}

/**
 * Shrinks a rect by insets (padding). Extents clamp at zero rather than going
 * negative, so an over-padded box is empty instead of inverted. Callers that
 * need to know about the overflow check the result with `isEmptyRect`.
 */
export function insetRect(value: Rect, insets: Insets): Rect {
  const width = Math.max(0, value.width - insets.left - insets.right);
  const height = Math.max(0, value.height - insets.top - insets.bottom);
  return rect(value.x + insets.left, value.y + insets.top, width, height);
}

/** Grows a rect by insets (the inverse of `insetRect` for non-overlapping insets). */
export function outsetRect(value: Rect, insets: Insets): Rect {
  return rect(
    value.x - insets.left,
    value.y - insets.top,
    value.width + insets.left + insets.right,
    value.height + insets.top + insets.bottom,
  );
}

/** Expands a rect uniformly on all sides; used for stroke and shadow bounds. */
export function expandRect(value: Rect, amount: number): Rect {
  if (amount === 0) return value;
  return insetRect(value, { top: -amount, right: -amount, bottom: -amount, left: -amount });
}

/** Euclidean distance between two points. */
export function distance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/**
 * Shortest gap between two rects: `0` when they intersect or touch, otherwise the
 * minimal separation along one axis.
 */
export function gapBetween(a: Rect, b: Rect): number {
  const dx = Math.max(0, Math.max(a.x, b.x) - Math.min(right(a), right(b)));
  const dy = Math.max(0, Math.max(a.y, b.y) - Math.min(bottom(a), bottom(b)));
  return Math.hypot(dx, dy);
}

/** Clamps a number to `[min, max]`; a non-finite bound is treated as absent. */
export function clampNumber(value: number, min?: number, max?: number): number {
  let out = value;
  if (min !== undefined && Number.isFinite(min) && out < min) out = min;
  if (max !== undefined && Number.isFinite(max) && out > max) out = max;
  return out;
}

/** Converts degrees to radians. */
export function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

/** Normalises an angle to `[0, 360)`. */
export function normalizeAngle(degrees: number): number {
  if (!Number.isFinite(degrees)) return degrees;
  const wrapped = degrees % 360;
  return wrapped < 0 ? wrapped + 360 : wrapped;
}

/**
 * Explicit rounding boundary.
 *
 * Layout never rounds intermediate geometry. This helper exists for consumers
 * that must emit a fixed number of decimals (SVG attributes, JSON diffs) and for
 * diagnostics that print human-readable numbers. Rounding here is a *consumer*
 * decision, so it is never applied implicitly.
 */
export function roundTo(value: number, decimals = 6): number {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function roundRect(value: Rect, decimals = 6): Rect {
  return rect(roundTo(value.x, decimals), roundTo(value.y, decimals), roundTo(value.width, decimals), roundTo(value.height, decimals));
}

/**
 * Returns a copy of `value` with non-negative extents, for values arriving from
 * untrusted input. This is a *recovery* helper used only by validation paths that
 * have already reported the problem; the engine itself refuses negative extents.
 */
export function normalizeRect(value: Rect): Rect {
  const x = Math.min(value.x, value.x + value.width);
  const y = Math.min(value.y, value.y + value.height);
  return rect(x, y, Math.abs(value.width), Math.abs(value.height));
}
