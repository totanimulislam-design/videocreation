/**
 * Collision and overlap detection.
 *
 * ## What this detects
 *
 * Axis-aligned **geometric bounds** only: two boxes' rectangles. It does not
 * inspect pixels, image alpha, glyph coverage or visual weight, and it makes no
 * claim about whether an overlap *looks* wrong. That is the documented boundary —
 * "geometric bounds, not image-content recognition".
 *
 * ## Every overlap is not an error
 *
 * The overlapping-composition vocabulary of the design system (text over
 * photography, cutouts, typography masks, layered panels) means an overlap is only a
 * defect when intent says so. The engine therefore classifies each pairwise overlap
 * into an `OverlapIntent`:
 *
 * | Intent | When |
 * |---|---|
 * | `intentional` | the pair is declared in `composition.constraints.allowedOverlapPairs`, or either node declares `allowOverlapWith`, or `metadata.intentionalOverlap` is true |
 * | `required` | containment is required: the child must be inside the parent |
 * | `unknown` | no declaration exists |
 * | `unintended` | the document explicitly declares `allowOverlap: false` |
 *
 * `unknown` is **not** reported as an error. It is reported as a *warning* so a
 * reviewer sees it, which matches the validator's existing bounds policy (an
 * undeclared bleed is a warning, not a failure). Text/text overlap is the one pair
 * the engine escalates to an error, and only when it is also unintended: two text
 * blocks on top of each other destroy legibility, which is a hard failure in
 * `DESIGN_QUALITY_METRICS.md` §4 regardless of intent unless declared.
 *
 * ## What is *not* escalated
 *
 * A full overlap between two opaque shapes is geometrically indistinguishable from a
 * deliberate offset shadow copy, so it is reported with its severity and left to the
 * quality stage. The severity ladder exists for that reason; it is data, not a
 * verdict.
 *
 * ## Complexity
 *
 * Broad phase is a sweep over x-sorted boxes (O(n log n + k) for k candidate pairs),
 * which is justified: a 10 000-element document (the schema limit) with a naive
 * O(n²) pass is 50 million pair tests per layout. The sweep is exact — it prunes only
 * pairs whose x-intervals cannot overlap — so it cannot miss a collision.
 */

import { CODES, DiagnosticBag, type Diagnostic } from '../core/diagnostics.ts';
import { gapBetween, intersection, isEmptyRect, isFiniteLength, rectsEqual } from '../geometry/rect.ts';
import type { Rect } from '../schema/types.ts';

/** How the boxes relate geometrically. */
export type OverlapType =
  | 'none'
  | 'full-overlap'
  | 'partial-overlap'
  | 'contains'
  | 'contained-by'
  | 'edge-touching'
  | 'corner-touching';

/** Why the overlap exists, as far as the document says. */
export type OverlapIntent = 'intentional' | 'required' | 'unintended' | 'unknown';

/** Severity ladder (spec §14.5). `info` is used for declared, intentional overlap. */
export type CollisionSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

/** What kinds of element are involved, used for the text/text escalation. */
export type CollisionElementKind = 'text' | 'image' | 'shape' | 'path' | 'group' | 'unknown';

export interface CollisionBox {
  readonly id: string;
  readonly bounds: Rect;
  readonly kind?: CollisionElementKind;
  /** Layer index, ascending = further back. Used for the reported pair order only. */
  readonly layer?: number;
  /** IDs this element explicitly allows to overlap it. */
  readonly allowOverlapWith?: readonly string[];
  /** Metadata opt-ins mirrored from the scene node. */
  readonly metadata?: Readonly<Record<string, string | number | boolean>>;
  /** When set, the box must be inside this container (a required containment). */
  readonly containerId?: string;
}

export interface CollisionPolicy {
  /**
   * Pairs (unordered) declared intentional by `composition.constraints`.
   * The pair key is `"a|b"` with `a < b`; `pairKey()` builds it.
   */
  readonly allowedPairs?: ReadonlySet<string>;
  /**
   * `false` when `composition.constraints.allowOverlap` is false, which declares
   * that *no* overlap is wanted. Then undeclared overlap is `unintended`.
   * `undefined` means "the document does not say".
   */
  readonly allowOverlap?: boolean;
  /** Tolerance for touching detection (default `GEOMETRY_EPSILON`). */
  readonly tolerance?: number;
  /** Maximum reported collisions (default 200). Keeps a pathological document bounded. */
  readonly maxReported?: number;
}

export interface Collision {
  readonly pair: readonly [string, string];
  readonly type: OverlapType;
  readonly intent: OverlapIntent;
  readonly severity: CollisionSeverity;
  readonly code: string;
  /** Intersection geometry; absent when the boxes only touch. */
  readonly intersection?: Rect;
  /** Overlap area in square canvas units; `0` when only touching. */
  readonly overlapArea: number;
  /** Fraction of the smaller box's area that is overlapped, `0..1`. */
  readonly smallerCoverage: number;
  readonly message: string;
  readonly hint?: string;
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * How far a box exceeds a reference rect, per edge, in canvas units.
 *
 * A single rect cannot describe "sticks out left *and* right", so the overflow is
 * reported as four non-negative amounts. `width`/`height` are the summed horizontal
 * and vertical excess, which is what a diagnostic wants to print.
 */
export interface OverflowExtent {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface ContainmentViolation {
  readonly childId: string;
  readonly containerId: string;
  readonly overflow: OverflowExtent;
  readonly code: string;
  readonly diagnostics: readonly Diagnostic[];
}

export interface OutOfBounds {
  readonly id: string;
  readonly bounds: Rect;
  /** How far the box exceeds each edge of the reference rect. */
  readonly excess: OverflowExtent;
}

export interface CollisionReport {
  readonly ok: boolean;
  readonly collisions: readonly Collision[];
  readonly outOfBounds: readonly OutOfBounds[];
  readonly containmentViolations: readonly ContainmentViolation[];
  /** Pairs that were tested by the broad phase; useful for performance assertions. */
  readonly candidatePairs: number;
  readonly diagnostics: readonly Diagnostic[];
}

/** Canonical, order-independent key for an element pair. */
export function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Classifies the geometric relationship of two rects.
 *
 * Ordering:
 *   1. no intersection → check for edge/corner touching → `none`;
 *   2. equal bounds → `full-overlap`;
 *   3. one inside the other → `contains` / `contained-by`;
 *   4. otherwise → `partial-overlap`.
 */
export function classifyOverlap(a: Rect, b: Rect, tolerance = 1e-9): OverlapType {
  // A rect with no area cannot overlap or touch anything: an invisible line or point
  // is not a collision, and reporting one would make every collapsed element a defect.
  if (isEmptyRect(a) || isEmptyRect(b)) return 'none';
  const shared = intersection(a, b, tolerance);
  if (!shared) {
    // Touching: the interiors are disjoint, but the edges/points coincide.
    const horizontalTouch =
      (Math.abs(a.x + a.width - b.x) <= tolerance || Math.abs(b.x + b.width - a.x) <= tolerance) &&
      Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > tolerance;
    const verticalTouch =
      (Math.abs(a.y + a.height - b.y) <= tolerance || Math.abs(b.y + b.height - a.y) <= tolerance) &&
      Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > tolerance;
    if (horizontalTouch || verticalTouch) return 'edge-touching';
    const cornerX = Math.abs(a.x + a.width - b.x) <= tolerance || Math.abs(b.x + b.width - a.x) <= tolerance;
    const cornerY = Math.abs(a.y + a.height - b.y) <= tolerance || Math.abs(b.y + b.height - a.y) <= tolerance;
    if (cornerX && cornerY) return 'corner-touching';
    return 'none';
  }
  if (rectsEqual(a, b, tolerance)) return 'full-overlap';
  const aContainsB =
    b.x >= a.x - tolerance &&
    b.y >= a.y - tolerance &&
    b.x + b.width <= a.x + a.width + tolerance &&
    b.y + b.height <= a.y + a.height + tolerance;
  if (aContainsB) return 'contains';
  const bContainsA =
    a.x >= b.x - tolerance &&
    a.y >= b.y - tolerance &&
    a.x + a.width <= b.x + b.width + tolerance &&
    a.y + a.height <= b.y + b.height + tolerance;
  if (bContainsA) return 'contained-by';
  return 'partial-overlap';
}

interface IntentInput {
  readonly a: CollisionBox;
  readonly b: CollisionBox;
  readonly policy: CollisionPolicy;
  readonly type: OverlapType;
}

/** Resolves the declared intent for one pair. Never guesses. */
export function resolveOverlapIntent(input: IntentInput): OverlapIntent {
  const { a, b, policy } = input;
  const key = pairKey(a.id, b.id);
  if (policy.allowedPairs?.has(key)) return 'intentional';
  if (a.allowOverlapWith?.includes(b.id) || b.allowOverlapWith?.includes(a.id)) return 'intentional';
  if (a.metadata?.['intentionalOverlap'] === true || b.metadata?.['intentionalOverlap'] === true) return 'intentional';
  if (a.metadata?.['glass'] === true || b.metadata?.['glass'] === true) return 'intentional';
  // A *declared* container relationship means the containment is required by design.
  // Mere geometric containment is not enough: a background contains every element on
  // the page, and calling that "required" would erase the distinction between layering
  // and an element that was accidentally swallowed.
  if (a.containerId === b.id || b.containerId === a.id) return 'required';
  if (input.type === 'contains' || input.type === 'contained-by') {
    if (a.kind === 'group' && a.containerId === undefined) return 'required';
    if (b.kind === 'group' && b.containerId === undefined) return 'required';
  }
  if (policy.allowOverlap === false) return 'unintended';
  return 'unknown';
}

/**
 * Severity for a resolved intent + geometry pair.
 *
 * The ladder encodes a design judgement that is deliberately conservative:
 *
 * | Geometry | Severity | Why |
 * |---|---|---|
 * | declared intentional / required containment | `info` | not a defect |
 * | edge or corner touching | `info` | flush layouts touch by design |
 * | full containment (one box inside another) | `info` | layering: text on a panel, a card on a background |
 * | `partial-overlap` between two shapes | `low`–`medium` | may be deliberate layering |
 * | any overlap involving text (not declared) | `medium`–`high` | legibility risk |
 * | two text boxes overlapping | `critical` | glyphs collide; a hard quality failure |
 *
 * Containment is *not* a collision: a page background contains every element on the
 * page, and calling that a defect on every layout would make the report useless. It is
 * still recorded (with `info`), which is how a caller can distinguish "stacked" from
 * "layered". `full-overlap` is different from containment: identical bounds means two
 * elements occupy exactly the same space, which is almost always a mistake.
 */
export function collisionSeverity(
  type: OverlapType,
  intent: OverlapIntent,
  a: CollisionBox,
  b: CollisionBox,
  smallerCoverage: number,
): CollisionSeverity {
  if (intent === 'intentional' || intent === 'required') return 'info';
  if (type === 'edge-touching' || type === 'corner-touching') return 'info';
  if (type === 'contains' || type === 'contained-by') {
    // Text fully covered by another text box is unreadable; everything else is layering.
    const textOverText = a.kind === 'text' && b.kind === 'text';
    if (textOverText && smallerCoverage >= 0.999) return 'critical';
    return 'info';
  }
  const textA = a.kind === 'text';
  const textB = b.kind === 'text';
  if (textA && textB) return 'critical';
  if (type === 'full-overlap') return textA || textB ? 'high' : 'medium';
  if (textA || textB) return smallerCoverage > 0.1 ? 'high' : 'medium';
  if (smallerCoverage > 0.5) return 'medium';
  return 'low';
}

/**
 * True when a collision at this severity must be reported as an *error*.
 *
 * Only two text boxes occupying the same space escalate: that is the one case where
 * geometry alone proves illegibility, and `DESIGN_QUALITY_METRICS.md` §4 treats
 * unreadable essential text as a hard failure. Everything else is a warning (or
 * `info`, which produces no diagnostic at all).
 */
export function isBlockingCollision(severity: CollisionSeverity, intent: OverlapIntent): boolean {
  return severity === 'critical' && intent !== 'intentional' && intent !== 'required';
}

/**
 * Detects collisions among boxes, out-of-bounds boxes and containment violations.
 *
 * `reference` is the page rect; `containers` maps a container ID to its rect so a
 * box with `containerId` can be checked for required containment.
 */
export function detectCollisions(
  boxes: readonly CollisionBox[],
  options: {
    readonly policy?: CollisionPolicy;
    readonly reference?: Rect;
    readonly containers?: ReadonlyMap<string, Rect>;
    readonly safeArea?: Rect;
  } = {},
): CollisionReport {
  const policy = options.policy ?? {};
  const tolerance = policy.tolerance ?? 1e-9;
  const maxReported = policy.maxReported ?? 200;
  const bag = new DiagnosticBag();
  const collisions: Collision[] = [];

  const sorted = [...boxes]
    .filter((box) => isFiniteLength(box.bounds.x) && isFiniteLength(box.bounds.y) && isFiniteLength(box.bounds.width) && isFiniteLength(box.bounds.height))
    .sort((a, b) => (a.bounds.x === b.bounds.x ? (a.id < b.id ? -1 : 1) : a.bounds.x - b.bounds.x));

  let candidatePairs = 0;
  let reported = 0;
  let truncated = false;

  // Sweep: boxes are x-sorted, so the inner loop can stop as soon as a box starts
  // beyond the current box's right edge.
  for (let i = 0; i < sorted.length; i += 1) {
    const a = sorted[i];
    if (!a) continue;
    const aRight = a.bounds.x + a.bounds.width;
    for (let j = i + 1; j < sorted.length; j += 1) {
      const b = sorted[j];
      if (!b) continue;
      if (b.bounds.x > aRight + tolerance) break;
      candidatePairs += 1;
      const type = classifyOverlap(a.bounds, b.bounds, tolerance);
      if (type === 'none') continue;
      const intent = resolveOverlapIntent({ a, b, policy, type });
      const shared = intersection(a.bounds, b.bounds, tolerance);
      const overlapArea = shared ? shared.width * shared.height : 0;
      const smallerArea = Math.min(a.bounds.width * a.bounds.height, b.bounds.width * b.bounds.height);
      const smallerCoverage = smallerArea > 0 ? Math.min(1, overlapArea / smallerArea) : 0;
      const severity = collisionSeverity(type, intent, a, b, smallerCoverage);

      // Declared-intentional overlap is recorded as `info` and does not fail the
      // report; that is the "distinguish intentional from unintentional" contract.
      const [first, second] = a.id < b.id ? [a.id, b.id] : [b.id, a.id];
      const reportedCollision: Collision = Object.freeze({
        pair: Object.freeze([first, second] as const),
        type,
        intent,
        severity,
        code: intent === 'intentional' || intent === 'required' ? CODES.LAYOUT_OVERLAP_INTENTIONAL : CODES.LAYOUT_OVERLAP_DETECTED,
        ...(shared === undefined ? {} : { intersection: shared }),
        overlapArea,
        smallerCoverage,
        message: describeCollision(a, b, type, intent, smallerCoverage),
        ...(intent === 'unknown' || intent === 'unintended'
          ? { hint: 'Declare the pair in composition.constraints.allowedOverlapPairs if the overlap is deliberate.' }
          : {}),
        diagnostics: Object.freeze(
          severity === 'info'
            ? [
                Object.freeze({
                  code: intent === 'intentional' || intent === 'required' ? CODES.LAYOUT_OVERLAP_INTENTIONAL : CODES.LAYOUT_OVERLAP_DETECTED,
                  severity: 'warning' as const,
                  path: 'elements',
                  message: describeCollision(a, b, type, intent, smallerCoverage),
                }),
              ]
            : [
                Object.freeze({
                  code: CODES.LAYOUT_OVERLAP_DETECTED,
                  severity: isBlockingCollision(severity, intent) ? ('error' as const) : ('warning' as const),
                  path: 'elements',
                  message: describeCollision(a, b, type, intent, smallerCoverage),
                }),
              ],
        ),
      });

      if (reported < maxReported) {
        collisions.push(reportedCollision);
        reported += 1;
      } else {
        truncated = true;
      }

      if (isBlockingCollision(severity, intent)) {
        bag.error(CODES.LAYOUT_OVERLAP_DETECTED, reportedCollision.message, {
          path: 'elements',
          hint: reportedCollision.hint,
          context: { pair: reportedCollision.pair, type, overlapArea, severity },
        });
      } else if (severity !== 'info' && (intent === 'unknown' || intent === 'unintended')) {
        bag.warning(CODES.LAYOUT_OVERLAP_DETECTED, reportedCollision.message, {
          path: 'elements',
          hint: reportedCollision.hint,
          context: { pair: reportedCollision.pair, type, overlapArea, severity },
        });
      }
    }
  }

  if (truncated) {
    bag.warning(CODES.LAYOUT_OVERLAP_DETECTED, `More than ${maxReported} collisions were found; the report was truncated.`, {
      path: 'elements',
      hint: 'This usually means the layout is degenerate (everything stacked at the origin).',
    });
  }

  // ---- Out of bounds ------------------------------------------------------
  const outOfBounds: OutOfBounds[] = [];
  if (options.reference) {
    const reference = options.reference;
    for (const box of boxes) {
      const excess = measureOverflow(box.bounds, reference);
      if (!excess) continue;
      outOfBounds.push(Object.freeze({ id: box.id, bounds: box.bounds, excess }));
    }
    if (outOfBounds.length > 0) {
      bag.warning(
        CODES.LAYOUT_CONTAINMENT_VIOLATION,
        `${outOfBounds.length} element(s) extend beyond the page.`,
        {
          path: 'elements',
          hint: 'Bleed can be intentional; the validator records declared bleed separately.',
          context: { ids: outOfBounds.slice(0, 20).map((entry) => entry.id) },
        },
      );
    }
  }

  // ---- Required containment ----------------------------------------------
  const containmentViolations: ContainmentViolation[] = [];
  const containers = options.containers ?? new Map<string, Rect>();
  for (const box of boxes) {
    if (box.containerId === undefined) continue;
    const container = containers.get(box.containerId);
    if (!container) {
      bag.warning(CODES.LAYOUT_CONTAINMENT_VIOLATION, `Element "${box.id}" declares container "${box.containerId}", which has no geometry.`, {
        path: 'elements',
      });
      continue;
    }
    const excess = measureOverflow(box.bounds, container);
    if (!excess) continue;
    const message = `Element "${box.id}" must stay inside "${box.containerId}" but overflows by ${round(excess.width)} horizontally and ${round(excess.height)} vertically.`;
    const violationBag = new DiagnosticBag();
    violationBag.error(CODES.LAYOUT_CONTAINMENT_VIOLATION, message, {
      path: 'elements',
      hint: 'Resize or move the element, or relax the containment requirement.',
      context: { child: box.id, container: box.containerId, overflow: excess },
    });
    bag.error(CODES.LAYOUT_CONTAINMENT_VIOLATION, message, {
      path: 'elements',
      hint: 'Resize or move the element, or relax the containment requirement.',
      context: { child: box.id, container: box.containerId, overflow: excess },
    });
    containmentViolations.push(
      Object.freeze({
        childId: box.id,
        containerId: box.containerId,
        overflow: excess,
        code: CODES.LAYOUT_CONTAINMENT_VIOLATION,
        diagnostics: violationBag.all,
      }),
    );
  }

  const ok = !bag.hasErrors;
  return Object.freeze({
    ok,
    collisions: Object.freeze(collisions),
    outOfBounds: Object.freeze(outOfBounds),
    containmentViolations: Object.freeze(containmentViolations),
    candidatePairs,
    // Error-level findings are raised only for critical unintended collisions and
    // for containment violations; everything else stays a warning.
    diagnostics: bag.all,
  });
}

/**
 * Per-edge overflow of `box` relative to `reference`, or `undefined` when the box
 * is fully inside it (within `tolerance`).
 *
 * Each component is the distance the box extends past that reference edge and is
 * non-negative by construction, so a consumer never has to interpret a sign.
 */
export function measureOverflow(box: Rect, reference: Rect, tolerance = 1e-9): OverflowExtent | undefined {
  const left = Math.max(0, reference.x - box.x);
  const top = Math.max(0, reference.y - box.y);
  const right = Math.max(0, box.x + box.width - (reference.x + reference.width));
  const bottom = Math.max(0, box.y + box.height - (reference.y + reference.height));
  if (left <= tolerance && top <= tolerance && right <= tolerance && bottom <= tolerance) return undefined;
  return Object.freeze({
    left: left <= tolerance ? 0 : left,
    top: top <= tolerance ? 0 : top,
    right: right <= tolerance ? 0 : right,
    bottom: bottom <= tolerance ? 0 : bottom,
    width: (left <= tolerance ? 0 : left) + (right <= tolerance ? 0 : right),
    height: (top <= tolerance ? 0 : top) + (bottom <= tolerance ? 0 : bottom),
  });
}

/** Smallest gap between any two boxes (used by spacing checks). */
export function minimumGap(boxes: readonly CollisionBox[]): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      if (!a || !b) continue;
      const gap = gapBetween(a.bounds, b.bounds);
      if (gap < best) best = gap;
    }
  }
  return Number.isFinite(best) ? best : 0;
}

function describeCollision(a: CollisionBox, b: CollisionBox, type: OverlapType, intent: OverlapIntent, coverage: number): string {
  const relation =
    type === 'edge-touching'
      ? 'touch along an edge'
      : type === 'corner-touching'
        ? 'touch at a corner'
        : type === 'full-overlap'
          ? 'fully overlap'
          : type === 'contains'
            ? `contain "${b.id}"`
            : type === 'contained-by'
              ? `are contained by "${b.id}"`
              : `partially overlap (${Math.round(coverage * 100)}% of the smaller box)`;
  const intentText =
    intent === 'intentional'
      ? 'declared intentional'
      : intent === 'required'
        ? 'required containment'
        : intent === 'unintended'
          ? 'unintended (the document forbids overlap)'
          : 'undeclared intent';
  return `"${a.id}" and "${b.id}" ${relation}; ${intentText}.`;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
