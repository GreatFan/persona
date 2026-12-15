import { useEffect, useRef, useState, type DragEvent } from "react";
import { getPanel, openPanel, registerDefaultMainProjectProvider, togglePanel, usePanel } from "../../lib/panel";
import {
  projectActivityStatus,
  projectOrderKey,
  reorderHeaderProjects,
  useAllProjectSessions,
  useHeaderProjects,
} from "../../lib/project-workbench";
import { useStore } from "../../lib/store";
import { sameDirectory } from "../../lib/workspace-directory";
import { cx } from "../../ui/atoms";

type DropTarget = { key: string; side: "before" | "after" };

export function MainHeaderProjects() {
  const projects = useHeaderProjects(true);
  const sessions = useAllProjectSessions();
  const launches = useStore((s) => s.launches);
  const panel = usePanel();
  const didAutoOpen = useRef(false);
  const draggingKeyRef = useRef<string | null>(null);
  const suppressClickRef = useRef(false);
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);

  useEffect(() => {
    registerDefaultMainProjectProvider(() => {
      const first = projects[0];
      return first ? { mid: first.mid, cwd: first.cwd, title: first.title } : null;
    });
    return () => registerDefaultMainProjectProvider(null);
  }, [projects]);

  useEffect(() => {
    if (didAutoOpen.current || projects.length === 0) return;
    const first = projects[0];
    const tm = window.setTimeout(() => {
      if (didAutoOpen.current) return;
      didAutoOpen.current = true;
      if (!getPanel()) {
        openPanel({ kind: "project", mid: first.mid, cwd: first.cwd, title: first.title }, { push: false });
      }
    }, 0);
    return () => window.clearTimeout(tm);
  }, [projects]);

  const clearDrag = () => {
    draggingKeyRef.current = null;
    setDraggingKey(null);
    setDropTarget(null);
  };

  const handleDragStart = (key: string) => (e: DragEvent<HTMLButtonElement>) => {
    draggingKeyRef.current = key;
    suppressClickRef.current = true;
    setDraggingKey(key);
    setDropTarget(null);
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", key);
    }
  };

  const handleDragOverItem = (targetKey: string) => (e: DragEvent<HTMLButtonElement>) => {
    const fromKey = draggingKeyRef.current || e.dataTransfer?.getData("text/plain") || "";
    if (!fromKey || fromKey === targetKey) {
      if (dropTarget) setDropTarget(null);
      return;
    }
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    const rect = e.currentTarget.getBoundingClientRect();
    const side: "before" | "after" = e.clientX < rect.left + rect.width / 2 ? "before" : "after";
    setDropTarget((prev) => (prev && prev.key === targetKey && prev.side === side ? prev : { key: targetKey, side }));
  };

  const handleDropOnItem = (targetKey: string) => (e: DragEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const fromKey = draggingKeyRef.current || e.dataTransfer?.getData("text/plain") || "";
    if (fromKey && fromKey !== targetKey) {
      const rect = e.currentTarget.getBoundingClientRect();
      const side: "before" | "after" =
        dropTarget?.key === targetKey
          ? dropTarget.side
          : e.clientX < rect.left + rect.width / 2
            ? "before"
            : "after";
      reorderHeaderProjects(fromKey, targetKey, side);
    }
    clearDrag();
  };

  const handleContainerDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!draggingKeyRef.current) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
  };

  const handleContainerDrop = (e: DragEvent<HTMLDivElement>) => {
    const fromKey = draggingKeyRef.current || e.dataTransfer?.getData("text/plain") || "";
    if (!fromKey || projects.length === 0) {
      clearDrag();
      return;
    }
    e.preventDefault();
    const last = projects[projects.length - 1];
    const lastKey = projectOrderKey(last);
    if (dropTarget && dropTarget.key !== fromKey) {
      reorderHeaderProjects(fromKey, dropTarget.key, dropTarget.side);
    } else if (lastKey !== fromKey) {
      reorderHeaderProjects(fromKey, lastKey, "after");
    }
    clearDrag();
  };

  const handleDragEnd = () => {
    clearDrag();
    window.setTimeout(() => {
      suppressClickRef.current = false;
    }, 0);
  };

  if (projects.length === 0) return null;
  return (
    <>
      <span aria-hidden className="mx-1.5 h-4 w-px shrink-0 bg-line" />
      <div
        data-header-projects
        onDragOver={handleContainerDragOver}
        onDrop={handleContainerDrop}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(null);
        }}
        className="flex min-w-0 items-center gap-1.5 overflow-x-auto px-0.5 scrollbar-none"
      >
        {projects.map((proj) => {
          const key = projectOrderKey(proj);
          const active = panel?.kind === "project" && panel.mid === proj.mid && sameDirectory(panel.cwd, proj.cwd);
          const status = projectActivityStatus(sessions, proj.mid, proj.cwd, launches);
          const running = status === "running";
          const needsYou = status === "needs_you";
          const isDragging = draggingKey === key;
          const dropBefore = dropTarget?.key === key && dropTarget.side === "before";
          const dropAfter = dropTarget?.key === key && dropTarget.side === "after";
          return (
            <button
              key={proj.id}
              type="button"
              draggable
              data-header-project={proj.title}
              data-header-project-key={key}
              data-dragging={isDragging || undefined}
              data-drop-side={dropBefore ? "before" : dropAfter ? "after" : undefined}
              aria-pressed={active}
              title={`${proj.cwd}（可拖拽排序）`}
              onDragStart={handleDragStart(key)}
              onDragOver={handleDragOverItem(key)}
              onDrop={handleDropOnItem(key)}
              onDragEnd={handleDragEnd}
              onClick={() => {
                if (suppressClickRef.current) return;
                togglePanel({ kind: "project", mid: proj.mid, cwd: proj.cwd, title: proj.title });
              }}
              className={cx(
                "relative flex h-7 shrink-0 cursor-grab items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium whitespace-nowrap transition-[background-color,color,opacity,transform] active:cursor-grabbing",
                isDragging && "opacity-40 scale-95",
                active
                  ? "bg-accent text-white"
                  : running
                    ? "bg-field text-ink shadow-[inset_0_0_0_1px_var(--accent)] hover:bg-hover"
                    : "bg-field text-ink-2 hover:bg-hover hover:text-ink",
              )}
            >
              {dropBefore && (
                <span
                  aria-hidden
                  className="pointer-events-none absolute -left-1 top-1 bottom-1 w-0.5 rounded-full bg-accent"
                />
              )}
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
              {dropAfter && (
                <span
                  aria-hidden
                  className="pointer-events-none absolute -right-1 top-1 bottom-1 w-0.5 rounded-full bg-accent"
                />
              )}
            </button>
          );
        })}
      </div>
    </>
  );
}
