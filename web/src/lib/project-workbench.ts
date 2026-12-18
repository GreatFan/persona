import { useCallback, useEffect, useMemo, useState } from "react";
import { api, enc, isAbort } from "./api";
import { backgroundWork } from "./background-work";
import { joinPath, type FsListing, type GitStatus } from "./files";
import { sessionTitle, stateOf } from "./format";
import { defaultManager, MANAGER_HEADER } from "./manager-choice";
import type { AgentLaunch } from "./new-agent";
import { getPanel, openPanel } from "./panel";
import { useAgentSessions, useFullAgentSessions } from "./sessions";
import { getState, subscribe, useStore } from "./store";
import { isClosedForHistory, type Todo } from "./todos";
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

export interface HeaderTask {
  id: string;
  todoId: string;
  title: string;
  mid: string;
  cwd: string;
  preferredSid?: string;
  linkedSids: string[];
  manager?: string;
  supervisor?: string;
  origin?: string;
  updatedAtMs: number;
  needsYou: boolean;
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
    return cleanProjectTitle(a).localeCompare(cleanProjectTitle(b), undefined, { numeric: true });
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
 * or `folded_under` marker on runtime rows, carry no user-facing title (empty or defaulting to the folder
 * / space name), and have no `started_by_persona` / `plan` (even after finishing with a `last_text` reply
 * such as "Survey completed and sent to the caller agent."). Filter them out of the project's top agent bar
 * whenever at least one top-level session exists (they remain visible in the bottom Subagent pill/tray).
 */
function isUnlabeledAgySubagent(s: Session, projectCwd: string): boolean {
  if (s.agent !== "agy" || s.source_kind !== "runtime" || s.started_by_persona) return false;
  if (s.plan) return false;
  const title = (s.title || "").trim();
  const folder = normalizeDir(projectCwd).split("/").filter(Boolean).pop() || "";
  const space = (s.space_name || "").trim();
  return !title || title === folder || Boolean(space && title === space);
}

export function isSessionRunning(s: Session): boolean {
  return Boolean(s.starting) || stateOf(s) === "working" || Boolean(s.background_working) || Boolean(s.background_waiting) || Boolean(backgroundWork(s));
}

/** Human-readable label for a project's Agent tab, replacing noisy `[To-do context handoff ...]` titles with `todo.title`. */
export function projectAgentLabel(s: Session): string {
  const title = (s.title || "").trim();
  if (/^\[to-do context handoff\b/i.test(title) && s.todo?.title?.trim()) {
    return s.todo.title.trim();
  }
  return sessionTitle(s);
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

function linkedTodoSessions(
  allSessions: readonly Session[],
  todoId: string,
  linkedSids: ReadonlySet<string>,
  projectCwd: string,
  keepSid?: string,
): Session[] {
  const matched = allSessions.filter((s) => {
    if (s.assistant || s.deleted || s.is_subagent || s.folded_under || s.archived) return false;
    if (s.session_id === keepSid) return true;
    return s.todo?.id === todoId || linkedSids.has(s.session_id);
  });
  const topLevel = projectCwd
    ? matched.filter((s) => s.session_id === keepSid || !isUnlabeledAgySubagent(s, projectCwd))
    : matched;
  const list = topLevel.length > 0 ? topLevel : matched;
  return list.sort((a, b) => {
    const aWork = isSessionRunning(a) ? 1 : 0;
    const bWork = isSessionRunning(b) ? 1 : 0;
    if (aWork !== bWork) return bWork - aWork;
    const at = Date.parse(a.updated_at || a.state_since || "") || 0;
    const bt = Date.parse(b.updated_at || b.state_since || "") || 0;
    return bt - at;
  });
}

/** Sessions belonging to a specific Persona Task (Todo), falling back to directory sessions when none are linked yet. */
export function taskScopedSessions(
  allSessions: readonly Session[],
  mid: string,
  projectCwd: string,
  todoId?: string,
  todo?: Todo,
  keepSid?: string,
): Session[] {
  if (!todoId) return projectSessions(allSessions, mid, projectCwd, keepSid);
  const linked = new Set<string>();
  for (const a of todo?.agents ?? []) {
    if (!a.released_at && !a.dismissed_at && a.session_id) linked.add(a.session_id);
  }
  const scoped = linkedTodoSessions(allSessions, todoId, linked, projectCwd, keepSid);
  if (scoped.length > 0) return scoped;
  return projectSessions(allSessions, mid, projectCwd, keepSid);
}

/** Extract open Persona Tasks (Todos) for the chat header bar (never includes directions themselves). */
export function headerTasksFromTodos(
  todos: readonly Todo[],
  allSessions: readonly Session[],
  opts?: { directionId?: string; excludeDirectionIds?: ReadonlySet<string>; manager?: string },
): HeaderTask[] {
  const bySid = new Map<string, Session>();
  const byTodo = new Map<string, Session[]>();
  const todoById = new Map<string, Todo>();
  for (const td of todos) {
    if (td?.id) todoById.set(td.id, td);
  }
  for (const s of allSessions) {
    if (s.assistant || s.deleted || s.is_subagent || s.folded_under || s.archived) continue;
    bySid.set(s.session_id, s);
    const tid = s.todo?.id;
    if (tid) {
      const arr = byTodo.get(tid);
      if (arr) arr.push(s);
      else byTodo.set(tid, [s]);
    }
  }

  const out: HeaderTask[] = [];
  for (const td of todos) {
    if (!td?.id || td.done_at || isClosedForHistory(td)) continue;
    if (opts?.manager && td.manager && td.manager !== opts.manager) continue;
    const parent = td.part_of ? todoById.get(td.part_of) : undefined;
    const directionId = td.effective_direction_id || td.direction_id || parent?.effective_direction_id || parent?.direction_id || undefined;
    const supervisor = td.supervision?.supervisor || parent?.supervision?.supervisor || undefined;
    const origin = td.origin || parent?.origin || undefined;
    const owners = [directionId, supervisor, origin].filter(Boolean) as string[];
    if (opts?.directionId && !owners.includes(opts.directionId)) continue;
    if (opts?.excludeDirectionIds && opts.excludeDirectionIds.size > 0) {
      if (owners.some((id) => opts.excludeDirectionIds!.has(id))) {
        continue;
      }
    }

    const activeAgents = (td.agents ?? []).filter((a) => !a.released_at && !a.dismissed_at && a.session_id);
    const linkedSet = new Set<string>();
    for (const a of activeAgents) linkedSet.add(a.session_id);
    for (const s of byTodo.get(td.id) ?? []) linkedSet.add(s.session_id);

    const liveLinked: Session[] = [];
    for (const sid of linkedSet) {
      const s = bySid.get(sid);
      if (s) liveLinked.push(s);
    }
    liveLinked.sort((a, b) => {
      const aw = isSessionRunning(a) ? 1 : 0;
      const bw = isSessionRunning(b) ? 1 : 0;
      if (aw !== bw) return bw - aw;
      return sessionRecentActivityMs(b) - sessionRecentActivityMs(a);
    });

    const agentBySid = new Map(activeAgents.map((a) => [a.session_id, a]));
    let mid = "";
    let cwd = "";
    let preferredSid: string | undefined;

    for (const s of liveLinked) {
      const dir = normalizeDir(s.workspace_cwd || s.cwd || agentBySid.get(s.session_id)?.cwd);
      if (dir) {
        mid = s.machine_id;
        cwd = dir;
        preferredSid = s.session_id;
        break;
      }
    }
    if (!cwd) {
      for (const a of activeAgents) {
        const dir = normalizeDir(a.cwd);
        if (dir && a.machine_id) {
          mid = a.machine_id;
          cwd = dir;
          preferredSid = a.session_id;
          break;
        }
      }
    }
    if (!mid && liveLinked[0]) {
      mid = liveLinked[0].machine_id;
      preferredSid = liveLinked[0].session_id;
    } else if (!mid && activeAgents[0]) {
      mid = activeAgents[0].machine_id;
      preferredSid = activeAgents[0].session_id;
    }

    const title = (td.title || "").trim() || td.id;
    const updatedAtMs = Date.parse(td.updated_at || td.created_at || "") || 0;
    const needsYou = td.view?.section === "needs_you" || Boolean(td.ask);

    out.push({
      id: td.id,
      todoId: td.id,
      title,
      mid,
      cwd,
      preferredSid,
      linkedSids: [...linkedSet],
      manager: td.manager,
      supervisor,
      origin,
      updatedAtMs,
      needsYou,
    });
  }

  out.sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
  return out;
}

export function taskActivityStatus(
  task: HeaderTask,
  allSessions: readonly Session[],
  launches?: Record<string, AgentLaunch>,
): ProjectActivityStatus {
  if (launches && task.mid && task.cwd && hasActiveProjectLaunch(launches, task.mid, task.cwd)) return "running";
  const linked = new Set(task.linkedSids);
  let hasNeedsYou = task.needsYou;
  for (const s of allSessions) {
    if (s.assistant || s.deleted || s.is_subagent || s.folded_under || s.archived) continue;
    if (s.todo?.id !== task.todoId && !linked.has(s.session_id)) continue;
    if (isSessionRunning(s)) return "running";
    if (stateOf(s) === "needs_you" || Boolean(s.awaits_reply)) hasNeedsYou = true;
  }
  return hasNeedsYou ? "needs_you" : "idle";
}

export function taskLastActivityMs(
  task: HeaderTask,
  allSessions: readonly Session[],
  launches?: Record<string, AgentLaunch>,
): number {
  if (launches && task.mid && task.cwd && hasActiveProjectLaunch(launches, task.mid, task.cwd)) return Number.MAX_SAFE_INTEGER;
  const linked = new Set(task.linkedSids);
  let latest = task.updatedAtMs;
  for (const s of allSessions) {
    if (s.assistant || s.deleted || s.is_subagent || s.folded_under || s.archived) continue;
    if (s.todo?.id !== task.todoId && !linked.has(s.session_id)) continue;
    const ts = sessionRecentActivityMs(s);
    if (ts > latest) latest = ts;
  }
  return latest;
}

/**
 * Splits header tasks into the same two-tier 3-day window:
 * 1. Tasks active within the last 3 days (or actively launching): kept in stable natural order on the left.
 * 2. Tasks inactive for > 3 days: placed after tier 1, sorted by recent activity descending.
 */
export function sortTasksByRecentActivity(
  tasks: readonly HeaderTask[],
  allSessions: readonly Session[],
  launches?: Record<string, AgentLaunch>,
  now = Date.now(),
): HeaderTask[] {
  if (tasks.length <= 1) return [...tasks];
  const cutoff = now - RECENT_PROJECT_WINDOW_MS;
  return tasks
    .map((task, idx) => {
      const activeAt = taskLastActivityMs(task, allSessions, launches);
      return { task, idx, activeAt, recent: activeAt > 0 && activeAt >= cutoff };
    })
    .sort((a, b) => {
      if (a.recent !== b.recent) return a.recent ? -1 : 1;
      if (a.recent) return a.idx - b.idx;
      if (a.activeAt !== b.activeAt) return b.activeAt - a.activeAt;
      return a.idx - b.idx;
    })
    .map((entry) => entry.task);
}

export function sessionRecentActivityMs(s: Session): number {
  const updated = Date.parse(s.updated_at || s.work?.turn_at || "") || 0;
  const stateSince = Date.parse(s.state_since || "") || 0;
  if (isSessionRunning(s)) return Math.max(updated, stateSince);
  return updated || stateSince;
}

/** Latest agent activity timestamp (ms) for a project; active local launches rank first. */
export function projectLastActivityMs(
  allSessions: readonly Session[],
  mid: string,
  projectCwd: string,
  launches?: Record<string, AgentLaunch>,
): number {
  if (launches && hasActiveProjectLaunch(launches, mid, projectCwd)) return Number.MAX_SAFE_INTEGER;
  let latest = 0;
  for (const s of allSessions) {
    if (!isProjectSession(s, mid, projectCwd)) continue;
    const ts = sessionRecentActivityMs(s);
    if (ts > latest) latest = ts;
  }
  return latest;
}

export const RECENT_PROJECT_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * Splits header projects into two tiers:
 * 1. Projects with agent activity within the last 3 days (or an active launch): kept in their natural order on the left.
 * 2. Projects inactive for more than 3 days (or never active): placed after tier 1, sorted by recent activity descending.
 */
export function sortProjectsByRecentActivity(
  projects: readonly HeaderProject[],
  allSessions: readonly Session[],
  launches?: Record<string, AgentLaunch>,
  now = Date.now(),
): HeaderProject[] {
  if (projects.length <= 1) return [...projects];
  const cutoff = now - RECENT_PROJECT_WINDOW_MS;
  return projects
    .map((proj, idx) => {
      const activeAt = projectLastActivityMs(allSessions, proj.mid, proj.cwd, launches);
      return { proj, idx, activeAt, recent: activeAt > 0 && activeAt >= cutoff };
    })
    .sort((a, b) => {
      if (a.recent !== b.recent) return a.recent ? -1 : 1;
      if (a.recent) return a.idx - b.idx;
      if (a.activeAt !== b.activeAt) return b.activeAt - a.activeAt;
      return a.idx - b.idx;
    })
    .map((entry) => entry.proj);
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

export function openDefaultHeaderTask() {
  if (getPanel()) return;
  const state = getState();
  const sessions = Object.values(state.sessions ?? {}).flat();
  const excludeDirectionIds = new Set<string>(state.assistant?.leaders ?? []);
  const tasks = sortTasksByRecentActivity(
    headerTasksFromTodos(state.todos ?? [], sessions, { excludeDirectionIds }),
    sessions,
    state.launches,
  );
  const target = tasks.find((t) => Boolean(t.mid && t.cwd)) ?? tasks[0];
  if (!target) return;
  if (target.mid && target.cwd) {
    openPanel(
      { kind: "project", mid: target.mid, cwd: target.cwd, title: target.title, todoId: target.todoId, sid: target.preferredSid },
      { push: false },
    );
  } else {
    openPanel({ kind: "task", todo: target.todoId, manager: target.manager }, { push: false });
  }
}

function notifyProjects() {
  projectListeners.forEach((fn) => fn());
}

export function findProjectForDirectory(
  mid: string,
  dir: string | undefined,
): { mid: string; cwd: string; title: string; todoId?: string } | null {
  const norm = normalizeDir(dir);
  if (!mid || !norm) return null;
  const cur = getPanel();
  if (cur?.kind === "project" && cur.mid === mid && (sameDirectory(norm, cur.cwd) || isNestedUnder(norm, cur.cwd))) {
    return { mid: cur.mid, cwd: cur.cwd, title: cur.title, todoId: cur.todoId };
  }
  // Check open Persona tasks first so newly launched Agents land inside their matching task workbench.
  const state = getState();
  const tasks = headerTasksFromTodos(state.todos ?? [], Object.values(state.sessions ?? {}).flat());
  const taskMatches = tasks.filter(
    (t) => t.mid === mid && t.cwd && (sameDirectory(norm, t.cwd) || isNestedUnder(norm, t.cwd)),
  );
  if (taskMatches.length > 0) {
    taskMatches.sort((a, b) => b.cwd.length - a.cwd.length);
    const best = taskMatches[0];
    return { mid: best.mid, cwd: best.cwd, title: best.title, todoId: best.todoId };
  }
  const matches = cachedProjects.filter(
    (p) => p.mid === mid && (sameDirectory(norm, p.cwd) || isNestedUnder(norm, p.cwd)),
  );
  if (matches.length > 0) {
    // Prefer the most specific matching project directory when nested.
    matches.sort((a, b) => b.cwd.length - a.cwd.length);
    const best = matches[0];
    return { mid: best.mid, cwd: best.cwd, title: best.title };
  }
  return null;
}

function openProjectAgentInSidePanel(proj: { mid: string; cwd: string; title: string; todoId?: string }, sid: string) {
  const cur = getPanel();
  const sameProj =
    cur?.kind === "project" &&
    (proj.todoId ? cur.todoId === proj.todoId : cur.mid === proj.mid && sameDirectory(cur.cwd, proj.cwd));
  openPanel(
    {
      kind: "project",
      mid: proj.mid,
      cwd: proj.cwd,
      title: proj.title,
      ...(proj.todoId ? { todoId: proj.todoId } : {}),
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
      cachedProjects = rootProjectsFromCards(board.cards ?? []);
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
