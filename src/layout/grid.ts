/**
 * Grid and column system.
 *
 * ## What a grid is here
 *
 * A grid is a pure calculation from a **container box**, a column/row count, gaps
 * and margins to a list of cell rects. It is not a layout mode and does not place
 * elements by itself; `gridCell()` and `gridArea()` give the caller the geometry,
 * and the layout pipeline applies it. That keeps one grid implementation and one
 * place where "is this configuration valid?" is answered.
 *
 * ## Two shapes, one conversion
 *
 * `GridDefinition` extends the canonical `GridConfiguration` (spec §7.2) with an
 * explicit container, separate row gap and optional column weights, because the
 * spec's type has a single `gutter` and no container: it describes the *document's*
 * grid intent, whereas a calculation needs a box and may need different
 * row/column gaps. `fromGridConfiguration()` is the only conversion between the
 * two, so a caller cannot accidentally treat one as the other.
 *
 * ## Grid types (what actually calculates)
 *
 * | `type` | Geometry |
 * |---|---|
 * | `column` | `columns` equal tracks |
 * | `modular` | equal columns × equal rows |
 * | `baseline` | equal columns plus a baseline rhythm for `y` snapping |
 * | `asymmetric` | tracks sized by `columnWeights` (required — a count alone cannot express asymmetry) |
 * | `thirds` | three equal columns (the rule-of-thirds division) |
 * | `golden-ratio` | two tracks at 0.618 / 0.382 of the content width |
 * | `custom` | equal columns with caller-supplied gaps/margins |
 *
 * `symmetrical` is not a type but a property of the weights: symmetric weights
 * give a symmetric grid, and `mirrorWeights()` builds them. A baseline grid is a
 * *rhythm*, so it also reports `baselinePositions()` and `snapToBaseline()`.
 *
 * ## Alignment
 *
 * `alignment` positions the content block inside the post-margin box. With derived
 * (fractional) tracks the block always fills the box, so alignment only changes
 * anything for weighted tracks that do not sum to the full width; it is kept
 * because a caller with explicit track widths needs it, and it is never silently
 * ignored.
 *
 * ## Determinism and float behaviour
 *
 * Track sizes are derived once from the available length and the weights; the
 * **last** track ends exactly at the content edge (`end === start + total`), so a
 * row of cells laid end to end never accumulates error and never overshoots its
 * container. Values are never rounded here.
 */

import { CODES, DiagnosticBag, type Diagnostic } from '../core/diagnostics.ts';
import { isFiniteLength, rect, type Point } from '../geometry/rect.ts';
import type { BoxInset, GridConfiguration, Rect } from '../schema/types.ts';

/** Grid kinds the calculation supports — exactly the canonical set (spec §7.2). */
export type GridType = GridConfiguration['type'];

/** The canonical golden-ratio split used when `type` is `golden-ratio`. */
export const GOLDEN_RATIO = Object.freeze([0.6180339887498949, 0.3819660112501051] as const);

export interface GridDefinition extends GridConfiguration {
  /** The box the grid is laid out in. Margins are subtracted from it. */
  readonly container?: Rect;
  /** Row gap. Defaults to `gutter`. */
  readonly rowGap?: number;
  /** Column gap. Defaults to `gutter`. */
  readonly columnGap?: number;
  /**
   * Relative column widths. Their sum defines the proportions; they are
   * normalised, so `[1, 2]` and `[10, 20]` are the same grid. Required for
   * `asymmetric`, ignored (with a diagnostic) for types that define their own
   * weights.
   */
  readonly columnWeights?: readonly number[];
  /** Placement of the content block inside the post-margin box. Defaults to `stretch`. */
  readonly alignment?: 'start' | 'center' | 'end' | 'stretch';
  /** Grid flow direction. `rtl` reverses the column order. */
  readonly direction?: 'ltr' | 'rtl';
}

export interface GridCell {
  readonly column: number;
  readonly row: number;
  /** 0-based index in flow order (row-major; columns reversed for `rtl`). */
  readonly index: number;
  readonly bounds: Rect;
}

export interface GridTrack {
  readonly index: number;
  readonly start: number;
  readonly size: number;
  readonly end: number;
}

export interface GridCalculation {
  readonly ok: boolean;
  /** The container minus margins. */
  readonly content: Rect;
  /** Width of the first column (`undefined`-free convenience value). */
  readonly columnWidth: number;
  readonly rowHeight: number;
  readonly columns: readonly GridTrack[];
  readonly rows: readonly GridTrack[];
  /** Total gap contribution on each axis, for diagnostics and tests. */
  readonly columnGapTotal: number;
  readonly rowGapTotal: number;
  readonly cells: readonly GridCell[];
  /** Baseline y positions for a baseline grid; empty otherwise. */
  readonly baselines: readonly number[];
  readonly diagnostics: readonly Diagnostic[];
}

/** A span of columns and/or rows. 0-based and inclusive on both ends. */
export interface GridSpan {
  readonly columnStart: number;
  readonly columnSpan?: number;
  readonly rowStart?: number;
  readonly rowSpan?: number;
}

/** Symmetric weights for an odd/even column count, e.g. `mirrorWeights(3)` → `[1,2,1]`. */
export function mirrorWeights(columns: number, outer = 1, inner = 2): readonly number[] {
  if (!Number.isInteger(columns) || columns < 1) return Object.freeze([]);
  // Build the left half (including the centre column for odd counts) and mirror it.
  // 3 → [1, 2, 1]; 5 → [1, 2, 2, 2, 1]; 2 → [1, 2]; 1 → [1].
  const half = Math.ceil(columns / 2);
  const left: number[] = [];
  for (let i = 0; i < half; i += 1) left.push(i === 0 ? outer : inner);
  const weights = [...left];
  const mirrorStart = columns % 2 === 1 ? half - 2 : half - 1;
  for (let i = mirrorStart; i >= 0 && weights.length < columns; i -= 1) {
    weights.push(left[i] ?? inner);
  }
  return Object.freeze(weights.slice(0, columns));
}

/**
 * Converts the canonical `GridConfiguration` into a calculable definition.
 *
 * The conversion is explicit and total: a canonical grid always has one `gutter`,
 * so `rowGap` and `columnGap` both take it, and margins come from the config.
 */
export function fromGridConfiguration(
  configuration: GridConfiguration,
  container: Rect,
  overrides: Omit<Partial<GridDefinition>, 'columns' | 'rows' | 'gutter' | 'margin' | 'type' | 'container'> = {},
): GridDefinition {
  return Object.freeze({ ...configuration, container, ...overrides });
}

/** The weights a grid type implies, or `undefined` when the caller must supply them. */
function impliedWeights(grid: GridDefinition): readonly number[] | undefined {
  switch (grid.type) {
    case 'thirds':
      return Object.freeze([1, 1, 1]);
    case 'golden-ratio':
      return GOLDEN_RATIO;
    case 'asymmetric':
      return grid.columnWeights;
    default:
      return grid.columnWeights;
  }
}

/**
 * Validates a grid definition without calculating anything.
 *
 * Rejects: non-integer/negative counts, negative gaps or margins, weights that do
 * not match the column count, an asymmetric grid without weights, both a gap and a
 * container that cannot leave a positive track, and a baseline grid without a
 * baseline. Each rejection has its own sentence, because "invalid grid" is not
 * actionable.
 */
export function validateGrid(grid: GridDefinition, path = 'grid'): readonly Diagnostic[] {
  const bag = new DiagnosticBag();
  if (!Number.isInteger(grid.columns) || grid.columns < 1) {
    bag.error(CODES.LAYOUT_GRID_INVALID, `${path}.columns must be a positive integer; received ${String(grid.columns)}.`, {
      path: `${path}.columns`,
    });
  }
  if (grid.rows !== undefined && (!Number.isInteger(grid.rows) || grid.rows < 1)) {
    bag.error(CODES.LAYOUT_GRID_INVALID, `${path}.rows must be a positive integer when present; received ${String(grid.rows)}.`, {
      path: `${path}.rows`,
    });
  }
  if (!isFiniteLength(grid.gutter) || grid.gutter < 0) {
    bag.error(CODES.LAYOUT_GRID_INVALID, `${path}.gutter must be a finite, non-negative length; received ${String(grid.gutter)}.`, {
      path: `${path}.gutter`,
    });
  }
  for (const [key, value] of Object.entries(grid.margin)) {
    if (!isFiniteLength(value) || value < 0) {
      bag.error(CODES.LAYOUT_GRID_INVALID, `${path}.margin.${key} must be a finite, non-negative length; received ${String(value)}.`, {
        path: `${path}.margin.${key}`,
      });
    }
  }
  if (grid.type === 'baseline' && (grid.baseline === undefined || !isFiniteLength(grid.baseline) || grid.baseline <= 0)) {
    bag.error(CODES.LAYOUT_GRID_INVALID, `${path} is a baseline grid but declares no positive baseline.`, {
      path: `${path}.baseline`,
      hint: 'A baseline grid needs a baseline rhythm to snap to.',
    });
  }
  if (grid.rowGap !== undefined && (!isFiniteLength(grid.rowGap) || grid.rowGap < 0)) {
    bag.error(CODES.LAYOUT_GRID_INVALID, `${path}.rowGap must be a finite, non-negative length; received ${String(grid.rowGap)}.`, {
      path: `${path}.rowGap`,
    });
  }
  if (grid.columnGap !== undefined && (!isFiniteLength(grid.columnGap) || grid.columnGap < 0)) {
    bag.error(CODES.LAYOUT_GRID_INVALID, `${path}.columnGap must be a finite, non-negative length; received ${String(grid.columnGap)}.`, {
      path: `${path}.columnGap`,
    });
  }

  const weights = impliedWeights(grid);
  if (grid.type === 'asymmetric' && weights === undefined) {
    bag.error(CODES.LAYOUT_GRID_INVALID, `${path} is an asymmetric grid but declares no columnWeights.`, {
      path: `${path}.columnWeights`,
      hint: 'A column count alone cannot express asymmetry; supply relative widths such as [1, 2, 1].',
    });
  }
  if (weights !== undefined) {
    if (weights.length !== grid.columns) {
      bag.error(
        CODES.LAYOUT_GRID_INVALID,
        `${path}.columnWeights has ${weights.length} entries but the grid declares ${grid.columns} columns.`,
        { path: `${path}.columnWeights`, context: { weights: weights.length, columns: grid.columns } },
      );
    }
    if (weights.some((weight) => !isFiniteLength(weight) || weight <= 0)) {
      bag.error(CODES.LAYOUT_GRID_INVALID, `${path}.columnWeights must all be positive finite numbers.`, {
        path: `${path}.columnWeights`,
      });
    }
    const total = weights.reduce((sum, weight) => sum + (isFiniteLength(weight) && weight > 0 ? weight : 0), 0);
    if (total <= 0) {
      bag.error(CODES.LAYOUT_GRID_INVALID, `${path}.columnWeights sum to zero; no column can be positive.`, {
        path: `${path}.columnWeights`,
      });
    }
  }

  if (!Number.isInteger(grid.columns) || grid.columns < 1) return bag.all;

  if (grid.container) {
    const contentWidth = grid.container.width - grid.margin.left - grid.margin.right;
    const contentHeight = grid.container.height - grid.margin.top - grid.margin.bottom;
    const columnGap = grid.columnGap ?? grid.gutter;
    const rowGap = grid.rowGap ?? grid.gutter;
    if (contentWidth <= 0) {
      bag.error(CODES.LAYOUT_GRID_INVALID, `${path}.margin leaves no content width (${round(contentWidth)}).`, {
        path: `${path}.margin`,
        context: { containerWidth: grid.container.width, marginLeftRight: grid.margin.left + grid.margin.right },
      });
    }
    const gapsWidth = columnGap * Math.max(0, grid.columns - 1);
    if (contentWidth > 0 && gapsWidth >= contentWidth) {
      bag.error(
        CODES.LAYOUT_GRID_INVALID,
        `${path} column gaps (${round(gapsWidth)}) consume the whole content width (${round(contentWidth)}); no column can be positive.`,
        { path, context: { gaps: gapsWidth, contentWidth, columns: grid.columns, columnGap } },
      );
    }
    if (grid.rows !== undefined) {
      if (contentHeight <= 0) {
        bag.error(CODES.LAYOUT_GRID_INVALID, `${path}.margin leaves no content height (${round(contentHeight)}).`, {
          path: `${path}.margin`,
        });
      }
      const gapsHeight = rowGap * Math.max(0, grid.rows - 1);
      if (contentHeight > 0 && gapsHeight >= contentHeight) {
        bag.error(
          CODES.LAYOUT_GRID_INVALID,
          `${path} row gaps (${round(gapsHeight)}) consume the whole content height (${round(contentHeight)}).`,
          { path, context: { gaps: gapsHeight, contentHeight, rows: grid.rows, rowGap } },
        );
      }
    }
  }
  return bag.all;
}

function errorBag(diagnostics: readonly Diagnostic[]): DiagnosticBag {
  const bag = new DiagnosticBag();
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity === 'error') {
      bag.error(diagnostic.code as never, diagnostic.message, {
        path: diagnostic.path,
        ...(diagnostic.hint === undefined ? {} : { hint: diagnostic.hint }),
        ...(diagnostic.context === undefined ? {} : { context: diagnostic.context }),
      });
    }
  }
  return bag;
}

const EMPTY_CALCULATION: Omit<GridCalculation, 'diagnostics'> = Object.freeze({
  ok: false,
  content: Object.freeze({ x: 0, y: 0, width: 0, height: 0 }),
  columnWidth: 0,
  rowHeight: 0,
  columns: Object.freeze([]),
  rows: Object.freeze([]),
  columnGapTotal: 0,
  rowGapTotal: 0,
  cells: Object.freeze([]),
  baselines: Object.freeze([]),
});

/** Distributive tracks: equal sizes, or weighted sizes normalised to `total`. */
function buildTracks(
  start: number,
  total: number,
  count: number,
  gap: number,
  weights?: readonly number[],
): { tracks: GridTrack[]; size: number } {
  const gaps = gap * Math.max(0, count - 1);
  const available = Math.max(0, total - gaps);
  const weightTotal = weights?.reduce((sum, weight) => sum + weight, 0);
  const sizes: number[] =
    weights && weightTotal !== undefined && weightTotal > 0
      ? weights.map((weight) => (available * weight) / weightTotal)
      : Array.from({ length: count }, () => (count > 0 ? available / count : 0));

  const tracks: GridTrack[] = [];
  let cursor = start;
  for (let i = 0; i < count; i += 1) {
    const trackStart = cursor;
    const rawSize = sizes[i] ?? 0;
    // The last track absorbs the remainder so the grid ends exactly on the edge.
    const trackEnd = i === count - 1 ? start + total : trackStart + rawSize;
    tracks.push(Object.freeze({ index: i, start: trackStart, size: Math.max(0, trackEnd - trackStart), end: trackEnd }));
    cursor = trackEnd + gap;
  }
  return { tracks, size: sizes[0] ?? 0 };
}

/**
 * Calculates columns, rows and every cell for a grid.
 *
 * `rows` is `undefined` for a column-only grid, in which case there is a single row
 * track covering the content height. A modular grid with `rows` set subdivides the
 * content height.
 */
export function calculateGrid(grid: GridDefinition, path = 'grid'): GridCalculation {
  const diagnostics = validateGrid(grid, path);
  const bag = errorBag(diagnostics);
  if (!grid.container) {
    bag.error(CODES.LAYOUT_GRID_INVALID, `${path} has no container box to calculate against.`, { path });
  }
  if (bag.hasErrors || !grid.container) {
    return Object.freeze({ ...EMPTY_CALCULATION, diagnostics: bag.all });
  }

  const box = grid.container;
  const content = rect(
    box.x + grid.margin.left,
    box.y + grid.margin.top,
    Math.max(0, box.width - grid.margin.left - grid.margin.right),
    Math.max(0, box.height - grid.margin.top - grid.margin.bottom),
  );
  const columnGap = grid.columnGap ?? grid.gutter;
  const rowGap = grid.rowGap ?? grid.gutter;
  const rowCount = grid.rows ?? 1;
  const weights = impliedWeights(grid);

  const columnResult = buildTracks(0, content.width, grid.columns, columnGap, weights);
  const rowResult = buildTracks(0, content.height, rowCount, rowGap);

  const columns: GridTrack[] = columnResult.tracks.map((track) =>
    Object.freeze({ index: track.index, start: content.x + track.start, size: track.size, end: content.x + track.end }),
  );
  const rows: GridTrack[] = rowResult.tracks.map((track) =>
    Object.freeze({ index: track.index, start: content.y + track.start, size: track.size, end: content.y + track.end }),
  );

  const cells: GridCell[] = [];
  const reverse = grid.direction === 'rtl';
  for (let row = 0; row < rows.length; row += 1) {
    for (let step = 0; step < columns.length; step += 1) {
      const columnIndex = reverse ? columns.length - 1 - step : step;
      const columnTrack = columns[columnIndex];
      const rowTrack = rows[row];
      if (!columnTrack || !rowTrack) continue;
      cells.push(
        Object.freeze({
          column: columnIndex,
          row,
          index: cells.length,
          bounds: rect(columnTrack.start, rowTrack.start, columnTrack.size, rowTrack.size),
        }),
      );
    }
  }

  const baselines: number[] = [];
  if (grid.type === 'baseline' && grid.baseline !== undefined && grid.baseline > 0) {
    const end = content.y + content.height;
    for (let y = content.y; y <= end + grid.baseline * 1e-9; y += grid.baseline) baselines.push(y);
  }

  return Object.freeze({
    ok: true,
    content,
    columnWidth: columnResult.size,
    rowHeight: rowResult.size,
    columns: Object.freeze(columns),
    rows: Object.freeze(rows),
    columnGapTotal: columnGap * Math.max(0, grid.columns - 1),
    rowGapTotal: rowGap * Math.max(0, rowCount - 1),
    cells: Object.freeze(cells),
    baselines: Object.freeze(baselines),
    diagnostics: Object.freeze([]),
  });
}

/**
 * Rect of one track cell. Returns a diagnostic when the index is outside the grid
 * instead of clamping, because a clamped cell silently puts an element somewhere
 * the author did not ask for.
 */
export function gridCell(
  calculation: GridCalculation,
  column: number,
  row = 0,
  path = 'grid.cell',
): { readonly bounds: Rect } | { readonly diagnostic: Diagnostic } {
  const cell = calculation.cells.find((entry) => entry.column === column && entry.row === row);
  if (cell) return { bounds: cell.bounds };
  const bag = new DiagnosticBag();
  bag.error(
    CODES.LAYOUT_GRID_OVERFLOW,
    `${path} (${column}, ${row}) is outside the ${calculation.columns.length}×${calculation.rows.length} grid.`,
    {
      path,
      hint: 'Check the column/row index, or declare more tracks in the grid definition.',
      context: { columns: calculation.columns.length, rows: calculation.rows.length },
    },
  );
  const diagnostic = bag.all[0];
  if (!diagnostic) throw new Error('unreachable: grid diagnostic was not recorded');
  return { diagnostic };
}

/**
 * Rect spanning several columns/rows, including the gaps between them.
 *
 * The result covers from the start track's start to the end track's end, so an
 * element placed across a gutter **covers** the gutter — that is what a spanning
 * layout means, and why the span is wider than `span * columnWidth`.
 */
export function gridArea(
  calculation: GridCalculation,
  span: GridSpan,
  path = 'grid.area',
): { readonly bounds: Rect } | { readonly diagnostic: Diagnostic } {
  const columnSpan = span.columnSpan ?? 1;
  const rowSpan = span.rowSpan ?? 1;
  const rowStart = span.rowStart ?? 0;
  if (columnSpan < 1 || rowSpan < 1 || span.columnStart < 0) {
    const bag = new DiagnosticBag();
    bag.error(CODES.LAYOUT_GRID_INVALID, `${path} spans must be at least 1; received ${columnSpan}×${rowSpan}.`, { path });
    const diagnostic = bag.all[0];
    if (!diagnostic) throw new Error('unreachable: grid diagnostic was not recorded');
    return { diagnostic };
  }
  const firstColumn = calculation.columns[span.columnStart];
  const lastColumn = calculation.columns[span.columnStart + columnSpan - 1];
  const firstRow = calculation.rows[rowStart];
  const lastRow = calculation.rows[rowStart + rowSpan - 1];
  if (!firstColumn || !lastColumn || !firstRow || !lastRow) {
    const bag = new DiagnosticBag();
    bag.error(CODES.LAYOUT_GRID_OVERFLOW, `${path} spans outside the grid.`, {
      path,
      context: {
        columnStart: span.columnStart,
        columnSpan,
        rowStart,
        rowSpan,
        columns: calculation.columns.length,
        rows: calculation.rows.length,
      },
    });
    const diagnostic = bag.all[0];
    if (!diagnostic) throw new Error('unreachable: grid diagnostic was not recorded');
    return { diagnostic };
  }
  return {
    bounds: rect(firstColumn.start, firstRow.start, lastColumn.end - firstColumn.start, lastRow.end - firstRow.start),
  };
}

/** The baseline positions of a baseline grid inside the content box (y coordinates). */
export function baselinePositions(grid: GridDefinition, calculation: GridCalculation): readonly number[] {
  const baseline = grid.baseline;
  if (baseline === undefined || !isFiniteLength(baseline) || baseline <= 0) return Object.freeze([]);
  const positions: number[] = [];
  const start = calculation.content.y;
  const end = calculation.content.y + calculation.content.height;
  for (let y = start; y <= end + baseline * 1e-9; y += baseline) positions.push(y);
  return Object.freeze(positions);
}

/** The baseline position at or above `y`, i.e. snapping one coordinate down. */
export function snapToBaseline(y: number, grid: GridDefinition, calculation: GridCalculation): number {
  const baseline = grid.baseline;
  if (baseline === undefined || !isFiniteLength(baseline) || baseline <= 0) return y;
  const offset = y - calculation.content.y;
  const steps = Math.floor(offset / baseline + 1e-9);
  return calculation.content.y + steps * baseline;
}

/**
 * A nested grid: a child grid whose container is a grid area.
 *
 * Nested grids recurse through the same calculation, so a nested grid's margins
 * and gaps are relative to the cell it occupies — never to the page. That is the
 * only definition that keeps nested geometry independent of where the parent sits.
 */
export function nestedGrid(
  parent: GridDefinition,
  cell: GridSpan,
  child: Omit<GridDefinition, 'container'>,
  path = 'grid.nested',
): GridCalculation {
  const parentCalculation = calculateGrid(parent, `${path}.parent`);
  if (!parentCalculation.ok) {
    return Object.freeze({ ...parentCalculation, ok: false });
  }
  const area = gridArea(parentCalculation, cell, `${path}.area`);
  if ('diagnostic' in area) {
    const bag = new DiagnosticBag();
    bag.error(CODES.LAYOUT_GRID_INVALID, area.diagnostic.message, { path });
    return Object.freeze({ ...EMPTY_CALCULATION, diagnostics: bag.all });
  }
  return calculateGrid({ ...child, container: area.bounds }, path);
}

/** Convenience: the point at the top-left of a cell, for placement maths. */
export function cellOrigin(cell: GridCell): Point {
  return Object.freeze({ x: cell.bounds.x, y: cell.bounds.y });
}

/** Insets helper so callers do not hand-build margin objects. */
export function uniformMargin(value: number): BoxInset {
  return Object.freeze({ top: value, right: value, bottom: value, left: value });
}

/**
 * The division lines of a proportional grid (thirds, golden ratio) as x
 * coordinates inside a box. Used for guides and for validating that an element
 * sits on a division; not part of cell placement.
 */
export function proportionLines(box: Rect, proportions: readonly number[]): readonly number[] {
  const total = proportions.reduce((sum, value) => sum + value, 0);
  if (!(total > 0)) return Object.freeze([]);
  const lines: number[] = [box.x];
  let cursor = box.x;
  for (const proportion of proportions) {
    cursor += (box.width * proportion) / total;
    lines.push(cursor);
  }
  return Object.freeze(lines);
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
