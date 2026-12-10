import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';

// Types
import type {
  LintResultsData,
  DocumentInfo,
  Severity,
  Status,
  Rule,
  WebViewMessage,
  SortColumn,
  SortDirection,
  GroupBy,
  IssueFormat,
  Stats,
  ProcessedTestCaseWithId,
} from '@/types';

// Constants
import { ROW_HEIGHT, COMPACT_ROW_HEIGHT, FILTER_PRESETS, DEFAULT_SKIP_REASON } from '@/constants';
import type { FilterPreset } from '@/constants';

// Hooks
import { useVirtualList, useResizableColumns, useCompactLayout, useResizablePanel, RESIZABLE_COLUMNS } from '@/hooks';

// Utilities
import {
  postMessage,
  sendExtensionMessage,
  isWebviewBridgeAvailable,
  addWebviewMessageListener,
  removeWebviewMessageListener,
  djb2Hash,
  processTestCase,
  isOpenableDocument,
} from '@/utils';

// Context
import { useToast } from '@/context';

// Icons
import {
  ErrorIcon,
  CheckIcon,
  SkipIcon,
  RefreshIcon,
  FilterIcon,
  ExportIcon,
  SearchIcon,
  ClearIcon,
  GroupIcon,
  KeyboardIcon,
  PresetIcon,
  IssueIcon,
  ClipboardIcon,
  BookmarkIcon,
  SettingsIcon,
} from '@/components/icons';

// Components
import {
  MultiSelect,
  KeyboardShortcutsModal,
  SortableHeader,
  Button,
  Badge,
  Input,
  Checkbox,
  Spinner,
  EmptyState,
  Dialog,
} from '@/components/ui';
import {
  StatusFilterButton,
  FilterPresetButton,
  ClearFiltersButton,
  GroupBySelect,
  SelectAllCheckbox,
  IssueContentOutput,
} from '@/components/app';
import { VirtualRow } from '@/components/table';
import { DetailPanel } from '@/components/detail';
import { GroupedView } from '@/components/grouped';

import './App.css';

type NoqaEntryDraft = {
  document: string;
  rules: string[];
};

const normalizeBookmarkKey = (value: string): string => {
  let normalized = value.trim().replace(/\\/g, '/');
  const separatorIndex = normalized.indexOf('::');
  if (separatorIndex !== -1) {
    normalized = normalized.substring(separatorIndex + 2);
  }

  const modelsourceIndex = normalized.toLowerCase().indexOf('modelsource/');
  if (modelsourceIndex !== -1) {
    normalized = normalized.substring(modelsourceIndex + 'modelsource/'.length);
  }

  return normalized;
};

const FULL_RESULTS_OUTDATED_MESSAGE = 'Showing previous full-model results, which may be outdated. Click Run to lint the whole model.';

/** Time only for runs today, otherwise date and time. */
const formatLastRun = (date: Date): string => {
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
};

const App: React.FC = () => {
  // Core state
  const [data, setData] = useState<LintResultsData>({ testsuites: [], rules: [] });
  const [isLoading, setIsLoading] = useState(false);
  const { success, error: toastError, info } = useToast();

  // Filter state
  const [showFilterPanel, setShowFilterPanel] = useState(false);
  const [severityFilters, setSeverityFilters] = useState<Severity[]>(['HIGH', 'MEDIUM', 'LOW']);
  const [statusFilters, setStatusFilters] = useState<Status[]>(['fail', 'error']);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedModules, setSelectedModules] = useState<string[]>([]);
  const [selectedCategories, setSelectedCategories] = useState<string[]>([]);
  const [selectedDocTypes, setSelectedDocTypes] = useState<string[]>([]);

  // Display state
  const [sortColumn, setSortColumn] = useState<SortColumn>('severity');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  const [groupBy, setGroupBy] = useState<GroupBy>('none');
  const [showBookmarkedOnly, setShowBookmarkedOnly] = useState(false);
  const [bookmarkedIds, setBookmarkedIds] = useState<Set<string>>(() => new Set());
  const [bookmarksReady, setBookmarksReady] = useState(false);

  // UI state
  const [showKeyboardShortcuts, setShowKeyboardShortcuts] = useState(false);
  const [autoRefreshEnabled, setAutoRefreshEnabled] = useState(true);
  const [diffModeEnabled, setDiffModeEnabled] = useState(true);
  const diffSwitchRequestedRef = useRef(false);
  const [uiSettingsReady, setUiSettingsReady] = useState(false);
  const [lintResultsOutdated, setLintResultsOutdated] = useState(false);
  const [lastRunAt, setLastRunAt] = useState<Date | null>(null);
  // null until the backend reported whether MxLint is enabled for this project.
  const [mxlintEnabled, setMxlintEnabled] = useState<boolean | null>(null);
  const [showDisableDialog, setShowDisableDialog] = useState(false);
  const [enableBusy, setEnableBusy] = useState(false);
  const [selectedRowIndex, setSelectedRowIndex] = useState(-1);
  const [selectedIssues, setSelectedIssues] = useState<Set<string>>(() => new Set());
  const [showIssueModal, setShowIssueModal] = useState(false);
  const [issueContent, setIssueContent] = useState('');
  const [issueFormat, setIssueFormat] = useState<IssueFormat>('markdown');
  const [showConfigModal, setShowConfigModal] = useState(false);
  const [configContent, setConfigContent] = useState('');
  const [configLoading, setConfigLoading] = useState(false);
  const [configSaving, setConfigSaving] = useState(false);
  const [showNoqaReasonModal, setShowNoqaReasonModal] = useState(false);
  const [noqaReasonInput, setNoqaReasonInput] = useState('');
  const [pendingNoqaAddEntries, setPendingNoqaAddEntries] = useState<NoqaEntryDraft[]>([]);
  const [pendingNoqaRemoveEntries, setPendingNoqaRemoveEntries] = useState<NoqaEntryDraft[]>([]);
  const [closedPanelForId, setClosedPanelForId] = useState<string | null>(null);
  const [version, setVersion] = useState<string>('');

  const sendDiag = useCallback((event: string, detail: string) => {
    const url = `./api/diag?source=app&event=${encodeURIComponent(event)}&detail=${encodeURIComponent(detail)}`;
    void fetch(url).catch(() => {
      // Ignore diagnostics failures to avoid impacting user actions.
    });
  }, []);

  const getBookmarkKey = useCallback((testcase: ProcessedTestCaseWithId) => normalizeBookmarkKey(testcase.name), []);

  const dataHashRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const tableContainerRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const mainContentRef = useRef<HTMLDivElement>(null);

  // User-resizable table columns and detail panel
  const compactLayout = useCompactLayout();
  // Compact rows show the document below the rule name, so they need two lines.
  const rowHeight = compactLayout ? COMPACT_ROW_HEIGHT : ROW_HEIGHT;
  const {
    columnWidths,
    tableStyle,
    startResize: startColumnResize,
    resetColumnWidths,
  } = useResizableColumns(tableRef, compactLayout);
  const {
    width: detailPanelWidth,
    isResizing: isPanelResizing,
    startResize: startPanelResize,
    resetWidth: resetPanelWidth,
    handleKeyDown: handlePanelResizeKeyDown,
  } = useResizablePanel(mainContentRef);

  // Build rule map once
  const ruleMap = useMemo(() => {
    const map = new Map<string, Rule>();
    for (const rule of data.rules) {
      map.set(rule.path, rule);
    }
    return map;
  }, [data.rules]);

  // Process all testcases ONCE when data changes
  const allTestcases = useMemo((): ProcessedTestCaseWithId[] => {
    const result: ProcessedTestCaseWithId[] = [];
    for (const testsuite of data.testsuites) {
      for (const testcase of testsuite.testcases) {
        result.push(processTestCase(testsuite.name, testcase, ruleMap));
      }
    }
    return result;
  }, [data.testsuites, ruleMap]);

  // Extract unique values lazily
  const { uniqueModules, uniqueCategories, uniqueDocTypes } = useMemo(() => {
    if (!showFilterPanel && selectedModules.length === 0 && selectedCategories.length === 0 && selectedDocTypes.length === 0) {
      return { uniqueModules: [], uniqueCategories: [], uniqueDocTypes: [] };
    }
    const modules = new Set<string>();
    const categories = new Set<string>();
    const docTypes = new Set<string>();

    for (const tc of allTestcases) {
      if (tc.module) modules.add(tc.module);
      if (tc.rule?.category) categories.add(tc.rule.category);
      if (tc.doctype) docTypes.add(tc.doctype);
    }

    return {
      uniqueModules: [...modules].sort(),
      uniqueCategories: [...categories].sort(),
      uniqueDocTypes: [...docTypes].sort(),
    };
  }, [allTestcases, showFilterPanel, selectedModules.length, selectedCategories.length, selectedDocTypes.length]);

  // Calculate stats (without status filter for badge counts)
  const stats = useMemo((): Stats => {
    let pass = 0, skip = 0, fail = 0, error = 0;
    const severitySet = new Set(severityFilters);
    const moduleSet = selectedModules.length > 0 ? new Set(selectedModules) : null;
    const categorySet = selectedCategories.length > 0 ? new Set(selectedCategories) : null;
    const docTypeSet = selectedDocTypes.length > 0 ? new Set(selectedDocTypes) : null;
    const searchLower = searchQuery.toLowerCase().trim();

    for (const tc of allTestcases) {
      // Runtime/tool errors may not have a rule severity; keep them visible in stats.
      if (tc.status !== 'error' && (!tc.rule?.severity || !severitySet.has(tc.rule.severity))) continue;
      if (moduleSet && !moduleSet.has(tc.module)) continue;
      if (categorySet && tc.status !== 'error' && (!tc.rule?.category || !categorySet.has(tc.rule.category))) continue;
      if (docTypeSet && !docTypeSet.has(tc.doctype)) continue;
      if (showBookmarkedOnly && !bookmarkedIds.has(getBookmarkKey(tc))) continue;

      if (searchLower) {
        const searchable = `${tc.docname} ${tc.originalPath} ${tc.name} ${tc.module} ${tc.doctype} ${tc.rule?.ruleName || ''} ${tc.rule?.category || ''} ${tc.rule?.title || ''}`.toLowerCase();
        if (!searchable.includes(searchLower)) continue;
      }

      if (tc.status === 'error') error++;
      else if (tc.status === 'fail') fail++;
      else if (tc.status === 'skip') skip++;
      else pass++;
    }

    return { pass, skip, fail, error, total: pass + skip + fail + error, rules: data.rules.length };
  }, [allTestcases, severityFilters, selectedModules, selectedCategories, selectedDocTypes,
    searchQuery, showBookmarkedOnly, bookmarkedIds, data.rules.length, getBookmarkKey]);

  // Filter and sort for display
  const filteredTestcases = useMemo((): ProcessedTestCaseWithId[] => {
    const severitySet = new Set(severityFilters);
    const statusSet = new Set(statusFilters);
    const moduleSet = selectedModules.length > 0 ? new Set(selectedModules) : null;
    const categorySet = selectedCategories.length > 0 ? new Set(selectedCategories) : null;
    const docTypeSet = selectedDocTypes.length > 0 ? new Set(selectedDocTypes) : null;
    const searchLower = searchQuery.toLowerCase().trim();

    const filtered: ProcessedTestCaseWithId[] = [];

    for (const tc of allTestcases) {
      if (tc.status !== 'error' && (!tc.rule?.severity || !severitySet.has(tc.rule.severity))) continue;
      if (!statusSet.has(tc.status)) continue;
      if (moduleSet && !moduleSet.has(tc.module)) continue;
      if (categorySet && tc.status !== 'error' && (!tc.rule?.category || !categorySet.has(tc.rule.category))) continue;
      if (docTypeSet && !docTypeSet.has(tc.doctype)) continue;
      if (showBookmarkedOnly && !bookmarkedIds.has(getBookmarkKey(tc))) continue;

      if (searchLower) {
        const searchable = `${tc.docname} ${tc.originalPath} ${tc.name} ${tc.module} ${tc.doctype} ${tc.rule?.ruleName || ''} ${tc.rule?.category || ''} ${tc.rule?.title || ''} ${tc.failure?.message || ''}`.toLowerCase();
        if (!searchable.includes(searchLower)) continue;
      }

      filtered.push(tc);
    }

    filtered.sort((a, b) => {
      let cmp = 0;
      switch (sortColumn) {
        case 'severity': cmp = a.severityCode - b.severityCode; break;
        case 'document': cmp = a.docname.localeCompare(b.docname); break;
        case 'module': cmp = a.module.localeCompare(b.module); break;
        case 'doctype': cmp = a.doctype.localeCompare(b.doctype); break;
        case 'rule': cmp = (a.rule?.ruleName || '').localeCompare(b.rule?.ruleName || ''); break;
        case 'category': cmp = (a.rule?.category || '').localeCompare(b.rule?.category || ''); break;
        case 'status': cmp = a.statusCode - b.statusCode; break;
      }
      return sortDirection === 'asc' ? cmp : -cmp;
    });

    return filtered;
  }, [allTestcases, severityFilters, statusFilters, selectedModules, selectedCategories,
    selectedDocTypes, searchQuery, showBookmarkedOnly, bookmarkedIds, sortColumn, sortDirection, getBookmarkKey]);

  // Virtual list
  const { visibleItems, totalHeight, offsetY } = useVirtualList(
    filteredTestcases,
    tableContainerRef,
    rowHeight
  );

  // Progress widths
  const progressWidths = useMemo(() => {
    const { pass, skip, fail, error, total } = stats;
    if (total === 0) return { pass: 0, skip: 0, fail: 0, error: 0 };
    return {
      pass: (pass / total) * 100,
      skip: (skip / total) * 100,
      fail: (fail / total) * 100,
      error: (error / total) * 100,
    };
  }, [stats]);

  // Data fetching
  const reloadUiSettings = useCallback(async () => {
    try {
      const response = await fetch('./api/ui-settings');
      if (response.ok) {
        const payload = await response.json() as {
          success?: boolean;
          enabled?: boolean;
          diffModeEnabled?: boolean;
          autoRefreshEnabled?: boolean;
        };
        if (payload.success) {
          // Older backends do not report `enabled`; MxLint is always active there.
          setMxlintEnabled(payload.enabled !== false);
          if (typeof payload.diffModeEnabled === 'boolean') {
            setDiffModeEnabled(payload.diffModeEnabled);
          }
          if (typeof payload.autoRefreshEnabled === 'boolean') {
            setAutoRefreshEnabled(payload.autoRefreshEnabled);
          }
        }
      }
    } catch {
      // Keep defaults if loading fails.
    } finally {
      setUiSettingsReady(true);
    }
  }, []);

  const refreshData = useCallback(async () => {
    const endpoints = ['./api', './lint-results.json', '/lint-results.json'];

    try {
      for (const endpoint of endpoints) {
        try {
          const response = await fetch(endpoint);
          if (!response.ok) {
            continue;
          }

          const text = await response.text();
          const resultsTime = response.headers.get('X-MxLint-Results-Time');
          const parsedTime = resultsTime ? new Date(resultsTime) : null;
          setLastRunAt(parsedTime && !Number.isNaN(parsedTime.getTime()) ? parsedTime : null);
          const newHash = djb2Hash(text);
          if (newHash !== dataHashRef.current) {
            dataHashRef.current = newHash;
            setData(JSON.parse(text));
          }
          return true;
        } catch {
          // Try next endpoint.
        }
      }

      console.error('Failed to fetch lint results from all known endpoints.');
      return false;
    } catch (error) {
      console.error('Failed to fetch data:', error);
      return false;
    }
  }, []);

  // WebView message listener
  useEffect(() => {
    sendDiag('appMounted', `href=${window.location.href};hasBridge=${isWebviewBridgeAvailable()}`);

    const handleMessage = async (event: MessageEvent<WebViewMessage>) => {
      const { message } = event.data;
      if (message === 'refreshData') await refreshData();
      else if (message === 'start') setIsLoading(true);
      else if (message === 'end') setIsLoading(false);
      else if (message === 'lintSucceeded') setLintResultsOutdated(false);
      else if (message === 'lintFailed') setLintResultsOutdated(true);
      else if (message === 'modeResultsOutdated') info(FULL_RESULTS_OUTDATED_MESSAGE);
      else if (message === 'mxlintEnabledChanged') await reloadUiSettings();
    };

    if (addWebviewMessageListener(handleMessage)) {
      postMessage('MessageListenerRegistered');
    }
    return () => {
      removeWebviewMessageListener(handleMessage);
    };
  }, [refreshData, sendDiag, info, reloadUiSettings]);

  // Auto-refresh - use setTimeout to avoid synchronous setState in effect
  useEffect(() => {
    if (!uiSettingsReady) {
      return;
    }

    const timeoutId = setTimeout(() => void refreshData(), 0);
    if (!autoRefreshEnabled) return () => clearTimeout(timeoutId);

    const interval = setInterval(() => {
      void (async () => {
        const result = await sendExtensionMessage('refreshData');
        // In no-bridge environments (macOS), the backend cannot push refreshData events.
        // Pull updated results after a successful refresh trigger.
        if (result.transport === 'http' && result.success) {
          if (result.ran && result.lintSucceeded === false) {
            setLintResultsOutdated(true);
          } else if (result.ran && result.lintSucceeded) {
            setLintResultsOutdated(false);
          }
          await refreshData();
        }
      })();
    }, 1000);

    return () => {
      clearTimeout(timeoutId);
      clearInterval(interval);
    };
  }, [refreshData, autoRefreshEnabled, uiSettingsReady]);

  useEffect(() => {
    void reloadUiSettings();
  }, [reloadUiSettings]);

  useEffect(() => {
    if (!uiSettingsReady) {
      return;
    }
    void sendExtensionMessage('setAutoRefresh', { enabled: autoRefreshEnabled });
  }, [autoRefreshEnabled, uiSettingsReady]);

  useEffect(() => {
    if (!uiSettingsReady) {
      return;
    }
    const switchResults = diffSwitchRequestedRef.current;
    diffSwitchRequestedRef.current = false;
    void (async () => {
      if (switchResults && !isWebviewBridgeAvailable()) setIsLoading(true);
      const result = await sendExtensionMessage('setDiffMode', { enabled: diffModeEnabled, switchResults });
      // The bridge host pushes start/end/refreshData itself; over HTTP the switch completes in the response.
      if (switchResults && result.transport === 'http') {
        setLintResultsOutdated(result.lintSucceeded === false);
        if (result.resultsOutdated) info(FULL_RESULTS_OUTDATED_MESSAGE);
        await refreshData();
        setIsLoading(false);
      }
    })();
  }, [diffModeEnabled, uiSettingsReady, refreshData, info]);

  useEffect(() => {
    const loadVersion = async () => {
      try {
        const response = await fetch('./api/version');
        if (!response.ok) {
          return;
        }

        const payload = await response.json() as { version?: string };
        if (payload.version) {
          setVersion(payload.version);
        }
      } catch {
        // Version is informational only; ignore failures.
      }
    };

    void loadVersion();
  }, []);

  useEffect(() => {
    const loadBookmarks = async () => {
      try {
        const response = await fetch('./api/bookmarks');
        if (!response.ok) {
          return;
        }

        const payload = await response.json() as { success?: boolean; bookmarks?: string[] };
        if (payload.success && Array.isArray(payload.bookmarks)) {
          setBookmarkedIds(new Set(payload.bookmarks.map(normalizeBookmarkKey)));
        }
      } catch {
        // Keep empty bookmarks set if loading fails.
      } finally {
        setBookmarksReady(true);
      }
    };

    void loadBookmarks();
  }, []);

  useEffect(() => {
    if (!bookmarksReady) {
      return;
    }

    const saveBookmarks = async () => {
      try {
        await fetch('./api/bookmarks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ bookmarks: [...bookmarkedIds] }),
        });
      } catch {
        // Avoid surfacing transient write errors in the main UI flow.
      }
    };

    void saveBookmarks();
  }, [bookmarkedIds, bookmarksReady]);

  // Scroll selected row into view
  useEffect(() => {
    if (selectedRowIndex >= 0 && tableContainerRef.current) {
      const scrollTo = selectedRowIndex * rowHeight;
      const container = tableContainerRef.current;
      if (scrollTo < container.scrollTop || scrollTo > container.scrollTop + container.clientHeight - rowHeight) {
        container.scrollTop = scrollTo - container.clientHeight / 2;
      }
    }
  }, [selectedRowIndex, rowHeight]);

  // Handlers
  const handleOpenDocument = useCallback((docInfo: DocumentInfo) => postMessage('openDocument', docInfo), []);

  const resetSelectionAndScroll = useCallback(() => {
    setSelectedRowIndex(-1);
    setClosedPanelForId(null);
    if (tableContainerRef.current) {
      tableContainerRef.current.scrollTop = 0;
    }
  }, []);

  const handleSeverityChange = useCallback((severity: Severity, checked: boolean) => {
    setSeverityFilters(prev => checked ? [...prev, severity] : prev.filter(s => s !== severity));
    resetSelectionAndScroll();
  }, [resetSelectionAndScroll]);

  const handleStatusChange = useCallback((status: Status, checked: boolean) => {
    setStatusFilters(prev => checked ? [...prev, status] : prev.filter(s => s !== status));
    resetSelectionAndScroll();
  }, [resetSelectionAndScroll]);

  const setStatusOnly = useCallback((status: Status) => {
    setStatusFilters([status]);
    resetSelectionAndScroll();
  }, [resetSelectionAndScroll]);

  const handleSearchChange = useCallback((value: string) => {
    setSearchQuery(value);
    resetSelectionAndScroll();
  }, [resetSelectionAndScroll]);

  const clearSearch = useCallback(() => {
    handleSearchChange('');
  }, [handleSearchChange]);

  const handleModulesChange = useCallback((modules: string[]) => {
    setSelectedModules(modules);
    resetSelectionAndScroll();
  }, [resetSelectionAndScroll]);

  const handleCategoriesChange = useCallback((categories: string[]) => {
    setSelectedCategories(categories);
    resetSelectionAndScroll();
  }, [resetSelectionAndScroll]);

  const handleDocTypesChange = useCallback((docTypes: string[]) => {
    setSelectedDocTypes(docTypes);
    resetSelectionAndScroll();
  }, [resetSelectionAndScroll]);

  const toggleBookmarkedOnly = useCallback(() => {
    setShowBookmarkedOnly(prev => !prev);
    resetSelectionAndScroll();
  }, [resetSelectionAndScroll]);

  const toggleBookmark = useCallback((id: string) => {
    setBookmarkedIds(prev => {
      const next = new Set(prev);
      const key = normalizeBookmarkKey(id);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }, []);

  const toggleIssueSelection = useCallback((id: string) => {
    setSelectedIssues(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const selectAllVisible = useCallback(() => {
    setSelectedIssues(new Set(filteredTestcases.map(tc => tc.id)));
  }, [filteredTestcases]);

  const clearSelection = useCallback(() => setSelectedIssues(new Set()), []);

  const handleSort = useCallback((column: SortColumn) => {
    if (sortColumn === column) {
      setSortDirection((d: SortDirection) => d === 'asc' ? 'desc' : 'asc');
    } else {
      setSortColumn(column);
      setSortDirection('asc');
    }
  }, [sortColumn]);

  const handleEnableMxLint = useCallback(async () => {
    setEnableBusy(true);
    try {
      const result = await sendExtensionMessage('enableMxLint');
      if (!result.success) throw new Error(result.error || 'Could not enable MxLint.');
      if (result.transport === 'http') {
        setLintResultsOutdated(result.lintSucceeded === false);
        await reloadUiSettings();
        await refreshData();
      } else {
        // The bridge host confirms with mxlintEnabledChanged and pushes start/end/refreshData for the first lint.
        setMxlintEnabled(true);
      }
      success('MxLint enabled for this project.');
    } catch (err) {
      toastError(err instanceof Error ? err.message : 'Could not enable MxLint.');
    } finally {
      setEnableBusy(false);
    }
  }, [reloadUiSettings, refreshData, success, toastError]);

  const handleDisableMxLint = useCallback(async (removeFiles: boolean) => {
    setShowDisableDialog(false);
    const result = await sendExtensionMessage('disableMxLint', { removeFiles });
    if (!result.success) {
      toastError(result.error || 'Could not disable MxLint.');
      return;
    }
    setMxlintEnabled(false);
    success(removeFiles ? 'MxLint disabled and its files removed.' : 'MxLint disabled for this project.');
  }, [success, toastError]);

  const handleManualRefresh = useCallback(async () => {
    sendDiag('manualRefreshClicked', `href=${window.location.href};hasBridge=${isWebviewBridgeAvailable()}`);
    try {
      const payload = await sendExtensionMessage('runLintNow');
      if (!payload.success) {
        throw new Error(payload.error || 'Run lint failed.');
      }

      if (payload.transport === 'bridge') {
        success('Manual lint run started.');
      } else {
        if (payload.lintSucceeded === false) {
          setLintResultsOutdated(true);
          toastError(payload.error || 'Lint failed. Displayed results may be outdated.');
        } else {
          setLintResultsOutdated(false);
          success('Manual lint run completed.');
        }
        await refreshData();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to run lint.';
      setLintResultsOutdated(true);
      toastError(message);
    }
  }, [refreshData, sendDiag, success, toastError]);

  const applyNoqaChanges = useCallback(async (
    addEntriesDraft: NoqaEntryDraft[],
    removeEntriesDraft: NoqaEntryDraft[],
    reason: string
  ) => {
    const addEntries = addEntriesDraft.map(entry => ({ ...entry, reason }));
    const removeEntries = removeEntriesDraft.map(entry => ({ ...entry, reason: '' }));

    try {
      const updateNoqa = async (action: 'add' | 'remove', entries: typeof addEntries): Promise<void> => {
        if (entries.length === 0) {
          return;
        }

        const response = await fetch('./api/noqa', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, entries }),
        });

        if (!response.ok) {
          let serverError = '';
          try {
            const payload = await response.json() as { error?: string };
            serverError = payload.error || '';
          } catch {
            // ignore JSON parse failures and fall back to status text
          }
          const message = serverError
            ? `NOQA ${action} failed (${response.status}): ${serverError}`
            : `NOQA ${action} failed with status ${response.status}`;
          throw new Error(message);
        }
      };

      await updateNoqa('add', addEntries);
      await updateNoqa('remove', removeEntries);

      const addedRules = addEntries.reduce((sum, entry) => sum + entry.rules.length, 0);
      const removedRules = removeEntries.reduce((sum, entry) => sum + entry.rules.length, 0);
      const messages: string[] = [];
      if (addedRules > 0) {
        messages.push(`added NOQA for ${addEntries.length} document(s), ${addedRules} rule(s)`);
      }
      if (removedRules > 0) {
        messages.push(`removed NOQA for ${removeEntries.length} document(s), ${removedRules} rule(s)`);
      }
      success(messages.length > 0 ? `${messages.join('; ')}.` : 'NOQA updated.');
      void sendExtensionMessage('runLintNow');
    } catch (err) {
      console.error('Failed to update NOQA config:', err);
      const message = err instanceof Error ? err.message : 'Failed to update NOQA configuration.';
      toastError(message);
    }
  }, [success, toastError]);

  const cancelNoqaReasonModal = useCallback(() => {
    setShowNoqaReasonModal(false);
    setPendingNoqaAddEntries([]);
    setPendingNoqaRemoveEntries([]);
    setNoqaReasonInput('');
  }, []);

  const confirmNoqaReasonModal = useCallback(() => {
    const reason = noqaReasonInput.trim() || DEFAULT_SKIP_REASON;

    const addEntries = pendingNoqaAddEntries;
    const removeEntries = pendingNoqaRemoveEntries;
    setShowNoqaReasonModal(false);
    setPendingNoqaAddEntries([]);
    setPendingNoqaRemoveEntries([]);
    setNoqaReasonInput('');
    void applyNoqaChanges(addEntries, removeEntries, reason);
  }, [applyNoqaChanges, noqaReasonInput, pendingNoqaAddEntries, pendingNoqaRemoveEntries]);

  const handleNoqaSelected = useCallback(async () => {
    const addEntriesMap = new Map<string, Set<string>>();
    const removeEntriesMap = new Map<string, Set<string>>();
    for (const tc of filteredTestcases) {
      if (!selectedIssues.has(tc.id)) continue;
      const ruleNumber = tc.rule?.ruleNumber?.trim();
      if (!tc.name || !ruleNumber) continue;

      let documentPath = tc.name.replace(/\\/g, '/');
      const modelsourceIndex = documentPath.toLowerCase().indexOf('modelsource/');
      if (modelsourceIndex !== -1) {
        documentPath = documentPath.substring(modelsourceIndex + 'modelsource/'.length);
      }
      if (documentPath.endsWith('.yaml')) {
        documentPath = documentPath.substring(0, documentPath.length - '.yaml'.length);
      }
      if (!documentPath) continue;

      const targetMap = tc.status === 'skip' ? removeEntriesMap : addEntriesMap;
      if (!targetMap.has(documentPath)) {
        targetMap.set(documentPath, new Set<string>());
      }
      targetMap.get(documentPath)?.add(ruleNumber);
    }

    if (addEntriesMap.size === 0 && removeEntriesMap.size === 0) {
      toastError('Select issues with valid document and rule numbers first.');
      return;
    }

    const addEntries = [...addEntriesMap.entries()].map(([document, rules]) => ({
      document,
      rules: [...rules],
    }));
    const removeEntries = [...removeEntriesMap.entries()].map(([document, rules]) => ({
      document,
      rules: [...rules],
    }));

    if (addEntries.length > 0) {
      setPendingNoqaAddEntries(addEntries);
      setPendingNoqaRemoveEntries(removeEntries);
      setNoqaReasonInput('');
      setShowNoqaReasonModal(true);
      return;
    }

    // Pure unskip operation does not need a reason.
    await applyNoqaChanges([], removeEntries, '');
  }, [filteredTestcases, selectedIssues, toastError, applyNoqaChanges]);

  const clearAllFilters = useCallback(() => {
    setSeverityFilters(['HIGH', 'MEDIUM', 'LOW']);
    setStatusFilters(['fail', 'error']);
    setSelectedModules([]);
    setSelectedCategories([]);
    setSelectedDocTypes([]);
    setSearchQuery('');
    setShowBookmarkedOnly(false);
    resetSelectionAndScroll();
  }, [resetSelectionAndScroll]);

  const applyPreset = useCallback((preset: FilterPreset) => {
    setStatusFilters(preset.filters.statuses);
    setSeverityFilters(preset.filters.severities);
    setSelectedModules([]);
    setSelectedCategories([]);
    setSelectedDocTypes([]);
    setSearchQuery('');
    setShowBookmarkedOnly(false);
    resetSelectionAndScroll();
  }, [resetSelectionAndScroll]);

  const handleExport = useCallback(() => {
    const headers = ['Severity', 'Document', 'OriginalPath', 'Module', 'Type', 'Rule', 'Category', 'Status', 'Error'];
    const rows = [headers.join(',')];
    for (const tc of filteredTestcases) {
      rows.push([
        tc.rule?.severity || '', tc.docname, tc.originalPath || tc.name, tc.module, tc.doctype,
        tc.rule?.ruleName || '', tc.rule?.category || '', tc.status,
        (tc.failure?.message || '').replace(/"/g, '""').replace(/\n/g, ' ')
      ].map(c => `"${c}"`).join(','));
    }
    const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `lint-results-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(link.href);
    const count = filteredTestcases.length;
    success(`Exported ${count} row${count === 1 ? '' : 's'} to CSV.`);
  }, [filteredTestcases, success]);

  // Generate Issue Content
  const generateIssueContent = useCallback((format: IssueFormat): string => {
    const selected = filteredTestcases.filter(tc => selectedIssues.has(tc.id));
    if (selected.length === 0) return '';

    const byModule = new Map<string, ProcessedTestCaseWithId[]>();
    for (const tc of selected) {
      const module = tc.module || '(No Module)';
      if (!byModule.has(module)) byModule.set(module, []);
      byModule.get(module)!.push(tc);
    }

    const severityCounts = { HIGH: 0, MEDIUM: 0, LOW: 0 };
    for (const tc of selected) {
      const sev = tc.rule?.severity;
      if (sev && sev in severityCounts) {
        severityCounts[sev as keyof typeof severityCounts]++;
      }
    }

    if (format === 'jira') {
      let content = `h2. Technical Debt: Lint Issues Cleanup\n\n`;
      content += `h3. Summary\n\n`;
      content += `||Severity||Count||\n`;
      if (severityCounts.HIGH > 0) content += `|High|${severityCounts.HIGH}|\n`;
      if (severityCounts.MEDIUM > 0) content += `|Medium|${severityCounts.MEDIUM}|\n`;
      if (severityCounts.LOW > 0) content += `|Low|${severityCounts.LOW}|\n`;
      content += `|*Total*|*${selected.length}*|\n\n`;
      content += `h3. Issues to Address\n\n`;

      for (const [module, issues] of byModule) {
        content += `h4. Module: {{${module}}}\n\n`;
        issues.sort((a, b) => (a.severityCode || 3) - (b.severityCode || 3));

        for (const tc of issues) {
          content += `* *${tc.rule?.ruleName || 'Unknown Rule'}* in {{${tc.docname}}}\n`;
          if (tc.rule?.title) content += `** ${tc.rule.title}\n`;
          if (tc.failure?.message) {
            const shortMessage = tc.failure.message.split('\n')[0].substring(0, 200);
            content += `** Error: {{${shortMessage}${tc.failure.message.length > 200 ? '...' : ''}}}\n`;
          }
          if (tc.rule?.remediation) content += `** Remediation: ${tc.rule.remediation}\n`;
        }
        content += `\n`;
      }

      content += `h3. Acceptance Criteria\n\n`;
      content += `* All listed lint issues are resolved\n`;
      content += `* No new lint issues introduced\n`;
      content += `* Code review completed\n`;
      content += `* Tests passing\n\n`;
      content += `----\n`;
      content += `_Generated from Lint Results Pane on ${new Date().toLocaleDateString()}_\n`;

      return content;
    } else if (format === 'plain') {
      let content = `TECHNICAL DEBT: LINT ISSUES CLEANUP\n`;
      content += `${'='.repeat(40)}\n\n`;

      content += `SUMMARY\n${'-'.repeat(20)}\n`;
      if (severityCounts.HIGH > 0) content += `High:   ${severityCounts.HIGH}\n`;
      if (severityCounts.MEDIUM > 0) content += `Medium: ${severityCounts.MEDIUM}\n`;
      if (severityCounts.LOW > 0) content += `Low:    ${severityCounts.LOW}\n`;
      content += `Total:  ${selected.length}\n\n`;

      content += `ISSUES TO ADDRESS\n${'-'.repeat(20)}\n\n`;

      for (const [module, issues] of byModule) {
        content += `MODULE: ${module}\n\n`;
        issues.sort((a, b) => (a.severityCode || 3) - (b.severityCode || 3));

        for (const tc of issues) {
          const severity = tc.rule?.severity || 'LOW';
          content += `  [ ] [${severity}] ${tc.rule?.ruleName || 'Unknown Rule'}\n`;
          content += `      Document: ${tc.docname}\n`;
          if (tc.rule?.title) content += `      Title: ${tc.rule.title}\n`;
          if (tc.failure?.message) {
            const shortMessage = tc.failure.message.split('\n')[0].substring(0, 150);
            content += `      Error: ${shortMessage}${tc.failure.message.length > 150 ? '...' : ''}\n`;
          }
          if (tc.rule?.remediation) content += `      Fix: ${tc.rule.remediation}\n`;
          content += `\n`;
        }
      }

      content += `ACCEPTANCE CRITERIA\n${'-'.repeat(20)}\n`;
      content += `[ ] All listed lint issues are resolved\n`;
      content += `[ ] No new lint issues introduced\n`;
      content += `[ ] Code review completed\n`;
      content += `[ ] Tests passing\n\n`;
      content += `Generated: ${new Date().toLocaleDateString()}\n`;

      return content;
    } else {
      // Markdown format
      let md = `## Technical Debt: Lint Issues Cleanup\n\n`;
      md += `### Summary\n\n`;
      md += `| Severity | Count |\n|----------|-------|\n`;
      if (severityCounts.HIGH > 0) md += `| High | ${severityCounts.HIGH} |\n`;
      if (severityCounts.MEDIUM > 0) md += `| Medium | ${severityCounts.MEDIUM} |\n`;
      if (severityCounts.LOW > 0) md += `| Low | ${severityCounts.LOW} |\n`;
      md += `| **Total** | **${selected.length}** |\n\n`;

      md += `### Issues to Address\n\n`;

      for (const [module, issues] of byModule) {
        md += `#### Module: \`${module}\`\n\n`;
        issues.sort((a, b) => (a.severityCode || 3) - (b.severityCode || 3));

        for (const tc of issues) {
          md += `- [ ] **${tc.rule?.ruleName || 'Unknown Rule'}** in \`${tc.docname}\`\n`;
          if (tc.rule?.title) md += `  - ${tc.rule.title}\n`;
          if (tc.failure?.message) {
            const shortMessage = tc.failure.message.split('\n')[0].substring(0, 200);
            md += `  - Error: \`${shortMessage}${tc.failure.message.length > 200 ? '...' : ''}\`\n`;
          }
          if (tc.rule?.remediation) md += `  - Remediation: ${tc.rule.remediation}\n`;
          md += `\n`;
        }
      }

      md += `### Acceptance Criteria\n\n`;
      md += `- [ ] All listed lint issues are resolved\n`;
      md += `- [ ] No new lint issues introduced\n`;
      md += `- [ ] Code review completed\n`;
      md += `- [ ] Tests passing\n\n`;
      md += `---\n`;
      md += `*Generated from Lint Results Pane on ${new Date().toLocaleDateString()}*\n`;

      return md;
    }
  }, [filteredTestcases, selectedIssues]);

  const openIssueModal = useCallback(() => {
    const content = generateIssueContent(issueFormat);
    setIssueContent(content);
    setShowIssueModal(true);
  }, [generateIssueContent, issueFormat]);

  const handleFormatChange = useCallback((format: IssueFormat) => {
    setIssueFormat(format);
    setIssueContent(generateIssueContent(format));
  }, [generateIssueContent]);

  const copyToClipboard = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(issueContent);
      success('Issue content copied to clipboard.');
    } catch (err) {
      console.error('Failed to copy:', err);
      toastError('Failed to copy issue content.');
    }
  }, [issueContent, success, toastError]);

  const loadConfig = useCallback(async () => {
    setConfigLoading(true);
    try {
      const response = await fetch('./api/config');
      if (!response.ok) {
        throw new Error(`Failed to load config (${response.status})`);
      }
      const payload = await response.json() as { success?: boolean; content?: string; error?: string };
      if (!payload.success) {
        throw new Error(payload.error || 'Failed to load config.');
      }
      setConfigContent(payload.content ?? '');
    } catch (err) {
      console.error('Failed to load config:', err);
      toastError('Failed to load mxlint.yaml.');
    } finally {
      setConfigLoading(false);
    }
  }, [toastError]);

  const openConfigModal = useCallback(() => {
    setShowConfigModal(true);
    void loadConfig();
  }, [loadConfig]);

  const saveConfig = useCallback(async () => {
    if (!configContent.trim()) {
      toastError('Config cannot be empty.');
      return;
    }

    setConfigSaving(true);
    try {
      const response = await fetch('./api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: configContent }),
      });

      if (!response.ok) {
        throw new Error(`Failed to save config (${response.status})`);
      }

      const payload = await response.json() as { success?: boolean; error?: string };
      if (!payload.success) {
        throw new Error(payload.error || 'Failed to save config.');
      }

      success('mxlint.yaml saved.');
      setShowConfigModal(false);
      postMessage('runLintNow');
    } catch (err) {
      console.error('Failed to save config:', err);
      toastError('Failed to save mxlint.yaml.');
    } finally {
      setConfigSaving(false);
    }
  }, [configContent, success, toastError]);

  const handleSelectRow = useCallback((index: number) => {
    setSelectedRowIndex(index);
    setClosedPanelForId(null);
  }, []);

  const handleSelectRowById = useCallback((id: string) => {
    const index = filteredTestcases.findIndex(tc => tc.id === id);
    if (index >= 0) {
      setSelectedRowIndex(index);
      setClosedPanelForId(null);
    }
  }, [filteredTestcases]);

  const hasDefaultStatusFilters =
    statusFilters.length === 2 && statusFilters.includes('fail') && statusFilters.includes('error');
  const hasActiveFilters = searchQuery || selectedModules.length || selectedCategories.length ||
    selectedDocTypes.length || showBookmarkedOnly || severityFilters.length !== 3 ||
    !hasDefaultStatusFilters;

  const selectedCount = useMemo(() =>
    filteredTestcases.filter(tc => selectedIssues.has(tc.id)).length,
    [filteredTestcases, selectedIssues]
  );

  const isAllSelected = filteredTestcases.length > 0 && filteredTestcases.every(tc => selectedIssues.has(tc.id));
  const isSomeSelected = filteredTestcases.some(tc => selectedIssues.has(tc.id)) && !isAllSelected;

  // Keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        if (e.key === 'Escape') {
          clearSearch();
          (e.target as HTMLElement).blur();
        }
        return;
      }

      switch (e.key) {
        case '1': setStatusOnly('fail'); break;
        case '2': setStatusOnly('skip'); break;
        case '3': setStatusOnly('pass'); break;
        case '4': setStatusOnly('error'); break;
        case 'r': case 'R': void handleManualRefresh(); break;
        case 'b': case 'B':
          if (selectedRowIndex >= 0 && filteredTestcases[selectedRowIndex]) {
            toggleBookmark(getBookmarkKey(filteredTestcases[selectedRowIndex]));
          }
          break;
        case 'e': case 'E': handleExport(); break;
        case '?': setShowKeyboardShortcuts(true); break;
        case 'Escape':
          setShowKeyboardShortcuts(false);
          setShowIssueModal(false);
          setSelectedRowIndex(-1);
          setClosedPanelForId(null);
          break;
        case 'f': case 'F':
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            searchInputRef.current?.focus();
          }
          break;
        case 'ArrowUp':
          e.preventDefault();
          setSelectedRowIndex(prev => Math.max(0, prev - 1));
          break;
        case 'ArrowDown':
          e.preventDefault();
          setSelectedRowIndex(prev => prev < 0 ? 0 : Math.min(filteredTestcases.length - 1, prev + 1));
          break;
        case 'Enter':
          if (selectedRowIndex >= 0) {
            const tc = filteredTestcases[selectedRowIndex];
            if (tc && isOpenableDocument(tc.docname)) {
              handleOpenDocument({ document: tc.docname, type: tc.doctype, module: tc.module });
            }
          }
          break;
        case ' ':
        case 'x': case 'X':
          e.preventDefault();
          if (selectedRowIndex >= 0 && filteredTestcases[selectedRowIndex]) {
            toggleIssueSelection(filteredTestcases[selectedRowIndex].id);
          }
          break;
        case 'a': case 'A':
          if (e.ctrlKey || e.metaKey) { e.preventDefault(); selectAllVisible(); }
          break;
        case 'd': case 'D':
          if (e.ctrlKey || e.metaKey) { e.preventDefault(); clearSelection(); }
          break;
        case 'i': case 'I':
          if (selectedCount > 0) openIssueModal();
          break;
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [selectedRowIndex, filteredTestcases, toggleBookmark, toggleIssueSelection,
    handleOpenDocument, handleExport, handleManualRefresh, selectAllVisible, clearSelection,
    selectedCount, openIssueModal, clearSearch, setStatusOnly, getBookmarkKey]);

  if (mxlintEnabled === false) {
    return (
      <div className="lint-pane">
        <div className="mxlint-disabled">
          <h2>MxLint is not enabled for this project</h2>
          <p>
            MxLint does nothing in this project until you enable it: no lint runs and no files are added.
          </p>
          <p className="mxlint-disabled__files">
            Enabling adds <code>mxlint.yaml</code> and a <code>modelsource</code> folder to the project
            (commit them to share MxLint with your team) and keeps its cache in <code>.mendix-cache</code>.
          </p>
          <Button variant="primary" onClick={() => void handleEnableMxLint()} disabled={enableBusy}>
            {enableBusy ? 'Enabling…' : 'Enable MxLint'}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="lint-pane">
      {lintResultsOutdated && (
        <div className="lint-outdated-banner" role="alert">
          <strong>Lint failed.</strong> The results below may be outdated. Fix the error and run lint again.
          <button
            type="button"
            className="lint-outdated-banner__dismiss"
            onClick={() => setLintResultsOutdated(false)}
            title="Dismiss warning"
            aria-label="Dismiss warning"
          >
            Ã—
          </button>
        </div>
      )}
      {(data.diagnostics?.length ?? 0) > 0 && (
        <div className="lint-diagnostics-banner" role="status">
          <strong>{data.diagnostics!.length} tool issue{data.diagnostics!.length === 1 ? '' : 's'}.</strong>
          <ul className="lint-diagnostics-banner__list">
            {data.diagnostics!.slice(0, 5).map((diagnostic, index) => (
              <li key={`${diagnostic.code}-${index}`}>
                [{diagnostic.code}] {diagnostic.message}
              </li>
            ))}
          </ul>
          {data.diagnostics!.length > 5 && (
            <div className="lint-diagnostics-banner__more">
              +{data.diagnostics!.length - 5} more (see CLI log for details)
            </div>
          )}
        </div>
      )}
      {/* Toolbar */}
      <div className="lint-pane-toolbar">
        <div className="toolbar-group toolbar-group--status">
          <StatusFilterButton
            active={statusFilters.includes('fail') && statusFilters.length === 1}
            onClick={() => setStatusOnly('fail')}
            title="Show only policy violations"
            icon={<ErrorIcon />}
            iconClassName="error"
            count={stats.fail}
            label="Failures"
          />

          <StatusFilterButton
            active={statusFilters.includes('error') && statusFilters.length === 1}
            onClick={() => setStatusOnly('error')}
            title="Show only rule/tool runtime errors"
            icon={<ErrorIcon />}
            iconClassName="warning"
            count={stats.error}
            label="Tool errors"
          />

          <StatusFilterButton
            active={statusFilters.includes('skip') && statusFilters.length === 1}
            onClick={() => setStatusOnly('skip')}
            title="Show only skipped test cases"
            icon={<SkipIcon />}
            iconClassName="skip"
            count={stats.skip}
            label="Skipped"
          />

          <StatusFilterButton
            active={statusFilters.includes('pass') && statusFilters.length === 1}
            onClick={() => setStatusOnly('pass')}
            title="Show only passing test cases"
            icon={<CheckIcon />}
            iconClassName="pass"
            count={stats.pass}
            label="Passed"
          />
        </div>

        <div className="toolbar-group toolbar-group--search">
          <div className="toolbar-search">
            <Input
              ref={searchInputRef}
              value={searchQuery}
              onChange={e => handleSearchChange(e.target.value)}
              placeholder="Search documents, rules, modules..."
              leftIcon={<SearchIcon />}
              clearable
              onClear={clearSearch}
              size="sm"
            />
          </div>
        </div>

        <div className="toolbar-group">
          <Button size="sm" variant="ghost" icon={<RefreshIcon />} onClick={() => void handleManualRefresh()} title="Run lint now (R)">
            Run
          </Button>

          <Button
            size="sm"
            variant="ghost"
            onClick={() => setAutoRefreshEnabled(prev => !prev)}
            title="Toggle automatic lint refresh"
            className={autoRefreshEnabled ? 'active' : ''}
          >
            Auto {autoRefreshEnabled ? 'On' : 'Off'}
          </Button>

          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              diffSwitchRequestedRef.current = true;
              setDiffModeEnabled(prev => !prev);
            }}
            title="Toggle diff mode: show results for uncommitted model changes only, or for the whole model"
            className={diffModeEnabled ? 'active' : ''}
          >
            Diff {diffModeEnabled ? 'On' : 'Off'}
          </Button>

          <Button
            size="sm"
            variant="ghost"
            icon={<FilterIcon />}
            onClick={() => setShowFilterPanel(v => !v)}
            title="Toggle advanced filters"
            className={showFilterPanel ? 'active' : ''}
          >
            Filters
            {hasActiveFilters && <Badge variant="error" dot className="filter-badge-dot" />}
          </Button>

          <Button size="sm" variant="ghost" icon={<ExportIcon />} onClick={handleExport} title="Export current results to CSV (E)">
            CSV
          </Button>
        </div>

        {selectedCount > 0 && (
          <div className="toolbar-group toolbar-group--selection">
            <Badge variant="info" size="sm">{selectedCount} selected</Badge>
            <Button
              size="sm"
              variant="ghost"
              icon={<IssueIcon />}
              onClick={openIssueModal}
              title={`Create issue for ${selectedCount} selected items`}
              className="has-selection"
            >
              Issue
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<SkipIcon />}
              onClick={() => void handleNoqaSelected()}
              title="Toggle skip for selected issues"
            >
              (Un)Skip
            </Button>
            <Button size="sm" variant="ghost" icon={<ClearIcon />} onClick={clearSelection} title="Clear selection" />
          </div>
        )}

        <div className="toolbar-group toolbar-group--secondary">
          <Button
            size="sm"
            variant="ghost"
            icon={<BookmarkIcon filled={showBookmarkedOnly} />}
            onClick={toggleBookmarkedOnly}
            title="Show bookmarked items only"
            className={showBookmarkedOnly ? 'active' : ''}
          >
            Bookmarks
          </Button>
          <Badge variant="info" size="sm">{bookmarkedIds.size}</Badge>
          <Button
            size="sm"
            variant="ghost"
            onClick={openConfigModal}
            icon={<SettingsIcon />}
            title="Edit mxlint.yaml configuration"
          />
          <Button size="sm" variant="ghost" icon={<KeyboardIcon />} onClick={() => setShowKeyboardShortcuts(true)} title="Show keyboard shortcuts (?)" />
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setShowDisableDialog(true)}
            title="Disable MxLint for this project"
          >
            Disable
          </Button>
          {version && (
            <span className="toolbar-version" title={`MxLint Extension version ${version}`}>
              v{version}
            </span>
          )}
        </div>
      </div>

      {/* Summary Section */}
      <div className="summary-section">
        <div
          className={`scope-indicator ${diffModeEnabled ? 'scope-diff' : 'scope-full'}`}
          title={diffModeEnabled
            ? 'Diff On: results cover only model documents changed since the last git commit'
            : 'Diff Off: results cover the whole model'}
        >
          <span className="scope-label">
            <span className="scope-dot" aria-hidden="true">●</span>
            {diffModeEnabled ? 'Uncommitted changes' : 'Whole model'}
          </span>
          {lastRunAt && (
            <span className="scope-last-run" title={lastRunAt.toLocaleString()}>
              Last run {formatLastRun(lastRunAt)}
            </span>
          )}
        </div>
        <div className="summary-stats">
          <div className="stat-item" title={`Passing: ${stats.pass} (${progressWidths.pass.toFixed(1)}%)`}>
            <span className="stat-label">Pass:</span>
            <span className="stat-value pass">{stats.pass}</span>
            <span className="stat-percent pass">({progressWidths.pass.toFixed(1)}%)</span>
          </div>
          <div className="stat-item" title={`Skipped: ${stats.skip} (${progressWidths.skip.toFixed(1)}%)`}>
            <span className="stat-label">Skip:</span>
            <span className="stat-value skip">{stats.skip}</span>
            <span className="stat-percent skip">({progressWidths.skip.toFixed(1)}%)</span>
          </div>
          <div className="stat-item" title={`Failing: ${stats.fail} (${progressWidths.fail.toFixed(1)}%)`}>
            <span className="stat-label">Fail:</span>
            <span className="stat-value fail">{stats.fail}</span>
            <span className="stat-percent fail">({progressWidths.fail.toFixed(1)}%)</span>
          </div>
          <div className="stat-item" title={`Tool errors: ${stats.error} (${progressWidths.error.toFixed(1)}%)`}>
            <span className="stat-label">Tool:</span>
            <span className="stat-value error">{stats.error}</span>
            <span className="stat-percent error">({progressWidths.error.toFixed(1)}%)</span>
          </div>
          <div className="stat-item" title="Total test cases">
            <span className="stat-label">Total:</span>
            <span className="stat-value">{stats.total}</span>
          </div>
          <div className="stat-item" title="Total rules">
            <span className="stat-label">Rules:</span>
            <span className="stat-value">{data.rules.length}</span>
          </div>
          <div className="stat-item showing" title="Currently displayed">
            <span className="stat-label">Showing:</span>
            <span className="stat-value">{filteredTestcases.length}</span>
          </div>
        </div>

        <div className="progress-bar" title="Distribution of pass, skip, fail and tool-error results">
          <div className="progress-segment pass" style={{ width: `${progressWidths.pass}%` }} />
          <div className="progress-segment skip" style={{ width: `${progressWidths.skip}%` }} />
          <div className="progress-segment fail" style={{ width: `${progressWidths.fail}%` }} />
          <div className="progress-segment error" style={{ width: `${progressWidths.error}%` }} />
        </div>
      </div>

      {/* Filter Panel */}
      <div className={`filter-panel ${showFilterPanel ? '' : 'hidden'}`}>
        <div className="filter-group presets-group">
          <div className="filter-group-title"><PresetIcon /> Quick Presets</div>
          <div className="filter-presets">
            {FILTER_PRESETS.map(preset => (
              <FilterPresetButton
                key={preset.id}
                label={preset.name}
                title={preset.name}
                onClick={() => applyPreset(preset)}
              />
            ))}
          </div>
        </div>

        <div className="filter-group">
          <div className="filter-group-title">Status</div>
          <div className="filter-options">
            {(['fail', 'error', 'skip', 'pass'] as const).map(status => (
              <Checkbox
                key={status}
                checked={statusFilters.includes(status)}
                onChange={e => handleStatusChange(status, e.target.checked)}
                label={<span className={`status-${status}`}>{status.toUpperCase()}</span>}
                size="sm"
              />
            ))}
          </div>
        </div>

        <div className="filter-group">
          <div className="filter-group-title">Severity</div>
          <div className="filter-options">
            {(['HIGH', 'MEDIUM', 'LOW'] as const).map(severity => (
              <Checkbox
                key={severity}
                checked={severityFilters.includes(severity)}
                onChange={e => handleSeverityChange(severity, e.target.checked)}
                label={<span className={`severity-${severity.toLowerCase()}`}>{severity}</span>}
                size="sm"
              />
            ))}
          </div>
        </div>

        <MultiSelect label="Modules" options={uniqueModules} selected={selectedModules} onChange={handleModulesChange} />
        <MultiSelect label="Categories" options={uniqueCategories} selected={selectedCategories} onChange={handleCategoriesChange} />
        <MultiSelect label="Doc Types" options={uniqueDocTypes} selected={selectedDocTypes} onChange={handleDocTypesChange} />

        <div className="filter-group">
          <div className="filter-group-title"><GroupIcon /> Group By</div>
          <GroupBySelect value={groupBy} onChange={setGroupBy} />
        </div>

        {hasActiveFilters && (
          <ClearFiltersButton onClick={clearAllFilters} icon={<ClearIcon />} />
        )}
      </div>

      {isLoading && (
        <div className="loading-overlay">
          <Spinner size="lg" label="Loading..." />
        </div>
      )}

      {/* Main content area with table and detail panel */}
      <div className="main-content" ref={mainContentRef}>
        {/* Table */}
        <div className="table-container" ref={tableContainerRef}>
          {stats.total === 0 && !isLoading ? (
            diffModeEnabled ? (
              <EmptyState
                title="No uncommitted model changes"
                description="Diff mode only lints documents changed since the last git commit. Change the model, or turn Diff off to see results for the whole model."
              />
            ) : (
              <EmptyState
                title="No test cases found"
                description="No lint test cases are available to display."
              />
            )
          ) : filteredTestcases.length === 0 ? (
            <EmptyState
              title="No results match your filters"
              description="Try adjusting your filter criteria to see more results."
              action={{ label: 'Clear filters', onClick: clearAllFilters }}
            />
          ) : groupBy !== 'none' ? (
            <GroupedView
              testcases={filteredTestcases}
              groupBy={groupBy}
              selectedIssues={selectedIssues}
              selectedRowId={selectedRowIndex >= 0 ? filteredTestcases[selectedRowIndex]?.id : null}
              onOpenDocument={handleOpenDocument}
              onToggleSelection={toggleIssueSelection}
              onSelectRow={handleSelectRowById}
            />
          ) : (
            <table className="lint-table" ref={tableRef} style={tableStyle}>
              <colgroup>
                <col className="col-checkbox" />
                <col className="col-bookmark" />
                {RESIZABLE_COLUMNS.map(key => (
                  <col
                    key={key}
                    className={`col-${key}`}
                    style={columnWidths[key] !== undefined ? { width: columnWidths[key] } : undefined}
                  />
                ))}
              </colgroup>
              <thead>
                <tr>
                  <th className="col-checkbox">
                    <SelectAllCheckbox
                      checked={isAllSelected}
                      indeterminate={isSomeSelected}
                      onChange={checked => checked ? selectAllVisible() : clearSelection()}
                      title={isAllSelected ? 'Deselect all' : 'Select all visible'}
                    />
                  </th>
                  <th className="col-bookmark"></th>
                  <SortableHeader column="severity" title="Severity" className="col-severity" sortColumn={sortColumn} sortDirection={sortDirection} onSort={handleSort} onResizeStart={startColumnResize} onResizeReset={resetColumnWidths} />
                  <SortableHeader column="document" title="Document" className="col-document" sortColumn={sortColumn} sortDirection={sortDirection} onSort={handleSort} onResizeStart={startColumnResize} onResizeReset={resetColumnWidths} />
                  <SortableHeader column="module" title="Module" className="col-module" sortColumn={sortColumn} sortDirection={sortDirection} onSort={handleSort} onResizeStart={startColumnResize} onResizeReset={resetColumnWidths} />
                  <SortableHeader column="doctype" title="Type" className="col-doctype" sortColumn={sortColumn} sortDirection={sortDirection} onSort={handleSort} onResizeStart={startColumnResize} onResizeReset={resetColumnWidths} />
                  <SortableHeader column="rule" title="Rule" className="col-rule" sortColumn={sortColumn} sortDirection={sortDirection} onSort={handleSort} onResizeStart={startColumnResize} onResizeReset={resetColumnWidths} />
                  <SortableHeader column="category" title="Category" className="col-category" sortColumn={sortColumn} sortDirection={sortDirection} onSort={handleSort} onResizeStart={startColumnResize} onResizeReset={resetColumnWidths} />
                  <SortableHeader column="status" title="Status" className="col-status" sortColumn={sortColumn} sortDirection={sortDirection} onSort={handleSort} onResizeStart={startColumnResize} onResizeReset={resetColumnWidths} />
                </tr>
              </thead>
              <tbody style={{ position: 'relative' }}>
                {/* Spacer cells must not use colSpan: on narrow panes data columns are hidden with
                    display:none, and a colSpan would add phantom columns that squeeze the table. */}
                {offsetY > 0 && (
                  <tr style={{ height: offsetY }} aria-hidden="true"><td></td></tr>
                )}
                {visibleItems.map(({ item, index }) => (
                  <VirtualRow key={item.id} testcase={item} index={index}
                    isBookmarked={bookmarkedIds.has(getBookmarkKey(item))}
                    isSelected={selectedRowIndex === index}
                    isChecked={selectedIssues.has(item.id)}
                    onOpenDocument={handleOpenDocument}
                    onToggleBookmark={toggleBookmark}
                    onToggleSelection={toggleIssueSelection}
                    onSelectRow={handleSelectRow} />
                ))}
                {totalHeight - offsetY - (visibleItems.length * rowHeight) > 0 && (
                  <tr style={{ height: totalHeight - offsetY - (visibleItems.length * rowHeight) }} aria-hidden="true"><td></td></tr>
                )}
              </tbody>
            </table>
          )}
        </div>

        {/* Detail Panel */}
        {selectedRowIndex >= 0 && filteredTestcases[selectedRowIndex] &&
          filteredTestcases[selectedRowIndex].id !== closedPanelForId && (
            <>
              <div
                className={`panel-resizer${isPanelResizing ? ' resizing' : ''}`}
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize detail panel"
                title="Drag to resize. Double-click to reset."
                tabIndex={0}
                onPointerDown={startPanelResize}
                onDoubleClick={resetPanelWidth}
                onKeyDown={handlePanelResizeKeyDown}
              />
              <DetailPanel
                testcase={filteredTestcases[selectedRowIndex]}
                onClose={() => setClosedPanelForId(filteredTestcases[selectedRowIndex].id)}
                onOpenDocument={handleOpenDocument}
                width={detailPanelWidth}
              />
            </>
          )}
      </div>

      {/* Modals */}
      {showKeyboardShortcuts && <KeyboardShortcutsModal onClose={() => setShowKeyboardShortcuts(false)} />}

      <Dialog
        isOpen={showIssueModal}
        onClose={() => setShowIssueModal(false)}
        title={<><IssueIcon /> Create Issue</>}
        size="lg"
        id="issue-dialog"
        className="issue-modal"
      >
        <div className="issue-format-selector">
          <label className="format-label">Format:</label>
          <div className="format-options">
            <Button
              variant={issueFormat === 'markdown' ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => handleFormatChange('markdown')}
              title="GitHub, GitLab, Azure DevOps"
            >
              Markdown
            </Button>
            <Button
              variant={issueFormat === 'jira' ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => handleFormatChange('jira')}
              title="Jira, Confluence"
            >
              Jira
            </Button>
            <Button
              variant={issueFormat === 'plain' ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => handleFormatChange('plain')}
              title="Plain text for any system"
            >
              Plain Text
            </Button>
          </div>
        </div>
        <div className="format-hint">
          {issueFormat === 'markdown' && 'Works with: GitHub, GitLab, Azure DevOps, Bitbucket'}
          {issueFormat === 'jira' && 'Works with: Jira, Confluence'}
          {issueFormat === 'plain' && 'Works with: Any issue tracker, email, documents'}
        </div>
        <div className="issue-actions">
          <Button variant="primary" icon={<ClipboardIcon />} onClick={copyToClipboard}>
            Copy to Clipboard
          </Button>
        </div>
        <IssueContentOutput value={issueContent} />
      </Dialog>

      <Dialog
        isOpen={showDisableDialog}
        onClose={() => setShowDisableDialog(false)}
        title="Disable MxLint for this project?"
        size="sm"
        id="disable-dialog"
        footer={(
          <>
            <Button variant="ghost" onClick={() => setShowDisableDialog(false)}>Cancel</Button>
            <Button variant="secondary" onClick={() => void handleDisableMxLint(false)}>Disable, keep files</Button>
            <Button variant="danger" onClick={() => void handleDisableMxLint(true)}>Disable and remove files</Button>
          </>
        )}
      >
        <p>MxLint stops linting this project. You can enable it again at any time.</p>
        <ul className="disable-dialog-options">
          <li><strong>Keep files</strong>: sets <code>enabled: false</code> in <code>mxlint.yaml</code> and keeps your configuration, skips and bookmarks.</li>
          <li><strong>Remove files</strong>: deletes <code>mxlint.yaml</code>, the <code>modelsource</code> folder and MxLint&apos;s files in <code>.mendix-cache</code>.</li>
        </ul>
      </Dialog>

      <Dialog
        isOpen={showConfigModal}
        onClose={() => setShowConfigModal(false)}
        title="Edit mxlint.yaml"
        size="lg"
        id="config-dialog"
        className="config-modal"
      >
        <div className="config-modal-actions">
          <Button
            variant="secondary"
            onClick={() => void loadConfig()}
            disabled={configLoading || configSaving}
          >
            Reload
          </Button>
          <Button
            variant="primary"
            onClick={() => void saveConfig()}
            disabled={configLoading || configSaving}
          >
            {configSaving ? 'Saving...' : 'Save'}
          </Button>
        </div>
        <textarea
          className="config-editor"
          value={configContent}
          onChange={e => setConfigContent(e.target.value)}
          spellCheck={false}
          placeholder={configLoading ? 'Loading mxlint.yaml...' : 'mxlint.yaml content'}
          disabled={configLoading || configSaving}
        />
      </Dialog>

      <Dialog
        isOpen={showNoqaReasonModal}
        onClose={cancelNoqaReasonModal}
        title="Reason for skip"
        size="sm"
        id="noqa-reason-dialog"
        className="noqa-modal"
      >
        <p className="noqa-modal-description">
          Provide a reason for the selected failing issues that will be added to NOQA.
        </p>
        <div className="noqa-modal-summary">
          <span>{pendingNoqaAddEntries.length} document(s) to skip</span>
          <span>{pendingNoqaAddEntries.reduce((sum, entry) => sum + entry.rules.length, 0)} rule(s)</span>
        </div>
        <textarea
          className="noqa-reason-input"
          value={noqaReasonInput}
          onChange={e => setNoqaReasonInput(e.target.value)}
          spellCheck={false}
          placeholder={DEFAULT_SKIP_REASON}
          autoFocus
        />
        <div className="noqa-modal-actions">
          <Button
            variant="secondary"
            onClick={cancelNoqaReasonModal}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={confirmNoqaReasonModal}
          >
            Apply
          </Button>
        </div>
      </Dialog>
    </div>
  );
};

export default App;
