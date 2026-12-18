import { useEffect, useMemo, useRef } from "react";
import { useDirectionTree } from "../../lib/direction-tree";
import { getPanel, openPanel, registerDefaultMainProjectProvider, usePanel } from "../../lib/panel";
import {
  headerTasksFromTodos,
  sortTasksByRecentActivity,
  taskActivityStatus,
  useAllProjectSessions,
  type HeaderTask,
} from "../../lib/project-workbench";
import { refreshTodos, useStore } from "../../lib/store";
import { NARROW, useMedia } from "../../lib/viewport";
import { sameDirectory } from "../../lib/workspace-directory";
import { cx } from "../../ui/atoms";

function openHeaderTask(task: HeaderTask) {
  if (task.mid && task.cwd) {
    openPanel(
      {
        kind: "project",
        mid: task.mid,
        cwd: task.cwd,
        title: task.title,
        todoId: task.todoId,
        sid: task.preferredSid,
      },
      { push: false },
    );
    return;
  }
  openPanel({ kind: "task", todo: task.todoId, manager: task.manager }, { push: false });
}

export function MainHeaderProjects({ chatSid, isMain = true }: { chatSid?: string; isMain?: boolean }) {
  const todos = useStore((s) => s.todos);
  const todosLoaded = useStore((s) => s.todosLoaded);
  const launches = useStore((s) => s.launches);
  const leaders = useStore((s) => s.assistant?.leaders);
  const directionTree = useDirectionTree();
  const sessions = useAllProjectSessions();

  useEffect(() => {
    if (!todosLoaded) void refreshTodos({ coalesce: true });
  }, [todosLoaded]);

  const directionIds = useMemo(() => {
    const ids = new Set<string>(leaders ?? []);
    for (const d of directionTree?.directions ?? []) {
      if (d.id && !d.secretary) ids.add(d.id);
    }
    return ids;
  }, [leaders, directionTree]);

  const rawTasks = useMemo(
    () =>
      headerTasksFromTodos(
        todos,
        sessions,
        isMain ? { excludeDirectionIds: directionIds } : { directionId: chatSid },
      ),
    [todos, sessions, isMain, chatSid, directionIds],
  );
  const tasks = useMemo(
    () => sortTasksByRecentActivity(rawTasks, sessions, launches),
    [rawTasks, sessions, launches],
  );
  const panel = usePanel();
  const narrow = useMedia(NARROW);
  const lastTaskIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (panel?.kind === "project" && panel.todoId) {
      lastTaskIdRef.current = panel.todoId;
    } else if (panel?.kind === "task") {
      lastTaskIdRef.current = panel.todo;
    }
  }, [panel]);

  useEffect(() => {
    registerDefaultMainProjectProvider(() => {
      const first = tasks.find((t) => Boolean(t.mid && t.cwd));
      return first
        ? { mid: first.mid, cwd: first.cwd, title: first.title, todoId: first.todoId, sid: first.preferredSid }
        : null;
    });
    return () => registerDefaultMainProjectProvider(null);
  }, [tasks]);

  // Keep the right task workbench persistently open on desktop whenever open tasks exist.
  useEffect(() => {
    if (!isMain || narrow || panel || tasks.length === 0) return;
    const savedId = lastTaskIdRef.current;
    const target =
      (savedId && tasks.find((t) => t.todoId === savedId))
      ?? tasks.find((t) => Boolean(t.mid && t.cwd))
      ?? tasks[0];
    if (!target) return;
    const tm = window.setTimeout(() => {
      if (!getPanel()) openHeaderTask(target);
    }, 0);
    return () => window.clearTimeout(tm);
  }, [isMain, narrow, panel, tasks]);

  if (tasks.length === 0) return null;
  return (
    <>
      <span aria-hidden className="mx-1.5 h-4 w-px shrink-0 bg-line" />
      <div data-header-projects className="flex min-w-0 items-center gap-1.5 overflow-x-auto scrollbar-none">
        {tasks.map((task) => {
          const active =
            panel?.kind === "project"
              ? panel.todoId
                ? panel.todoId === task.todoId
                : Boolean(task.cwd) && panel.mid === task.mid && sameDirectory(panel.cwd, task.cwd)
              : panel?.kind === "task" && panel.todo === task.todoId;
          const status = taskActivityStatus(task, sessions, launches);
          const running = status === "running";
          const needsYou = status === "needs_you";
          return (
            <button
              key={task.id}
              type="button"
              data-header-project={task.title}
              data-header-task={task.todoId}
              aria-pressed={active}
              title={task.cwd || task.title}
              onClick={() => {
                if (active) return;
                openHeaderTask(task);
              }}
              className={cx(
                "flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium whitespace-nowrap transition-colors",
                active
                  ? "bg-accent text-white"
                  : running
                    ? "bg-field text-ink shadow-[inset_0_0_0_1px_var(--accent)] hover:bg-hover"
                    : "bg-field text-ink-2 hover:bg-hover hover:text-ink",
              )}
            >
              {running ? (
                <svg
                  aria-hidden
                  viewBox="0 0 16 16"
                  fill="none"
                  className={cx("size-3 shrink-0 animate-spin", active ? "text-white" : "text-accent")}
                >
                  <circle cx="8" cy="8" r="6" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
                  <path d="M14 8a6 6 0 0 0-6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                </svg>
              ) : needsYou ? (
                <span aria-hidden className={cx("size-1.5 shrink-0 rounded-full", active ? "bg-white" : "bg-attention")} />
              ) : (
                <span aria-hidden className={cx("size-1.5 shrink-0 rounded-full", active ? "bg-white/80" : "bg-ink-3/60")} />
              )}
              <span className="max-w-36 truncate">{task.title}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}
