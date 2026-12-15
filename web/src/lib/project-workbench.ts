import { useCallback, useEffect, useMemo, useState } from "react";
import { api, enc, isAbort } from "./api";
import { backgroundWork } from "./background-work";
import { joinPath, type FsListing, type GitStatus } from "./files";
import { stateOf } from "./format";
import { defaultManager, MANAGER_HEADER } from "./manager-choice";
import type { AgentLaunch } from "./new-agent";
import { getPanel, openPanel } from "./panel";
import { useAgentSessions, useFullAgentSessions } from "./sessions";
import { getState, subscribe, useStore } from "./store";
import { directoryKey, sameDirectory } from "./workspace-directory";
import type { BoardCard, BoardState } from "./workspace-board";
import type { Session } from "./types";

export interface HeaderProject {
  id: string;
  mid: string;
  cwd: string;
  title: string;
  pinned: boolean;
}

const HEADER_PROJECT_ORDER_STORAGE_KEY = "persona.headerProjectsOrder";

export function projectOrderKey(p: Pick<HeaderProject, "mid" | "cwd">): string {
  return `${p.mid}\u0000${directoryKey(p.cwd)}`;
}

function readSavedHeaderProjectOrder(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(HEADER_PROJECT_ORDER_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
  } catch {
    return [];
  }
}

function writeSavedHeaderProjectOrder(order: readonly string[]) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(HEADER_PROJECT_ORDER_STORAGE_KEY, JSON.stringify(order));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

/** Applies persisted drag-and-drop order while keeping newly added projects in their default order at the end. */
export function applyHeaderProjectOrder(
  projects: readonly HeaderProject[],
  savedOrder: readonly string[] = readSavedHeaderProjectOrder(),
): HeaderProject[] {
  if (projects.length <= 1 || savedOrder.length === 0) return [...projects];
  const rank = new Map<string, number>();
  savedOrder.forEach((k, idx) => {
    if (!rank.has(k)) rank.set(k, idx);
  });
  return [...projects]
    .map((proj, idx) => ({ proj, idx, order: rank.get(projectOrderKey(proj)) }))
    .sort((a, b) => {
      if (a.order !== undefined && b.order !== undefined) return a.order - b.order;
      if (a.order !== undefined) return -1;
      if (b.order !== undefined) return 1;
      return a.idx - b.idx;
    })
    .map((entry) => entry.proj);
}

export function reorderHeaderProjectsList(
  projects: readonly HeaderProject[],
  fromKey: string,
  targetKey: string,
  position: "before" | "after" = "before",
): HeaderProject[] {
  if (!fromKey || !targetKey || fromKey === targetKey) return [...projects];
  const fromIdx = projects.findIndex((p) => projectOrderKey(p) === fromKey);
  if (fromIdx < 0) return [...projects];
  const next = [...projects];
  const [moved] = next.splice(fromIdx, 1);
  const targetIdx = next.findIndex((p) => projectOrderKey(p) === targetKey);
  if (targetIdx < 0) return [...projects];
  const insertAt = position === "after" ? targetIdx + 1 : targetIdx;
  next.splice(insertAt, 0, moved);
  return next;
}

function normalizeDir(p: string | undefined): string {
  if (!p) return "";
  const trimmed = p.trim();
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
}

function isNestedUnder(child: string, parent: string): boolean {
  const c = normalizeDir(child);
  const p = normalizeDir(parent);
  if (!c || !p || c === p) return false;
  return p === "/" ? c.startsWith("/") : c.startsWith(`${p}/`);
}

function cleanProjectTitle(card: BoardCard): string {
  const raw = (card.title || "").replace(/^[★☆✦•·\s]+/, "").trim();
  if (raw) return raw;
  const parts = normalizeDir(card.cwd).split("/").filter(Boolean);
  return parts[parts.length - 1] || card.cwd;
}

/** Extract top-level projects from workspace-board cards (dropping archived cards and child repo cards nested under a project root). */
export function rootProjectsFromCards(cards: readonly BoardCard[]): HeaderProject[] {
  const active = cards.filter((c) => !c.archived && c.machine_id && c.cwd);
  // Deduplicate identical (machine_id, cwd) preferring pinned cards.
  const byDir = new Map<string, BoardCard>();
  for (const c of active) {
    const k = `${c.machine_id}\u0000${directoryKey(c.cwd)}`;
    const prev = byDir.get(k);
    if (!prev || (c.pinned && !prev.pinned)) byDir.set(k, c);
  }
  const unique = [...byDir.values()];
  const roots = unique.filter((card) =>
    !unique.some((other) => other !== card && other.machine_id === card.machine_id && isNestedUnder(card.cwd, other.cwd)),
  );
  roots.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return cleanProjectTitle(a).localeCompare(cleanProjectTitle(b));
  });
  return roots.map((c) => ({
    id: c.id,
    mid: c.machine_id,
    cwd: normalizeDir(c.cwd),
    title: cleanProjectTitle(c),
    pinned: c.pinned,
  }));
}

export function isProjectSession(s: Session, mid: string, projectCwd: string): boolean {
  if (s.machine_id !== mid) return false;
  if (s.assistant || s.deleted || s.is_subagent || s.folded_under || s.archived) return false;
  const root = normalizeDir(projectCwd);
  if (!root) return false;
  const dirs = [s.cwd, s.workspace_cwd, s.worktree, s.repo_root].filter(Boolean) as string[];
  return dirs.some((d) => sameDirectory(d, root) || isNestedUnder(d, root));
}

export function isProjectLaunch(launch: AgentLaunch, mid: string, projectCwd: string): boolean {
  if (launch.machineId !== mid) return false;
  const root = normalizeDir(projectCwd);
  if (!root || !launch.cwd) return false;
  return sameDirectory(launch.cwd, root) || isNestedUnder(launch.cwd, root);
}

/** Pending or failed local launches belonging to a project that do not yet have a server session row. */
export function projectLaunches(
  launches: Record<string, AgentLaunch>,
  mid: string,
  projectCwd: string,
): AgentLaunch[] {
  return Object.values(launches).filter(
    (l) => !l.session && l.phase !== "ready" && isProjectLaunch(l, mid, projectCwd),
  );
}

export function hasActiveProjectLaunch(
  launches: Record<string, AgentLaunch>,
  mid: string,
  projectCwd: string,
): boolean {
  return Object.values(launches).some(
    (l) =>
      (l.phase === "creating" || l.phase === "uploading" || l.phase === "sending")
      && isProjectLaunch(l, mid, projectCwd),
  );
}

/**
 * Antigravity (agy) subagents spawned via invoke_subagent inherit the project cwd, have no `is_subagent`
 * or `folded_under` marker on runtime rows, carry no user-facing title (defaulting to the folder name),
 * and have no `started_by_persona` / `last_text` / `plan`. Filter them out of the project's top agent bar
 * whenever at least one top-level session exists (they remain visible in the bottom Subagent pill/tray).
 */
function isUnlabeledAgySubagent(s: Session, projectCwd: string): boolean {
  if (s.agent !== "agy" || s.source_kind !== "runtime" || s.started_by_persona) return false;
  if (s.last_text?.trim() || s.plan) return false;
  const title = (s.title || "").trim();
  const folder = normalizeDir(projectCwd).split("/").filter(Boolean).pop() || "";
  const space = (s.space_name || "").trim();
  return Boolean(title && (title === folder || (space && title === space)));
}

export function isSessionRunning(s: Session): boolean {
  return Boolean(s.starting) || stateOf(s) === "working" || Boolean(s.background_working) || Boolean(s.background_waiting) || Boolean(backgroundWork(s));
}

export type ProjectActivityStatus = "running" | "needs_you" | "idle";

export function projectActivityStatus(
  allSessions: readonly Session[],
  mid: string,
  projectCwd: string,
  launches?: Record<string, AgentLaunch>,
): ProjectActivityStatus {
  if (launches && hasActiveProjectLaunch(launches, mid, projectCwd)) return "running";
  const list = allSessions.filter((s) => isProjectSession(s, mid, projectCwd));
  if (list.some(isSessionRunning)) return "running";
  if (list.some((s) => stateOf(s) === "needs_you" || Boolean(s.awaits_reply))) return "needs_you";
  return "idle";
}

function sessionTimestampMs(s: Session): number {
  const updated = Date.parse(s.updated_at || "") || 0;
  const stateSince = Date.parse(s.state_since || "") || 0;
  return Math.max(updated, stateSince);
}

/** Keep directory matching fields from a richer snapshot without leaking any stale activity/status fields. */
function withDirectoryFallback(primary: Session, fallback: Session): Session {
  const needCwd = !primary.cwd && Boolean(fallback.cwd);
  const needWorkspace = !primary.workspace_cwd && Boolean(fallback.workspace_cwd);
  const needWorktree = !primary.worktree && Boolean(fallback.worktree);
  const needRepo = !primary.repo_root && Boolean(fallback.repo_root);
  if (!needCwd && !needWorkspace && !needWorktree && !needRepo) return primary;
  return {
    ...primary,
    ...(needCwd ? { cwd: fallback.cwd } : {}),
    ...(needWorkspace ? { workspace_cwd: fallback.workspace_cwd } : {}),
    ...(needWorktree ? { worktree: fallback.worktree } : {}),
    ...(needRepo ? { repo_root: fallback.repo_root } : {}),
  };
}

function pickFresherListRow(prev: Session, incoming: Session): Session {
  const prevRev = prev.rev ?? 0;
  const incRev = incoming.rev ?? 0;
  if (incRev > prevRev) return withDirectoryFallback(incoming, prev);
  if (prevRev > incRev) return withDirectoryFallback(prev, incoming);
  const prevTs = sessionTimestampMs(prev);
  const incTs = sessionTimestampMs(incoming);
  if (incTs > prevTs) return withDirectoryFallback(incoming, prev);
  if (prevTs > incTs) return withDirectoryFallback(prev, incoming);
  // Same rev and timestamp: prefer the unthrottled live summary when its live state differs.
  if (stateOf(incoming) !== stateOf(prev) || isSessionRunning(incoming) !== isSessionRunning(prev)) {
    return withDirectoryFallback(incoming, prev);
  }
  return withDirectoryFallback(prev, incoming);
}

/**
 * Retained open-chat details in `store.sessions` stop receiving WebSocket updates as soon as their
 * ChatView unmounts (e.g., after switching to another project). Only let a retained detail beat a
 * continuously refreshed list row when the detail is strictly newer in `rev` or timestamp.
 */
function mergeRetainedDetail(existing: Session | undefined, detail: Session): Session {
  if (!existing) return detail;
  const existingRev = existing.rev ?? 0;
  const detailRev = detail.rev ?? 0;
  if (detailRev > existingRev) return detail;
  if (detailRev < existingRev) return withDirectoryFallback(existing, detail);
  if (sessionTimestampMs(detail) > sessionTimestampMs(existing)) return detail;
  return withDirectoryFallback(existing, detail);
}

/** Pure merge of full list, live summary list, taskRows, and retained open-chat details. */
export function mergeProjectSessions(
  listed: readonly Session[],
  full: readonly Session[],
  taskRows: Record<string, Session>,
  byMachine: Record<string, Session[]>,
): Session[] {
  const map = new Map<string, Session>();
  const putList = (s: Session) => {
    const k = `${s.machine_id}\u0000${s.session_id}`;
    const prev = map.get(k);
    map.set(k, prev ? pickFresherListRow(prev, s) : s);
  };
  for (const s of full) putList(s);
  for (const s of listed) putList(s);
  for (const s of Object.values(taskRows)) {
    const k = `${s.machine_id}\u0000${s.session_id}`;
    const prev = map.get(k);
    map.set(k, prev ? pickFresherListRow(prev, s) : s);
  }
  for (const rows of Object.values(byMachine)) {
    for (const s of rows) {
      const k = `${s.machine_id}\u0000${s.session_id}`;
      map.set(k, mergeRetainedDetail(map.get(k), s));
    }
  }
  return [...map.values()];
}

/** Merges complete agent sessions, live `useAgentSessions()`, `store.taskRows`, and fresher `store.sessions` details. */
export function useAllProjectSessions(): Session[] {
  const listed = useAgentSessions();
  const full = useFullAgentSessions(true, true);
  const byMachine = useStore((s) => s.sessions);
  const taskRows = useStore((s) => s.taskRows);
  return useMemo(
    () => mergeProjectSessions(listed, full.sessions, taskRows, byMachine),
    [listed, full.sessions, taskRows, byMachine],
  );
}

export function projectSessions(
  allSessions: readonly Session[],
  mid: string,
  projectCwd: string,
  keepSid?: string,
): Session[] {
  const raw = allSessions.filter((s) => isProjectSession(s, mid, projectCwd));
  const topLevel = raw.filter((s) => s.session_id === keepSid || !isUnlabeledAgySubagent(s, projectCwd));
  const list = topLevel.length > 0 ? topLevel : raw;
  return list.sort((a, b) => {
    const aWork = isSessionRunning(a) ? 1 : 0;
    const bWork = isSessionRunning(b) ? 1 : 0;
    if (aWork !== bWork) return bWork - aWork;
    const at = Date.parse(a.updated_at || a.state_since || "") || 0;
    const bt = Date.parse(b.updated_at || b.state_since || "") || 0;
    return bt - at;
  });
}

export function isProjectRunning(
  allSessions: readonly Session[],
  mid: string,
  projectCwd: string,
  launches?: Record<string, AgentLaunch>,
): boolean {
  if (launches && hasActiveProjectLaunch(launches, mid, projectCwd)) return true;
  return allSessions.some((s) => isProjectSession(s, mid, projectCwd) && isSessionRunning(s));
}

let cachedProjects: HeaderProject[] = [];
const projectListeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;
let lastLoadedAt = 0;
let projectAgentSeq = 0;

export function getCachedHeaderProjects(): HeaderProject[] {
  return cachedProjects;
}

function notifyProjects() {
  projectListeners.forEach((fn) => fn());
}

/** Reorders header projects via drag-and-drop and persists the order in localStorage. */
export function reorderHeaderProjects(
  fromKey: string,
  targetKey: string,
  position: "before" | "after" = "before",
): HeaderProject[] {
  const next = reorderHeaderProjectsList(cachedProjects, fromKey, targetKey, position);
  const unchanged =
    next.length === cachedProjects.length
    && next.every((p, idx) => projectOrderKey(p) === projectOrderKey(cachedProjects[idx]));
  if (unchanged) return cachedProjects;
  cachedProjects = next;
  writeSavedHeaderProjectOrder(next.map(projectOrderKey));
  notifyProjects();
  return cachedProjects;
}

export function findProjectForDirectory(
  mid: string,
  dir: string | undefined,
): { mid: string; cwd: string; title: string } | null {
  const norm = normalizeDir(dir);
  if (!mid || !norm) return null;
  const matches = cachedProjects.filter(
    (p) => p.mid === mid && (sameDirectory(norm, p.cwd) || isNestedUnder(norm, p.cwd)),
  );
  if (matches.length > 0) {
    // Prefer the most specific matching project directory when nested.
    matches.sort((a, b) => b.cwd.length - a.cwd.length);
    const best = matches[0];
    return { mid: best.mid, cwd: best.cwd, title: best.title };
  }
  const cur = getPanel();
  if (cur?.kind === "project" && cur.mid === mid && (sameDirectory(norm, cur.cwd) || isNestedUnder(norm, cur.cwd))) {
    return { mid: cur.mid, cwd: cur.cwd, title: cur.title };
  }
  return null;
}

function openProjectAgentInSidePanel(proj: { mid: string; cwd: string; title: string }, sid: string) {
  const cur = getPanel();
  const sameProj = cur?.kind === "project" && cur.mid === proj.mid && sameDirectory(cur.cwd, proj.cwd);
  openPanel(
    {
      kind: "project",
      mid: proj.mid,
      cwd: proj.cwd,
      title: proj.title,
      tab: "agent",
      sid,
      agentSeq: ++projectAgentSeq,
      ...(sameProj && cur.previews ? { previews: cur.previews, activePreviewKey: cur.activePreviewKey, previewSeq: cur.previewSeq } : {}),
    },
    { push: false },
  );
}

/**
 * Keeps the user on Main Chat while revealing a newly launched Agent in the right side panel:
 * shows the starting state immediately when it belongs to a project, and selects the real session
 * in the right ProjectPanel (or AgentPanel for non-project folders) as soon as creation succeeds.
 */
export function revealLaunchedAgentInSidePanel(launchId: string, fallbackMid: string, fallbackDir: string): () => void {
  const initialProj = findProjectForDirectory(fallbackMid, fallbackDir);
  if (initialProj) {
    openProjectAgentInSidePanel(initialProj, launchId);
  }
  let done = false;
  const check = () => {
    if (done) return;
    const launch = getState().launches[launchId];
    if (!launch) {
      done = true;
      off();
      return;
    }
    if (launch.session) {
      done = true;
      off();
      const targetMid = launch.session.machine_id || launch.machineId || fallbackMid;
      const targetCwd = launch.session.workspace_cwd || launch.session.cwd || launch.cwd || fallbackDir;
      const proj = findProjectForDirectory(targetMid, targetCwd) ?? findProjectForDirectory(fallbackMid, fallbackDir);
      if (proj) {
        openProjectAgentInSidePanel(proj, launch.session.session_id);
      } else {
        openPanel({ kind: "agent", mid: targetMid, sid: launch.session.session_id }, { push: false });
      }
    }
  };
  const off = subscribe(check);
  check();
  return () => {
    done = true;
    off();
  };
}

export function refreshHeaderProjects(force = false): Promise<void> {
  if (!force && inFlight) return inFlight;
  if (!force && Date.now() - lastLoadedAt < 8_000 && cachedProjects.length > 0) return Promise.resolve();
  const headers = new Headers();
  const mgr = defaultManager();
  if (mgr) headers.set(MANAGER_HEADER, mgr);
  const p = api<BoardState>("/workspace-board", { headers })
    .then((board) => {
      cachedProjects = applyHeaderProjectOrder(rootProjectsFromCards(board.cards ?? []));
      lastLoadedAt = Date.now();
      notifyProjects();
    })
    .catch(() => {
      // Hub may have workflow board disabled or offline; keep last known list quietly.
    })
    .finally(() => {
      if (inFlight === p) inFlight = null;
    });
  inFlight = p;
  return p;
}

export function useHeaderProjects(enabled: boolean): HeaderProject[] {
  const [projects, setProjects] = useState<HeaderProject[]>(cachedProjects);
  useEffect(() => {
    if (!enabled) return;
    const sync = () => setProjects(cachedProjects);
    projectListeners.add(sync);
    sync();
    void refreshHeaderProjects(cachedProjects.length === 0);
    const onFocus = () => void refreshHeaderProjects();
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => void refreshHeaderProjects(), 45_000);
    return () => {
      projectListeners.delete(sync);
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [enabled]);
  return projects;
}

/** Counts changed files across a project's git repo (or its `repos/*` sub-repositories) for the Git tab badge. */
export function useProjectGitCounts(mid: string, cwd: string) {
  const [repoCounts, setRepoCounts] = useState<Record<string, number>>({});
  const [tick, setTick] = useState(0);

  const reportRepoCount = useCallback((repoPath: string, count: number) => {
    const key = normalizeDir(repoPath);
    setRepoCounts((prev) => (prev[key] === count ? prev : { ...prev, [key]: count }));
  }, []);

  const refresh = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    setRepoCounts({});
  }, [mid, cwd]);

  useEffect(() => {
    if (!mid || !cwd) return;
    const ac = new AbortController();
    const run = async () => {
      try {
        const rootStatus = await api<GitStatus>(`/machines/${enc(mid)}/git/status?cwd=${enc(cwd)}`, { signal: ac.signal });
        if (ac.signal.aborted) return;
        if (rootStatus.is_repo) {
          setRepoCounts({ [normalizeDir(cwd)]: rootStatus.files.length });
          return;
        }
        // Not a git repo at root: check `repos/` subdirectories.
        const reposDir = joinPath(cwd, "repos");
        const listing = await api<FsListing>(`/machines/${enc(mid)}/fs?path=${enc(reposDir)}&cwd=${enc(cwd)}`, { signal: ac.signal });
        if (ac.signal.aborted) return;
        const dirs = (listing.entries ?? [])
          .filter((e) => e.dir && !e.name.startsWith("."))
          .map((e) => normalizeDir(joinPath(reposDir, e.name)));
        await Promise.allSettled(
          dirs.map(async (repoPath) => {
            try {
              const s = await api<GitStatus>(`/machines/${enc(mid)}/git/status?cwd=${enc(repoPath)}`, { signal: ac.signal });
              if (!ac.signal.aborted && s.is_repo) {
                setRepoCounts((prev) => (prev[repoPath] === s.files.length ? prev : { ...prev, [repoPath]: s.files.length }));
              }
            } catch {
              // Ignore non-repo or transient errors per sub-directory.
            }
          }),
        );
      } catch (e) {
        if (!isAbort(e)) {
          // Keep existing counts quietly.
        }
      }
    };
    void run();
    return () => ac.abort();
  }, [mid, cwd, tick]);

  const totalChanges = Object.values(repoCounts).reduce((sum, n) => sum + n, 0);
  return { repoCounts, totalChanges, reportRepoCount, refresh };
}
