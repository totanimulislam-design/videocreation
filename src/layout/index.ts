/**
 * Public API of the layout & geometry engine (Task 05).
 *
 * One entry point — `calculateLayout` — plus the focused operations the task names,
 * all deterministic and all non-throwing:
 *
 * ```
 *   calculateLayout(document, options)        full solve → renderer-ready geometry
 *   resolveConstraints(request)               size resolution only
 *   calculateGrid(definition)                 tracks, cells, baselines
 *   alignElements(boxes, options)             alignment to a resolved reference
 *   distributeElements(boxes, options)        distribution along one axis
 *   calculateGroupBounds(group)               union bounds of a subtree
 *   transformGeometry(matrix, rect)           one affine transform of one rect
 *   detectCollisions(boxes, options)          geometric collision report
 *   validateLayout(document, report)          final-geometry validation
 * ```
 *
 * The module is a *facade*: it re-exports and wraps, it does not implement. Every
 * function below is documented where it is defined.
 */

import { CODES, DiagnosticBag, type Diagnostic } from '../core/diagnostics.ts';
import { isFiniteLength } from '../geometry/rect.ts';
import type { DesignDocument, Rect, SceneNode } from '../schema/types.ts';
import { validateConstraints, resolveSizeConstraints, type ConstraintRequest, type ConstraintResolution } from './constraints.ts';
import type { GridCalculation, GridDefinition } from './grid.ts';
import { calculateGrid as calculateGridImpl } from './grid.ts';
import { solveLayout, type LayoutOptions, type LayoutReport } from './solve.ts';

export { solveLayout, parseGridMetadata } from './solve.ts';
export type {
  ElementGeometry,
  GroupGeometry,
  LayoutOptions,
  LayoutOverride,
  LayoutReport,
  LayoutSummary,
  ResponsiveOptions,
} from './solve.ts';

export {
  GEOMETRY_EPSILON,
  area,
  boundsOfPoints,
  boundsOfRects,
  centerOf,
  clampNumber,
  containsPoint,
  containsRect,
  distance,
  edges,
  expandRect,
  gapBetween,
  insetRect,
  intersection,
  isFiniteLength,
  isEmptyRect,
  isValidRect,
  nearlyEqual,
  normalizeAngle,
  normalizeRect,
  outsetRect,
  point,
  pointsEqual,
  rect,
  rectCorners,
  rectFromPoints,
  rectsEqual,
  right,
  roundRect,
  roundTo,
  scaleRect,
  size,
  toRadians,
  translateRect,
  union,
  zeroRect,
  bottom as rectBottom,
} from '../geometry/rect.ts';
export type { Edges, Insets, Point, Size } from '../geometry/rect.ts';

export {
  IDENTITY as IDENTITY_MATRIX,
  compose as composeMatrices,
  decomposeMatrix,
  determinant,
  invert as invertMatrix,
  isInvertible,
  inverseVector,
  matricesEqual,
  matrixFromTransform,
  multiply as multiplyMatrices,
  rotation as rotationMatrix,
  rotationAbout,
  rotationOf,
  scaleOf,
  scaling as scaleMatrix,
  transformCorners,
  transformPoint,
  transformRect as transformGeometry,
  transformVector,
  translation as translationMatrix,
  untransformPoint,
} from '../geometry/transform.ts';
export type { Matrix, TransformLike } from '../geometry/transform.ts';

export {
  convertLength,
  convertPoint,
  convertRect,
  convertSize,
  reexpressRect,
  unitConversion,
} from '../geometry/units.ts';
export type { UnitContext, UnitConversion } from '../geometry/units.ts';

export {
  CONSTRAINT_KIND_ORDER,
  alignInRange,
  clampAxis,
  normalizeConstraints,
  rectFromResolution,
  resolveAnchor,
  resolvePositionConstraints,
  resolveSizeConstraints,
  validateConstraints,
} from './constraints.ts';
export type {
  AlignmentSpec,
  AnchorResolution,
  Bounds2D,
  ConstraintKind,
  ConstraintResolution,
  ConstraintRequest,
  ConstraintStrength,
  HorizontalAlign,
  LayoutConstraint,
  LayoutConstraints,
  PositionResolution,
  ResolvedDimension,
  ResponsiveAnchor,
  VerticalAlign,
} from './constraints.ts';

export {
  GOLDEN_RATIO,
  baselinePositions,
  calculateGrid,
  cellOrigin,
  fromGridConfiguration,
  gridArea,
  gridCell,
  mirrorWeights,
  nestedGrid,
  proportionLines,
  snapToBaseline,
  uniformMargin,
  validateGrid,
} from './grid.ts';
export type { GridCalculation, GridCell, GridDefinition, GridSpan, GridTrack, GridType } from './grid.ts';

export {
  alignElements,
  applyAlignment,
  applyDistribution,
  distributeElements,
  orderBoxes,
  resolveAlignmentReference,
} from './alignment.ts';
export type {
  AlignableBox,
  AlignOptions,
  AlignmentAxis,
  AlignmentEdge,
  AlignmentKind,
  AlignmentReference,
  AlignmentReferenceKind,
  AlignmentResult,
  DistributionMode,
  DistributionResult,
  DistributeOptions,
} from './alignment.ts';

export {
  calculateGroupBounds,
  groupBoundsEqual,
  localMatrix,
  nodeBounds,
  reparentPreservingWorld,
  rotateGroup,
  scaleGroup,
  translateGroup,
  worldBounds,
  worldMatrix,
  worldToLocal,
} from './groups.ts';
export type { GroupBoundsResult, GroupChildLike, GroupTransformOptions } from './groups.ts';

export {
  classifyOverlap,
  collisionSeverity,
  detectCollisions,
  isBlockingCollision,
  measureOverflow,
  minimumGap,
  pairKey,
  resolveOverlapIntent,
} from './collision.ts';
export type {
  Collision,
  CollisionBox,
  CollisionElementKind,
  CollisionPolicy,
  CollisionReport,
  CollisionSeverity,
  ContainmentViolation,
  OutOfBounds,
  OverflowExtent,
  OverlapIntent,
  OverlapType,
} from './collision.ts';

export {
  horizontalOffset,
  measureIntrinsicTextWidth,
  measureTextGeometry,
  verticalOffset,
} from './text-geometry.ts';
export type { PlacedTextLine, TextFitPolicy, TextGeometry, TextGeometryRequest, TextSizing } from './text-geometry.ts';

/** Result envelope for the main entry point. */
export interface CalculateLayoutResult {
  readonly report: LayoutReport;
  /** `true` when the layout is complete and error-free. */
  readonly ok: boolean;
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * Calculates the layout of a design document.
 *
 * This is the function the future renderer, editor and export pipeline call. It
 * accepts has a validated document **or** an unvalidated one: structural problems
 * are reported as diagnostics rather than thrown, so a partially-valid document still
 * yields geometry for the elements that do resolve.
 */
export function calculateLayout(document: DesignDocument, options: LayoutOptions = {}): CalculateLayoutResult {
  const report = solveLayout(document, options);
  return Object.freeze({ report, ok: report.ok, diagnostics: report.diagnostics });
}

/** Convenience wrapper: constraints resolution with the standard result shape. */
export function resolveConstraints(request: ConstraintRequest): ConstraintResolution {
  return resolveSizeConstraints(request);
}

/** Convenience wrapper: grid validation + calculation in one call. */
export function gridGeometry(definition: GridDefinition): GridCalculation {
  return calculateGridImpl(definition);
}

/** Counts every node in the tree, including group descendants. */
function countNodes(nodes: readonly SceneNode[]): number {
  let total = 0;
  for (const node of nodes) {
    total += 1;
    if (node.children && node.children.length > 0) total += countNodes(node.children);
  }
  return total;
}

/**
 * Validates final geometry produced by `calculateLayout`.
 *
 * A layout report can be structurally fine and still be unusable: a page with no
 * elements, an element with zero area, a group whose children left the page. This
 * function answers "may this geometry be handed to a renderer?" and lists why not.
 *
 * It deliberately does **not** re-run the pipeline: it validates the numbers that
 * exist. The pipeline already reports the reasons a number is missing.
 */
export function validateLayout(
  document: DesignDocument,
  report: LayoutReport,
  options: { readonly allowEmpty?: boolean; readonly requirePageBounds?: boolean } = {},
): { readonly ok: boolean; readonly diagnostics: readonly Diagnostic[] } {
  const bag = new DiagnosticBag();
  const allowEmpty = options.allowEmpty ?? true;

  if (!report.page || !isFiniteLength(report.page.width) || report.page.width <= 0) {
    bag.error(CODES.LAYOUT_PAGE_INVALID, 'The layout report has no usable page box.', { path: 'report.page' });
  }
  // The report is a flattened, depth-first projection, so its length must equal the
  // number of nodes in the whole tree — not the number of top-level elements. Comparing
  // against the top level rejected every document containing a group.
  const expected = countNodes(document.elements ?? []);
  if (report.elements.length !== expected) {
    bag.error(
      CODES.LAYOUT_UNRESOLVED,
      `The report has ${report.elements.length} element(s) but the document declares ${expected}.`,
      { path: 'report.elements', hint: 'Every declared element must appear in the report, even when unresolved.' },
    );
  }
  if (!allowEmpty && report.elements.length === 0) {
    bag.warning(CODES.LAYOUT_UNRESOLVED, 'The document has no elements.', { path: 'elements' });
  }

  for (const element of report.elements) {
    if (element.unresolved) {
      // An unresolved element has no trustworthy rectangle. The report records why
      // (the pipeline already reported the cause), and validation refuses to certify
      // geometry that a renderer would have to guess at.
      bag.error(CODES.LAYOUT_UNRESOLVED, `Element "${element.id}" has unresolved geometry.`, {
        path: `elements.${element.id}`,
        hint: 'Resolve the layout diagnostics for this element before rendering.',
      });
      continue;
    }
    if (!isFiniteLength(element.bounds.x) || !isFiniteLength(element.bounds.y)) {
      bag.error(CODES.LAYOUT_UNRESOLVED, `Element "${element.id}" has a non-finite origin.`, { path: `elements.${element.id}` });
    }
    if (element.bounds.width < 0 || element.bounds.height < 0) {
      bag.error(CODES.LAYOUT_GEOMETRY_INVALID, `Element "${element.id}" has a negative size.`, { path: `elements.${element.id}` });
    }
    if (element.type !== 'group' && element.bounds.width <= 0 && element.bounds.height <= 0) {
      bag.warning(CODES.LAYOUT_GEOMETRY_INVALID, `Element "${element.id}" has no area and will not be visible.`, {
        path: `elements.${element.id}`,
        hint: 'A zero-size element is valid but renders nothing; check the frame or constraints.',
      });
    }
    if (element.type === 'text' && element.text === undefined) {
      bag.error(CODES.LAYOUT_TEXT_UNMEASURED, `Text element "${element.id}" has no measurement attached.`, {
        path: `elements.${element.id}.text`,
      });
    }
    if (element.parentId !== undefined && !report.elements.some((candidate) => candidate.id === element.parentId)) {
      bag.error(CODES.LAYOUT_DOCUMENT_INVALID, `Element "${element.id}" names parent "${element.parentId}", which is not in the report.`, {
        path: `elements.${element.id}.parentId`,
      });
    }
  }

  if (options.requirePageBounds !== false) {
    for (const entry of report.outOfBounds) {
      bag.warning(CODES.LAYOUT_CONTAINMENT_VIOLATION, `Element "${entry.id}" extends beyond the page.`, {
        path: `elements.${entry.id}`,
        context: { excess: entry.excess },
      });
    }
  }

  for (const violation of report.containmentViolations) {
    bag.error(
      CODES.LAYOUT_CONTAINMENT_VIOLATION,
      `Element "${violation.childId}" leaves its required container "${violation.containerId}".`,
      { path: `elements.${violation.childId}` },
    );
  }

  // Duplicate IDs make every downstream reference ambiguous even when geometry exists.
  const seen = new Set<string>();
  for (const element of report.elements) {
    if (seen.has(element.id)) {
      bag.error(CODES.LAYOUT_DOCUMENT_INVALID, `Element ID "${element.id}" appears more than once in the layout.`, { path: 'report.elements' });
    }
    seen.add(element.id);
  }

  const diagnostics = bag.all;
  return Object.freeze({ ok: !diagnostics.some((diagnostic) => diagnostic.severity === 'error'), diagnostics });
}

/** Bounds of the whole layout: the page, widened to include any element that leaves it. */
export function layoutExtent(report: LayoutReport): Rect {
  let { x, y, width, height } = report.page;
  for (const element of report.elements) {
    if (element.unresolved) continue;
    const left = Math.min(x, element.bounds.x);
    const top = Math.min(y, element.bounds.y);
    const right = Math.max(x + width, element.bounds.x + element.bounds.width);
    const bottom = Math.max(y + height, element.bounds.y + element.bounds.height);
    x = left;
    y = top;
    width = right - left;
    height = bottom - top;
  }
  return Object.freeze({ x, y, width, height });
}

/** Validates a set of layout constraints without resolving them. */
export function checkConstraints(constraints: Parameters<typeof validateConstraints>[0], path?: string): readonly Diagnostic[] {
  return path === undefined ? validateConstraints(constraints) : validateConstraints(constraints, path);
}
