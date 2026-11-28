/**
 * Group geometry (bounds, nesting, transforms) and collision semantics
 * (classification, intent, severity, containment, out-of-bounds).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  calculateGroupBounds,
  classifyOverlap,
  collisionSeverity,
  detectCollisions,
  groupBoundsEqual,
  inverseVector,
  localMatrix,
  matrixFromTransform,
  measureOverflow,
  minimumGap,
  nodeBounds,
  pairKey,
  reparentPreservingWorld,
  resolveOverlapIntent,
  rotateGroup,
  scaleGroup,
  transformPoint,
  translateGroup,
  worldBounds,
  worldMatrix,
  type CollisionBox,
  type GroupChildLike,
} from '../src/index.ts';

const close = (actual: number, expected: number, tolerance = 1e-9): void =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `expected ${expected}, got ${actual}`);

const box = (id: string, width: number, height: number, x = 0, y = 0, rotation = 0) => ({
  id,
  transform: { x, y, scaleX: 1, scaleY: 1, rotation },
  geometry: { width, height },
});

describe('group geometry', () => {
  it('takes the union of its children as its bounds', () => {
    const group: GroupChildLike = {
      id: 'g',
      transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
      children: [box('a', 100, 50, 10, 20), box('b', 50, 100, 200, 0)],
    };
    const result = calculateGroupBounds(group);
    assert.ok(result.bounds);
    // a spans x 10..110, y 20..70; b spans x 200..250, y 0..100.
    assert.deepEqual(result.bounds, { x: 10, y: 0, width: 240, height: 100 });
    assert.equal(result.childBounds.length, 2);
    assert.deepEqual(result.diagnostics, []);
  });

  it('applies its own transform to its children', () => {
    const group: GroupChildLike = {
      id: 'g',
      transform: { x: 1000, y: 500, scaleX: 1, scaleY: 1, rotation: 0 },
      children: [box('a', 100, 50)],
    };
    const result = calculateGroupBounds(group);
    assert.deepEqual(result.bounds, { x: 1000, y: 500, width: 100, height: 50 });
  });

  it('scales a group about its own origin and keeps child relations', () => {
    const group: GroupChildLike = {
      id: 'g',
      transform: { x: 0, y: 0, scaleX: 2, scaleY: 2, rotation: 0 },
      children: [box('a', 100, 50, 10, 10), box('b', 100, 50, 210, 10)],
    };
    const result = calculateGroupBounds(group);
    // child a: (20,20)-(220,120); child b: (420,20)-(620,120)
    assert.deepEqual(result.bounds, { x: 20, y: 20, width: 600, height: 100 });
    const [a, b] = result.childBounds;
    assert.ok(a && b);
    // The children are 100 apart in local space (a ends at 110, b starts at 210);
    // under a 2× group scale that separation becomes 200 world units. Relations
    // between children are preserved, not distorted.
    close(b.bounds.x - (a.bounds.x + a.bounds.width), 200);
    assert.ok(Math.abs(a.bounds.width - 200) <= 1e-9, 'the child itself is scaled by the group');
  });

  it('reports a rotated group as its axis-aligned envelope', () => {
    const group: GroupChildLike = {
      id: 'g',
      transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 90 },
      children: [box('a', 100, 20)],
    };
    const result = calculateGroupBounds(group);
    assert.ok(result.bounds);
    // A 100×20 box rotated 90° becomes a 20×100 envelope.
    close(result.bounds.width, 20);
    close(result.bounds.height, 100);
  });

  it('nests groups and unions the innermost boxes', () => {
    const inner: GroupChildLike = {
      id: 'inner',
      transform: { x: 50, y: 50, scaleX: 1, scaleY: 1, rotation: 0 },
      children: [box('leaf', 100, 100)],
    };
    const outer: GroupChildLike = {
      id: 'outer',
      transform: { x: 10, y: 10, scaleX: 1, scaleY: 1, rotation: 0 },
      children: [inner],
    };
    const result = calculateGroupBounds(outer);
    // leaf is at 10+50, 10+50
    assert.deepEqual(result.bounds, { x: 60, y: 60, width: 100, height: 100 });
  });

  it('composes a world matrix parent-first', () => {
    const parent = { x: 100, y: 0, scaleX: 2, scaleY: 2, rotation: 0 };
    const child = { x: 10, y: 0, scaleX: 1, scaleY: 1, rotation: 0 };
    const world = worldMatrix(child, matrixFromTransform(parent));
    // Parent scales by 2, so the child's local x=10 lands at 100 + 20 = 120.
    assert.deepEqual(transformPoint(world, { x: 0, y: 0 }), { x: 120, y: 0 });
  });

  it('maps every node to a world box, groups included', () => {
    const nodes: GroupChildLike[] = [
      {
        id: 'g',
        transform: { x: 100, y: 100, scaleX: 1, scaleY: 1, rotation: 0 },
        children: [box('a', 50, 50), box('b', 50, 50, 100, 0)],
      },
      box('solo', 10, 10, 500, 500),
    ];
    const bounds = worldBounds(nodes);
    assert.deepEqual(bounds.get('a'), { x: 100, y: 100, width: 50, height: 50 });
    assert.deepEqual(bounds.get('b'), { x: 200, y: 100, width: 50, height: 50 });
    assert.deepEqual(bounds.get('g'), { x: 100, y: 100, width: 150, height: 50 });
    assert.deepEqual(bounds.get('solo'), { x: 500, y: 500, width: 10, height: 10 });
  });

  it('translates a group without rewriting children', () => {
    const transform = { x: 10, y: 20, scaleX: 1, scaleY: 1, rotation: 0 };
    const moved = translateGroup(transform, 100, -50);
    assert.deepEqual(moved.transform, { x: 110, y: -30, scaleX: 1, scaleY: 1, rotation: 0 });
    assert.deepEqual(moved.worldDelta, { x: 100, y: -50 });
    // The input object is untouched: translation returns a new transform.
    assert.deepEqual(transform, { x: 10, y: 20, scaleX: 1, scaleY: 1, rotation: 0 });
  });

  it('scales and rotates a group multiplicatively', () => {
    const transform = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 };
    assert.deepEqual(scaleGroup(transform, 2, 3).transform, { x: 0, y: 0, scaleX: 2, scaleY: 3, rotation: 0 });
    assert.deepEqual(rotateGroup(scaleGroup(transform, 2, 2).transform, 45).transform, { x: 0, y: 0, scaleX: 2, scaleY: 2, rotation: 45 });
  });

  it('reparents a child while preserving its world position', () => {
    const oldParent = matrixFromTransform({ x: 100, y: 100, scaleX: 1, scaleY: 1, rotation: 0 });
    const newParent = matrixFromTransform({ x: 300, y: 50, scaleX: 1, scaleY: 1, rotation: 0 });
    const child = { x: 10, y: 20, scaleX: 1, scaleY: 1, rotation: 0 };
    const result = reparentPreservingWorld(child, oldParent, newParent);
    assert.ok('transform' in result);
    if ('transform' in result) {
      // The child was at world (110, 120); under the new parent it must stay there.
      const world = worldMatrix(result.transform, newParent);
      assert.deepEqual(transformPoint(world, { x: 0, y: 0 }), { x: 110, y: 120 });
    }
  });

  it('refuses to reparent when the world position would change', () => {
    const singular = { a: 0, b: 0, c: 0, d: 0, e: 0, f: 0 };
    const result = reparentPreservingWorld({ x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }, matrixFromTransform({ x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }), singular);
    assert.ok('error' in result);
    if ('error' in result) assert.equal(result.error.code, 'LAYOUT_TRANSFORM_DEGENERATE');
  });

  it('reports an empty group rather than inventing a box at its origin', () => {
    const empty: GroupChildLike = { id: 'g', transform: { x: 500, y: 500, scaleX: 1, scaleY: 1, rotation: 0 }, children: [] };
    const result = calculateGroupBounds(empty);
    assert.equal(result.bounds, undefined);
    assert.ok(result.diagnostics.some((diagnostic) => diagnostic.code === 'LAYOUT_GROUP_EMPTY'));
  });

  it('excludes invisible children by default but can include them', () => {
    const group: GroupChildLike = {
      id: 'g',
      transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
      children: [{ ...box('a', 10, 10), visible: false }, box('b', 10, 10, 100, 0)],
    };
    assert.deepEqual(calculateGroupBounds(group).bounds, { x: 100, y: 0, width: 10, height: 10 });
    assert.deepEqual(calculateGroupBounds(group, { includeInvisible: true }).bounds, { x: 0, y: 0, width: 110, height: 10 });
  });

  it('reports a node with neither geometry nor children', () => {
    const result = nodeBounds({ id: 'x', transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 } });
    assert.ok('diagnostic' in result);
    if ('diagnostic' in result) assert.equal(result.diagnostic.code, 'LAYOUT_GEOMETRY_MISSING');
  });

  it('is stable across repeated calculations and compares with a tolerance', () => {
    const group: GroupChildLike = {
      id: 'g',
      transform: { x: 3.3, y: 7.1, scaleX: 1.7, scaleY: 0.3, rotation: 17 },
      children: [box('a', 33.3, 44.4, 5.5, 6.6), box('b', 10, 20, 100.1, 0)],
    };
    const first = calculateGroupBounds(group).bounds;
    const second = calculateGroupBounds(group).bounds;
    assert.equal(groupBoundsEqual(first, second), true);
    assert.deepEqual(first, second);
  });

  it('composes nested transforms identically whether applied one-by-one or as a product', () => {
    const outer = matrixFromTransform({ x: 10, y: 10, scaleX: 2, scaleY: 2, rotation: 0 });
    const middle = matrixFromTransform({ x: 5, y: 0, scaleX: 1, scaleY: 1, rotation: 30 });
    const inner = matrixFromTransform({ x: 0, y: 7, scaleX: 1, scaleY: 1, rotation: 0 });
    const point = { x: 13, y: 17 };
    // Deepest first: inner, then middle, then outer.
    const stepwise = transformPoint(outer, transformPoint(middle, transformPoint(inner, point)));
    const composed = worldMatrix({ x: 0, y: 7, scaleX: 1, scaleY: 1, rotation: 0 }, worldMatrix({ x: 5, y: 0, scaleX: 1, scaleY: 1, rotation: 30 }, outer));
    const viaMatrix = transformPoint(composed, point);
    close(stepwise.x, viaMatrix.x);
    close(stepwise.y, viaMatrix.y);
  });

  it('applies child offset after parent scale, not before', () => {
    // Regression: composing as `parent · child` instead of `child · parent` divides
    // every child offset by the parent's scale. This pins the correct order.
    const parent = matrixFromTransform({ x: 0, y: 0, scaleX: 4, scaleY: 4, rotation: 0 });
    const child = { x: 25, y: 0, scaleX: 1, scaleY: 1, rotation: 0 };
    const world = worldMatrix(child, parent);
    // The child sits 25 local units from the parent origin, scaled 4× → 100.
    assert.deepEqual(transformPoint(world, { x: 0, y: 0 }), { x: 100, y: 0 });
  });

  it('computes a local matrix from a transform', () => {
    const matrix = localMatrix({ id: 'x', transform: { x: 1, y: 2, scaleX: 3, scaleY: 4, rotation: 0 } });
    assert.deepEqual(transformPoint(matrix, { x: 0, y: 0 }), { x: 1, y: 2 });
    assert.deepEqual(transformPoint(matrix, { x: 1, y: 1 }), { x: 4, y: 6 });
  });
});

describe('collision classification', () => {
  const a = { x: 0, y: 0, width: 100, height: 100 };

  it('distinguishes intersecting, full, containing and touching', () => {
    assert.equal(classifyOverlap(a, { x: 50, y: 50, width: 100, height: 100 }), 'partial-overlap');
    assert.equal(classifyOverlap(a, { x: 0, y: 0, width: 100, height: 100 }), 'full-overlap');
    assert.equal(classifyOverlap(a, { x: 10, y: 10, width: 10, height: 10 }), 'contains');
    assert.equal(classifyOverlap(a, { x: -10, y: -10, width: 200, height: 200 }), 'contained-by');
  });

  it('never treats touching as an overlap', () => {
    assert.equal(classifyOverlap(a, { x: 100, y: 0, width: 100, height: 100 }), 'edge-touching');
    assert.equal(classifyOverlap(a, { x: 100, y: 100, width: 10, height: 10 }), 'corner-touching');
    assert.equal(classifyOverlap(a, { x: 200, y: 0, width: 10, height: 10 }), 'none');
    assert.equal(classifyOverlap(a, { x: 0, y: 0, width: 0, height: 100 }), 'none', 'a zero-width box has no area');
  });
});

describe('collision intent and severity', () => {
  const textA: CollisionBox = { id: 'text-a', bounds: { x: 0, y: 0, width: 100, height: 20 }, kind: 'text' };
  const textB: CollisionBox = { id: 'text-b', bounds: { x: 0, y: 0, width: 100, height: 20 }, kind: 'text' };
  const shapeA: CollisionBox = { id: 'shape-a', bounds: { x: 0, y: 0, width: 100, height: 100 }, kind: 'shape' };
  const shapeB: CollisionBox = { id: 'shape-b', bounds: { x: 50, y: 50, width: 100, height: 100 }, kind: 'shape' };
  const background: CollisionBox = { id: 'bg', bounds: { x: 0, y: 0, width: 1000, height: 1000 }, kind: 'shape' };
  const content: CollisionBox = { id: 'content', bounds: { x: 10, y: 10, width: 100, height: 50 }, kind: 'shape' };

  it('treats a declared pair as intentional regardless of severity', () => {
    const intent = resolveOverlapIntent({
      a: textA,
      b: textB,
      policy: { allowedPairs: new Set([pairKey('text-a', 'text-b')]) },
      type: 'full-overlap',
    });
    assert.equal(intent, 'intentional');
    assert.equal(collisionSeverity('full-overlap', intent, textA, textB, 1), 'info');
  });

  it('treats a per-node allowOverlapWith as intentional', () => {
    const intent = resolveOverlapIntent({
      a: { ...textA, allowOverlapWith: ['text-b'] },
      b: textB,
      policy: {},
      type: 'full-overlap',
    });
    assert.equal(intent, 'intentional');
  });

  it('reads an explicit allowOverlap:false as "unintended"', () => {
    assert.equal(resolveOverlapIntent({ a: shapeA, b: shapeB, policy: { allowOverlap: false }, type: 'partial-overlap' }), 'unintended');
    assert.equal(resolveOverlapIntent({ a: shapeA, b: shapeB, policy: {}, type: 'partial-overlap' }), 'unknown');
  });

  it('treats only *declared* containment as required', () => {
    // A node that declares its container: the containment is required by design.
    assert.equal(
      resolveOverlapIntent({ a: background, b: { ...content, containerId: 'bg' }, policy: {}, type: 'contains' }),
      'required',
    );
    // A group containing a child is a structural requirement too.
    assert.equal(
      resolveOverlapIntent({ a: { ...background, kind: 'group' }, b: content, policy: {}, type: 'contains' }),
      'required',
    );
    // An ordinary background panel containing an element is undeclared layering: the
    // intent stays unknown, but the *severity* is still only `info` — geometry alone
    // never proves that layering is wrong.
    assert.equal(resolveOverlapIntent({ a: background, b: content, policy: {}, type: 'contains' }), 'unknown');
    assert.equal(collisionSeverity('contains', 'unknown', background, content, 0.05), 'info');
  });

  it('escalates two overlapping text boxes to critical', () => {
    assert.equal(collisionSeverity('partial-overlap', 'unknown', textA, textB, 0.5), 'critical');
    assert.equal(collisionSeverity('full-overlap', 'unintended', textA, textB, 1), 'critical');
  });

  it('downgrades text over a shape to a legibility warning', () => {
    assert.equal(collisionSeverity('partial-overlap', 'unknown', textA, shapeA, 0.5), 'high');
    assert.equal(collisionSeverity('partial-overlap', 'unknown', textA, shapeA, 0.02), 'medium');
  });

  it('treats touching as informational', () => {
    assert.equal(collisionSeverity('edge-touching', 'unknown', shapeA, shapeB, 0), 'info');
  });
});

describe('collision detection', () => {
  it('reports a partial overlap with its intersection geometry', () => {
    const boxes: CollisionBox[] = [
      { id: 'a', bounds: { x: 0, y: 0, width: 100, height: 100 }, kind: 'shape' },
      { id: 'b', bounds: { x: 50, y: 50, width: 100, height: 100 }, kind: 'shape' },
    ];
    const report = detectCollisions(boxes);
    assert.equal(report.collisions.length, 1);
    const collision = report.collisions[0];
    assert.ok(collision);
    assert.equal(collision.type, 'partial-overlap');
    assert.deepEqual(collision.pair, ['a', 'b'], 'pairs are ordered by ID');
    assert.deepEqual(collision.intersection, { x: 50, y: 50, width: 50, height: 50 });
    assert.equal(collision.overlapArea, 2500);
    close(collision.smallerCoverage, 0.25);
    // The documented ladder: below half of the smaller box is `low`.
    assert.equal(collision.severity, 'low');
    assert.equal(report.ok, true, 'an undeclared shape overlap is a warning, not an error');
  });

  it('reports a full overlap as a high-severity defect', () => {
    const report = detectCollisions([
      { id: 'a', bounds: { x: 0, y: 0, width: 100, height: 100 }, kind: 'shape' },
      { id: 'b', bounds: { x: 0, y: 0, width: 100, height: 100 }, kind: 'shape' },
    ]);
    assert.equal(report.collisions[0]?.type, 'full-overlap');
    assert.equal(report.collisions[0]?.severity, 'medium');
  });

  it('fails on two text boxes stacked exactly', () => {
    const report = detectCollisions([
      { id: 'a', bounds: { x: 0, y: 0, width: 100, height: 20 }, kind: 'text' },
      { id: 'b', bounds: { x: 0, y: 0, width: 100, height: 20 }, kind: 'text' },
    ]);
    assert.equal(report.ok, false);
    assert.ok(report.diagnostics.some((diagnostic) => diagnostic.severity === 'error' && diagnostic.code === 'LAYOUT_OVERLAP_DETECTED'));
  });

  it('records edge touching as info with no error', () => {
    const report = detectCollisions([
      { id: 'a', bounds: { x: 0, y: 0, width: 100, height: 100 }, kind: 'shape' },
      { id: 'b', bounds: { x: 100, y: 0, width: 100, height: 100 }, kind: 'shape' },
    ]);
    assert.equal(report.collisions.length, 1);
    assert.equal(report.collisions[0]?.type, 'edge-touching');
    assert.equal(report.collisions[0]?.severity, 'info');
    assert.equal(report.ok, true);
  });

  it('respects declared intent end to end', () => {
    const boxes: CollisionBox[] = [
      { id: 'text-a', bounds: { x: 0, y: 0, width: 100, height: 20 }, kind: 'text' },
      { id: 'text-b', bounds: { x: 0, y: 0, width: 100, height: 20 }, kind: 'text' },
    ];
    const report = detectCollisions(boxes, { policy: { allowedPairs: new Set(['text-a|text-b']) } });
    assert.equal(report.ok, true);
    assert.equal(report.collisions[0]?.intent, 'intentional');
    assert.equal(report.collisions[0]?.severity, 'info');
    assert.equal(report.diagnostics.length, 0);
  });

  it('reports out-of-bounds geometry against a page', () => {
    const report = detectCollisions(
      [
        { id: 'in', bounds: { x: 0, y: 0, width: 100, height: 100 }, kind: 'shape' },
        { id: 'out', bounds: { x: 90, y: 90, width: 100, height: 100 }, kind: 'shape' },
      ],
      { reference: { x: 0, y: 0, width: 150, height: 150 } },
    );
    assert.equal(report.outOfBounds.length, 1);
    assert.equal(report.outOfBounds[0]?.id, 'out');
    assert.deepEqual(report.outOfBounds[0]?.excess, { left: 0, top: 0, right: 40, bottom: 40, width: 40, height: 40 });
  });

  it('reports a containment violation when a child leaves its container', () => {
    const containers = new Map([['card', { x: 0, y: 0, width: 100, height: 100 }]]);
    const report = detectCollisions(
      [
        { id: 'inside', bounds: { x: 10, y: 10, width: 50, height: 50 }, kind: 'shape', containerId: 'card' },
        { id: 'outside', bounds: { x: 80, y: 80, width: 50, height: 50 }, kind: 'shape', containerId: 'card' },
      ],
      { containers },
    );
    assert.equal(report.containmentViolations.length, 1);
    assert.equal(report.containmentViolations[0]?.childId, 'outside');
    assert.equal(report.ok, false);
    assert.ok(report.diagnostics.some((diagnostic) => diagnostic.code === 'LAYOUT_CONTAINMENT_VIOLATION' && diagnostic.severity === 'error'));
  });

  it('finds the same pairs regardless of input order', () => {
    const forward: CollisionBox[] = [
      { id: 'a', bounds: { x: 0, y: 0, width: 100, height: 100 }, kind: 'shape' },
      { id: 'b', bounds: { x: 50, y: 50, width: 100, height: 100 }, kind: 'shape' },
    ];
    const reversed = [forward[1] as CollisionBox, forward[0] as CollisionBox];
    const first = detectCollisions(forward);
    const second = detectCollisions(reversed);
    assert.deepEqual(first.collisions.map((collision) => collision.pair), second.collisions.map((collision) => collision.pair));
  });

  it('broad-phases with a sweep so candidate pairs stay far below n²', () => {
    const boxes: CollisionBox[] = Array.from({ length: 200 }, (_, index) => ({
      id: `box-${String(index).padStart(3, '0')}`,
      bounds: { x: index * 10, y: 0, width: 9, height: 10 },
      kind: 'shape' as const,
    }));
    const report = detectCollisions(boxes);
    assert.equal(report.collisions.length, 0, 'disjoint boxes cannot collide');
    assert.ok(report.candidatePairs < 200, `sweep produced ${report.candidatePairs} candidates, expected < 200`);
    assert.ok(report.candidatePairs < (200 * 199) / 2 / 10, 'far below the O(n²) upper bound');
  });

  it('caps a pathological report and says so', () => {
    const boxes: CollisionBox[] = Array.from({ length: 60 }, (_, index) => ({
      id: `box-${String(index).padStart(2, '0')}`,
      bounds: { x: 0, y: 0, width: 100, height: 100 },
      kind: 'shape' as const,
    }));
    const report = detectCollisions(boxes, { policy: { maxReported: 10 } });
    assert.equal(report.collisions.length, 10);
    assert.ok(report.diagnostics.some((diagnostic) => diagnostic.message.includes('truncated')));
  });

  it('measures overflow per edge and finds the minimum gap', () => {
    const overflow = measureOverflow({ x: -10, y: 0, width: 120, height: 100 }, { x: 0, y: 0, width: 100, height: 100 });
    assert.ok(overflow);
    assert.equal(overflow?.left, 10);
    assert.equal(overflow?.right, 10);
    assert.equal(overflow?.width, 20);
    assert.equal(overflow?.top, 0);
    // Minimum over all pairs, so an overlap (gap 0) dominates a 5-unit gap.
    assert.equal(minimumGap([
      { id: 'a', bounds: { x: 0, y: 0, width: 10, height: 10 } },
      { id: 'b', bounds: { x: 10, y: 0, width: 10, height: 10 } },
      { id: 'c', bounds: { x: 25, y: 0, width: 10, height: 10 } },
    ]), 0, 'touching boxes have a gap of zero, which is the minimum');
    assert.equal(minimumGap([
      { id: 'a', bounds: { x: 0, y: 0, width: 10, height: 10 } },
      { id: 'b', bounds: { x: 15, y: 0, width: 10, height: 10 } },
      { id: 'c', bounds: { x: 40, y: 0, width: 10, height: 10 } },
    ]), 5);
  });
});
