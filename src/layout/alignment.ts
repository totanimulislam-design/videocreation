/**
 * Alignment and distribution.
 *
 * Both operations are pure functions over an array of positioned boxes. They never
 * mutate the input, never resize an element unless the caller explicitly asked for
 * `stretch`, and never return an empty array when they were given one — an empty
 * selection is a reported diagnostic (`LAYOUT_ALIGN_EMPTY_SELECTION`), because a
 * silent no-op hides a caller bug.
 *
 * ## Reference frames
 *
 * `reference` selects what to align against:
 *
 * - `parent` (default) — the container rect supplied by the caller;
 * - `page` — the page rect (for a top-level element these are the same, and the
 *   layout pipeline passes the page explicitly so the distinction stays honest);
 * - `safe-area` — the page minus its declared safe insets;
 * - `selection` — the bounding box of the selection itself;
 * - `element` — another element, by ID;
 * - `container` — an explicitly supplied rect (useful for a future inspector).
 *
 * Whatever the reference, the arithmetic is identical: the engine resolves it to
 * one rect first and then applies `alignInRange`. That is why "align to page" and
 * "align to container" cannot drift apart.
 *
 * ## `stretch`
 *
 * `stretch` is the only alignment that changes dimensions. It sets the element's
 * extent on the aligned axis to the reference's extent and its origin to the
 * reference's origin. On a per-element basis that is unambiguous; a selection-wide
 * stretch is documented as `stretch` on the containing box, not as an implicit
 * resize of every member.
 */

import { CODES, DiagnosticBag, type Diagnostic } from '../core/diagnostics.ts';
import { boundsOfRects, rect, rectsEqual } from '../geometry/rect.ts';
import type { Rect } from '../schema/types.ts';
import { alignInRange, type HorizontalAlign, type VerticalAlign } from './constraints.ts';

export type AlignmentEdge = 'left' | 'right' | 'top' | 'bottom';
export type AlignmentAxis = 'horizontal' | 'vertical';
export type AlignmentKind = HorizontalAlign | VerticalAlign | 'left-edge' | 'right-edge' | 'top-edge' | 'bottom-edge' | 'center-horizontal' | 'center-vertical';

export type AlignmentReferenceKind = 'parent' | 'page' | 'safe-area' | 'selection' | 'element' | 'container';

export interface AlignmentReference {
  readonly kind: AlignmentReferenceKind;
  /** Required for `container`; resolution happens in the caller, not here. */
  readonly bounds?: Rect;
  /** Required for `element`. */
  readonly elementId?: string;
  /** Resolved box for `element`; the caller supplies it after looking the element up. */
  readonly elementBounds?: Rect;
}

export interface AlignableBox {
  readonly id: string;
  readonly bounds: Rect;
}

export interface AlignmentResult {
  readonly ok: boolean;
  readonly reference: Rect;
  readonly offsets: readonly { readonly id: string; readonly dx: number; readonly dy: number; readonly bounds: Rect }[];
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * Resolves an alignment reference to a concrete rect.
 *
 * `selection` is computed from the boxes themselves, so it is passed in; every
 * other kind must already be resolved by the caller. A missing reference is an
 * error, never a fallback to the page: silently aligning to a different frame than
 * the caller asked for is exactly the ambiguity this module is supposed to remove.
 */
export function resolveAlignmentReference(
  kind: AlignmentReferenceKind,
  options: {
    readonly boxes: readonly AlignableBox[];
    readonly parent?: Rect;
    readonly page?: Rect;
    readonly safeArea?: Rect;
    readonly container?: Rect;
    readonly elementId?: string;
    readonly elementBounds?: Rect;
    readonly path?: string;
  },
): { readonly bounds: Rect } | { readonly diagnostic: Diagnostic } {
  const path = options.path ?? 'alignment.reference';
  const fail = (code: 'LAYOUT_ALIGN_EMPTY_SELECTION' | 'LAYOUT_UNRESOLVED', message: string, hint?: string): { diagnostic: Diagnostic } => {
    const bag = new DiagnosticBag();
    bag.error(CODES[code], message, { path, ...(hint === undefined ? {} : { hint }) });
    const diagnostic = bag.all[0];
    if (!diagnostic) throw new Error('unreachable: alignment diagnostic was not recorded');
    return { diagnostic };
  };

  switch (kind) {
    case 'parent':
    case 'container':
      if (options.parent ?? options.container) return { bounds: (options.parent ?? options.container) as Rect };
      return fail('LAYOUT_UNRESOLVED', `Alignment reference "${kind}" needs a container rect.`, 'Pass the parent content box or the page rect.');
    case 'page':
      if (options.page) return { bounds: options.page };
      return fail('LAYOUT_UNRESOLVED', 'Alignment reference "page" needs the page rect.', 'The layout pipeline supplies it; a standalone call must too.');
    case 'safe-area':
      if (options.safeArea) return { bounds: options.safeArea };
      return fail('LAYOUT_UNRESOLVED', 'Alignment reference "safe-area" needs the safe-area rect.', 'Declare canvas.safeArea on the document.');
    case 'element': {
      if (options.elementBounds) return { bounds: options.elementBounds };
      return fail('LAYOUT_UNRESOLVED', `Alignment reference "element"${options.elementId === undefined ? '' : ` (${options.elementId})`} could not be resolved.`);
    }
    case 'selection': {
      if (options.boxes.length === 0) return fail('LAYOUT_ALIGN_EMPTY_SELECTION', 'Cannot align an empty selection.');
      const bounds = boundsOfRects(options.boxes.map((box) => box.bounds));
      if (!bounds) return fail('LAYOUT_ALIGN_EMPTY_SELECTION', 'The selection has no measurable bounds.');
      return { bounds };
    }
  }
}

/** Maps an alignment keyword onto the horizontal/vertical range function. */
function alignmentFor(kind: AlignmentKind): { horizontal?: HorizontalAlign; vertical?: VerticalAlign; edge?: AlignmentEdge } {
  switch (kind) {
    case 'left':
    case 'left-edge':
      return { horizontal: 'left', ...(kind === 'left-edge' ? { edge: 'left' as const } : {}) };
    case 'right':
    case 'right-edge':
      return { horizontal: 'right', ...(kind === 'right-edge' ? { edge: 'right' as const } : {}) };
    case 'center':
    case 'center-horizontal':
      return { horizontal: 'center' };
    case 'center-vertical':
      return { vertical: 'center' };
    case 'top':
    case 'top-edge':
      return { vertical: 'top', ...(kind === 'top-edge' ? { edge: 'top' as const } : {}) };
    case 'bottom':
    case 'bottom-edge':
      return { vertical: 'bottom', ...(kind === 'bottom-edge' ? { edge: 'bottom' as const } : {}) };
    case 'stretch':
      return { horizontal: 'stretch', vertical: 'stretch' };
  }
}

export interface AlignOptions {
  readonly kind: AlignmentKind;
  readonly reference: Rect;
  /**
   * For `*-edge` alignments, only boxes whose current edge differs are moved; the
   * arithmetic is the same, so this only affects diagnostics and is retained for
   * clarity. Defaults to `true`.
   */
  readonly preserveDimensions?: boolean;
}

/**
 * Aligns a selection to a resolved reference rect.
 *
 * Returns the new bounds for every box plus the delta that produced them, so a
 * caller can animate or undo without recomputing.
 */
export function alignElements(boxes: readonly AlignableBox[], options: AlignOptions): AlignmentResult {
  const bag = new DiagnosticBag();
  const preserveDimensions = options.preserveDimensions ?? true;
  if (boxes.length === 0) {
    bag.error(CODES.LAYOUT_ALIGN_EMPTY_SELECTION, 'Cannot align an empty selection.', {
      path: 'alignment',
      hint: 'Pass at least one element.',
    });
    return Object.freeze({ ok: false, reference: options.reference, offsets: Object.freeze([]), diagnostics: bag.all });
  }
  const mapping = alignmentFor(options.kind);
  if (mapping.horizontal === undefined && mapping.vertical === undefined) {
    bag.error(CODES.LAYOUT_ALIGN_EMPTY_SELECTION, `Alignment kind "${options.kind}" is not supported.`, { path: 'alignment.kind' });
    return Object.freeze({ ok: false, reference: options.reference, offsets: Object.freeze([]), diagnostics: bag.all });
  }

  const offsets = boxes.map((box) => {
    let bounds = box.bounds;
    if (mapping.horizontal !== undefined) {
      if (mapping.horizontal === 'stretch' && preserveDimensions === false) {
        bounds = rect(options.reference.x, bounds.y, options.reference.width, bounds.height);
      } else if (mapping.horizontal === 'stretch') {
        // `stretch` genuinely resizes; when preserveDimensions is requested the
        // caller asked for something contradictory, so the dimension is preserved
        // and the origin is aligned to the reference start (deterministic, and
        // reported below).
        bounds = rect(alignInRange('left', options.reference.x, options.reference.width, bounds.width), bounds.y, bounds.width, bounds.height);
      } else {
        const x = alignInRange(mapping.horizontal, options.reference.x, options.reference.width, bounds.width);
        bounds = rect(x, bounds.y, bounds.width, bounds.height);
      }
    }
    if (mapping.vertical !== undefined) {
      if (mapping.vertical === 'stretch' && preserveDimensions === false) {
        bounds = rect(bounds.x, options.reference.y, bounds.width, options.reference.height);
      } else if (mapping.vertical === 'stretch') {
        const y = alignInRange('top', options.reference.y, options.reference.height, bounds.height);
        bounds = rect(bounds.x, y, bounds.width, bounds.height);
      } else {
        const y = alignInRange(mapping.vertical, options.reference.y, options.reference.height, bounds.height);
        bounds = rect(bounds.x, y, bounds.width, bounds.height);
      }
    }
    return Object.freeze({ id: box.id, dx: bounds.x - box.bounds.x, dy: bounds.y - box.bounds.y, bounds });
  });

  if (mapping.horizontal === 'stretch' && preserveDimensions) {
    bag.warning(
      CODES.LAYOUT_CONSTRAINT_UNSATISFIED,
      'stretch alignment was requested with preserveDimensions; only the origin was aligned, dimensions were kept.',
      { path: 'alignment.kind', hint: 'Pass preserveDimensions: false to stretch to the reference extent.' },
    );
  }

  return Object.freeze({
    ok: !bag.hasErrors,
    reference: options.reference,
    offsets: Object.freeze(offsets),
    diagnostics: bag.all,
  });
}

// ---------------------------------------------------------------------------
// Distribution
// ---------------------------------------------------------------------------

/**
 * How space is distributed between elements.
 *
 * - `equal-spacing` — gaps identical, first and last flush with the range ends;
 * - `equal-centers` — centres evenly spaced (same as equal-spacing for equal
 *   sizes, different for mixed sizes);
 * - `space-between` — alias of `equal-spacing`, named for CSS familiarity;
 * - `space-around` — half-gap at each end, full gap between neighbours;
 * - `space-evenly` — gap includes the leading and trailing edges;
 * - `fixed-gap` — a caller-supplied gap, elements packed from the start.
 */
export type DistributionMode = 'equal-spacing' | 'equal-centers' | 'space-between' | 'space-around' | 'space-evenly' | 'fixed-gap';

export interface DistributeOptions {
  readonly mode: DistributionMode;
  /** Range the distribution happens in. Pass the container or the selection bounds. */
  readonly range: Rect;
  readonly axis: AlignmentAxis;
  /** Required for `fixed-gap`; ignored otherwise (and reported when supplied). */
  readonly gap?: number;
  /**
   * Whether the first element stays at the range start (`start`, default) or the
   * last at the range end (`end`). Only meaningful for `fixed-gap`.
   */
  readonly anchor?: 'start' | 'end';
  /**
   * Sort order. `position` (default) preserves visual order; `id` and `input`
   * preserve the caller's order. Sorting is stable and deterministic.
   */
  readonly order?: 'position' | 'input' | 'id';
}

export interface DistributionResult {
  readonly ok: boolean;
  readonly mode: DistributionMode;
  readonly axis: AlignmentAxis;
  /** Gap that was applied between neighbours (equal for every mode). */
  readonly gap: number;
  readonly offsets: readonly { readonly id: string; readonly dx: number; readonly dy: number; readonly bounds: Rect }[];
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * Distributes elements along one axis without resizing them.
 *
 * Space that is insufficient for the requested gap (or for zero overlap in
 * `equal-spacing`) is **reported and not repaired**: the elements keep their sizes
 * and are packed from the range start, and the caller receives
 * `LAYOUT_DISTRIBUTION_INSUFFICIENT_SPACE` with the numbers that disagree. Moving
 * elements outside their container to "make room" would be an unbounded fix.
 */
export function distributeElements(boxes: readonly AlignableBox[], options: DistributeOptions): DistributionResult {
  const bag = new DiagnosticBag();
  const axis = options.axis;
  const horizontal = axis === 'horizontal';
  if (boxes.length === 0) {
    bag.error(CODES.LAYOUT_ALIGN_EMPTY_SELECTION, 'Cannot distribute an empty selection.', { path: 'distribution' });
    return Object.freeze({ ok: false, mode: options.mode, axis, gap: 0, offsets: Object.freeze([]), diagnostics: bag.all });
  }

  const ordered = orderBoxes(boxes, options.order ?? 'position', horizontal);
  const sizes = ordered.map((box) => (horizontal ? box.bounds.width : box.bounds.height));
  const totalSize = sizes.reduce((sum, value) => sum + value, 0);
  const rangeStart = horizontal ? options.range.x : options.range.y;
  const rangeSize = horizontal ? options.range.width : options.range.height;
  const free = rangeSize - totalSize;
  const count = ordered.length;

  let gap: number;
  let firstOffset: number;
  let violated = false;

  switch (options.mode) {
    case 'fixed-gap': {
      gap = options.gap ?? 0;
      if (!Number.isFinite(gap) || gap < 0) {
        bag.error(CODES.LAYOUT_DISTRIBUTION_INSUFFICIENT_SPACE, `fixed-gap requires a non-negative gap; received ${String(options.gap)}.`, {
          path: 'distribution.gap',
        });
        return Object.freeze({ ok: false, mode: options.mode, axis, gap: 0, offsets: Object.freeze([]), diagnostics: bag.all });
      }
      const needed = gap * Math.max(0, count - 1) + totalSize;
      if (needed > rangeSize + 1e-9) {
        violated = true;
        bag.error(
          CODES.LAYOUT_DISTRIBUTION_INSUFFICIENT_SPACE,
          `fixed gap ${round(gap)} needs ${round(needed)} but the range is ${round(rangeSize)}.`,
          {
            path: 'distribution',
            hint: 'Reduce the gap, enlarge the range, or allow the elements to leave the range.',
            context: { gap, needed, available: rangeSize, excess: needed - rangeSize },
          },
        );
      }
      firstOffset = options.anchor === 'end' ? rangeStart + rangeSize - totalSize - gap * Math.max(0, count - 1) : rangeStart;
      break;
    }
    case 'space-around': {
      if (count === 1) {
        gap = 0;
        firstOffset = rangeStart + free / 2;
        break;
      }
      const unit = free / count;
      gap = unit;
      firstOffset = rangeStart + unit / 2;
      if (free < -1e-9) {
        violated = true;
        bag.error(CODES.LAYOUT_DISTRIBUTION_INSUFFICIENT_SPACE, `Elements need ${round(totalSize)} but the range is ${round(rangeSize)}; space-around cannot fit them.`, {
          path: 'distribution',
          context: { needed: totalSize, available: rangeSize },
        });
      }
      break;
    }
    case 'space-evenly': {
      const unit = free / (count + 1);
      gap = unit;
      firstOffset = rangeStart + unit;
      if (free < -1e-9) {
        violated = true;
        bag.error(CODES.LAYOUT_DISTRIBUTION_INSUFFICIENT_SPACE, `Elements need ${round(totalSize)} but the range is ${round(rangeSize)}; space-evenly cannot fit them.`, {
          path: 'distribution',
          context: { needed: totalSize, available: rangeSize },
        });
      }
      break;
    }
    case 'equal-centers': {
      // Centre-to-centre spacing is uniform; the first/last centres sit half a
      // free slot inside the range, which keeps the group visually centred.
      const firstCenter = rangeStart + (horizontal ? sizes[0] ?? 0 : sizes[0] ?? 0) / 2 + (free / Math.max(1, count * 2));
      const lastCenter = rangeStart + rangeSize - (sizes[count - 1] ?? 0) / 2 - free / Math.max(1, count * 2);
      const step = count > 1 ? (lastCenter - firstCenter) / (count - 1) : 0;
      gap = step;
      firstOffset = rangeStart;
      const offsets = ordered.map((box, index) => {
        const size = sizes[index] ?? 0;
        const currentCenter = (horizontal ? box.bounds.x : box.bounds.y) + size / 2;
        const targetCenter = firstCenter + step * index;
        return horizontal
          ? Object.freeze({ id: box.id, dx: targetCenter - size / 2 - box.bounds.x, dy: 0, bounds: rect(targetCenter - size / 2, box.bounds.y, box.bounds.width, box.bounds.height) })
          : Object.freeze({ id: box.id, dx: 0, dy: targetCenter - size / 2 - box.bounds.y, bounds: rect(box.bounds.x, targetCenter - size / 2, box.bounds.width, box.bounds.height) });
      });
      if (free < -1e-9) {
        bag.error(CODES.LAYOUT_DISTRIBUTION_INSUFFICIENT_SPACE, 'Elements are larger than the distribution range.', {
          path: 'distribution',
          context: { needed: totalSize, available: rangeSize },
        });
      }
      return Object.freeze({ ok: !bag.hasErrors, mode: options.mode, axis, gap, offsets: Object.freeze(offsets), diagnostics: bag.all });
    }
    case 'equal-spacing':
    case 'space-between':
    default: {
      gap = count > 1 ? free / (count - 1) : 0;
      firstOffset = rangeStart;
      if (free < -1e-9) {
        violated = true;
        bag.error(
          CODES.LAYOUT_DISTRIBUTION_INSUFFICIENT_SPACE,
          `Elements need ${round(totalSize)} but the range is ${round(rangeSize)}; equal spacing cannot fit them.`,
          {
            path: 'distribution',
            hint: 'Enlarge the range, reduce element sizes, or accept overlap.',
            context: { needed: totalSize, available: rangeSize, excess: totalSize - rangeSize },
          },
        );
      }
      break;
    }
  }

  // Pack elements at the computed positions. `cursor` accumulates sizes and gaps;
  // because `gap` itself is derived from the free space (not accumulated), the last
  // element lands exactly on the range end for the equal-spacing modes.
  const offsets: Array<{ id: string; dx: number; dy: number; bounds: Rect }> = [];
  let cursor = firstOffset;
  for (let index = 0; index < ordered.length; index += 1) {
    const box = ordered[index];
    const size = sizes[index] ?? 0;
    if (!box) continue;
    if (horizontal) {
      offsets.push(Object.freeze({ id: box.id, dx: cursor - box.bounds.x, dy: 0, bounds: rect(cursor, box.bounds.y, box.bounds.width, box.bounds.height) }));
    } else {
      offsets.push(Object.freeze({ id: box.id, dx: 0, dy: cursor - box.bounds.y, bounds: rect(box.bounds.x, cursor, box.bounds.width, box.bounds.height) }));
    }
    cursor += size + gap;
  }

  if (violated && options.mode !== 'fixed-gap') {
    // The packing above still produced geometry; it simply overflows the range.
    // That is the documented deterministic behaviour, and the error above says so.
  }

  return Object.freeze({
    ok: !bag.hasErrors,
    mode: options.mode,
    axis,
    gap,
    offsets: Object.freeze(offsets),
    diagnostics: bag.all,
  });
}

/**
 * Sorts boxes for distribution.
 *
 * `position` sorts by the box's start coordinate on the axis, then by ID, so two
 * boxes with identical positions still produce a stable, reproducible order. Never
 * uses `Array.prototype.sort` without a total comparator.
 */
export function orderBoxes(boxes: readonly AlignableBox[], order: 'position' | 'input' | 'id', horizontal: boolean): readonly AlignableBox[] {
  if (order === 'input') return boxes;
  const copy = [...boxes];
  if (order === 'id') return copy.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return copy.sort((a, b) => {
    const aStart = horizontal ? a.bounds.x : a.bounds.y;
    const bStart = horizontal ? b.bounds.x : b.bounds.y;
    if (aStart !== bStart) return aStart - bStart;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** Applies alignment offsets to a box list, returning a new list. */
export function applyAlignment(boxes: readonly AlignableBox[], result: AlignmentResult): readonly AlignableBox[] {
  const byId = new Map(result.offsets.map((offset) => [offset.id, offset.bounds]));
  return Object.freeze(
    boxes.map((box) => {
      const bounds = byId.get(box.id);
      return bounds === undefined || rectsEqual(bounds, box.bounds) ? box : Object.freeze({ id: box.id, bounds });
    }),
  );
}

/** Applies distribution offsets to a box list, returning a new list. */
export function applyDistribution(boxes: readonly AlignableBox[], result: DistributionResult): readonly AlignableBox[] {
  const byId = new Map(result.offsets.map((offset) => [offset.id, offset.bounds]));
  return Object.freeze(
    boxes.map((box) => {
      const bounds = byId.get(box.id);
      return bounds === undefined || rectsEqual(bounds, box.bounds) ? box : Object.freeze({ id: box.id, bounds });
    }),
  );
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
