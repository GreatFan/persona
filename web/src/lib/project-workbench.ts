import { useCallback, useEffect, useMemo, useState } from "react";
import { api, enc, isAbort } from "./api";
import { backgroundWork } from "./background-work";
import { joinPath, type FsListing, type GitStatus } from "./files";
import { stateOf } from "./format";
import { defaultManager, MANAGER_HEADER } from "./manager-choice";
import { useAgentSessions } from "./sessions";
import { useStore } from "./store";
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

export function projectActivityStatus(allSessions: readonly Session[], mid: string, projectCwd: string): ProjectActivityStatus {
  const list = allSessions.filter((s) => isProjectSession(s, mid, projectCwd));
  if (list.some(isSessionRunning)) return "running";
  if (list.some((s) => stateOf(s) === "needs_you" || Boolean(s.awaits_reply))) return "needs_you";
  return "idle";
}

/** Merges paged `useAgentSessions()`, full `store.sessions`, and `store.taskRows` so projects always see every live Agent. */
export function useAllProjectSessions(): Session[] {
  const listed = useAgentSessions();
  const byMachine = useStore((s) => s.sessions);
  const taskRows = useStore((s) => s.taskRows);
  return useMemo(() => {
    const map = new Map<string, Session>();
    for (const s of listed) map.set(`${s.machine_id}\u0000${s.session_id}`, s);
    for (const s of Object.values(taskRows)) {
      const k = `${s.machine_id}\u0000${s.session_id}`;
      if (!map.has(k)) map.set(k, s);
    }
    for (const rows of Object.values(byMachine)) {
      for (const s of rows) {
        const k = `${s.machine_id}\u0000${s.session_id}`;
        // Prefer full session row when already loaded (it stays fresh via session websocket events).
        map.set(k, s);
      }
    }
    return [...map.values()];
  }, [listed, byMachine, taskRows]);
}

export function projectSessions(allSessions: readonly Session[], mid: string, projectCwd: string): Session[] {
  const raw = allSessions.filter((s) => isProjectSession(s, mid, projectCwd));
  const topLevel = raw.filter((s) => !isUnlabeledAgySubagent(s, projectCwd));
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

export function isProjectRunning(allSessions: readonly Session[], mid: string, projectCwd: string): boolean {
  return allSessions.some((s) => isProjectSession(s, mid, projectCwd) && isSessionRunning(s));
}

let cachedProjects: HeaderProject[] = [];
const projectListeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;
let lastLoadedAt = 0;

export function getCachedHeaderProjects(): HeaderProject[] {
  return cachedProjects;
}

function notifyProjects() {
  projectListeners.forEach((fn) => fn());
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
