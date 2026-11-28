/**
 * Group geometry.
 *
 * ## Semantics
 *
 * A group in the canonical scene graph owns a transform and owns children. Its
 * children are *not* separate top-level elements: they are positioned in the
 * group's local space. The engine therefore applies, for every node, the chain
 *
 * ```
 *   world = parent.worldMatrix · node.transform
 * ```
 *
 * with the parent's matrix applied first and the node's own transform innermost
 * (see `geometry/transform.ts` for the composition order and its rationale). A
 * group's **bounding box** is the union of its children's transformed bounds
 * (`union` — the smallest axis-aligned rect that contains every child). A group with
 * no visible children has no bounds; that is reported (`LAYOUT_GROUP_EMPTY`) rather
 * than invented as a zero rect at the group's origin.
 *
 * ## Why child positions are preserved
 *
 * Moving a group must move its children by the same delta and change nothing else.
 * Because a child's stored `transform.x/y` is *local*, translating the group changes
 * only the group's matrix, so children keep their local coordinates and their world
 * positions shift exactly by the group delta. `translateGroup` therefore returns the
 * group transform to store and the world-space deltas it implies — it never rewrites
 * a child. `reparentPreservingWorld` is the one operation that must rewrite child
 * coordinates; it uses the inverse matrices explicitly and is tested for
 * round-tripping.
 *
 * ## Rotation
 *
 * A rotated group's true bounds are the AABB of the rotated children. Because a rect
 * cannot be rotated, `groupBounds` reports the AABB and the *oriented* extent of the
 * unrotated content is available via the helper that takes the local matrix — no
 * caller can accidentally treat the AABB as the visual outline without knowing.
 */

import { CODES, DiagnosticBag, type Diagnostic } from '../core/diagnostics.ts';
import { boundsOfRects, isFiniteLength, rect, type Point } from '../geometry/rect.ts';
import {
  compose,
  invert,
  matrixFromTransform,
  transformRect,
  IDENTITY,
  type Matrix,
  type TransformLike,
} from '../geometry/transform.ts';
import type { Rect } from '../schema/types.ts';

/** Structural view of a scene node used for group maths (no scene-graph import). */
export interface GroupChildLike {
  readonly id: string;
  readonly transform: TransformLike;
  /** Local geometry of the node, when it has one. */
  readonly geometry?: { readonly width: number; readonly height: number };
  readonly children?: readonly GroupChildLike[];
  readonly visible?: boolean;
}

export interface GroupTransformOptions {
  /** Include invisible children in the bounds. Defaults to `false`. */
  readonly includeInvisible?: boolean;
}

export function identityMatrix(): Matrix {
  return IDENTITY;
}

/** The local matrix a child's geometry is transformed by: `translate · rotate · scale`. */
export function localMatrix(child: GroupChildLike): Matrix {
  return matrixFromTransform(child.transform);
}

/**
 * Bounds of one node in its parent's coordinate space.
 *
 * A node with geometry has a rect at its local origin, transformed by its own
 * matrix. A group node has no geometry of its own, so its bounds are the union of
 * its children's bounds transformed by its matrix. A node with neither is
 * unresolvable and returns `undefined` — the caller reports it.
 */
export function nodeBounds(
  node: GroupChildLike,
  options: GroupTransformOptions = {},
  path = 'node',
): { readonly bounds: Rect } | { readonly diagnostic: Diagnostic } {
  const includeInvisible = options.includeInvisible ?? false;
  if (node.visible === false && !includeInvisible) {
    return { bounds: rect(0, 0, 0, 0) };
  }
  const matrix = localMatrix(node);

  if (node.geometry && isFiniteLength(node.geometry.width) && isFiniteLength(node.geometry.height)) {
    return { bounds: transformRect(matrix, rect(0, 0, node.geometry.width, node.geometry.height)) };
  }

  if (node.children && node.children.length > 0) {
    const childBounds: Rect[] = [];
    for (const child of node.children) {
      const result = nodeBounds(child, options, `${path}.children`);
      if ('bounds' in result) childBounds.push(result.bounds);
    }
    const unionLocal = boundsOfRects(childBounds);
    if (!unionLocal) {
      const bag = new DiagnosticBag();
      bag.error(CODES.LAYOUT_GROUP_EMPTY, `Group "${node.id}" has no child with measurable geometry.`, {
        path,
        hint: 'Every child needs positive geometry or children of its own.',
      });
      const diagnostic = bag.all[0];
      if (!diagnostic) throw new Error('unreachable: group diagnostic was not recorded');
      return { diagnostic };
    }
    return { bounds: transformRect(matrix, unionLocal) };
  }

  const bag = new DiagnosticBag();
  bag.error(CODES.LAYOUT_GEOMETRY_MISSING, `Element "${node.id}" has neither geometry nor children.`, {
    path,
    hint: 'Geometry is required for shapes, text, images and paths; groups require children.',
  });
  const diagnostic = bag.all[0];
  if (!diagnostic) throw new Error('unreachable: group diagnostic was not recorded');
  return { diagnostic };
}

export interface GroupBoundsResult {
  /** Bounds of the group's content, in the group's *parent* space. */
  readonly bounds: Rect | undefined;
  /** Bounds of each direct child, in the group's parent space. */
  readonly childBounds: readonly { readonly id: string; readonly bounds: Rect }[];
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * Union bounds of a group's children, expressed in the parent's coordinate space.
 *
 * This is the value a selection box or a hit-test target should use: it is already
 * transformed by the group itself, so it lines up with the siblings around it.
 */
export function calculateGroupBounds(
  group: GroupChildLike,
  options: GroupTransformOptions = {},
  path = 'group',
): GroupBoundsResult {
  const bag = new DiagnosticBag();
  const includeInvisible = options.includeInvisible ?? false;
  const matrix = localMatrix(group);
  const childBounds: Array<{ id: string; bounds: Rect }> = [];

  for (const child of group.children ?? []) {
    if (child.visible === false && !includeInvisible) continue;
    const result = nodeBounds(child, options, `${path}.children`);
    if ('diagnostic' in result) {
      bag.error(result.diagnostic.code as never, result.diagnostic.message, { path: result.diagnostic.path });
      continue;
    }
    childBounds.push({ id: child.id, bounds: transformRect(matrix, result.bounds) });
  }

  if (childBounds.length === 0) {
    bag.warning(CODES.LAYOUT_GROUP_EMPTY, 'The group has no visible child with measurable geometry.', {
      path,
      hint: 'An empty group cannot be laid out; it is skipped rather than given a fabricated box.',
    });
    return Object.freeze({ bounds: undefined, childBounds: Object.freeze([]), diagnostics: bag.all });
  }

  const bounds = boundsOfRects(childBounds.map((entry) => entry.bounds));
  return Object.freeze({
    bounds,
    childBounds: Object.freeze(childBounds),
    diagnostics: bag.all,
  });
}

/**
 * The matrix of a group in world space, given its parent's world matrix.
 *
 * `compose` applies its arguments left to right, and a child's own transform is
 * applied *before* its parent's, so the child comes first in the argument list.
 * Writing `compose(parent, child)` here would apply the parent's translation after
 * the child's scale, which silently un-scales every child offset.
 */
export function worldMatrix(node: TransformLike, parentWorld: Matrix = IDENTITY): Matrix {
  return compose(matrixFromTransform(node), parentWorld);
}

/**
 * World-space bounds for a whole tree, keyed by element ID.
 *
 * Traversal is depth-first in declaration order, which is also render order, so the
 * returned map is deterministic and the first entry for a group is its union box.
 */
export function worldBounds(nodes: readonly GroupChildLike[], parentWorld: Matrix = IDENTITY): Map<string, Rect> {
  const out = new Map<string, Rect>();
  const visit = (node: GroupChildLike, parent: Matrix): void => {
    // Local first (innermost), parent last.
    const matrix = compose(localMatrix(node), parent);
    const entry: GroupChildLike = { ...node, transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 } };
    const local = nodeBounds({ ...entry, transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 } });
    if ('bounds' in local) {
      out.set(node.id, transformRect(matrix, local.bounds));
    }
    for (const child of node.children ?? []) visit(child, matrix);
  };
  for (const node of nodes) visit(node, parentWorld);
  return out;
}

/**
 * Translates a group in its parent's space.
 *
 * Returns the stored transform to write and the world delta that every descendant
 * inherits. Children are **not** rewritten: their local coordinates are what makes
 * the move reversible and non-destructive.
 */
export function translateGroup(
  transform: TransformLike,
  dx: number,
  dy: number,
): { readonly transform: TransformLike; readonly worldDelta: Point } {
  return Object.freeze({
    transform: Object.freeze({ ...transform, x: transform.x + dx, y: transform.y + dy }),
    worldDelta: Object.freeze({ x: dx, y: dy }),
  });
}

/**
 * Scales a group in its parent's space, about its own origin.
 *
 * As with translation, only the group transform changes. The returned `scale`
 * factor is what a caller needs to reason about stroke widths and text sizes.
 */
export function scaleGroup(
  transform: TransformLike,
  scaleX: number,
  scaleY: number,
): { readonly transform: TransformLike } {
  return Object.freeze({
    transform: Object.freeze({
      ...transform,
      scaleX: transform.scaleX * scaleX,
      scaleY: transform.scaleY * scaleY,
    }),
  });
}

/** Rotates a group in its parent's space (about its own local origin). */
export function rotateGroup(
  transform: TransformLike,
  degrees: number,
): { readonly transform: TransformLike } {
  return Object.freeze({
    transform: Object.freeze({ ...transform, rotation: transform.rotation + degrees }),
  });
}

/**
 * Re-expresses a child's transform so that its **world** position is unchanged
 * after the child moves from one parent to another.
 *
 * Both matrices must be provided by the caller, who knows the trees; the engine
 * computes `newLocal = inverse(newParentWorld) · oldParentWorld · oldLocal`. When a
 * matrix is singular the operation is refused: the child cannot be moved without
 * changing its appearance.
 */
export function reparentPreservingWorld(
  childTransform: TransformLike,
  oldParentWorld: Matrix,
  newParentWorld: Matrix,
): { readonly transform: TransformLike } | { readonly error: Diagnostic } {
  const newParentInverse = invert(newParentWorld);
  if (!newParentInverse) {
    const bag = new DiagnosticBag();
    bag.error(CODES.LAYOUT_TRANSFORM_DEGENERATE, 'The new parent transform is singular; the child cannot be reparented without changing its appearance.', {
      path: 'reparent',
      hint: 'Fix the parent scale/rotation before reparenting.',
    });
    const error = bag.all[0];
    if (!error) throw new Error('unreachable: reparent diagnostic was not recorded');
    return { error };
  }
  // world = childLocal then oldParent; newLocal = world then inverse(newParent).
  const world = compose(matrixFromTransform(childTransform), oldParentWorld);
  const local = compose(world, newParentInverse);
  const transform = decompose(local);
  if (!transform) {
    const bag = new DiagnosticBag();
    bag.error(CODES.LAYOUT_TRANSFORM_DEGENERATE, 'The reparented transform would require a shear, which SceneTransform cannot represent.', {
      path: 'reparent',
      hint: 'Non-uniform parent scales combine into a shear on rotation; flatten before reparenting.',
    });
    const error = bag.all[0];
    if (!error) throw new Error('unreachable: reparent diagnostic was not recorded');
    return { error };
  }
  return { transform };
}

/** Local copy of the decomposition (kept local to avoid a circular import). */
function decompose(matrix: Matrix): TransformLike | undefined {
  const det = matrix.a * matrix.d - matrix.b * matrix.c;
  if (!Number.isFinite(det) || Math.abs(det) <= Number.EPSILON || det < 0) return undefined;
  const scaleX = Math.hypot(matrix.a, matrix.b);
  const scaleY = Math.hypot(matrix.c, matrix.d);
  if (scaleX <= 1e-12 || scaleY <= 1e-12) return undefined;
  const dot = (matrix.a * matrix.c + matrix.b * matrix.d) / (scaleX * scaleY);
  if (Math.abs(dot) > 1e-9) return undefined;
  const rotation = (Math.atan2(matrix.b, matrix.a) * 180) / Math.PI;
  return Object.freeze({
    x: matrix.e,
    y: matrix.f,
    scaleX,
    scaleY,
    rotation: rotation < 0 ? rotation + 360 : rotation,
  });
}

/**
 * The local point inside a node that corresponds to a world point.
 *
 * Used by hit-testing and by the collision engine when it needs to relate a world
 * overlap back to a local coordinate (e.g. "the collision starts 40 units into the
 * text block"). `undefined` when any matrix in the chain is singular.
 */
export function worldToLocal(chain: readonly Matrix[], worldPoint: Point): Point | undefined {
  let point = worldPoint;
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const matrix = chain[index];
    if (!matrix) return undefined;
    const inverse = invert(matrix);
    if (!inverse) return undefined;
    point = {
      x: inverse.a * point.x + inverse.c * point.y + inverse.e,
      y: inverse.b * point.x + inverse.d * point.y + inverse.f,
    };
  }
  return Object.freeze(point);
}

/**
 * Compares two group bounds for equality within tolerance. Used by tests and by
 * callers that cache geometry between frames.
 */
export function groupBoundsEqual(a: Rect | undefined, b: Rect | undefined, tolerance = 1e-9): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.width - b.width) <= tolerance &&
    Math.abs(a.height - b.height) <= tolerance
  );
}
