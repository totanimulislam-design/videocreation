/**
 * The layout solving pipeline.
 *
 * ## Execution order (authoritative — this is the order the code runs in)
 *
 * ```
 *  1  validate document input              canvas, unit, node identity
 *  2  resolve page & coordinate spaces     page rect, safe area
 *  3  build the element tree               DFS, declaration order, parent links
 *  4  resolve element sizes                frame / intrinsic / asset / constraints
 *  5  measure text                         typography engine, real metrics
 *  6  resolve local positions              declared transforms
 *  7  apply the document grid              opt-in nodes (`metadata.grid`)
 *  8  compose world matrices & bounds      parent-first, child innermost
 *  9  apply layout overrides               alignment / distribution
 * 10  recompose after overrides            matrices stay consistent with bounds
 * 11  apply responsive adaptation          viewport scaling or anchoring
 * 12  detect collisions & overflow         geometric, intent-aware
 * 13  validate final geometry              finite, non-negative, resolvable
 * 14  produce the renderer-ready result    stable order, frozen output
 * ```
 *
 * Dependencies that force this order, stated once so they are not folklore:
 *
 * - **4 before 5**: a text node's frame constrains its measurement.
 * - **5 before 8**: a content-sized text node's own size *is* the measurement, so
 *   the box must exist before the matrix can place it. Text inside a rotated group
 *   is measured in its local frame and rotated afterwards — that is the rule that
 *   keeps nested text containers consistent.
 * - **7 before 8**: grid placement writes *local* coordinates; it must therefore
 *   happen before the world matrix is composed from them.
 * - **9 after 8**: alignment/distribution are world-space operations and need the
 *   final world boxes. **10** then converts their world deltas back into parent-local
 *   coordinates and recomposes, so a renderer reading `matrix` and a reviewer
 *   reading `bounds` can never disagree.
 * - **11 after 10**: responsive adaptation is presentation, applied to finished
 *   geometry.
 * - **12 after 11**: collisions are tested on what a viewer would see.
 *
 * ## Coordinate model
 *
 * A node's own geometry lives at its local origin: `rect(0, 0, width, height)`. Its
 * `transform` places it inside its parent. The world matrix is
 * `parentWorld · translate(x,y) · rotate(r) · scale(sx,sy)` (see
 * `geometry/transform.ts`). Consequently `transform.x/y` is *not* re-added after the
 * matrix: doing so would double-count the origin, which is the classic group bug this
 * pipeline exists to avoid.
 *
 * ## Determinism
 *
 * Traversal is depth-first in declaration order; every sort has a total comparator;
 * no clock, no randomness. Two solves of the same document produce structurally
 * identical results (asserted by tests).
 */

import { CODES, DiagnosticBag, type Diagnostic } from '../core/diagnostics.ts';
import { boundsOfRects, isFiniteLength, rect, type Point } from '../geometry/rect.ts';
import {
  IDENTITY,
  compose,
  inverseVector,
  matrixFromTransform,
  transformRect,
  type Matrix,
} from '../geometry/transform.ts';
import { MAX_GROUP_DEPTH } from '../schema/limits.ts';
import type { BoxInset, DesignDocument, Rect, SceneNode, Unit } from '../schema/types.ts';
import type { TypographyEngine } from '../typography/engine.ts';

import { alignElements, distributeElements, resolveAlignmentReference } from './alignment.ts';
import { detectCollisions, type Collision, type ContainmentViolation, type OutOfBounds } from './collision.ts';
import {
  resolveAnchor,
  resolveSizeConstraints,
  type LayoutConstraints,
  type ResponsiveAnchor,
} from './constraints.ts';
import { calculateGrid, fromGridConfiguration, gridArea, type GridCalculation } from './grid.ts';
import { measureTextGeometry, type TextGeometry } from './text-geometry.ts';

export interface ResponsiveOptions {
  readonly viewport: { readonly width: number; readonly height: number };
  /** `contain` (default) keeps the aspect ratio, `stretch` fills, `cover` crops. */
  readonly fit?: 'contain' | 'cover' | 'stretch' | 'none';
  /** `scale` (default) scales resolved geometry; `anchor` re-derives from `metadata.anchor`. */
  readonly mode?: 'scale' | 'anchor';
}

export type LayoutOverride =
  | {
      readonly kind: 'align';
      readonly ids: readonly string[];
      readonly align: 'left' | 'center' | 'right' | 'stretch' | 'top' | 'bottom';
      readonly target?: 'page' | 'parent' | 'safe-area' | 'selection' | 'element';
      readonly targetId?: string;
    }
  | {
      readonly kind: 'distribute';
      readonly ids: readonly string[];
      readonly axis: 'horizontal' | 'vertical';
      readonly mode: 'equal-spacing' | 'equal-centers' | 'space-between' | 'space-around' | 'space-evenly' | 'fixed-gap';
      readonly gap?: number;
      /** Distribute inside the page (default) or inside the selection's own bounds. */
      readonly target?: 'page' | 'selection' | 'safe-area';
    };

export interface LayoutOptions {
  /** Typography engine for text measurement. Text nodes are unmeasurable without it. */
  readonly typography?: TypographyEngine;
  /** Unit geometry is reported in. Defaults to the canvas unit; a mismatch is an error. */
  readonly unit?: Unit;
  /** Apply `composition.grid` to nodes that declare `metadata.grid`. Default `true`. */
  readonly applyDocumentGrid?: boolean;
  /** Run collision detection. Default `true`. */
  readonly detectCollisions?: boolean;
  /** Report elements outside the page. Default `true`. */
  readonly detectOutOfBounds?: boolean;
  /** Cap on reported collisions. Default `200`. */
  readonly maxCollisions?: number;
  /** Include `visible: false` nodes in the output (marked invisible). Default `true`. */
  readonly includeInvisible?: boolean;
  /** Responsive adaptation applied after all other geometry. */
  readonly responsive?: ResponsiveOptions;
  /** Per-element constraint overrides, keyed by element ID. */
  readonly constraints?: Readonly<Record<string, LayoutConstraints>>;
  /** Alignment/distribution overrides applied after the grid. */
  readonly overrides?: readonly LayoutOverride[];
}

export interface ElementGeometry {
  readonly id: string;
  readonly type: SceneNode['type'];
  readonly name: string;
  /** World box in page coordinates. */
  readonly bounds: Rect;
  /** The node's own box at its local origin: `(0, 0, width, height)`. */
  readonly localBounds: Rect;
  readonly parentId?: string;
  /** Flattened depth-first index; also the render order. */
  readonly order: number;
  /** Nesting depth; 0 for top-level elements. */
  readonly depth: number;
  readonly matrix: Readonly<Record<'a' | 'b' | 'c' | 'd' | 'e' | 'f', number>>;
  readonly text?: TextGeometry;
  /** Union of the children's world boxes, for groups. */
  readonly groupBounds?: Rect;
  /** True when a group has no measurable child. */
  readonly empty?: boolean;
  readonly visible: boolean;
  readonly locked: boolean;
  /** True when geometry could not be resolved; `bounds` is then a zero rect. */
  readonly unresolved: boolean;
}

export interface GroupGeometry {
  readonly id: string;
  readonly bounds: Rect | undefined;
  readonly childIds: readonly string[];
  readonly depth: number;
}

export interface LayoutSummary {
  readonly elementCount: number;
  readonly resolvedCount: number;
  readonly unresolvedCount: number;
  readonly textCount: number;
  readonly groupCount: number;
  readonly collisionCount: number;
  readonly errorCount: number;
  readonly warningCount: number;
}

export interface LayoutReport {
  readonly ok: boolean;
  /** True when every element resolved. */
  readonly complete: boolean;
  readonly unit: Unit;
  readonly page: Rect;
  readonly safeArea?: Rect;
  readonly elements: readonly ElementGeometry[];
  readonly groups: readonly GroupGeometry[];
  /** Element IDs in render order (depth-first, declaration order). */
  readonly order: readonly string[];
  readonly orderMap: Readonly<Record<string, number>>;
  readonly collisions: readonly Collision[];
  readonly outOfBounds: readonly OutOfBounds[];
  readonly containmentViolations: readonly ContainmentViolation[];
  readonly grid?: GridCalculation;
  readonly responsive?: {
    readonly applied: boolean;
    readonly mode: 'scale' | 'anchor';
    readonly fit: 'contain' | 'cover' | 'stretch' | 'none';
    readonly factorX: number;
    readonly factorY: number;
    /** True when text was scaled instead of re-measured. */
    readonly scaledText: boolean;
  };
  readonly diagnostics: readonly Diagnostic[];
  readonly summary: LayoutSummary;
}

interface SolveNode {
  readonly node: SceneNode;
  readonly parent: SolveNode | undefined;
  readonly depth: number;
  readonly order: number;
  path: string;
  width: number;
  height: number;
  /** Local position inside the parent (in parent-local coordinates). */
  x: number;
  y: number;
  matrix: Matrix;
  bounds: Rect;
  localBounds: Rect;
  text?: TextGeometry;
  groupBounds?: Rect;
  unresolved: boolean;
  empty?: boolean;
  readonly children: SolveNode[];
}

/**
 * Solves layout for one document. Never throws: every problem becomes a diagnostic.
 */
export function solveLayout(document: DesignDocument, options: LayoutOptions = {}): LayoutReport {
  const bag = new DiagnosticBag();
  const includeInvisible = options.includeInvisible ?? true;
  const unit: Unit = (options.unit ?? document?.canvas?.unit ?? 'px') as Unit;

  // ---- 1. Document input -------------------------------------------------
  if (!document || typeof document !== 'object') {
    bag.error(CODES.LAYOUT_DOCUMENT_INVALID, 'A design document is required to calculate layout.', { path: '' });
    return emptyReport(bag, unit);
  }
  if (options.unit !== undefined && document.canvas?.unit !== undefined && options.unit !== document.canvas.unit) {
    bag.error(
      CODES.LAYOUT_UNIT_MISMATCH,
      `Layout unit "${options.unit}" does not match the canvas unit "${document.canvas.unit}".`,
      {
        path: 'canvas.unit',
        hint: 'Request the layout in the document unit, or convert the document. Geometry is never silently rescaled.',
        context: { documentUnit: document.canvas.unit, requestedUnit: options.unit },
      },
    );
  }
  const canvasWidth = document.canvas?.width;
  const canvasHeight = document.canvas?.height;
  if (!isFiniteLength(canvasWidth) || !isFiniteLength(canvasHeight) || canvasWidth <= 0 || canvasHeight <= 0) {
    bag.error(CODES.LAYOUT_PAGE_INVALID, 'Canvas dimensions must be finite and positive.', {
      path: 'canvas',
      context: { width: canvasWidth ?? null, height: canvasHeight ?? null },
    });
    return emptyReport(bag, unit);
  }

  // ---- 2. Page and coordinate spaces ------------------------------------
  const page = rect(0, 0, canvasWidth, canvasHeight);
  const safeArea = resolveSafeArea(document.canvas?.safeArea, page);

  // ---- 3. Element tree ---------------------------------------------------
  const all: SolveNode[] = [];
  const roots: SolveNode[] = [];
  const buildTree = (node: SceneNode, parent: SolveNode | undefined, depth: number): SolveNode => {
    const solveNode: SolveNode = {
      node,
      parent,
      depth,
      order: all.length,
      path: '',
      width: 0,
      height: 0,
      x: 0,
      y: 0,
      matrix: IDENTITY,
      bounds: rect(0, 0, 0, 0),
      localBounds: rect(0, 0, 0, 0),
      unresolved: false,
      children: [],
    };
    all.push(solveNode);
    if (depth > MAX_GROUP_DEPTH) {
      bag.error(CODES.LAYOUT_GROUP_EMPTY, `Group nesting exceeds the supported depth of ${MAX_GROUP_DEPTH}; the subtree was not laid out.`, {
        path: '',
      });
      solveNode.unresolved = true;
      return solveNode;
    }
    if (node.children !== undefined && node.children.length > 0 && node.type !== 'group') {
      // The canonical contract allows children only on groups and the validator rejects
      // anything else, but `calculateLayout` accepts an unvalidated document on purpose.
      // Dropping the subtree silently would make those nodes vanish from the report with
      // no explanation, so the illegal nesting is reported and the subtree is laid out
      // exactly as if the parent were a group.
      const childPath = solveNode.path === '' ? 'elements' : `${solveNode.path}.children`;
      bag.error(CODES.LAYOUT_DOCUMENT_INVALID, `Element "${node.id}" of type "${node.type}" declares children; only groups may nest.`, {
        path: childPath,
        hint: 'Wrap the element in a group, or validate the document with validateDesignPlan first.',
      });
    }
    for (const child of node.children ?? []) {
      if (child === null || typeof child !== 'object') {
        bag.error(CODES.LAYOUT_GEOMETRY_INVALID, `Element "${node.id}" has a non-object child entry.`, { path: '' });
        continue;
      }
      solveNode.children.push(buildTree(child, solveNode, depth + 1));
    }
    return solveNode;
  };
  for (const node of document.elements ?? []) {
    if (node === null || typeof node !== 'object') {
      bag.error(CODES.LAYOUT_GEOMETRY_INVALID, 'elements contains a non-object entry.', { path: 'elements' });
      continue;
    }
    roots.push(buildTree(node, undefined, 0));
  }
  // Paths are derived after the tree exists so they always match declaration order.
  for (const entry of all) {
    const indexes: number[] = [];
    let cursor: SolveNode | undefined = entry;
    while (cursor) {
      const siblings = cursor.parent ? cursor.parent.children : roots;
      indexes.unshift(siblings.indexOf(cursor));
      cursor = cursor.parent;
    }
    entry.path = indexes.reduce(
      (accumulated, position, depth) => (depth === 0 ? `elements[${position}]` : `${accumulated}.children[${position}]`),
      '',
    );
  }

  // Duplicate IDs make every downstream reference ambiguous, so they are reported
  // once, here, before geometry is attached to an ID.
  const seenIds = new Map<string, SolveNode>();
  for (const entry of all) {
    const existing = seenIds.get(entry.node.id);
    if (existing) {
      bag.error(CODES.LAYOUT_DOCUMENT_INVALID, `Element ID "${entry.node.id}" is used more than once; geometry references are ambiguous.`, {
        path: `${entry.path}.id`,
        hint: 'Validate the document with validateDesignPlan before laying it out.',
        context: { firstPath: existing.path },
      });
      entry.unresolved = true;
      continue;
    }
    seenIds.set(entry.node.id, entry);
  }

  // ---- 4/5. Sizes and text measurement ----------------------------------
  const constraintsById = options.constraints ?? {};
  for (const entry of all) {
    resolveNodeSize(entry, document, options, constraintsById[entry.node.id], unit, bag);
  }

  // ---- 6. Local positions -----------------------------------------------
  for (const entry of all) {
    const transform = entry.node.transform;
    if (
      !transform ||
      !isFiniteLength(transform.x) ||
      !isFiniteLength(transform.y) ||
      !isFiniteLength(transform.scaleX) ||
      !isFiniteLength(transform.scaleY) ||
      !isFiniteLength(transform.rotation)
    ) {
      bag.error(CODES.LAYOUT_TRANSFORM_INVALID, `Element "${entry.node.id}" has a missing or non-finite transform.`, {
        path: `${entry.path}.transform`,
      });
      entry.unresolved = true;
      continue;
    }
    if (transform.scaleX === 0 || transform.scaleY === 0) {
      bag.error(CODES.LAYOUT_TRANSFORM_DEGENERATE, `Element "${entry.node.id}" has a zero scale and cannot be rendered.`, {
        path: `${entry.path}.transform.scale`,
      });
      entry.unresolved = true;
      continue;
    }
    entry.x = transform.x;
    entry.y = transform.y;
  }

  // ---- 7. Document grid --------------------------------------------------
  let gridCalculation: GridCalculation | undefined;
  const grid = document.composition?.grid;
  if (options.applyDocumentGrid !== false && grid?.enabled) {
    gridCalculation = calculateGrid(fromGridConfiguration(grid, page));
    if (!gridCalculation.ok) {
      for (const diagnostic of gridCalculation.diagnostics) {
        bag.warning(CODES.LAYOUT_GRID_INVALID, diagnostic.message, { path: 'composition.grid' });
      }
    } else {
      for (const entry of all) {
        const spec = parseGridMetadata(entry.node.metadata);
        if (!spec) continue;
        if (entry.depth > 0) {
          bag.warning(
            CODES.LAYOUT_GRID_OVERFLOW,
            `Element "${entry.node.id}" declares a grid cell but is nested; the document grid applies to top-level elements.`,
            {
              path: `${entry.path}.metadata.grid`,
              hint: 'Use a nested grid explicitly (nestedGrid) for grid placement inside a group.',
            },
          );
          continue;
        }
        const area = gridArea(gridCalculation, spec, `${entry.path}.metadata.grid`);
        if ('diagnostic' in area) {
          bag.warning(CODES.LAYOUT_GRID_OVERFLOW, area.diagnostic.message, {
            path: `${entry.path}.metadata.grid`,
            ...(area.diagnostic.hint === undefined ? {} : { hint: area.diagnostic.hint }),
          });
          continue;
        }
        entry.x = area.bounds.x;
        entry.y = area.bounds.y;
        // Grid placement is authoritative for a node that opted in, including its
        // size — that is what declaring a cell means.
        entry.width = area.bounds.width;
        entry.height = area.bounds.height;
        if (entry.text) {
          bag.warning(
            CODES.LAYOUT_TEXT_UNMEASURED,
            `Text element "${entry.node.id}" was measured against its own frame and then resized by grid placement; the text may no longer fit.`,
            {
              path: `${entry.path}.metadata.grid`,
              hint: 'Remove metadata.grid from text nodes, or set its frame to the cell size.',
            },
          );
        }
      }
    }
  }

  // ---- 8. World composition ---------------------------------------------
  composeWorld(roots, IDENTITY, bag);

  // ---- 9/10. Overrides ---------------------------------------------------
  for (const override of options.overrides ?? []) {
    applyOverride(override, all, page, safeArea, bag);
  }
  if ((options.overrides ?? []).length > 0) {
    // `applyWorldBounds` already wrote each moved node's local position and its
    // stored transform; recomposing keeps bounds and matrices consistent.
    recomposeAfterOverrides(roots);
  }

  // ---- 11. Responsive ----------------------------------------------------
  let responsiveReport: LayoutReport['responsive'];
  if (options.responsive) {
    responsiveReport = applyResponsive(options.responsive, all, page, bag);
  }

  // ---- 12. Collisions ----------------------------------------------------
  let collisions: Collision[] = [];
  let outOfBounds: OutOfBounds[] = [];
  let containmentViolations: ContainmentViolation[] = [];
  if (options.detectCollisions !== false) {
    const report = detectCollisions(
      all
        .filter((entry) => entry.node.type !== 'group' && !entry.unresolved)
        .filter((entry) => includeInvisible || entry.node.visible !== false)
        .map((entry) => ({
          id: entry.node.id,
          bounds: entry.bounds,
          kind: entry.node.type,
          layer: entry.order,
          ...(allowOverlapFrom(entry.node.metadata) === undefined ? {} : { allowOverlapWith: allowOverlapFrom(entry.node.metadata) }),
          ...(entry.node.metadata === undefined ? {} : { metadata: entry.node.metadata }),
          ...(typeof entry.node.metadata?.['container'] === 'string' ? { containerId: entry.node.metadata['container'] as string } : {}),
        })),
      {
        policy: {
          allowedPairs: overlapPairs(document),
          ...(document.composition?.constraints?.allowOverlap === undefined
            ? {}
            : { allowOverlap: document.composition.constraints.allowOverlap }),
          maxReported: options.maxCollisions ?? 200,
        },
        ...(options.detectOutOfBounds === false ? {} : { reference: page }),
        // Every laid-out node can be a declared container, including groups (a card
        // group containing its children is the normal case). `page` and `safe-area`
        // are reserved names for the two document-level boxes, so a node can declare
        // `container: "page"` without an artificial wrapper element.
        containers: new Map([
          ...all.filter((entry) => !entry.unresolved).map((entry) => [entry.node.id, entry.bounds] as const),
          ['page', page] as const,
          ...(safeArea === undefined ? [] : [['safe-area', safeArea] as const]),
        ]),
        ...(safeArea === undefined ? {} : { safeArea }),
      },
    );
    collisions = [...report.collisions];
    outOfBounds = [...report.outOfBounds];
    containmentViolations = [...report.containmentViolations];
    for (const diagnostic of report.diagnostics) {
      if (diagnostic.severity === 'error') {
        bag.error(diagnostic.code as never, diagnostic.message, {
          path: diagnostic.path,
          ...(diagnostic.hint === undefined ? {} : { hint: diagnostic.hint }),
        });
      } else {
        bag.warning(diagnostic.code as never, diagnostic.message, {
          path: diagnostic.path,
          ...(diagnostic.hint === undefined ? {} : { hint: diagnostic.hint }),
        });
      }
    }
  }

  // ---- 13. Final validation ---------------------------------------------
  for (const entry of all) {
    if (entry.unresolved) continue;
    if (
      !isFiniteLength(entry.bounds.x) ||
      !isFiniteLength(entry.bounds.y) ||
      !isFiniteLength(entry.bounds.width) ||
      !isFiniteLength(entry.bounds.height) ||
      !Number.isFinite(entry.matrix.a) ||
      !Number.isFinite(entry.matrix.f)
    ) {
      bag.error(CODES.LAYOUT_UNRESOLVED, `Element "${entry.node.id}" produced non-finite geometry.`, { path: entry.path });
      entry.unresolved = true;
      continue;
    }
    if (entry.width < 0 || entry.height < 0) {
      bag.error(CODES.LAYOUT_GEOMETRY_INVALID, `Element "${entry.node.id}" resolved to a negative size.`, { path: entry.path });
      entry.unresolved = true;
    }
  }

  // ---- 14. Result --------------------------------------------------------
  const elements = all.map((entry) => toElementGeometry(entry));
  const groups = all
    .filter((entry) => entry.node.type === 'group')
    .map((entry) => ({
      id: entry.node.id,
      bounds: entry.groupBounds,
      childIds: entry.children.map((child) => child.node.id),
      depth: entry.depth,
    }));
  const diagnostics = bag.all;
  const errorCount = diagnostics.filter((diagnostic) => diagnostic.severity === 'error').length;
  const warningCount = diagnostics.length - errorCount;
  const unresolvedCount = elements.filter((entry) => entry.unresolved).length;
  const orderMap: Record<string, number> = {};
  elements.forEach((entry, index) => {
    orderMap[entry.id] = index;
  });

  return Object.freeze({
    ok: errorCount === 0 && unresolvedCount === 0,
    complete: unresolvedCount === 0,
    unit,
    page,
    ...(safeArea === undefined ? {} : { safeArea }),
    elements: Object.freeze(elements),
    groups: Object.freeze(groups.map((group) => Object.freeze(group))),
    order: Object.freeze(elements.map((entry) => entry.id)),
    orderMap: Object.freeze(orderMap),
    collisions: Object.freeze(collisions),
    outOfBounds: Object.freeze(outOfBounds),
    containmentViolations: Object.freeze(containmentViolations),
    ...(gridCalculation === undefined ? {} : { grid: gridCalculation }),
    ...(responsiveReport === undefined ? {} : { responsive: responsiveReport }),
    diagnostics,
    summary: Object.freeze({
      elementCount: elements.length,
      resolvedCount: elements.length - unresolvedCount,
      unresolvedCount,
      textCount: elements.filter((entry) => entry.type === 'text').length,
      groupCount: groups.length,
      collisionCount: collisions.length,
      errorCount,
      warningCount,
    }),
  });
}

/** Resolves one node's local size. Extracted so the pipeline reads top-down. */
function resolveNodeSize(
  entry: SolveNode,
  document: DesignDocument,
  options: LayoutOptions,
  constraints: LayoutConstraints | undefined,
  unit: Unit,
  bag: DiagnosticBag,
): void {
  const { node, path } = entry;
  const frame = node.geometry;

  if (node.type === 'group') {
    if (!node.children || node.children.length === 0) {
      bag.warning(CODES.LAYOUT_GROUP_EMPTY, `Group "${node.id}" has no children; it has no geometry.`, { path: `${path}.children` });
    }
    return;
  }

  // Size constraints override the declared frame when supplied.
  let frameWidth = frame?.width;
  let frameHeight = frame?.height;
  if (constraints !== undefined && Object.keys(constraints).length > 0) {
    const resolution = resolveSizeConstraints({
      constraints,
      ...(frameWidth === undefined && frameHeight === undefined
        ? {}
        : { intrinsic: { ...(frameWidth === undefined ? {} : { width: frameWidth }), ...(frameHeight === undefined ? {} : { height: frameHeight }) } }),
      path,
    });
    for (const diagnostic of resolution.diagnostics) {
      if (diagnostic.severity === 'error') {
        bag.error(diagnostic.code as never, diagnostic.message, {
          path: diagnostic.path,
          ...(diagnostic.hint === undefined ? {} : { hint: diagnostic.hint }),
        });
      } else {
        bag.warning(diagnostic.code as never, diagnostic.message, { path: diagnostic.path });
      }
    }
    if (resolution.status === 'invalid') {
      entry.unresolved = true;
      return;
    }
    if (resolution.status === 'conflict') entry.unresolved = true;
    frameWidth = resolution.width.value;
    frameHeight = resolution.height.value;
  }

  if (node.type === 'text') {
    if (!node.text || typeof node.text.content !== 'string') {
      bag.error(CODES.LAYOUT_GEOMETRY_MISSING, `Text element "${node.id}" has no text block.`, { path: `${path}.text` });
      entry.unresolved = true;
      return;
    }
    if (!options.typography) {
      bag.error(CODES.LAYOUT_TEXT_UNMEASURED, `Text element "${node.id}" cannot be measured: no typography engine was supplied.`, {
        path: `${path}.text`,
        hint: 'Pass `{ typography }` from createTypographyEngine(); text is never estimated from character counts.',
      });
      entry.unresolved = true;
      entry.width = frameWidth ?? 0;
      entry.height = frameHeight ?? 0;
      return;
    }
    const padding = paddingFromMetadata(node.metadata);
    const text = measureTextGeometry(
      {
        id: node.id,
        content: node.text.content,
        typography: node.text.typography,
        ...(node.text.language === undefined ? {} : { language: node.text.language }),
        ...(node.text.direction === undefined ? {} : { direction: node.text.direction }),
        ...(frameWidth === undefined || frameHeight === undefined
          ? {}
          : { frame: { width: frameWidth, height: frameHeight } }),
        ...(padding === undefined ? {} : { padding }),
        ...textPolicyFromMetadata(node.metadata, constraints),
        unit,
        path: `${path}.text`,
      },
      options.typography,
    );
    entry.text = text;
    emitDiagnostics(text.diagnostics, bag);
    // A content-sized text box takes its measured size; a fixed frame keeps the
    // declared size (validated for non-positivity below).
    entry.width = text.sizing === 'content' ? text.box.width : (frameWidth ?? text.box.width);
    entry.height = text.box.height;
    entry.unresolved = text.status === 'unmeasured';
    return;
  }

  if (node.type === 'image') {
    const asset = (document.assets ?? []).find((candidate) => candidate.id === node.assetId);
    const assetWidth = asset?.width;
    const assetHeight = asset?.height;
    const hasFrame = isFiniteLength(frameWidth) && isFiniteLength(frameHeight) && (frameWidth ?? 0) > 0 && (frameHeight ?? 0) > 0;
    if (hasFrame) {
      entry.width = frameWidth as number;
      entry.height = frameHeight as number;
      return;
    }
    if (isFiniteLength(assetWidth) && isFiniteLength(assetHeight) && assetWidth > 0 && assetHeight > 0) {
      // Intrinsic asset pixels are used *only* when the asset declares them.
      entry.width = assetWidth;
      entry.height = assetHeight;
      return;
    }
    bag.error(CODES.LAYOUT_ASSET_DIMENSIONS_UNRESOLVED, `Image element "${node.id}" has no frame and its asset declares no intrinsic dimensions.`, {
      path: `${path}.geometry`,
      hint: 'Declare geometry.width/height, or asset.width/height on the raster asset.',
      context: { assetId: node.assetId ?? null },
    });
    entry.unresolved = true;
    return;
  }

  // shapes and paths
  if (frame === undefined || !isFiniteLength(frameWidth) || !isFiniteLength(frameHeight)) {
    bag.error(CODES.LAYOUT_GEOMETRY_MISSING, `Element "${node.id}" (${node.type}) has no measurable geometry.`, {
      path: `${path}.geometry`,
      hint: 'Shape, path, image and text nodes need geometry; only groups derive theirs from children.',
    });
    entry.unresolved = true;
    return;
  }
  const widthValue = frameWidth as number;
  const heightValue = frameHeight as number;
  if (widthValue < 0 || heightValue < 0) {
    // A negative extent cannot be rendered and cannot be normalised without
    // changing the author's intent, so the geometry is unresolved.
    bag.error(CODES.LAYOUT_GEOMETRY_INVALID, `Element "${node.id}" has a negative size (${widthValue}×${heightValue}).`, {
      path: `${path}.geometry`,
      hint: 'Negative extents are not representable; the rect is unknown rather than silently inverted.',
    });
    entry.unresolved = true;
  } else if (widthValue === 0 || heightValue === 0) {
    // Zero is a *known* size that happens to draw nothing — resolved, with a warning.
    bag.warning(CODES.LAYOUT_GEOMETRY_INVALID, `Element "${node.id}" has a zero extent (${widthValue}×${heightValue}) and will not be visible.`, {
      path: `${path}.geometry`,
    });
  }
  entry.width = widthValue;
  entry.height = heightValue;
}

/**
 * Composes world matrices and bounds, parent first.
 *
 * A node's local box is `(0, 0, width, height)`; its transform maps that box into
 * the parent's space. Groups take the union of their children's world boxes, which
 * is why they are processed after their children.
 */
function composeWorld(roots: readonly SolveNode[], parentMatrix: Matrix, bag: DiagnosticBag): void {
  const visit = (entry: SolveNode, parent: Matrix): void => {
    const transform = entry.node.transform ?? { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 };
    // The resolved local position wins over the declared one: constraints, grid
    // placement and overrides all write `entry.x/entry.y`, and a matrix built from
    // the stale declared `transform.x/y` would put the element somewhere else than
    // its reported bounds.
    const local = matrixFromTransform({ ...transform, x: entry.x, y: entry.y });
    // `local` is applied first, then the parent chain: `compose(local, parent)`.
    entry.matrix = compose(local, parent);
    entry.localBounds = rect(0, 0, entry.width, entry.height);

    if (entry.node.type === 'group') {
      for (const child of entry.children) visit(child, entry.matrix);
      const childBounds = entry.children.filter((child) => !child.unresolved).map((child) => child.bounds);
      const union = boundsOfRects(childBounds);
      if (union) {
        entry.groupBounds = union;
        entry.bounds = union;
      } else {
        entry.empty = true;
        entry.unresolved = true;
        entry.bounds = rect(0, 0, 0, 0);
        bag.warning(CODES.LAYOUT_GROUP_EMPTY, `Group "${entry.node.id}" has no measurable child; its bounds are unresolved.`, {
          path: entry.path,
        });
      }
      return;
    }

    // Children on a non-group node are invalid (reported while the tree was built), but
    // they must still receive geometry: silently dropping a subtree is worse than
    // laying out something the schema does not admit.
    for (const child of entry.children) visit(child, entry.matrix);

    entry.bounds = transformRect(entry.matrix, entry.localBounds);
  };

  for (const root of roots) visit(root, parentMatrix);
}

/**
 * Re-composes after overrides moved world boxes.
 *
 * An override is expressed in world space, but the scene stores a parent-local
 * transform. The world delta is therefore converted into the parent's local space
 * (`inverse(parentMatrix)` applied to the delta *vector*), added to the node's local
 * position, and the tree is recomposed. Recomposing — rather than patching
 * matrices — keeps every derived value (bounds, group unions) consistent.
 */
function recomposeAfterOverrides(roots: readonly SolveNode[]): void {
  const visit = (entry: SolveNode, parent: Matrix): void => {
    const declared = entry.node.transform ?? { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 };
    const local = matrixFromTransform({ ...declared, x: entry.x, y: entry.y });
    entry.matrix = compose(local, parent);
    entry.localBounds = rect(0, 0, entry.width, entry.height);
    if (entry.node.type === 'group') {
      for (const child of entry.children) visit(child, entry.matrix);
      const union = boundsOfRects(entry.children.filter((child) => !child.unresolved).map((child) => child.bounds));
      if (union) {
        entry.groupBounds = union;
        entry.bounds = union;
      }
      return;
    }
    entry.bounds = transformRect(entry.matrix, entry.localBounds);
    for (const child of entry.children) visit(child, entry.matrix);
  };
  for (const root of roots) visit(root, IDENTITY);
}

/** Applies one alignment/distribution override to world boxes. */
function applyOverride(
  override: LayoutOverride,
  all: readonly SolveNode[],
  page: Rect,
  safeArea: Rect | undefined,
  bag: DiagnosticBag,
): void {
  const nodes = override.ids
    .map((id) => all.find((entry) => entry.node.id === id))
    .filter((entry): entry is SolveNode => entry !== undefined);
  if (nodes.length === 0) {
    bag.warning(CODES.LAYOUT_ALIGN_EMPTY_SELECTION, 'A layout override names no resolvable element.', { path: 'overrides' });
    return;
  }

  const boxes = nodes.map((entry) => ({ id: entry.node.id, bounds: entry.bounds }));

  if (override.kind === 'align') {
    const kind =
      override.target === 'page'
        ? 'page'
        : override.target === 'safe-area'
          ? 'safe-area'
          : override.target === 'selection'
            ? 'selection'
            : override.target === 'element'
              ? 'element'
              : 'parent';
    const parent = nodes[0]?.parent === undefined
      ? page
      : rect(nodes[0].parent.bounds.x, nodes[0].parent.bounds.y, nodes[0].parent.bounds.width, nodes[0].parent.bounds.height);
    const reference = resolveAlignmentReference(kind, {
      boxes,
      page,
      ...(safeArea === undefined ? {} : { safeArea }),
      parent,
      ...(override.targetId === undefined ? {} : { elementId: override.targetId }),
      ...(override.targetId === undefined
        ? {}
        : { elementBounds: all.find((entry) => entry.node.id === override.targetId)?.bounds }),
    });
    if ('diagnostic' in reference) {
      bag.warning(CODES.LAYOUT_UNRESOLVED, reference.diagnostic.message, { path: 'overrides' });
      return;
    }
    const result = alignElements(boxes, { kind: override.align, reference: reference.bounds });
    applyWorldBounds(nodes, result.offsets);
    for (const diagnostic of result.diagnostics) {
      bag.warning(diagnostic.code as never, diagnostic.message, { path: 'overrides' });
    }
    return;
  }

  const range = override.target === 'selection' ? (boundsOfRects(boxes.map((box) => box.bounds)) ?? page) : override.target === 'safe-area' && safeArea ? safeArea : page;
  const result = distributeElements(boxes, {
    mode: override.mode,
    axis: override.axis,
    range,
    ...(override.gap === undefined ? {} : { gap: override.gap }),
  });
  applyWorldBounds(nodes, result.offsets);
  for (const diagnostic of result.diagnostics) {
    if (diagnostic.severity === 'error') bag.error(diagnostic.code as never, diagnostic.message, { path: 'overrides' });
    else bag.warning(diagnostic.code as never, diagnostic.message, { path: 'overrides' });
  }
}

/** Writes a world delta back into each node's parent-local position. */
function applyWorldBounds(nodes: readonly SolveNode[], offsets: readonly { id: string; dx: number; dy: number }[]): void {
  for (const node of nodes) {
    const offset = offsets.find((candidate) => candidate.id === node.node.id);
    if (!offset) continue;
    if (offset.dx === 0 && offset.dy === 0) continue;
    if (node.parent === undefined) {
      node.x += offset.dx;
      node.y += offset.dy;
    } else {
      const local = inverseVector(node.parent.matrix, { x: offset.dx, y: offset.dy });
      if (!local) continue;
      node.x += local.x;
      node.y += local.y;
    }
    // The scene's transform is the source of truth a renderer reads; keep it in
    // step so `matrix` (derived from it) matches the moved bounds.
    (node.node.transform as { x: number; y: number }).x = node.x;
    (node.node.transform as { x: number; y: number }).y = node.y;
  }
}

/** Responsive adaptation. */
function applyResponsive(
  options: ResponsiveOptions,
  all: readonly SolveNode[],
  page: Rect,
  bag: DiagnosticBag,
): NonNullable<LayoutReport['responsive']> {
  const mode = options.mode ?? 'scale';
  const fit = options.fit ?? 'contain';
  const viewport = options.viewport;
  if (!isFiniteLength(viewport?.width) || !isFiniteLength(viewport?.height) || viewport.width <= 0 || viewport.height <= 0) {
    bag.error(CODES.LAYOUT_CONFIG_INVALID, 'A responsive viewport needs positive finite dimensions.', { path: 'responsive.viewport' });
    return Object.freeze({ applied: false, mode, fit, factorX: 1, factorY: 1, scaledText: false });
  }
  const ratioX = viewport.width / page.width;
  const ratioY = viewport.height / page.height;

  if (fit === 'none') {
    return Object.freeze({ applied: false, mode, fit, factorX: 1, factorY: 1, scaledText: false });
  }

  if (mode === 'scale') {
    const factorX = fit === 'stretch' ? ratioX : fit === 'cover' ? Math.max(ratioX, ratioY) : Math.min(ratioX, ratioY);
    const factorY = fit === 'stretch' ? ratioY : factorX;
    for (const entry of all) {
      entry.bounds = rect(entry.bounds.x * factorX, entry.bounds.y * factorY, entry.bounds.width * factorX, entry.bounds.height * factorY);
      if (entry.groupBounds) {
        entry.groupBounds = rect(
          entry.groupBounds.x * factorX,
          entry.groupBounds.y * factorY,
          entry.groupBounds.width * factorX,
          entry.groupBounds.height * factorY,
        );
      }
    }
    return Object.freeze({ applied: true, mode, fit, factorX, factorY, scaledText: true });
  }

  let anchored = 0;
  const viewportRect = rect(0, 0, viewport.width, viewport.height);
  for (const entry of all) {
    const anchor = anchorFromMetadata(entry.node.metadata);
    if (!anchor) continue;
    const resolved = resolveAnchor(anchor, { width: entry.bounds.width, height: entry.bounds.height }, viewportRect, `${entry.path}.metadata.anchor`);
    if (resolved.diagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
      for (const diagnostic of resolved.diagnostics) {
        bag.warning(CODES.LAYOUT_RESPONSIVE_ANCHOR_INVALID, diagnostic.message, { path: `${entry.path}.metadata.anchor` });
      }
      continue;
    }
    entry.bounds = rect(
      resolved.x ?? entry.bounds.x,
      resolved.y ?? entry.bounds.y,
      resolved.width ?? entry.bounds.width,
      resolved.height ?? entry.bounds.height,
    );
    anchored += 1;
  }
  if (anchored === 0) {
    bag.warning(CODES.LAYOUT_RESPONSIVE_UNRESOLVED, 'Responsive anchor mode found no element declaring metadata.anchor.', {
      path: 'responsive',
      hint: 'Declare `metadata.anchor` as "left:40,top:0" (or any subset of left/right/top/bottom/width/height).',
    });
  }
  return Object.freeze({ applied: anchored > 0, mode, fit, factorX: ratioX, factorY: ratioY, scaledText: false });
}

function toElementGeometry(entry: SolveNode): ElementGeometry {
  return Object.freeze({
    id: entry.node.id,
    type: entry.node.type,
    name: entry.node.name,
    bounds: entry.bounds,
    localBounds: entry.localBounds,
    ...(entry.parent === undefined ? {} : { parentId: entry.parent.node.id }),
    order: entry.order,
    depth: entry.depth,
    matrix: Object.freeze({ a: entry.matrix.a, b: entry.matrix.b, c: entry.matrix.c, d: entry.matrix.d, e: entry.matrix.e, f: entry.matrix.f }),
    ...(entry.text === undefined ? {} : { text: entry.text }),
    ...(entry.groupBounds === undefined ? {} : { groupBounds: entry.groupBounds }),
    ...(entry.empty === undefined ? {} : { empty: entry.empty }),
    visible: entry.node.visible !== false,
    locked: entry.node.locked === true,
    unresolved: entry.unresolved,
  });
}

function emitDiagnostics(diagnostics: readonly Diagnostic[], bag: DiagnosticBag): void {
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity === 'error') {
      bag.error(diagnostic.code as never, diagnostic.message, {
        path: diagnostic.path,
        ...(diagnostic.hint === undefined ? {} : { hint: diagnostic.hint }),
        ...(diagnostic.context === undefined ? {} : { context: diagnostic.context }),
      });
    } else {
      bag.warning(diagnostic.code as never, diagnostic.message, {
        path: diagnostic.path,
        ...(diagnostic.hint === undefined ? {} : { hint: diagnostic.hint }),
        ...(diagnostic.context === undefined ? {} : { context: diagnostic.context }),
      });
    }
  }
}

/** `metadata.grid` → `"columnStart,rowStart,columnSpan,rowSpan"`. */
export function parseGridMetadata(
  metadata: Readonly<Record<string, string | number | boolean>> | undefined,
): { columnStart: number; columnSpan: number; rowStart: number; rowSpan: number } | undefined {
  const raw = metadata?.['grid'];
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
  const parts = raw.split(',').map((part) => Number.parseInt(part.trim(), 10));
  if (parts.length === 0 || parts.some((part) => !Number.isInteger(part) || part < 0)) return undefined;
  const columnStart = parts[0] ?? 0;
  const rowStart = parts[1] ?? 0;
  const columnSpan = parts[2] ?? 1;
  const rowSpan = parts[3] ?? 1;
  return { columnStart, columnSpan: Math.max(1, columnSpan), rowStart, rowSpan: Math.max(1, rowSpan) };
}

/** `metadata.allowOverlapWith: "a,b"` → `['a','b']`. */
function allowOverlapFrom(
  metadata: Readonly<Record<string, string | number | boolean>> | undefined,
): readonly string[] | undefined {
  const raw = metadata?.['allowOverlapWith'];
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
  const ids = raw.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  return ids.length === 0 ? undefined : ids;
}

/**
 * Text policy from node metadata.
 *
 * `metadata.textFit`: `report` (default) | `shrink` | `clip`.
 * `metadata.textVerticalAlign`: `top` | `center` | `bottom`.
 * `metadata.minFontSize`: numeric lower bound for `shrink`.
 *
 * Metadata is the schema's extension point for per-node keys; using it keeps the
 * canonical scene node unchanged (no second schema). Unknown values are ignored.
 */
function textPolicyFromMetadata(
  metadata: Readonly<Record<string, string | number | boolean>> | undefined,
  constraints: LayoutConstraints | undefined,
): { fitPolicy?: 'report' | 'shrink' | 'clip'; verticalAlign?: 'top' | 'center' | 'bottom'; minFontSize?: number; maxLines?: number } {
  const fit = metadata?.['textFit'];
  const vertical = metadata?.['textVerticalAlign'];
  const minFontSize = metadata?.['minFontSize'];
  const maxLines = metadata?.['maxLines'];
  void constraints;
  return {
    ...(fit === 'shrink' || fit === 'clip' || fit === 'report' ? { fitPolicy: fit } : {}),
    ...(vertical === 'top' || vertical === 'center' || vertical === 'bottom' ? { verticalAlign: vertical } : {}),
    ...(typeof minFontSize === 'number' && Number.isFinite(minFontSize) && minFontSize > 0 ? { minFontSize } : {}),
    ...(typeof maxLines === 'number' && Number.isInteger(maxLines) && maxLines > 0 ? { maxLines } : {}),
  };
}

/**
 * Text padding from metadata: `padding: 24` (uniform) or the per-side keys
 * `paddingTop`, `paddingRight`, `paddingBottom`, `paddingLeft`.
 */
function paddingFromMetadata(
  metadata: Readonly<Record<string, string | number | boolean>> | undefined,
): BoxInset | undefined {
  if (!metadata) return undefined;
  const uniform = metadata['padding'];
  const read = (key: string): number => {
    const value = metadata[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  };
  if (typeof uniform === 'number' && Number.isFinite(uniform)) {
    const value = Math.max(0, uniform);
    return Object.freeze({ top: value, right: value, bottom: value, left: value });
  }
  const sides = { top: read('paddingTop'), right: read('paddingRight'), bottom: read('paddingBottom'), left: read('paddingLeft') };
  if (sides.top === 0 && sides.right === 0 && sides.bottom === 0 && sides.left === 0) return undefined;
  return Object.freeze({
    top: Math.max(0, sides.top),
    right: Math.max(0, sides.right),
    bottom: Math.max(0, sides.bottom),
    left: Math.max(0, sides.left),
  });
}

/** `metadata.anchor: "left:40,right:40,top:0,height:200"`. */
function anchorFromMetadata(
  metadata: Readonly<Record<string, string | number | boolean>> | undefined,
): ResponsiveAnchor | undefined {
  const raw = metadata?.['anchor'];
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
  const anchor: { left?: number; right?: number; top?: number; bottom?: number; width?: number; height?: number } = {};
  for (const part of raw.split(',')) {
    const [key, value] = part.split(':').map((token) => token.trim());
    if (key === undefined || value === undefined) continue;
    const numeric = Number.parseFloat(value);
    if (!Number.isFinite(numeric)) continue;
    if (key === 'left') anchor.left = numeric;
    else if (key === 'right') anchor.right = numeric;
    else if (key === 'top') anchor.top = numeric;
    else if (key === 'bottom') anchor.bottom = numeric;
    else if (key === 'width') anchor.width = numeric;
    else if (key === 'height') anchor.height = numeric;
  }
  return Object.keys(anchor).length === 0 ? undefined : anchor;
}

function overlapPairs(document: DesignDocument): Set<string> {
  const pairs = new Set<string>();
  for (const pair of document.composition?.constraints?.allowedOverlapPairs ?? []) {
    const [a, b] = pair;
    if (typeof a !== 'string' || typeof b !== 'string') continue;
    pairs.add(a < b ? `${a}|${b}` : `${b}|${a}`);
  }
  return pairs;
}

function resolveSafeArea(inset: BoxInset | undefined, page: Rect): Rect | undefined {
  if (!inset) return undefined;
  if (![inset.top, inset.right, inset.bottom, inset.left].every((value) => isFiniteLength(value) && value >= 0)) return undefined;
  const width = page.width - inset.left - inset.right;
  const height = page.height - inset.top - inset.bottom;
  if (width <= 0 || height <= 0) return undefined;
  return rect(page.x + inset.left, page.y + inset.top, width, height);
}

function emptyReport(bag: DiagnosticBag, unit: Unit): LayoutReport {
  const diagnostics = bag.all;
  const errorCount = diagnostics.filter((diagnostic) => diagnostic.severity === 'error').length;
  return Object.freeze({
    ok: false,
    complete: false,
    unit,
    page: rect(0, 0, 0, 0),
    elements: Object.freeze([]),
    groups: Object.freeze([]),
    order: Object.freeze([]),
    orderMap: Object.freeze({}),
    collisions: Object.freeze([]),
    outOfBounds: Object.freeze([]),
    containmentViolations: Object.freeze([]),
    diagnostics,
    summary: Object.freeze({
      elementCount: 0,
      resolvedCount: 0,
      unresolvedCount: 0,
      textCount: 0,
      groupCount: 0,
      collisionCount: 0,
      errorCount,
      warningCount: diagnostics.length - errorCount,
    }),
  });
}

/** Point helper re-exported for consumers building geometry by hand. */
export type { Point };
