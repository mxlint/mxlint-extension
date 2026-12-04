import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export type ResizableColumnKey =
  | 'severity'
  | 'document'
  | 'module'
  | 'doctype'
  | 'rule'
  | 'category'
  | 'status';

export const RESIZABLE_COLUMNS: readonly ResizableColumnKey[] = [
  'severity',
  'document',
  'module',
  'doctype',
  'rule',
  'category',
  'status',
];

/** Width of the fixed (non-resizable) checkbox and bookmark columns. */
const FIXED_COLUMNS_WIDTH = 36 + 36;
const MIN_COLUMN_WIDTH = 48;
const MAX_COLUMN_WIDTH = 1200;
const STORAGE_KEY = 'mxlint.tableColumnWidths.v1';
const COMPACT_STORAGE_KEY = 'mxlint.tableColumnWidths.compact.v1';

/** Must match the narrow-pane media query in App.css. */
export const COMPACT_MEDIA_QUERY = '(max-width: 768px)';

/** Data columns that stay visible in the compact (narrow pane) layout. */
const COMPACT_COLUMNS: readonly ResizableColumnKey[] = ['severity', 'rule', 'status'];

type ColumnWidths = Partial<Record<ResizableColumnKey, number>>;

const clampWidth = (width: number): number =>
  Math.round(Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, width)));

const loadStoredWidths = (storageKey: string): ColumnWidths => {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const widths: ColumnWidths = {};
    for (const key of RESIZABLE_COLUMNS) {
      const value = parsed[key];
      if (typeof value === 'number' && Number.isFinite(value)) {
        widths[key] = clampWidth(value);
      }
    }
    return widths;
  } catch {
    return {};
  }
};

const saveStoredWidths = (storageKey: string, widths: ColumnWidths) => {
  try {
    if (Object.keys(widths).length === 0) {
      window.localStorage.removeItem(storageKey);
    } else {
      window.localStorage.setItem(storageKey, JSON.stringify(widths));
    }
  } catch {
    // Persistence is best-effort; ignore storage failures (e.g. sandboxed webview).
  }
};

const matchesCompact = (): boolean =>
  typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia(COMPACT_MEDIA_QUERY).matches;

/** Tracks whether the pane is narrow enough for the compact table layout. */
export function useCompactLayout(): boolean {
  const [compact, setCompact] = useState(matchesCompact);
  useEffect(() => {
    if (!window.matchMedia) return;
    const query = window.matchMedia(COMPACT_MEDIA_QUERY);
    const onChange = () => setCompact(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return compact;
}

interface DragState {
  column: ResizableColumnKey;
  startX: number;
  startWidth: number;
}

/**
 * Drag-to-resize behaviour for the lint results table columns.
 *
 * On the first drag all visible column widths are snapshotted to pixel values so the
 * rest of the table stays put while one column is resized. Widths persist in
 * localStorage separately for the wide and the compact (narrow pane) layout, since
 * the compact layout shows fewer columns; double-clicking any resize handle restores
 * the default layout.
 */
export function useResizableColumns(tableRef: React.RefObject<HTMLTableElement | null>, compact: boolean) {
  const [wideWidths, setWideWidths] = useState<ColumnWidths>(() => loadStoredWidths(STORAGE_KEY));
  const [compactWidths, setCompactWidths] = useState<ColumnWidths>(() => loadStoredWidths(COMPACT_STORAGE_KEY));
  const columnWidths = compact ? compactWidths : wideWidths;
  const setColumnWidths = compact ? setCompactWidths : setWideWidths;
  const visibleColumns = compact ? COMPACT_COLUMNS : RESIZABLE_COLUMNS;
  const [isResizing, setIsResizing] = useState(false);
  const dragRef = useRef<DragState | null>(null);

  useEffect(() => saveStoredWidths(STORAGE_KEY, wideWidths), [wideWidths]);
  useEffect(() => saveStoredWidths(COMPACT_STORAGE_KEY, compactWidths), [compactWidths]);

  const measureCurrentWidths = useCallback((): ColumnWidths => {
    const table = tableRef.current;
    const widths: ColumnWidths = {};
    if (!table) return widths;
    for (const key of visibleColumns) {
      const th = table.querySelector<HTMLTableCellElement>(`thead th.col-${key}`);
      if (th && th.offsetWidth > 0) {
        widths[key] = clampWidth(th.offsetWidth);
      }
    }
    return widths;
  }, [tableRef, visibleColumns]);

  const startResize = useCallback((column: ResizableColumnKey, event: React.PointerEvent) => {
    event.preventDefault();
    event.stopPropagation();

    // Snapshot every column to pixels (reflecting the current rendered
    // layout) so only the dragged column moves during the drag.
    const snapshot = measureCurrentWidths();
    const startWidth = snapshot[column];
    if (startWidth === undefined) return;

    setColumnWidths(snapshot);

    dragRef.current = { column, startX: event.clientX, startWidth };
    setIsResizing(true);

    const handlePointerMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      const nextWidth = clampWidth(drag.startWidth + (e.clientX - drag.startX));
      setColumnWidths(prev =>
        prev[drag.column] === nextWidth ? prev : { ...prev, [drag.column]: nextWidth }
      );
    };

    const stopResize = () => {
      dragRef.current = null;
      setIsResizing(false);
      document.body.classList.remove('is-resizing-columns');
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', stopResize);
      window.removeEventListener('pointercancel', stopResize);
    };

    document.body.classList.add('is-resizing-columns');
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', stopResize);
    window.addEventListener('pointercancel', stopResize);
  }, [measureCurrentWidths, setColumnWidths]);

  const resetColumnWidths = useCallback(() => {
    setColumnWidths({});
  }, [setColumnWidths]);

  const hasCustomWidths = Object.keys(columnWidths).length > 0;

  // When every visible column has an explicit width the table is sized to their sum,
  // so dragging tracks the pointer exactly and wide layouts scroll
  // horizontally instead of crushing other columns.
  const tableStyle = useMemo((): React.CSSProperties | undefined => {
    if (!hasCustomWidths) return undefined;
    let total = FIXED_COLUMNS_WIDTH;
    for (const key of visibleColumns) {
      const width = columnWidths[key];
      if (width === undefined) return undefined;
      total += width;
    }
    return { width: total, minWidth: '100%' };
  }, [columnWidths, hasCustomWidths, visibleColumns]);

  return { columnWidths, tableStyle, isResizing, hasCustomWidths, startResize, resetColumnWidths };
}
