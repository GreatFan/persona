import { useEffect, useMemo, useRef } from "react";
import { getPanel, openPanel, registerDefaultMainProjectProvider, usePanel } from "../../lib/panel";
import {
  projectActivityStatus,
  sortProjectsByRecentActivity,
  useAllProjectSessions,
  useHeaderProjects,
} from "../../lib/project-workbench";
import { useStore } from "../../lib/store";
import { NARROW, useMedia } from "../../lib/viewport";
import { sameDirectory } from "../../lib/workspace-directory";
import { cx } from "../../ui/atoms";

export function MainHeaderProjects() {
  const rawProjects = useHeaderProjects(true);
  const sessions = useAllProjectSessions();
  const launches = useStore((s) => s.launches);
  const projects = useMemo(
    () => sortProjectsByRecentActivity(rawProjects, sessions, launches),
    [rawProjects, sessions, launches],
  );
  const panel = usePanel();
  const narrow = useMedia(NARROW);
  const lastProjectRef = useRef<{ mid: string; cwd: string; title: string } | null>(null);

  useEffect(() => {
    if (panel?.kind === "project") {
      lastProjectRef.current = { mid: panel.mid, cwd: panel.cwd, title: panel.title };
    }
  }, [panel]);

  useEffect(() => {
    registerDefaultMainProjectProvider(() => {
      const first = projects[0];
      return first ? { mid: first.mid, cwd: first.cwd, title: first.title } : null;
    });
    return () => registerDefaultMainProjectProvider(null);
  }, [projects]);

  // Keep the right project workbench persistently open on desktop whenever projects exist.
  useEffect(() => {
    if (narrow || panel || projects.length === 0) return;
    const saved = lastProjectRef.current;
    const target =
      (saved && projects.find((p) => p.mid === saved.mid && sameDirectory(p.cwd, saved.cwd)))
      ?? projects[0];
    const tm = window.setTimeout(() => {
      if (!getPanel()) {
        openPanel({ kind: "project", mid: target.mid, cwd: target.cwd, title: target.title }, { push: false });
      }
    }, 0);
    return () => window.clearTimeout(tm);
  }, [narrow, panel, projects]);

  if (projects.length === 0) return null;
  return (
    <>
      <span aria-hidden className="mx-1.5 h-4 w-px shrink-0 bg-line" />
      <div data-header-projects className="flex min-w-0 items-center gap-1.5 overflow-x-auto scrollbar-none">
        {projects.map((proj) => {
          const active = panel?.kind === "project" && panel.mid === proj.mid && sameDirectory(panel.cwd, proj.cwd);
          const status = projectActivityStatus(sessions, proj.mid, proj.cwd, launches);
          const running = status === "running";
          const needsYou = status === "needs_you";
          return (
            <button
              key={proj.id}
              type="button"
              data-header-project={proj.title}
              aria-pressed={active}
              title={proj.cwd}
              onClick={() => {
                if (active) return;
                openPanel({ kind: "project", mid: proj.mid, cwd: proj.cwd, title: proj.title }, { push: false });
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
              <span className="max-w-36 truncate">{proj.title}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}
