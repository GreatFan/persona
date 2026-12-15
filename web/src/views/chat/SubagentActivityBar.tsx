import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isSessionRunning } from "../../lib/project-workbench";
import { useStore } from "../../lib/store";
import { launchedTaskID } from "../../lib/task-association";
import { agentStatus, subagentFor, type TaskIndex } from "../../lib/tasks";
import type { Interaction, Item, Subagent } from "../../lib/types";
import { cx, IconButton, Spinner, useNow } from "../../ui/atoms";
import { Icon } from "../../ui/icons";

export type SubagentEntryState = "needs_you" | "running";

export interface SubagentEntry {
  callId: string;
  taskId?: string;
  title: string;
  state: SubagentEntryState;
  startedAt?: string;
  detail?: string;
}

export interface SubagentActionSlot {
  closeOther: () => void;
  otherOpen: boolean;
  trayHost: HTMLDivElement | null;
  onOpenChange: (open: boolean) => void;
}

const CAPSULE = "inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-full px-3 text-[12.5px]";
const ALL_STOPPED_RE = /All your subagents and background tasks have been stopped/i;
const AGY_CONVERSATION_ID_RE = /"conversationId"\s*:\s*"([A-Za-z0-9_-]+)"/;
const AGY_STARTUP_GRACE_MS = 30_000;

function shortElapsed(fromIso: string | undefined, now: number): string {
  const start = Date.parse(fromIso ?? "");
  if (!Number.isFinite(start)) return "";
  const s = Math.max(0, Math.floor((now - start) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function descriptionOf(use: Item, tasks: TaskIndex): string {
  const callId = use.tool_use_id ?? "";
  const input = (use.tool_input ?? {}) as Record<string, unknown>;
  const raw =
    (typeof input.description === "string" && input.description.trim()) ||
    (typeof input.Role === "string" && input.Role.trim()) ||
    (typeof input.TypeName === "string" && input.TypeName.trim()) ||
    tasks.descriptions.get(callId) ||
    "子代理";
  const single = raw.replace(/\s+/g, " ").trim();
  return single.length > 48 ? `${single.slice(0, 47)}…` : single;
}

/** Collect currently active subagents only (running or waiting on the user), excluding completed/failed/stopped ones. */
export function collectSubagentEntries(
  items: readonly Item[],
  tasks: TaskIndex,
  subagents: readonly Subagent[] | undefined,
  interactions: readonly Interaction[],
  liveTurn: boolean,
  liveSessions?: ReadonlyMap<string, boolean>,
  options?: { hasLiveSessionsSnapshot?: boolean; nowMs?: number },
): SubagentEntry[] {
  const nowMs = options?.nowMs ?? Date.now();
  const hasSnapshot = options?.hasLiveSessionsSnapshot ?? Boolean(liveSessions && liveSessions.size > 0);
  const results = new Map<string, Item>();
  for (const it of items) {
    if (it.kind === "tool_result" && it.tool_use_id) results.set(it.tool_use_id, it);
  }
  const pendingSids = new Set(interactions.map((ix) => ix.session_id));
  const pendingAgentIds = new Set(interactions.map((ix) => ix.agent_id).filter(Boolean));

  // Track both the latest user turn boundary AND the last broadcast "all subagents stopped" notice.
  let latestBoundaryIdx = -1;
  let lastStoppedAllIdx = -1;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const noticeText = `${it.text ?? ""}\n${it.task?.detail ?? ""}`;
    if (it.kind === "notice" && ALL_STOPPED_RE.test(noticeText)) {
      lastStoppedAllIdx = i;
      latestBoundaryIdx = i;
    } else if (it.role === "user" && it.kind === "text") {
      latestBoundaryIdx = i;
    }
  }

  const out: SubagentEntry[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.kind !== "tool_use" || !it.tool_use_id) continue;
    if (it.tool_name !== "Agent" && it.tool_name !== "Task") continue;
    const callId = it.tool_use_id;
    const res = results.get(callId);
    const resText = res?.text ?? "";
    const taskId = resText ? launchedTaskID(resText) : undefined;
    const isAgySubagent = AGY_CONVERSATION_ID_RE.test(resText);
    const notes = tasks.notes.get(callId);
    const meta = subagents ? subagentFor(subagents as Subagent[], it) : undefined;
    const inLatestTurn = i > latestBoundaryIdx;
    const stoppedByRestart = i < lastStoppedAllIdx;

    const rawStatus = agentStatus(res, meta, liveTurn && inLatestTurn && !stoppedByRestart, notes);
    const isEmptyLiveResult = Boolean(
      res && !res.text?.trim() && !res.is_error && !res.task && inLatestTurn && liveTurn && !stoppedByRestart,
    );
    // agy subagent completion notices often omit `task.status` and carry the final report in `task.detail`.
    const hasAgentCompletionReport = Boolean(
      notes?.some(
        (n) =>
          n.kind === "agent" &&
          Boolean(n.detail?.trim()) &&
          n.status !== "running" &&
          n.status !== "waiting" &&
          n.status !== "event",
      ),
    );
    const liveSidRunning = taskId
      ? Boolean(liveSessions?.get(taskId) || liveSessions?.get(`agy-${taskId}`))
      : false;
    const waiting = Boolean(
      (taskId && (pendingSids.has(taskId) || pendingSids.has(`agy-${taskId}`) || pendingAgentIds.has(taskId))) ||
        (meta?.id && pendingAgentIds.has(meta.id)),
    );

    const startedMs = Date.parse(it.ts ?? tasks.startedAt.get(callId) ?? "");
    const pastGrace = Number.isFinite(startedMs) && nowMs - startedMs > AGY_STARTUP_GRACE_MS;

    let state: SubagentEntryState | null = null;
    if (waiting) {
      state = "needs_you";
    } else if (rawStatus === "failed") {
      state = null;
    } else if (stoppedByRestart && !liveSidRunning) {
      state = null;
    } else if (hasAgentCompletionReport && !liveSidRunning) {
      state = null;
    } else if (isAgySubagent && hasSnapshot && !liveSidRunning && pastGrace && !meta?.running) {
      // An agy subagent launched >30s ago whose session is no longer working in live sessions has finished/stopped.
      state = null;
    } else if (isEmptyLiveResult) {
      // During a live agy turn, streaming `live_call_*` subagent calls emit an empty placeholder tool_result before flushing.
      state = "running";
    } else if (rawStatus === "completed") {
      state = liveSidRunning ? "running" : null;
    } else if (rawStatus === "running" || liveSidRunning) {
      state = "running";
    }

    if (!state) continue;

    const latestNote = notes?.at(-1);
    out.push({
      callId,
      taskId,
      title: descriptionOf(it, tasks),
      state,
      startedAt: it.ts ?? tasks.startedAt.get(callId),
      detail: latestNote?.title || undefined,
    });
  }
  // Needs-you items first so pending subagent actions are immediately visible.
  out.sort((a, b) => (a.state === b.state ? 0 : a.state === "needs_you" ? -1 : 1));
  return out;
}

export function SubagentActivityBar({
  mid,
  items,
  tasks,
  subagents,
  interactions,
  liveTurn,
  onJump,
  slot,
}: {
  mid: string;
  items: readonly Item[];
  tasks: TaskIndex;
  subagents?: readonly Subagent[];
  interactions: readonly Interaction[];
  liveTurn: boolean;
  onJump: (callId: string) => void;
  slot?: SubagentActionSlot;
}) {
  // Read raw store sessions (including assistant-owned subagent sessions filtered out by useAgentSessions).
  const sessionsByMachine = useStore((s) => s.sessions);
  const sessionSummaries = useStore((s) => s.sessionSummaries);
  const taskRows = useStore((s) => s.taskRows);
  const { liveMap, hasSnapshot } = useMemo(() => {
    const m = new Map<string, boolean>();
    let total = 0;
    const visit = (s: { machine_id: string; session_id: string } & Parameters<typeof isSessionRunning>[0]) => {
      total++;
      if (s.machine_id !== mid) return;
      if (isSessionRunning(s)) m.set(s.session_id, true);
    };
    for (const s of sessionSummaries) visit(s);
    for (const s of Object.values(taskRows)) visit(s);
    for (const rows of Object.values(sessionsByMachine)) {
      for (const s of rows) visit(s);
    }
    return { liveMap: m, hasSnapshot: total > 0 };
  }, [sessionsByMachine, sessionSummaries, taskRows, mid]);

  const [open, setOpen] = useState(false);
  const pillRef = useRef<HTMLButtonElement>(null);
  const trayId = useId();
  const now = useNow(1000);

  const entries = useMemo(
    () =>
      collectSubagentEntries(items, tasks, subagents, interactions, liveTurn, liveMap, {
        hasLiveSessionsSnapshot: hasSnapshot,
        nowMs: now,
      }),
    [items, tasks, subagents, interactions, liveTurn, liveMap, hasSnapshot, now],
  );

  const activeOpen = open && entries.length > 0;
  const onOpenChange = slot?.onOpenChange;
  const otherOpen = slot?.otherOpen ?? false;

  // Close when another AssistantActionBar tray opens.
  useEffect(() => {
    if (otherOpen && open) setOpen(false);
  }, [otherOpen, open]);

  // Reset open state when no active subagents remain.
  useEffect(() => {
    if (entries.length === 0 && open) setOpen(false);
  }, [entries.length, open]);

  // Keep parent AssistantActionBar informed about shrink state.
  useEffect(() => {
    onOpenChange?.(activeOpen);
    return () => onOpenChange?.(false);
  }, [activeOpen, onOpenChange]);

  const close = useCallback(() => setOpen(false), []);
  const toggle = () => {
    const next = !open;
    if (next) slot?.closeOther();
    setOpen(next);
  };

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key !== "Escape" || !activeOpen || e.nativeEvent.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      pillRef.current?.focus();
    },
    [activeOpen],
  );

  if (entries.length === 0) return null;

  const needsYouCount = entries.filter((e) => e.state === "needs_you").length;
  const runningCount = entries.length - needsYouCount;

  const pillButton = (
    <button
      ref={pillRef}
      type="button"
      data-subagent-pill
      aria-expanded={activeOpen}
      aria-controls={activeOpen ? trayId : undefined}
      onClick={toggle}
      onKeyDownCapture={onKeyDown}
      className={cx(
        CAPSULE,
        "gap-2 font-medium",
        activeOpen ? "bg-ink text-surface" : "bg-field text-ink hover:bg-hover",
      )}
    >
      {needsYouCount > 0 ? (
        <span aria-hidden className="size-2 shrink-0 rounded-full bg-attention" />
      ) : (
        <span aria-hidden className={cx("inline-flex shrink-0", activeOpen ? "text-surface" : "text-accent")}>
          <Spinner size={12} />
        </span>
      )}
      <span>子代理</span>
      <span className={cx("tabular-nums", !activeOpen && "text-ink-2")}>{entries.length}</span>
    </button>
  );

  const traySection = activeOpen ? (
    <section
      id={trayId}
      aria-label="子代理"
      data-subagent-tray
      onKeyDownCapture={onKeyDown}
      className="assistant-action-tray flex min-h-0 flex-col overflow-hidden rounded-card bg-surface shadow-card"
    >
      <div className="flex shrink-0 items-center gap-2 bg-surface px-3 py-2 text-sm">
        <h2 className="min-w-0 flex-1 truncate font-semibold">子代理</h2>
        <span className="shrink-0 text-xs text-ink-2 tabular-nums">
          {[needsYouCount > 0 ? `${needsYouCount} 待处理` : "", runningCount > 0 ? `${runningCount} 运行中` : ""]
            .filter(Boolean)
            .join(" · ")}
        </span>
        <IconButton icon="x" label="关闭" onClick={close} />
      </div>
      <div data-tray-list className="min-h-0 grow divide-y divide-line overflow-y-auto overscroll-contain">
        {entries.map((entry) => {
          const ran = entry.state === "running" && entry.startedAt ? shortElapsed(entry.startedAt, now) : "";
          return (
            <button
              key={entry.callId}
              type="button"
              data-subagent-row={entry.callId}
              onClick={() => {
                close();
                onJump(entry.callId);
              }}
              className="flex w-full min-w-0 items-center gap-3 px-3 py-2.5 text-left hover:bg-hover"
            >
              <span className="flex w-4 shrink-0 justify-center">
                {entry.state === "needs_you" ? (
                  <span aria-hidden className="size-2 rounded-full bg-attention" />
                ) : (
                  <span className="inline-flex text-accent"><Spinner size={13} /></span>
                )}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold text-ink">{entry.title}</div>
                {entry.detail && <div className="truncate text-xs text-ink-2">{entry.detail}</div>}
              </div>
              {entry.state === "needs_you" ? (
                <span className="shrink-0 text-xs font-medium text-attention">待处理</span>
              ) : ran ? (
                <span className="shrink-0 font-mono text-xs text-ink-2 tabular-nums">{ran}</span>
              ) : null}
              <span className="flex w-4 shrink-0 justify-center">
                <Icon name="chevronRight" size={14} className="text-ink-3" />
              </span>
            </button>
          );
        })}
      </div>
    </section>
  ) : null;

  // Inside AssistantActionBar: pill renders inline next to 要你处理 / 进行中, tray portals above the pill row.
  if (slot) {
    return (
      <>
        {traySection && slot.trayHost ? createPortal(traySection, slot.trayHost) : null}
        {pillButton}
      </>
    );
  }

  // Standalone / embedded Project Agent chat: matching capsule pill with tray directly above it.
  return (
    <div
      data-subagent-activity-bar
      className={cx("flex min-h-0 flex-col gap-2", activeOpen ? "shrink" : "shrink-0")}
    >
      {traySection}
      <div className="scrollbar-none -my-1 flex min-w-0 shrink-0 items-center gap-2 overflow-x-auto py-1">
        {pillButton}
      </div>
    </div>
  );
}
