import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t } from "../../i18n";
import { fileName } from "../../lib/files";
import { stateOf } from "../../lib/format";
import { deliverLaunch, openNewAgent } from "../../lib/new-agent";
import {
  activateProjectPreview,
  closeProjectPreview,
  openPanel,
  projectPreviewKey,
  registerProjectOverlayHandler,
  type ProjectPreview,
  type ProjectPreviewEntry,
  type ReviewSpot,
} from "../../lib/panel";
import {
  hasActiveProjectLaunch,
  isSessionRunning,
  projectAgentLabel,
  projectLaunches,
  taskScopedSessions,
  useAllProjectSessions,
  useProjectGitCounts,
} from "../../lib/project-workbench";
import { useStore } from "../../lib/store";
import { Button, cx, IconButton, Loading, Menu, useMenu, type MenuItem } from "../../ui/atoms";
import { Icon } from "../../ui/icons";
import { StatusMark } from "../../ui/StatusMark";
import { ChatView } from "../chat/ChatView";
import { FilesPanel } from "./FilesPanel";
import { GitDiffPreview, GitPanel, type GitDiffPreviewRequest } from "./GitPanel";
import { FileView } from "./files/FileView";

const LinkPanel = lazy(() => import("../link/LinkPanel").then((m) => ({ default: m.LinkPanel })));
const ReviewPanel = lazy(() => import("./ReviewPanel").then((m) => ({ default: m.ReviewPanel })));
const ChangesPanel = lazy(() => import("./ChangesPanel").then((m) => ({ default: m.ChangesPanel })));

export type ProjectTab = "agent" | "files" | "git" | "preview";
type BaseProjectTab = "agent" | "files" | "git";

type CenterOverlayItem =
  | { kind: "file"; key: string; mid: string; path: string; cwd?: string; sid?: string; line?: number; to?: number; readOnly?: boolean }
  | { kind: "git"; key: string; req: GitDiffPreviewRequest }
  | { kind: "link"; key: string; url: string; title?: string; manager?: string }
  | { kind: "review"; key: string; mid: string; sid: string; cwd: string; scope?: Extract<ProjectPreview, { kind: "review" }>["scope"]; at?: ReviewSpot; opened: Extract<ProjectPreview, { kind: "review" }> }
  | { kind: "changes"; key: string; mid: string; sid: string; opened: Extract<ProjectPreview, { kind: "changes" }> };

const PREVIEW_TAB_SLOT_PX = 136;
const OVERFLOW_BTN_PX = 36;

function InlineSpinner({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 16 16" fill="none" className={cx("size-3 shrink-0 animate-spin", className)}>
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
      <path d="M14 8a6 6 0 0 0-6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

interface AreaRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

/** Tracks the `<main>` Main Chat column rect so the floating preview overlay covers ONLY the center Main Chat area (leaving both left sidebar and right panel uncovered). */
function useMainAreaRect(active: boolean): AreaRect | null {
  const [rect, setRect] = useState<AreaRect | null>(null);

  useLayoutEffect(() => {
    if (!active) {
      setRect(null);
      return;
    }
    const findMain = () => {
      const aside = document.querySelector<HTMLElement>("[data-side-panel]");
      return aside?.parentElement?.querySelector<HTMLElement>(":scope > main") ?? document.querySelector<HTMLElement>("main");
    };
    const measure = () => {
      const main = findMain();
      if (!main) {
        setRect(null);
        return;
      }
      const r = main.getBoundingClientRect();
      if (r.width >= 200 && r.height >= 100) {
        setRect({ top: Math.round(r.top), left: Math.round(r.left), width: Math.round(r.width), height: Math.round(r.height) });
      } else {
        setRect({ top: 0, left: 0, width: window.innerWidth, height: window.innerHeight });
      }
    };

    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    const main = findMain();
    const aside = document.querySelector<HTMLElement>("[data-side-panel]");
    if (ro && main) ro.observe(main);
    if (ro && aside) ro.observe(aside);
    if (ro && main?.parentElement) ro.observe(main.parentElement);
    window.addEventListener("resize", measure);
    const t1 = window.setTimeout(measure, 120);
    const t2 = window.setTimeout(measure, 300);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [active]);

  return rect;
}

/** Measures an element's content width so overflowing file tabs collapse cleanly into a `...` dropdown button. */
function useElementWidth(ref: React.RefObject<HTMLElement | null>, active = true): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(Math.floor(el.getBoundingClientRect().width));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, active]);
  return width;
}

/** Splits an ordered tab list into visible tabs that fit inside `availablePx` and overflow tabs for the `...` dropdown. */
function splitVisibleTabs<T extends { key: string }>(
  items: readonly T[],
  activeKey: string | undefined,
  availablePx: number,
  slotPx = PREVIEW_TAB_SLOT_PX,
): { visible: T[]; overflow: T[] } {
  if (items.length === 0) return { visible: [], overflow: [] };
  if (availablePx <= 0) {
    return items.length === 1 ? { visible: [items[0]], overflow: [] } : { visible: [], overflow: [...items] };
  }
  const maxWithoutMore = Math.floor(availablePx / slotPx);
  if (items.length <= maxWithoutMore) {
    return { visible: [...items], overflow: [] };
  }
  const maxWithMore = Math.max(0, Math.floor((availablePx - OVERFLOW_BTN_PX) / slotPx));
  if (maxWithMore === 0) {
    return { visible: [], overflow: [...items] };
  }
  const visible = items.slice(0, maxWithMore);
  const overflow = items.slice(maxWithMore);
  // Ensure the active tab stays visible in the strip when one is selected from the overflow dropdown.
  if (activeKey && !visible.some((v) => v.key === activeKey)) {
    const activeIdx = overflow.findIndex((o) => o.key === activeKey);
    if (activeIdx >= 0) {
      const [picked] = overflow.splice(activeIdx, 1);
      const displaced = visible.pop();
      visible.push(picked);
      if (displaced) overflow.unshift(displaced);
    }
  }
  return { visible, overflow };
}

function previewTabLabel(p: ProjectPreview): string {
  if (p.kind === "file") return fileName(p.path) || "文件预览";
  if (p.kind === "link") {
    if (p.title?.trim()) return p.title.trim();
    try {
      const u = new URL(p.url);
      return u.hostname || "文档预览";
    } catch {
      return "文档预览";
    }
  }
  if (p.kind === "changes") return p.at?.path ? fileName(p.at.path) : "编辑记录";
  return p.at?.path ? fileName(p.at.path) : "改动预览";
}

function overlayItemLabel(item: CenterOverlayItem): string {
  if (item.kind === "file") return fileName(item.path) || "文件预览";
  if (item.kind === "git") return fileName(item.req.file.path) || "Diff";
  if (item.kind === "link") {
    if (item.title?.trim()) return item.title.trim();
    try {
      const u = new URL(item.url);
      return u.hostname || "文档预览";
    } catch {
      return "文档预览";
    }
  }
  if (item.kind === "changes") return item.opened.at?.path ? fileName(item.opened.at.path) : "编辑记录";
  return item.at?.path ? fileName(item.at.path) : "改动预览";
}

function overlayItemIcon(item: CenterOverlayItem): "file" | "git" | "link" {
  if (item.kind === "git" || item.kind === "review" || item.kind === "changes") return "git";
  if (item.kind === "link") return "link";
  return "file";
}

function overlayFromPreview(item: ProjectPreview): CenterOverlayItem {
  const key = projectPreviewKey(item);
  if (item.kind === "file") {
    return {
      kind: "file",
      key,
      mid: item.mid,
      path: item.path,
      cwd: item.cwd,
      sid: item.sid,
      line: item.line,
      to: item.to,
      readOnly: item.readOnly,
    };
  }
  if (item.kind === "link") {
    return {
      kind: "link",
      key,
      url: item.url,
      title: item.title,
      manager: item.manager,
    };
  }
  if (item.kind === "changes") {
    return {
      kind: "changes",
      key,
      mid: item.mid,
      sid: item.sid,
      opened: item,
    };
  }
  return {
    kind: "review",
    key,
    mid: item.mid,
    sid: item.sid,
    cwd: item.cwd,
    scope: item.scope,
    at: item.at,
    opened: item,
  };
}

export function ProjectPanel({
  mid,
  cwd,
  title: _title,
  todoId,
  initialTab = "agent",
  initialSid,
  agentSeq = 0,
  previews = [],
  activePreviewKey,
  previewSeq = 0,
  onClose,
}: {
  mid: string;
  cwd: string;
  title: string;
  todoId?: string;
  initialTab?: ProjectTab;
  initialSid?: string;
  agentSeq?: number;
  /** Open preview tabs triggered from Main Chat message links. */
  previews?: ProjectPreviewEntry[];
  activePreviewKey?: string;
  previewSeq?: number;
  onClose: () => void;
}) {
  const sessions = useAllProjectSessions();
  const launches = useStore((s) => s.launches);
  const todo = useStore((s) => (todoId ? s.todos.find((td) => td.id === todoId) : undefined));
  const [pickedSid, setPickedSid] = useState<string | undefined>(initialSid);
  const agents = useMemo(
    () => taskScopedSessions(sessions, mid, cwd, todoId, todo, pickedSid),
    [sessions, mid, cwd, todoId, todo, pickedSid],
  );
  const pendingLaunches = useMemo(() => projectLaunches(launches, mid, cwd), [launches, mid, cwd]);
  const running = useMemo(
    () => agents.some(isSessionRunning) || hasActiveProjectLaunch(launches, mid, cwd),
    [agents, launches, mid, cwd],
  );
  const newAgentPreset = useMemo(
    () => ({
      machineId: mid,
      cwd,
      stayInMain: true,
      ...(todoId ? { continuation: { todo: { id: todoId, title: todo?.title || _title } } } : {}),
    }),
    [mid, cwd, todoId, todo?.title, _title],
  );

  const [tab, setTab] = useState<ProjectTab>(
    initialTab === "preview" && previews.length > 0 ? "preview" : initialTab === "preview" ? "agent" : initialTab,
  );
  const prevBaseTab = useRef<BaseProjectTab>(initialTab === "files" || initialTab === "git" ? initialTab : "agent");
  const [visited, setVisited] = useState<{ files: boolean; git: boolean }>(() => ({
    files: initialTab === "files",
    git: initialTab === "git",
  }));

  // Sync external agent selection (e.g., when a new Agent is created in this project while the panel is already mounted).
  const lastAgentSeq = useRef(agentSeq);
  useEffect(() => {
    if (agentSeq !== lastAgentSeq.current) {
      lastAgentSeq.current = agentSeq;
      if (initialSid) setPickedSid(initialSid);
      prevBaseTab.current = "agent";
      setTab("agent");
    }
  }, [agentSeq, initialSid]);

  // Center Main Chat overlay supports multiple open files/diffs/docs with a `...` overflow menu.
  const [overlayTabs, setOverlayTabs] = useState<CenterOverlayItem[]>([]);
  const [activeOverlayKey, setActiveOverlayKey] = useState<string | null>(null);

  const activeOverlay = useMemo(
    () => (activeOverlayKey ? overlayTabs.find((o) => o.key === activeOverlayKey) ?? overlayTabs[overlayTabs.length - 1] ?? null : null),
    [overlayTabs, activeOverlayKey],
  );

  const { repoCounts, totalChanges, reportRepoCount } = useProjectGitCounts(mid, cwd);

  const activeLaunch = useMemo(() => {
    if (pickedSid) {
      const found = pendingLaunches.find((l) => l.id === pickedSid);
      if (found) return found;
    }
    return agents.length === 0 ? pendingLaunches[0] : undefined;
  }, [pendingLaunches, pickedSid, agents.length]);

  const activeAgent = useMemo(() => {
    if (activeLaunch) return undefined;
    if (pickedSid) {
      const found = agents.find((a) => a.session_id === pickedSid);
      if (found) return found;
    }
    return agents[0];
  }, [agents, pickedSid, activeLaunch]);

  const activeSid = activeAgent?.session_id ?? "";
  const activeBarKey = activeLaunch?.id ?? activeSid;

  const activePreview = useMemo(
    () => (activePreviewKey ? previews.find((e) => e.key === activePreviewKey) : undefined) ?? previews[previews.length - 1],
    [previews, activePreviewKey],
  );

  // Only jump to the `preview` tab when a NEW Main Chat preview click arrives (previewSeq changes), never blocking manual tab switches!
  const lastPreviewSeq = useRef(previewSeq);
  useEffect(() => {
    if (previews.length === 0) {
      setTab((cur) => (cur === "preview" ? prevBaseTab.current : cur));
      return;
    }
    if (previewSeq !== lastPreviewSeq.current) {
      lastPreviewSeq.current = previewSeq;
      setTab("preview");
      setOverlayTabs([]);
      setActiveOverlayKey(null);
    }
  }, [previews.length, previewSeq]);

  const openOrToggleCenterItem = useCallback((next: CenterOverlayItem, toggleWhenActive: boolean) => {
    setOverlayTabs((prev) => {
      const exists = prev.some((o) => o.key === next.key);
      if (exists && toggleWhenActive && activeOverlayKey === next.key) {
        const remaining = prev.filter((o) => o.key !== next.key);
        const oldIdx = prev.findIndex((o) => o.key === next.key);
        const neighbor = remaining[Math.min(oldIdx, remaining.length - 1)];
        setActiveOverlayKey(neighbor ? neighbor.key : null);
        return remaining;
      }
      setActiveOverlayKey(next.key);
      if (exists) {
        return prev.map((o) => (o.key === next.key ? next : o));
      }
      return [...prev, next];
    });
  }, [activeOverlayKey]);

  const closeCenterTab = useCallback((key: string) => {
    setOverlayTabs((prev) => {
      const idx = prev.findIndex((o) => o.key === key);
      if (idx < 0) return prev;
      const remaining = prev.filter((o) => o.key !== key);
      setActiveOverlayKey((cur) => {
        if (cur !== key) return cur;
        const neighbor = remaining[Math.min(idx, remaining.length - 1)];
        return neighbor ? neighbor.key : null;
      });
      return remaining;
    });
  }, []);

  const closeAllCenterOverlays = useCallback(() => {
    setOverlayTabs([]);
    setActiveOverlayKey(null);
  }, []);

  // Route clicks from inside the right-side Workspace Agent chat (and center overlay links) into the center Main Chat overlay.
  const openCenterRef = useRef(openOrToggleCenterItem);
  openCenterRef.current = openOrToggleCenterItem;
  useEffect(() => {
    registerProjectOverlayHandler((item) => {
      openCenterRef.current(overlayFromPreview(item), true);
    });
    return () => registerProjectOverlayHandler(null);
  }, []);

  const selectTab = (next: BaseProjectTab) => {
    prevBaseTab.current = next;
    setTab(next);
    if (next === "files") setVisited((v) => (v.files ? v : { ...v, files: true }));
    if (next === "git") setVisited((v) => (v.git ? v : { ...v, git: true }));
  };

  const selectPreviewTab = (key: string) => {
    activateProjectPreview(key);
    setTab("preview");
    closeAllCenterOverlays();
  };

  const handleClosePreviewTab = useCallback((key: string) => {
    closeProjectPreview(key, prevBaseTab.current);
  }, []);

  const toggleFileOverlay = useCallback(
    (path: string) => {
      const key = `file:${mid}:${path}`;
      openOrToggleCenterItem({ kind: "file", key, mid, path, cwd, sid: activeSid || undefined }, true);
    },
    [mid, cwd, activeSid, openOrToggleCenterItem],
  );

  const toggleGitOverlay = useCallback(
    (req: GitDiffPreviewRequest) => {
      openOrToggleCenterItem({ kind: "git", key: req.key, req }, true);
    },
    [openOrToggleCenterItem],
  );

  // Esc closes the center floating preview overlay first without closing the right SidePanel.
  useEffect(() => {
    if (!activeOverlay) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (document.querySelector("[role=menu],[role=dialog]")) return;
      e.preventDefault();
      e.stopPropagation();
      closeAllCenterOverlays();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [activeOverlay, closeAllCenterOverlays]);

  const mainRect = useMainAreaRect(Boolean(activeOverlay));

  // Measure available width for right-side preview tabs -> overflow collapses into `...` dropdown!
  const previewAreaRef = useRef<HTMLDivElement>(null);
  const previewAreaWidth = useElementWidth(previewAreaRef, previews.length > 0);
  const { visible: visiblePreviews, overflow: overflowPreviews } = useMemo(
    () => splitVisibleTabs(previews, tab === "preview" ? activePreview?.key : undefined, previewAreaWidth),
    [previews, tab, activePreview?.key, previewAreaWidth],
  );
  const rightMore = useMenu();
  const rightOverflowItems: MenuItem[] = useMemo(
    () =>
      overflowPreviews.map((entry) => ({
        key: entry.key,
        label: previewTabLabel(entry.item),
        icon: entry.item.kind === "link" ? ("link" as const) : ("file" as const),
        checked: tab === "preview" && activePreview?.key === entry.key,
        onSelect: () => selectPreviewTab(entry.key),
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [overflowPreviews, tab, activePreview?.key],
  );

  // Measure available width for center overlay tabs -> overflow collapses into `...` dropdown!
  const overlayBarRef = useRef<HTMLDivElement>(null);
  const overlayBarWidth = useElementWidth(overlayBarRef, overlayTabs.length > 1);
  const { visible: visibleOverlays, overflow: overflowOverlays } = useMemo(
    () => splitVisibleTabs(overlayTabs, activeOverlay?.key, overlayBarWidth, 160),
    [overlayTabs, activeOverlay?.key, overlayBarWidth],
  );
  const centerMore = useMenu();
  const centerOverflowItems: MenuItem[] = useMemo(
    () =>
      overflowOverlays.map((item) => ({
        key: item.key,
        label: overlayItemLabel(item),
        icon: overlayItemIcon(item),
        checked: activeOverlay?.key === item.key,
        onSelect: () => setActiveOverlayKey(item.key),
      })),
    [overflowOverlays, activeOverlay?.key],
  );

  const tabClass = (active: boolean) =>
    cx(
      "relative -mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 text-[13px] font-medium whitespace-nowrap transition-colors",
      active ? "border-accent font-semibold text-ink" : "border-transparent text-ink-3 hover:text-ink",
    );

  return (
    <div data-project-panel className="flex min-h-0 flex-1 flex-col">
      {/* Single h-14 tab bar aligned flush with Main Chat's h-14 header */}
      <div className="flex h-14 shrink-0 items-stretch justify-between border-b border-line bg-page/85 px-2 backdrop-blur-md">
        <div role="tablist" className="flex min-w-0 flex-1 items-stretch gap-0.5 overflow-hidden">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "agent"}
            data-project-tab="agent"
            onClick={() => selectTab("agent")}
            className={tabClass(tab === "agent")}
          >
            {running && <InlineSpinner className="text-accent" />}
            <span>Agent</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "files"}
            data-project-tab="files"
            onClick={() => selectTab("files")}
            className={tabClass(tab === "files")}
          >
            <span>文件</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "git"}
            data-project-tab="git"
            onClick={() => selectTab("git")}
            className={tabClass(tab === "git")}
          >
            <span>Git</span>
            {totalChanges > 0 && (
              <span
                data-project-git-badge
                className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-accent/15 px-1.5 text-[11px] leading-none font-semibold text-accent tabular-nums"
              >
                {totalChanges}
              </span>
            )}
          </button>

          {/* Dynamic multi-file preview tabs (overflow collapses into `...` dropdown) */}
          {previews.length > 0 && (
            <div ref={previewAreaRef} className="flex min-w-0 flex-1 items-stretch overflow-hidden">
              {visiblePreviews.map((entry) => {
                const isActive = tab === "preview" && activePreview?.key === entry.key;
                const label = previewTabLabel(entry.item);
                const fullTitle =
                  entry.item.kind === "file"
                    ? entry.item.path
                    : entry.item.kind === "link"
                      ? entry.item.url
                      : label;
                return (
                  <div
                    key={entry.key}
                    role="tab"
                    aria-selected={isActive}
                    data-project-tab="preview"
                    className={cx(
                      "relative -mb-px flex w-[136px] shrink-0 items-center justify-between gap-1 border-b-2 pl-2.5 pr-1 text-[12.5px] font-medium whitespace-nowrap transition-colors",
                      isActive ? "border-accent font-semibold text-ink" : "border-transparent text-ink-3 hover:text-ink",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => selectPreviewTab(entry.key)}
                      title={fullTitle}
                      className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left"
                    >
                      <Icon name={entry.item.kind === "link" ? "link" : "file"} size={12} className="shrink-0 text-ink-3" />
                      <span className="min-w-0 truncate">{label}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`关闭 ${label}`}
                      title={`关闭 ${label}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleClosePreviewTab(entry.key);
                      }}
                      className="flex size-5 shrink-0 items-center justify-center rounded-full text-ink-3 transition-colors hover:bg-hover hover:text-ink"
                    >
                      <Icon name="x" size={11} />
                    </button>
                  </div>
                );
              })}
              {overflowPreviews.length > 0 && (
                <div className="flex shrink-0 items-center pl-0.5">
                  <IconButton
                    icon="more"
                    label={`更多已打开文件 (${overflowPreviews.length})`}
                    active={Boolean(rightMore.anchor)}
                    onClick={rightMore.open}
                  />
                  {rightMore.anchor && (
                    <Menu
                      anchor={rightMore.anchor}
                      onClose={rightMore.close}
                      align="right"
                      width={240}
                      items={rightOverflowItems}
                    />
                  )}
                </div>
              )}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center pl-1 lg:hidden">
          <IconButton icon="x" label={t("sidepanel.close")} onClick={onClose} />
        </div>
      </div>

      {/* Agent Tab */}
      <div className={cx("flex min-h-0 flex-1 flex-col", tab !== "agent" && "hidden")}>
        {agents.length > 0 || pendingLaunches.length > 0 ? (
          <>
            <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-line bg-bg px-3 py-2 scrollbar-none">
              {pendingLaunches.map((l) => {
                const active = l.id === activeBarKey;
                const failed = l.phase === "failed";
                const label = (l.nameHint || l.text.split("\n")[0] || l.displayLauncher || l.launcher || "启动中…").trim();
                return (
                  <button
                    key={l.id}
                    type="button"
                    data-project-launch={l.id}
                    title={label}
                    onClick={() => setPickedSid(l.id)}
                    className={cx(
                      "flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium whitespace-nowrap transition-colors",
                      active ? "bg-accent text-white" : "bg-field text-ink-2 hover:bg-hover hover:text-ink",
                    )}
                  >
                    {failed ? (
                      <span aria-hidden className={cx("size-1.5 shrink-0 rounded-full", active ? "bg-white" : "bg-red")} />
                    ) : (
                      <InlineSpinner className={active ? "text-white" : "text-accent"} />
                    )}
                    <span className="max-w-44 truncate">{label}</span>
                  </button>
                );
              })}
              {agents.map((a) => {
                const active = a.session_id === activeBarKey;
                const working = isSessionRunning(a);
                const name = projectAgentLabel(a);
                return (
                  <button
                    key={a.session_id}
                    type="button"
                    title={name}
                    onClick={() => setPickedSid(a.session_id)}
                    className={cx(
                      "flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium whitespace-nowrap transition-colors",
                      active ? "bg-accent text-white" : "bg-field text-ink-2 hover:bg-hover hover:text-ink",
                    )}
                  >
                    {working ? (
                      <InlineSpinner className={active ? "text-white" : "text-accent"} />
                    ) : (
                      <StatusMark state={stateOf(a)} />
                    )}
                    <span className="max-w-44 truncate">{name}</span>
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => openNewAgent(newAgentPreset)}
                className="flex h-7 shrink-0 items-center gap-1 rounded-full border border-dashed border-line-strong px-2.5 text-[12px] font-medium whitespace-nowrap text-ink-3 transition-colors hover:border-ink-3 hover:text-ink"
              >
                + 新建
              </button>
            </div>
            {activeLaunch ? (
              <div data-project-launch-view className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pt-6 pb-8">
                <div className="mx-auto flex w-full max-w-[680px] flex-col gap-5">
                  {activeLaunch.text && (
                    <div className="flex justify-end pl-[12%]">
                      <div className="max-w-full rounded-[14px] bg-user-bubble px-3.5 py-2 text-[14px] leading-[1.55] whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
                        {activeLaunch.text}
                      </div>
                    </div>
                  )}
                  {activeLaunch.phase === "failed" ? (
                    <div role="alert" className="flex flex-col items-start gap-3">
                      <p className="text-[13px] text-red">{activeLaunch.error || "启动 Agent 失败"}</p>
                      <Button icon="retry" onClick={() => void deliverLaunch(activeLaunch.id)}>
                        重试
                      </Button>
                    </div>
                  ) : (
                    <Loading label="正在启动 Agent…" />
                  )}
                </div>
              </div>
            ) : activeAgent && (
              <div className="flex min-h-0 flex-1 flex-col">
                <ChatView key={`${mid}/${activeAgent.session_id}`} mid={mid} sid={activeAgent.session_id} embedded />
              </div>
            )}
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-[13px] text-ink-2">当前任务还没有运行中的 Agent</p>
            <Button tone="primary" icon="plus" onClick={() => openNewAgent(newAgentPreset)}>
              新建 Agent
            </Button>
          </div>
        )}
      </div>

      {/* Files Tab (lazily mounted on first visit, preserved across tab switches) */}
      {visited.files && (
        <div className={cx("flex min-h-0 flex-1 flex-col", tab !== "files" && "hidden")}>
          <FilesPanel
            mid={mid}
            sid={activeSid}
            cwd={cwd}
            embedded
            activeFile={activeOverlay?.kind === "file" ? activeOverlay.path : null}
            onPreviewFile={toggleFileOverlay}
            onClose={onClose}
          />
        </div>
      )}

      {/* Git Tab (lazily mounted on first visit, preserved across tab switches) */}
      {visited.git && (
        <div className={cx("flex min-h-0 flex-1 flex-col", tab !== "git" && "hidden")}>
          <GitPanel
            mid={mid}
            sid={activeSid}
            cwd={cwd}
            embedded
            activePreviewKey={activeOverlay?.kind === "git" ? activeOverlay.req.key : null}
            onPreviewDiff={toggleGitOverlay}
            repoCounts={repoCounts}
            onRepoStatus={reportRepoCount}
            onClose={onClose}
          />
        </div>
      )}

      {/* Multi-file Preview Tab Content (opened from Main Chat file/doc links) */}
      {activePreview && (
        <div data-project-preview-tab className={cx("flex min-h-0 flex-1 flex-col", tab !== "preview" && "hidden")}>
          {activePreview.item.kind === "file" ? (
            <FileView
              key={`${activePreview.key}:${activePreview.item.line ?? ""}-${activePreview.item.to ?? ""}`}
              mid={activePreview.item.mid}
              sid={activePreview.item.sid ?? (activeSid || undefined)}
              path={activePreview.item.path}
              cwd={activePreview.item.cwd ?? cwd}
              line={activePreview.item.line}
              lineTo={activePreview.item.to}
              readOnly={activePreview.item.readOnly}
              onClose={() => handleClosePreviewTab(activePreview.key)}
              onOpenPath={(nextPath) => {
                if (activePreview.item.kind !== "file") return;
                openPanel({
                  kind: "file",
                  mid: activePreview.item.mid,
                  path: nextPath,
                  cwd: activePreview.item.cwd ?? cwd,
                  sid: activePreview.item.sid ?? (activeSid || undefined),
                  readOnly: activePreview.item.readOnly,
                });
              }}
            />
          ) : activePreview.item.kind === "link" ? (
            <Suspense fallback={<div className="flex flex-1 items-center justify-center"><Loading /></div>}>
              <LinkPanel
                key={activePreview.key}
                url={activePreview.item.url}
                title={activePreview.item.title}
                manager={activePreview.item.manager}
                onClose={() => handleClosePreviewTab(activePreview.key)}
              />
            </Suspense>
          ) : activePreview.item.kind === "changes" ? (
            <Suspense fallback={<div className="flex flex-1 items-center justify-center"><Loading /></div>}>
              <ChangesPanel
                key={activePreview.key}
                mid={activePreview.item.mid}
                sid={activePreview.item.sid}
                cwd={cwd}
                singleFile={Boolean(activePreview.item.at?.path)}
                opened={activePreview.item}
                onClose={() => handleClosePreviewTab(activePreview.key)}
              />
            </Suspense>
          ) : (
            <Suspense fallback={<div className="flex flex-1 items-center justify-center"><Loading /></div>}>
              <ReviewPanel
                key={activePreview.key}
                mid={activePreview.item.mid}
                sid={activePreview.item.sid}
                cwd={activePreview.item.cwd}
                scope={activePreview.item.scope}
                at={activePreview.item.at}
                opened={activePreview.item}
                onClose={() => handleClosePreviewTab(activePreview.key)}
              />
            </Suspense>
          )}
        </div>
      )}

      {/* Full-bleed floating overlay covering ONLY the center Main Chat area (for Files / Git / Workspace Agent chat links) */}
      {activeOverlay && mainRect !== null && typeof document !== "undefined" &&
        createPortal(
          <div
            data-project-preview-overlay
            role="region"
            aria-label={overlayItemLabel(activeOverlay)}
            style={{ top: `${mainRect.top}px`, left: `${mainRect.left}px`, width: `${mainRect.width}px`, height: `${mainRect.height}px` }}
            className="fixed z-[45] flex flex-col bg-page"
          >
            {/* Multi-file tab bar when 2+ files are open in the center overlay (overflow collapses into `...` dropdown) */}
            {overlayTabs.length > 1 && (
              <div className="flex h-10 shrink-0 items-stretch justify-between border-b border-line bg-bg px-2">
                <div ref={overlayBarRef} role="tablist" className="flex min-w-0 flex-1 items-stretch gap-0.5 overflow-hidden">
                  {visibleOverlays.map((item) => {
                    const isActive = item.key === activeOverlay.key;
                    const label = overlayItemLabel(item);
                    return (
                      <div
                        key={item.key}
                        role="tab"
                        aria-selected={isActive}
                        className={cx(
                          "relative -mb-px flex w-[160px] shrink-0 items-center justify-between gap-1 border-b-2 pl-2.5 pr-1 text-[12px] font-medium whitespace-nowrap transition-colors",
                          isActive ? "border-accent bg-page font-semibold text-ink" : "border-transparent text-ink-3 hover:text-ink",
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => setActiveOverlayKey(item.key)}
                          title={label}
                          className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left"
                        >
                          <Icon name={overlayItemIcon(item)} size={12} className="shrink-0 text-ink-3" />
                          <span className="min-w-0 truncate">{label}</span>
                        </button>
                        <button
                          type="button"
                          aria-label={`关闭 ${label}`}
                          title={`关闭 ${label}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            closeCenterTab(item.key);
                          }}
                          className="flex size-5 shrink-0 items-center justify-center rounded-full text-ink-3 transition-colors hover:bg-hover hover:text-ink"
                        >
                          <Icon name="x" size={11} />
                        </button>
                      </div>
                    );
                  })}
                  {overflowOverlays.length > 0 && (
                    <div className="flex shrink-0 items-center pl-0.5">
                      <IconButton
                        icon="more"
                        label={`更多已打开文件 (${overflowOverlays.length})`}
                        active={Boolean(centerMore.anchor)}
                        onClick={centerMore.open}
                      />
                      {centerMore.anchor && (
                        <Menu
                          anchor={centerMore.anchor}
                          onClose={centerMore.close}
                          align="right"
                          width={240}
                          items={centerOverflowItems}
                        />
                      )}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center pl-1">
                  <IconButton icon="x" label="关闭全部预览" onClick={closeAllCenterOverlays} />
                </div>
              </div>
            )}

            <div className="flex min-h-0 flex-1 flex-col">
              {activeOverlay.kind === "file" ? (
                <FileView
                  key={`${activeOverlay.key}:${activeOverlay.line ?? ""}-${activeOverlay.to ?? ""}`}
                  mid={activeOverlay.mid}
                  sid={activeOverlay.sid ?? (activeSid || undefined)}
                  path={activeOverlay.path}
                  cwd={activeOverlay.cwd ?? cwd}
                  line={activeOverlay.line}
                  lineTo={activeOverlay.to}
                  readOnly={activeOverlay.readOnly}
                  onClose={() => closeCenterTab(activeOverlay.key)}
                  onOpenPath={(p) =>
                    openOrToggleCenterItem(
                      {
                        kind: "file",
                        key: `file:${activeOverlay.mid}:${p}`,
                        mid: activeOverlay.mid,
                        path: p,
                        cwd: activeOverlay.cwd ?? cwd,
                        sid: activeOverlay.sid ?? (activeSid || undefined),
                        readOnly: activeOverlay.readOnly,
                      },
                      false,
                    )
                  }
                />
              ) : activeOverlay.kind === "git" ? (
                <GitDiffPreview
                  key={activeOverlay.key}
                  req={activeOverlay.req}
                  onClose={() => closeCenterTab(activeOverlay.key)}
                />
              ) : activeOverlay.kind === "link" ? (
                <Suspense fallback={<div className="flex flex-1 items-center justify-center"><Loading /></div>}>
                  <LinkPanel
                    key={activeOverlay.key}
                    url={activeOverlay.url}
                    title={activeOverlay.title}
                    manager={activeOverlay.manager}
                    onClose={() => closeCenterTab(activeOverlay.key)}
                  />
                </Suspense>
              ) : activeOverlay.kind === "changes" ? (
                <Suspense fallback={<div className="flex flex-1 items-center justify-center"><Loading /></div>}>
                  <ChangesPanel
                    key={activeOverlay.key}
                    mid={activeOverlay.mid}
                    sid={activeOverlay.sid}
                    cwd={cwd}
                    singleFile={Boolean(activeOverlay.opened.at?.path)}
                    opened={activeOverlay.opened}
                    onUpdate={(next) => {
                      const targetKey = activeOverlay.key;
                      setOverlayTabs((prev) =>
                        prev.map((item) =>
                          item.key === targetKey && item.kind === "changes" ? { ...item, opened: next } : item,
                        ),
                      );
                    }}
                    onClose={() => closeCenterTab(activeOverlay.key)}
                  />
                </Suspense>
              ) : (
                <Suspense fallback={<div className="flex flex-1 items-center justify-center"><Loading /></div>}>
                  <ReviewPanel
                    key={activeOverlay.key}
                    mid={activeOverlay.mid}
                    sid={activeOverlay.sid}
                    cwd={activeOverlay.cwd}
                    scope={activeOverlay.scope}
                    at={activeOverlay.at}
                    opened={activeOverlay.opened}
                    onClose={() => closeCenterTab(activeOverlay.key)}
                  />
                </Suspense>
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
