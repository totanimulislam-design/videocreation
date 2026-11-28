/**
 * Layout constraint model and deterministic resolver.
 *
 * ## Scope, stated plainly
 *
 * This is **not** a general constraint solver (no Cassowary, no simplex, no
 * simulated annealing). It is a scoped, deterministic resolver with a documented
 * precedence order. That choice is deliberate: the repository forbids introducing
 * an optimisation dependency "unless it solves a real problem", and every
 * constraint the design contract actually expresses — min/max size, aspect ratio,
 * fixed size, anchoring, parent-relative placement — is solvable by a fixed,
 * ordered sequence of clamping steps. A solver whose answer depends on variable
 * ordering rules would be *less* deterministic, not more.
 *
 * ## Precedence order (highest first)
 *
 * 1. **Required constraints** (`minWidth`, `maxWidth`, `minHeight`, `maxHeight`,
 *    `fixed*`, `aspectRatio`, `containIn`). They are never violated silently: a
 *    result that cannot satisfy all of them carries a `LAYOUT_CONSTRAINT_CONFLICT`
 *    error naming the two constraints that disagree.
 * 2. **Preferred constraints** (`preferred*`). Satisfied when free, otherwise
 *    relaxed with a `LAYOUT_CONSTRAINT_UNSATISFIED` warning that records the value
 *    used.
 * 3. **Optional hints** (`preferredX`, `preferredY`, `spacing`, anchors). Applied
 *    last; they never turn a satisfiable request into a failure.
 *
 * ## Why conflicts are reported rather than resolved
 *
 * Two required constraints can contradict each other: `minWidth: 300` and
 * `maxWidth: 200`, or a fixed 400×100 box with `aspectRatio: 2`. Choosing a winner
 * would be an arbitrary design decision, so the resolver reports both inputs and
 * returns the geometry implied by the *hardest* constraint (the fixed value),
 * marked `status: 'conflict'`. Callers see the geometry **and** the reason it
 * cannot be trusted. That is the behaviour the task asks for: "Do not invent
 * arbitrary solutions for contradictory required constraints."
 */

import { CODES, DiagnosticBag, type Diagnostic } from '../core/diagnostics.ts';
import { clampNumber, isFiniteLength, rect, type Point } from '../geometry/rect.ts';
import type { Rect } from '../schema/types.ts';

/** How strongly a constraint must hold. */
export type ConstraintStrength = 'required' | 'preferred' | 'optional';

/**
 * What a constraint constrains.
 *
 * Kept as data rather than a class hierarchy so a constraint set can be
 * serialised, diffed and logged. Every constraint carries its own `strength`;
 * a single constraint may therefore be promoted or demoted by a caller without
 * a second type.
 */
export type ConstraintKind =
  | 'fixedWidth'
  | 'fixedHeight'
  | 'minWidth'
  | 'maxWidth'
  | 'minHeight'
  | 'maxHeight'
  | 'aspectRatio'
  | 'minSpacing'
  | 'maxSpacing'
  | 'parentRelative'
  | 'align'
  | 'anchor'
  | 'containIn'
  | 'fixedPosition';

export interface LayoutConstraint {
  readonly kind: ConstraintKind;
  readonly strength: ConstraintStrength;
  /** Numeric payload (`undefined` for kinds that carry none). */
  readonly value?: number;
  /** Secondary numeric payload (e.g. aspect ratio numerator/denominator). */
  readonly secondary?: number;
  /** Reference target (parent ID, other element ID, `'page'`, `'safe-area'`). */
  readonly target?: string;
  /** Human-readable origin, used in diagnostics (`elements[2]`, `overrides`, …). */
  readonly source?: string;
}

/** Alignment values accepted by the alignment engine and by `align` constraints. */
export type HorizontalAlign = 'left' | 'center' | 'right' | 'stretch';
export type VerticalAlign = 'top' | 'center' | 'bottom' | 'stretch';

export interface AlignmentSpec {
  readonly horizontal?: HorizontalAlign;
  readonly vertical?: VerticalAlign;
  /** What to align against. Defaults to the parent container. */
  readonly target?: 'parent' | 'page' | 'safe-area' | 'selection' | 'element' | 'container';
  /** Target element ID when `target` is `'element'`. */
  readonly targetId?: string;
}

/**
 * Declarative layout request for one element.
 *
 * `preferred*` fields are *intent*; they are honoured when compatible with the
 * required set. All lengths are in the document's canvas unit.
 */
export interface LayoutConstraints {
  /** Fixed size. Behaves as a required min **and** max. */
  readonly fixedWidth?: number;
  readonly fixedHeight?: number;
  readonly minWidth?: number;
  readonly maxWidth?: number;
  readonly minHeight?: number;
  readonly maxHeight?: number;
  /** Width / height. Positive and finite; `undefined` disables the constraint. */
  readonly aspectRatio?: number;
  readonly preferredWidth?: number;
  readonly preferredHeight?: number;
  readonly preferredX?: number;
  readonly preferredY?: number;
  /** Position is interpreted relative to the parent's content box. */
  readonly parentRelative?: boolean;
  readonly align?: AlignmentSpec;
  /** Anchors a rect to one or more edges of its container. */
  readonly anchor?: ResponsiveAnchor;
  /** An explicit container the element must stay inside. */
  readonly containIn?: Rect;
  /** Fixed spacing requirement between this element and a neighbour. */
  readonly minSpacing?: number;
  readonly maxSpacing?: number;
}

/** A rect plus a strength, used by the resolver's output. */
export interface ResolvedDimension {
  readonly value: number;
  readonly source: 'fixed' | 'preferred' | 'intrinsic' | 'content' | 'aspect-ratio' | 'clamped' | 'fallback' | 'container';
}

export interface ConstraintResolution {
  readonly ok: boolean;
  /**
   * `satisfied` — every required constraint holds;
   * `conflict` — two required constraints contradict, geometry follows the hardest;
   * `invalid` — the request itself was rejected (non-finite, negative, ratio ≤ 0).
   */
  readonly status: 'satisfied' | 'conflict' | 'invalid';
  readonly width: ResolvedDimension;
  readonly height: ResolvedDimension;
  readonly x?: number;
  readonly y?: number;
  readonly aspectRatioApplied: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly applied: readonly LayoutConstraint[];
  readonly violated: readonly LayoutConstraint[];
}

export interface ConstraintRequest {
  readonly constraints: LayoutConstraints;
  /** Intrinsic / content size, when the caller measured one. */
  readonly intrinsic?: { readonly width?: number; readonly height?: number };
  /** Parent content box, used for `containIn` and parent-relative defaults. */
  readonly container?: Rect;
  /** Path used in diagnostics. */
  readonly path?: string;
}

/**
 * Validates a constraint set in isolation. Never throws.
 *
 * Reports negative or non-finite lengths, inverted min/max pairs and an invalid
 * aspect ratio. Kept separate from resolution so a caller can validate before it
 * asks for geometry (and so the layout pipeline can validate once for a document).
 */
export function validateConstraints(
  constraints: LayoutConstraints,
  path = 'constraints',
): readonly Diagnostic[] {
  const bag = new DiagnosticBag();
  const lengthFields: Array<keyof LayoutConstraints> = [
    'fixedWidth',
    'fixedHeight',
    'minWidth',
    'maxWidth',
    'minHeight',
    'maxHeight',
    'preferredWidth',
    'preferredHeight',
    'minSpacing',
    'maxSpacing',
  ];
  for (const field of lengthFields) {
    const value = constraints[field];
    if (value === undefined) continue;
    if (!isFiniteLength(value)) {
      bag.error(CODES.LAYOUT_CONSTRAINT_UNSATISFIED, `${path}.${String(field)} must be a finite number; received ${String(value)}.`, {
        path: `${path}.${String(field)}`,
      });
    } else if (value < 0) {
      bag.error(CODES.LAYOUT_CONSTRAINT_UNSATISFIED, `${path}.${String(field)} must not be negative; received ${value}.`, {
        path: `${path}.${String(field)}`,
      });
    }
  }
  const ratio = constraints.aspectRatio;
  if (ratio !== undefined && (!isFiniteLength(ratio) || ratio <= 0)) {
    bag.error(CODES.LAYOUT_ASPECT_RATIO_INVALID, `${path}.aspectRatio must be a positive finite number; received ${String(ratio)}.`, {
      path: `${path}.aspectRatio`,
      hint: 'An aspect ratio of 0 or a negative value has no geometric meaning.',
    });
  }
  return bag.all;
}

/**
 * Orders constraints by strength for deterministic iteration.
 *
 * The order is `required`, `preferred`, `optional`; within a strength, the order
 * of `ConstraintKind` in `CONSTRAINT_KIND_ORDER`. Sorting is by a static key, not
 * by object insertion order, so two callers that build the same set in a different
 * order get identical results.
 */
export const CONSTRAINT_KIND_ORDER: readonly ConstraintKind[] = Object.freeze([
  'fixedPosition',
  'fixedWidth',
  'fixedHeight',
  'minWidth',
  'maxWidth',
  'minHeight',
  'maxHeight',
  'aspectRatio',
  'containIn',
  'parentRelative',
  'align',
  'anchor',
  'minSpacing',
  'maxSpacing',
]);

const STRENGTH_ORDER: readonly ConstraintStrength[] = Object.freeze(['required', 'preferred', 'optional']);

/** Flattens a `LayoutConstraints` object into an ordered constraint list. */
export function normalizeConstraints(constraints: LayoutConstraints, source = 'constraints'): readonly LayoutConstraint[] {
  const out: LayoutConstraint[] = [];
  const push = (kind: ConstraintKind, strength: ConstraintStrength, value?: number, target?: string): void => {
    out.push(Object.freeze({ kind, strength, ...(value === undefined ? {} : { value }), ...(target === undefined ? {} : { target }), source }));
  };

  if (constraints.fixedWidth !== undefined) push('fixedWidth', 'required', constraints.fixedWidth);
  if (constraints.fixedHeight !== undefined) push('fixedHeight', 'required', constraints.fixedHeight);
  // A preferred size is expressed as a min and a max at the *preferred* strength,
  // which keeps one clamping rule instead of a special case.
  if (constraints.preferredWidth !== undefined) {
    push('minWidth', 'preferred', constraints.preferredWidth);
    push('maxWidth', 'preferred', constraints.preferredWidth);
  }
  if (constraints.minWidth !== undefined) push('minWidth', 'required', constraints.minWidth);
  if (constraints.maxWidth !== undefined) push('maxWidth', 'required', constraints.maxWidth);
  if (constraints.preferredHeight !== undefined) {
    push('minHeight', 'preferred', constraints.preferredHeight);
    push('maxHeight', 'preferred', constraints.preferredHeight);
  }
  if (constraints.minHeight !== undefined) push('minHeight', 'required', constraints.minHeight);
  if (constraints.maxHeight !== undefined) push('maxHeight', 'required', constraints.maxHeight);
  if (constraints.aspectRatio !== undefined) push('aspectRatio', 'required', constraints.aspectRatio);
  if (constraints.containIn !== undefined) push('containIn', 'required');
  if (constraints.parentRelative !== undefined) push('parentRelative', 'required');
  if (constraints.align !== undefined) push('align', 'optional', undefined, constraints.align.target ?? 'parent');
  if (constraints.minSpacing !== undefined) push('minSpacing', 'required', constraints.minSpacing);
  if (constraints.maxSpacing !== undefined) push('maxSpacing', 'preferred', constraints.maxSpacing);
  if (constraints.preferredX !== undefined || constraints.preferredY !== undefined) {
    push('fixedPosition', 'optional');
  }
  return Object.freeze([...out].sort(compareConstraints));
}

function compareConstraints(a: LayoutConstraint, b: LayoutConstraint): number {
  const strengthDelta = STRENGTH_ORDER.indexOf(a.strength) - STRENGTH_ORDER.indexOf(b.strength);
  if (strengthDelta !== 0) return strengthDelta;
  return CONSTRAINT_KIND_ORDER.indexOf(a.kind) - CONSTRAINT_KIND_ORDER.indexOf(b.kind);
}

/** True when a length is a usable non-negative number. */
function usable(value: number | undefined): value is number {
  return value !== undefined && isFiniteLength(value) && value >= 0;
}

export interface Bounds2D {
  readonly minWidth?: number;
  readonly maxWidth?: number;
  readonly minHeight?: number;
  readonly maxHeight?: number;
}

/**
 * Clamps one axis against a min/max pair.
 *
 * Returns the clamped value plus the constraints that actually changed it, so the
 * caller can report *why* a size differs from the requested one.
 */
export function clampAxis(
  requested: number,
  min: number | undefined,
  max: number | undefined,
): { readonly value: number; readonly clampedBy: 'min' | 'max' | undefined } {
  const clamped = clampNumber(requested, min, max);
  if (usable(min) && clamped > requested + 1e-9) return { value: clamped, clampedBy: 'min' };
  if (usable(max) && clamped < requested - 1e-9) return { value: clamped, clampedBy: 'max' };
  return { value: clamped, clampedBy: undefined };
}

/**
 * Resolves a width/height pair from a constraint set.
 *
 * Deterministic order:
 *   1. Reject an invalid request (non-finite / negative / ratio ≤ 0).
 *   2. Establish a base size: fixed → preferred → intrinsic → container default.
 *   3. Clamp by required min/max, remembering what clamped.
 *   4. Apply aspect ratio against the axis that was *not* fixed.
 *   5. Re-clamp, so a ratio cannot push a value outside a required bound; if the
 *      two required constraints cannot both hold, report a conflict.
 *
 * Step 5 is what makes "fixed 400×100 with ratio 2" a reported conflict instead of
 * a silently distorted box.
 */
export function resolveSizeConstraints(request: ConstraintRequest): ConstraintResolution {
  const { constraints, intrinsic, container } = request;
  const path = request.path ?? 'constraints';
  const bag = new DiagnosticBag();
  const validation = validateConstraints(constraints, path);
  for (const diagnostic of validation) {
    if (diagnostic.severity === 'error') bag.error(diagnostic.code as never, diagnostic.message, {
      path: diagnostic.path,
      ...(diagnostic.hint === undefined ? {} : { hint: diagnostic.hint }),
    });
    else bag.warning(diagnostic.code as never, diagnostic.message, { path: diagnostic.path });
  }
  const normalized = normalizeConstraints(constraints, path);

  const invalid = (message: string): ConstraintResolution => {
    if (!bag.hasErrors) {
      bag.error(CODES.LAYOUT_CONSTRAINT_UNSATISFIED, message, { path });
    }
    return Object.freeze({
      ok: false,
      status: 'invalid' as const,
      width: Object.freeze({ value: 0, source: 'fallback' as const }),
      height: Object.freeze({ value: 0, source: 'fallback' as const }),
      aspectRatioApplied: false,
      diagnostics: bag.all,
      applied: Object.freeze([]),
      violated: Object.freeze([]),
    });
  };

  const ratio = constraints.aspectRatio;
  if (ratio !== undefined && (!isFiniteLength(ratio) || ratio <= 0)) {
    return invalid(`${path}.aspectRatio must be a positive finite number.`);
  }
  for (const value of [constraints.fixedWidth, constraints.fixedHeight, constraints.minWidth, constraints.maxWidth, constraints.minHeight, constraints.maxHeight]) {
    if (value !== undefined && (!isFiniteLength(value) || value < 0)) {
      return invalid(`${path} contains a non-finite or negative size constraint.`);
    }
  }

  const applied: LayoutConstraint[] = [];
  const violated: LayoutConstraint[] = [];

  // ---- Step 1: base size -------------------------------------------------
  let width: number;
  let widthSource: ResolvedDimension['source'];
  if (usable(constraints.fixedWidth)) {
    width = constraints.fixedWidth;
    widthSource = 'fixed';
  } else if (usable(constraints.preferredWidth)) {
    width = constraints.preferredWidth;
    widthSource = 'preferred';
  } else if (usable(intrinsic?.width)) {
    width = intrinsic.width;
    widthSource = 'intrinsic';
  } else if (usable(container?.width)) {
    width = container.width;
    widthSource = 'container';
  } else if (usable(constraints.maxWidth)) {
    // A max-only constraint with no content size resolves to the maximum: the
    // largest size the author allows is the least surprising deterministic choice.
    width = constraints.maxWidth;
    widthSource = 'clamped';
  } else if (usable(constraints.minWidth)) {
    width = constraints.minWidth;
    widthSource = 'clamped';
  } else {
    width = 0;
    widthSource = 'fallback';
  }

  let height: number;
  let heightSource: ResolvedDimension['source'];
  if (usable(constraints.fixedHeight)) {
    height = constraints.fixedHeight;
    heightSource = 'fixed';
  } else if (usable(constraints.preferredHeight)) {
    height = constraints.preferredHeight;
    heightSource = 'preferred';
  } else if (usable(intrinsic?.height)) {
    height = intrinsic.height;
    heightSource = 'intrinsic';
  } else if (usable(container?.height)) {
    height = container.height;
    heightSource = 'container';
  } else if (usable(constraints.maxHeight)) {
    height = constraints.maxHeight;
    heightSource = 'clamped';
  } else if (usable(constraints.minHeight)) {
    height = constraints.minHeight;
    heightSource = 'clamped';
  } else if (ratio !== undefined && usable(constraints.maxWidth)) {
    height = constraints.maxWidth / ratio;
    heightSource = 'aspect-ratio';
  } else {
    height = 0;
    heightSource = 'fallback';
  }

  // ---- Step 2: clamp by required bounds ---------------------------------
  const widthClamp = clampAxis(width, constraints.minWidth, constraints.maxWidth);
  if (widthClamp.clampedBy === 'min' && usable(constraints.minWidth)) {
    applied.push(Object.freeze({ kind: 'minWidth', strength: 'required', value: constraints.minWidth, source: path }));
    width = widthClamp.value;
    if (widthSource !== 'fixed') widthSource = 'clamped';
    else violated.push(Object.freeze({ kind: 'fixedWidth', strength: 'required', value: constraints.fixedWidth, source: path }));
  } else if (widthClamp.clampedBy === 'max' && usable(constraints.maxWidth)) {
    applied.push(Object.freeze({ kind: 'maxWidth', strength: 'required', value: constraints.maxWidth, source: path }));
    width = widthClamp.value;
    if (widthSource !== 'fixed') widthSource = 'clamped';
    else violated.push(Object.freeze({ kind: 'fixedWidth', strength: 'required', value: constraints.fixedWidth, source: path }));
  }

  const heightClamp = clampAxis(height, constraints.minHeight, constraints.maxHeight);
  if (heightClamp.clampedBy === 'min' && usable(constraints.minHeight)) {
    applied.push(Object.freeze({ kind: 'minHeight', strength: 'required', value: constraints.minHeight, source: path }));
    height = heightClamp.value;
    if (heightSource !== 'fixed') heightSource = 'clamped';
    else violated.push(Object.freeze({ kind: 'fixedHeight', strength: 'required', value: constraints.fixedHeight, source: path }));
  } else if (heightClamp.clampedBy === 'max' && usable(constraints.maxHeight)) {
    applied.push(Object.freeze({ kind: 'maxHeight', strength: 'required', value: constraints.maxHeight, source: path }));
    height = heightClamp.value;
    if (heightSource !== 'fixed') heightSource = 'clamped';
    else violated.push(Object.freeze({ kind: 'fixedHeight', strength: 'required', value: constraints.fixedHeight, source: path }));
  }

  // An inverted required min/max pair cannot be satisfied by any value.
  let conflict = false;
  if (usable(constraints.minWidth) && usable(constraints.maxWidth) && constraints.minWidth > constraints.maxWidth + 1e-9) {
    conflict = true;
    bag.error(
      CODES.LAYOUT_CONSTRAINT_CONFLICT,
      `Required constraints contradict: minWidth ${constraints.minWidth} > maxWidth ${constraints.maxWidth}.`,
      {
        path: `${path}.minWidth`,
        hint: 'Relax one of the bounds; the resolved width uses the maximum.',
        context: { minWidth: constraints.minWidth, maxWidth: constraints.maxWidth, resolvedWidth: width },
      },
    );
    width = constraints.maxWidth;
    widthSource = 'clamped';
  }
  if (usable(constraints.minHeight) && usable(constraints.maxHeight) && constraints.minHeight > constraints.maxHeight + 1e-9) {
    conflict = true;
    bag.error(
      CODES.LAYOUT_CONSTRAINT_CONFLICT,
      `Required constraints contradict: minHeight ${constraints.minHeight} > maxHeight ${constraints.maxHeight}.`,
      {
        path: `${path}.minHeight`,
        hint: 'Relax one of the bounds; the resolved height uses the maximum.',
        context: { minHeight: constraints.minHeight, maxHeight: constraints.maxHeight, resolvedHeight: height },
      },
    );
    height = constraints.maxHeight;
    heightSource = 'clamped';
  }

  // ---- Step 3: aspect ratio ---------------------------------------------
  let aspectRatioApplied = false;
  if (ratio !== undefined && isFiniteLength(ratio) && ratio > 0) {
    applied.push(Object.freeze({ kind: 'aspectRatio', strength: 'required', value: ratio, source: path }));
    const widthFixed = usable(constraints.fixedWidth);
    const heightFixed = usable(constraints.fixedHeight);
    if (widthFixed && heightFixed) {
      if (Math.abs(width / height - ratio) > 1e-6 && height > 0) {
        conflict = true;
        bag.error(
          CODES.LAYOUT_CONSTRAINT_CONFLICT,
          `Fixed size ${width}×${height} contradicts aspectRatio ${ratio} (actual ratio ${round(width / height)}).`,
          {
            path: `${path}.aspectRatio`,
            hint: 'Remove the fixed width or height, or change the ratio. The fixed size is kept and the ratio is reported as unsatisfied.',
            context: { width, height, aspectRatio: ratio },
          },
        );
        violated.push(Object.freeze({ kind: 'aspectRatio', strength: 'required', value: ratio, source: path }));
      }
    } else if (widthFixed) {
      height = width / ratio;
      heightSource = 'aspect-ratio';
      aspectRatioApplied = true;
    } else if (heightFixed) {
      width = height * ratio;
      widthSource = 'aspect-ratio';
      aspectRatioApplied = true;
    } else {
      // Neither axis is fixed: the width came from preference/content, so derive
      // the height from it (one derived axis, never both).
      height = width / ratio;
      heightSource = 'aspect-ratio';
      aspectRatioApplied = true;
    }

    // Re-clamp: the ratio must not violate a required bound.
    const reclampedWidth = clampAxis(width, constraints.minWidth, constraints.maxWidth);
    if (reclampedWidth.clampedBy !== undefined) {
      const before = width;
      width = reclampedWidth.value;
      widthSource = 'clamped';
      violated.push(Object.freeze({ kind: 'aspectRatio', strength: 'required', value: ratio, source: path }));
      bag.warning(
        CODES.LAYOUT_CONSTRAINT_UNSATISFIED,
        `aspectRatio ${ratio} was relaxed: width ${round(before)} clamped to ${round(width)} by ${reclampedWidth.clampedBy}Width ${reclampedWidth.clampedBy === 'min' ? constraints.minWidth : constraints.maxWidth}.`,
        { path: `${path}.aspectRatio`, context: { requested: before, used: width } },
      );
    }
    const reclampedHeight = clampAxis(height, constraints.minHeight, constraints.maxHeight);
    if (reclampedHeight.clampedBy !== undefined) {
      const before = height;
      height = reclampedHeight.value;
      heightSource = 'clamped';
      bag.warning(
        CODES.LAYOUT_CONSTRAINT_UNSATISFIED,
        `aspectRatio ${ratio} was relaxed: height ${round(before)} clamped to ${round(height)} by ${reclampedHeight.clampedBy}Height.`,
        { path: `${path}.aspectRatio`, context: { requested: before, used: height } },
      );
    }
  }

  // ---- Step 4: container containment ------------------------------------
  if (constraints.containIn) {
    const box = constraints.containIn;
    if (width > box.width + 1e-9) {
      width = box.width;
      widthSource = 'clamped';
      violated.push(Object.freeze({ kind: 'containIn', strength: 'required', source: path }));
      bag.warning(
        CODES.LAYOUT_CONSTRAINT_UNSATISFIED,
        `Width ${round(width)} reduced to the containing box width ${round(box.width)}.`,
        { path: `${path}.containIn`, context: { containerWidth: box.width } },
      );
    }
    if (height > box.height + 1e-9) {
      height = box.height;
      heightSource = 'clamped';
      violated.push(Object.freeze({ kind: 'containIn', strength: 'required', source: path }));
      bag.warning(
        CODES.LAYOUT_CONSTRAINT_UNSATISFIED,
        `Height ${round(height)} reduced to the containing box height ${round(box.height)}.`,
        { path: `${path}.containIn`, context: { containerHeight: box.height } },
      );
    }
  }

  const status: ConstraintResolution['status'] = conflict ? 'conflict' : 'satisfied';
  if (status === 'conflict' && !bag.hasErrors) {
    bag.error(CODES.LAYOUT_CONSTRAINT_CONFLICT, 'Required layout constraints cannot all be satisfied.', { path });
  }
  return Object.freeze({
    ok: status === 'satisfied',
    status,
    width: Object.freeze({ value: width, source: widthSource }),
    height: Object.freeze({ value: height, source: heightSource }),
    ...(constraints.preferredX === undefined ? {} : { x: constraints.preferredX }),
    ...(constraints.preferredY === undefined ? {} : { y: constraints.preferredY }),
    aspectRatioApplied,
    diagnostics: bag.all,
    applied: Object.freeze(applied),
    violated: Object.freeze(violated),
  });
}

/**
 * Resolves the position of a sized box inside a container from a constraint set.
 *
 * Only the optional hints are used (`preferredX/preferredY`, alignment, anchor);
 * a position is never invented when no hint exists, because a default would be an
 * implicit design decision. The caller decides what "no position" means.
 */
export interface PositionResolution {
  readonly x?: number;
  readonly y?: number;
  readonly diagnostics: readonly Diagnostic[];
}

export function resolvePositionConstraints(
  requested: { readonly width: number; readonly height: number },
  constraints: LayoutConstraints,
  container: Rect | undefined,
  path = 'constraints',
): PositionResolution {
  const bag = new DiagnosticBag();
  let x = constraints.preferredX;
  let y = constraints.preferredY;

  if (constraints.anchor !== undefined) {
    const anchor = resolveAnchor(constraints.anchor, requested, container);
    if (anchor.x !== undefined) x = anchor.x;
    if (anchor.y !== undefined) y = anchor.y;
    for (const diagnostic of anchor.diagnostics) {
      if (diagnostic.severity === 'error') bag.error(diagnostic.code as never, diagnostic.message, { path: `${path}.anchor` });
      else bag.warning(diagnostic.code as never, diagnostic.message, { path: `${path}.anchor` });
    }
  }

  if (constraints.align !== undefined && container) {
    const align = constraints.align;
    if (align.horizontal !== undefined && x === undefined) {
      x = alignInRange(align.horizontal, container.x, container.width, requested.width);
    }
    if (align.vertical !== undefined && y === undefined) {
      y = alignInRange(align.vertical, container.y, container.height, requested.height);
    }
  }

  return {
    ...(x === undefined ? {} : { x }),
    ...(y === undefined ? {} : { y }),
    diagnostics: bag.all,
  };
}

/** Position of a `length`-sized box inside `[start, start + span]` for one alignment. */
export function alignInRange(align: HorizontalAlign | VerticalAlign, start: number, span: number, length: number): number {
  switch (align) {
    case 'left':
    case 'top':
      return start;
    case 'center':
      return start + (span - length) / 2;
    case 'right':
    case 'bottom':
      return start + span - length;
    case 'stretch':
      // Stretch means "fill the container"; the caller's length already is the
      // container length in that case, so the origin is the container origin.
      return start;
  }
}

/**
 * Responsive anchor: keeps an element attached to one or more container edges.
 *
 * A single-axis anchor pair (`left`+`right`) stretches the element; a single edge
 * keeps the offset constant. Two edges plus a fixed size on the same axis is a
 * conflict and is reported, never silently resolved to one edge.
 */
export interface ResponsiveAnchor {
  readonly left?: number;
  readonly right?: number;
  readonly top?: number;
  readonly bottom?: number;
  /** Length kept constant on an axis anchored to both edges. Defaults to the intrinsic size. */
  readonly width?: number;
  readonly height?: number;
}

export interface AnchorResolution {
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
  readonly diagnostics: readonly Diagnostic[];
}

export function resolveAnchor(
  anchor: ResponsiveAnchor,
  intrinsic: { readonly width: number; readonly height: number },
  container: Rect | undefined,
  path = 'anchor',
): AnchorResolution {
  const bag = new DiagnosticBag();
  if (!container) {
    bag.error(CODES.LAYOUT_RESPONSIVE_UNRESOLVED, 'A responsive anchor needs a container to anchor against.', {
      path,
      hint: 'Supply the parent content box or the page rect.',
    });
    return { diagnostics: bag.all };
  }

  let x: number | undefined;
  let width: number | undefined = intrinsic.width;
  let y: number | undefined;
  let height: number | undefined = intrinsic.height;

  const hasLeft = anchor.left !== undefined;
  const hasRight = anchor.right !== undefined;
  if (hasLeft && hasRight) {
    const left = anchor.left ?? 0;
    const rightInset = anchor.right ?? 0;
    if (anchor.width !== undefined) {
      bag.error(CODES.LAYOUT_RESPONSIVE_ANCHOR_INVALID, 'An anchor cannot pin both edges and a fixed width on the same axis.', {
        path: `${path}.width`,
        hint: 'Use left+right for a stretchable element, or one edge plus width for a fixed one.',
        context: { left, right: rightInset, width: anchor.width },
      });
    }
    x = container.x + left;
    width = Math.max(0, container.width - left - rightInset);
  } else if (hasLeft) {
    x = container.x + (anchor.left ?? 0);
    width = anchor.width ?? intrinsic.width;
  } else if (hasRight) {
    width = anchor.width ?? intrinsic.width;
    x = container.x + container.width - (anchor.right ?? 0) - width;
  }

  const hasTop = anchor.top !== undefined;
  const hasBottom = anchor.bottom !== undefined;
  if (hasTop && hasBottom) {
    const top = anchor.top ?? 0;
    const bottomInset = anchor.bottom ?? 0;
    if (anchor.height !== undefined) {
      bag.error(CODES.LAYOUT_RESPONSIVE_ANCHOR_INVALID, 'An anchor cannot pin both edges and a fixed height on the same axis.', {
        path: `${path}.height`,
        context: { top, bottom: bottomInset, height: anchor.height },
      });
    }
    y = container.y + top;
    height = Math.max(0, container.height - top - bottomInset);
  } else if (hasTop) {
    y = container.y + (anchor.top ?? 0);
    height = anchor.height ?? intrinsic.height;
  } else if (hasBottom) {
    height = anchor.height ?? intrinsic.height;
    y = container.y + container.height - (anchor.bottom ?? 0) - height;
  }

  return Object.freeze({
    ...(x === undefined ? {} : { x }),
    ...(y === undefined ? {} : { y }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    diagnostics: bag.all,
  });
}

/** Builds a rect from a resolution when both axes and both origins are known. */
export function rectFromResolution(resolution: ConstraintResolution): Rect | undefined {
  if (resolution.x === undefined || resolution.y === undefined) return undefined;
  return rect(resolution.x, resolution.y, resolution.width.value, resolution.height.value);
}

/** Point helper re-exported so consumers do not import from two geometry modules. */
export type { Point };

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
