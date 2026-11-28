/**
 * Units and unit conversion.
 *
 * The canonical unit system already lives in `src/schema/units.ts` and this module
 * deliberately does **not** re-implement it. What the layout engine needs on top
 * of it is a *coordinate* conversion (a point or a rect between two unit systems)
 * with an explicit scale factor, so a document authored in `mm` can be laid out
 * onto a `px` viewport without any value being silently reinterpreted.
 *
 * Rule enforced by construction: a conversion requires the source unit, the target
 * unit and, where pixels are involved, a DPI. There is no default DPI for a
 * conversion — `DEFAULT_DPI` exists in the schema for *authoring* convenience, and
 * using it implicitly to relate `px` to millimetres would be the exact
 * "implicit pixel-to-mm conversion" the spec forbids (§3.1).
 */

import {
  convertPhysical,
  fromMillimetres,
  isUnit,
  toMillimetres,
  type Unit,
} from '../schema/units.ts';
import { point, rect, scaleRect, type Point, type Size } from './rect.ts';
import type { Rect } from '../schema/types.ts';

/** Optional DPI, required only when one side of a conversion is `px`. */
export interface UnitContext {
  /** Dots per inch. Required to relate `px` to physical units. */
  readonly dpi?: number;
}

export interface UnitConversion {
  /** Multiplicative factor from source length to target length. */
  readonly factor: number;
  readonly from: Unit;
  readonly to: Unit;
}

/**
 * Computes the factor that converts a length expressed in `from` into `to`.
 *
 * - identical units → `1`
 * - `mm`/`cm`/`in` in either direction → an exact physical ratio
 * - anything involving `px` → requires `dpi`, otherwise `undefined`
 *
 * `undefined` is a *result*, not an error: a caller may have no viewport DPI, and
 * the layout engine propagates this as an explicit diagnostic instead of assuming
 * 96 or 300 dpi.
 */
export function unitConversion(from: Unit, to: Unit, context: UnitContext = {}): UnitConversion | undefined {
  if (!isUnit(from) || !isUnit(to)) return undefined;
  if (from === to) return Object.freeze({ factor: 1, from, to });

  if (from !== 'px' && to !== 'px') {
    return Object.freeze({ factor: convertPhysical(1, from, to), from, to });
  }

  const dpi = context.dpi;
  if (dpi === undefined || !Number.isFinite(dpi) || dpi <= 0) return undefined;

  const millimetres = toMillimetres(1, from, dpi);
  if (millimetres === undefined) return undefined;
  const factor = fromMillimetres(millimetres, to, dpi);
  if (factor === undefined || !Number.isFinite(factor)) return undefined;
  return Object.freeze({ factor, from, to });
}

/** Converts one length; `undefined` when the units cannot be related. */
export function convertLength(value: number, from: Unit, to: Unit, context: UnitContext = {}): number | undefined {
  if (!Number.isFinite(value)) return undefined;
  const conversion = unitConversion(from, to, context);
  if (!conversion) return undefined;
  return value * conversion.factor;
}

/** Converts a point; non-finite coordinates are preserved rather than guessed. */
export function convertPoint(value: Point, from: Unit, to: Unit, context: UnitContext = {}): Point | undefined {
  const conversion = unitConversion(from, to, context);
  if (!conversion) return undefined;
  return point(value.x * conversion.factor, value.y * conversion.factor);
}

/** Converts a size. */
export function convertSize(value: Size, from: Unit, to: Unit, context: UnitContext = {}): Size | undefined {
  const conversion = unitConversion(from, to, context);
  if (!conversion) return undefined;
  return Object.freeze({ width: value.width * conversion.factor, height: value.height * conversion.factor });
}

/** Converts a rect. The origin converts like any other coordinate. */
export function convertRect(value: Rect, from: Unit, to: Unit, context: UnitContext = {}): Rect | undefined {
  const conversion = unitConversion(from, to, context);
  if (!conversion) return undefined;
  return rect(value.x * conversion.factor, value.y * conversion.factor, value.width * conversion.factor, value.height * conversion.factor);
}

/**
 * Rescales a layout from one unit system to another by *scaling coordinates*, not
 * by re-running layout. Used by the responsive stage: the units are the same and
 * only the viewport factor changes, so this is a presentation scale (`scaleRect`) —
 * documented as such because it is not a unit conversion.
 */
export function scaleGeometry<T extends Rect>(value: T, factor: number): Rect {
  if (factor === 1) return value;
  return scaleRect(value, factor, factor);
}

/**
 * Re-expresses a document-unit rect in a viewport-unit space. Both units must be
 * given explicitly; there is no implicit default.
 */
export function reexpressRect(
  value: Rect,
  from: Unit,
  to: Unit,
  context: UnitContext = {},
): { readonly rect: Rect; readonly factor: number } | undefined {
  const conversion = unitConversion(from, to, context);
  if (!conversion) return undefined;
  return Object.freeze({
    rect: rect(
      value.x * conversion.factor,
      value.y * conversion.factor,
      value.width * conversion.factor,
      value.height * conversion.factor,
    ),
    factor: conversion.factor,
  });
}
