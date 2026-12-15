// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePanel, getPanel, openPanel } from "./panel";
import {
  applyHeaderProjectOrder,
  mergeProjectSessions,
  projectActivityStatus,
  projectOrderKey,
  projectSessions,
  refreshHeaderProjects,
  reorderHeaderProjects,
  reorderHeaderProjectsList,
  revealLaunchedAgentInSidePanel,
  type HeaderProject,
} from "./project-workbench";
import type { AgentLaunch } from "./new-agent";
import { putLaunch, reset } from "./store";
import type { Session } from "./types";

const apiMock = vi.fn();
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  api: (...args: unknown[]) => apiMock(...args),
}));

function makeProject(id: string, cwd: string, title: string, pinned = false): HeaderProject {
  return { id, mid: "mac-1", cwd, title, pinned };
}

function makeSession(overrides: Partial<Session>): Session {
  return {
    machine_id: "mac-1",
    session_id: "s-1",
    cwd: "/workspace/01-alpha",
    title: "Agent 1",
    status: "idle",
    state: "idle",
    ...overrides,
  } as Session;
}

function makeLaunch(overrides: Partial<AgentLaunch>): AgentLaunch {
  return {
    id: "local-launch-1",
    machineId: "mac-1",
    cwd: "/workspace/01-alpha",
    launcher: "agy",
    text: "Inspect build",
    attachments: [],
    phase: "creating",
    uploaded: {},
    startOpId: "op-1",
    startPromptOpId: "op-2",
    messageId: "msg-1",
    ...overrides,
  };
}

describe("project-workbench", () => {
  beforeEach(() => {
    localStorage.clear();
    apiMock.mockReset();
    closePanel();
    reset();
  });

  afterEach(() => {
    closePanel();
    localStorage.clear();
  });

  describe("header project drag-and-drop ordering", () => {
    const p1 = makeProject("c1", "/workspace/01-alpha", "01-alpha");
    const p2 = makeProject("c2", "/workspace/02-beta", "02-beta");
    const p3 = makeProject("c3", "/workspace/03-gamma", "03-gamma");

    it("reorders before and after targets cleanly", () => {
      const movedBefore = reorderHeaderProjectsList([p1, p2, p3], projectOrderKey(p3), projectOrderKey(p1), "before");
      expect(movedBefore.map((p) => p.title)).toEqual(["03-gamma", "01-alpha", "02-beta"]);

      const movedAfter = reorderHeaderProjectsList([p1, p2, p3], projectOrderKey(p1), projectOrderKey(p2), "after");
      expect(movedAfter.map((p) => p.title)).toEqual(["02-beta", "01-alpha", "03-gamma"]);
    });

    it("applies saved order and appends newly discovered projects in default order", () => {
      const saved = [projectOrderKey(p3), projectOrderKey(p1)];
      const ordered = applyHeaderProjectOrder([p1, p2, p3], saved);
      expect(ordered.map((p) => p.title)).toEqual(["03-gamma", "01-alpha", "02-beta"]);
    });

    it("persists dragged order across board refreshes", async () => {
      apiMock.mockResolvedValue({
        revision: 1,
        columns: [],
        cards: [
          { id: "c1", machine_id: "mac-1", workspace_id: "w1", title: "01-alpha", cwd: "/workspace/01-alpha", source: "dir", column_id: "todo", pinned: false, archived: false },
          { id: "c2", machine_id: "mac-1", workspace_id: "w2", title: "02-beta", cwd: "/workspace/02-beta", source: "dir", column_id: "todo", pinned: false, archived: false },
          { id: "c3", machine_id: "mac-1", workspace_id: "w3", title: "03-gamma", cwd: "/workspace/03-gamma", source: "dir", column_id: "todo", pinned: false, archived: false },
        ],
      });
      await refreshHeaderProjects(true);
      const afterDrag = reorderHeaderProjects(projectOrderKey(p3), projectOrderKey(p1), "before");
      expect(afterDrag.map((p) => p.title)).toEqual(["03-gamma", "01-alpha", "02-beta"]);

      // Re-fetching from board preserves the user's persisted order.
      await refreshHeaderProjects(true);
      const savedRaw = localStorage.getItem("persona.headerProjectsOrder");
      expect(savedRaw).toBeTruthy();
      expect(JSON.parse(savedRaw!)).toEqual([projectOrderKey(p3), projectOrderKey(p1), projectOrderKey(p2)]);
    });
  });

  describe("session freshness merge (spinner after switching projects and restarting agent)", () => {
    it("uses fresher summary row when retained store.sessions row is stale idle after switching projects", () => {
      const staleRetained = makeSession({
        session_id: "agent-a",
        cwd: "/workspace/01-alpha",
        worktree: "/workspace/01-alpha/repos/app",
        state: "idle",
        status: "idle",
        view: { phase: "idle", rank: 0, reason: { kind: "idle" } } as unknown as Session["view"],
        rev: 12,
        updated_at: "2026-12-15T10:00:00Z",
        state_since: "2026-12-15T10:00:00Z",
      });
      const restartedSummary = makeSession({
        session_id: "agent-a",
        cwd: "/workspace/01-alpha",
        state: "working",
        status: "working",
        waiting: false,
        view: { phase: "working", rank: 0, reason: { kind: "working" } } as unknown as Session["view"],
        rev: 12, // Same transcript rev right after restart before first new item lands!
        updated_at: "2026-12-15T10:01:00Z",
        state_since: "2026-12-15T10:01:00Z",
      });

      const merged = mergeProjectSessions([restartedSummary], [], {}, { "mac-1": [staleRetained] });
      expect(projectActivityStatus(merged, "mac-1", "/workspace/01-alpha")).toBe("running");
      expect(merged[0].worktree).toBe("/workspace/01-alpha/repos/app");
    });

    it("prefers summary working state even when rev and timestamps are identical to stale detail", () => {
      const staleRetained = makeSession({
        session_id: "agent-a",
        state: "idle",
        status: "idle",
        rev: 12,
        updated_at: "2026-12-15T10:00:00Z",
        state_since: "2026-12-15T10:00:00Z",
      });
      const restartedSummary = makeSession({
        session_id: "agent-a",
        state: "working",
        status: "working",
        waiting: false,
        rev: 12,
        updated_at: "2026-12-15T10:00:00Z",
        state_since: "2026-12-15T10:00:00Z",
      });

      const merged = mergeProjectSessions([restartedSummary], [], {}, { "mac-1": [staleRetained] });
      expect(projectActivityStatus(merged, "mac-1", "/workspace/01-alpha")).toBe("running");
    });

    it("keeps a strictly newer live WebSocket detail row over a lagging list row", () => {
      const laggingSummary = makeSession({
        session_id: "agent-a",
        state: "idle",
        status: "idle",
        rev: 12,
        updated_at: "2026-12-15T10:00:00Z",
        state_since: "2026-12-15T10:00:00Z",
      });
      const liveDetail = makeSession({
        session_id: "agent-a",
        state: "working",
        status: "working",
        rev: 13,
        updated_at: "2026-12-15T10:00:05Z",
        state_since: "2026-12-15T10:00:05Z",
      });

      const merged = mergeProjectSessions([laggingSummary], [], {}, { "mac-1": [liveDetail] });
      expect(projectActivityStatus(merged, "mac-1", "/workspace/01-alpha")).toBe("running");
    });

    it("surfaces running agents present only in full sessions beyond page 1", () => {
      const offPageRunning = makeSession({
        session_id: "agent-offpage",
        cwd: "/workspace/01-alpha",
        state: "working",
        status: "working",
      });
      const merged = mergeProjectSessions([], [offPageRunning], {}, {});
      expect(projectActivityStatus(merged, "mac-1", "/workspace/01-alpha")).toBe("running");
    });

    it("shows running status while a project launch is starting", () => {
      const launch = makeLaunch({ id: "local-1", phase: "creating", cwd: "/workspace/01-alpha" });
      expect(projectActivityStatus([], "mac-1", "/workspace/01-alpha", { "local-1": launch })).toBe("running");
    });

    it("keeps an explicitly picked newly created agy session even before it gets a title", () => {
      const main = makeSession({ session_id: "main-1", title: "Existing Agent", agent: "agy", started_by_persona: true });
      const fresh = makeSession({
        session_id: "fresh-agy",
        title: "01-alpha",
        agent: "agy",
        source_kind: "runtime",
        started_by_persona: false,
      });
      const filteredWithoutKeep = projectSessions([main, fresh], "mac-1", "/workspace/01-alpha");
      expect(filteredWithoutKeep.map((s) => s.session_id)).toEqual(["main-1"]);

      const keptWithPick = projectSessions([main, fresh], "mac-1", "/workspace/01-alpha", "fresh-agy");
      expect(keptWithPick.map((s) => s.session_id)).toContain("fresh-agy");
    });
  });

  describe("revealLaunchedAgentInSidePanel (stay on main chat and show new agent on the right)", () => {
    it("opens the matching project panel immediately on launch and switches to the real session once created", async () => {
      apiMock.mockResolvedValue({
        revision: 1,
        columns: [],
        cards: [
          { id: "c1", machine_id: "mac-1", workspace_id: "w1", title: "01-alpha", cwd: "/workspace/01-alpha", source: "dir", column_id: "todo", pinned: false, archived: false },
        ],
      });
      await refreshHeaderProjects(true);

      // Suppose user already had a preview tab open on the same project.
      openPanel({
        kind: "project",
        mid: "mac-1",
        cwd: "/workspace/01-alpha",
        title: "01-alpha",
        tab: "files",
        previews: [{ key: "file:mac-1:/workspace/01-alpha/README.md", item: { kind: "file", mid: "mac-1", path: "/workspace/01-alpha/README.md" } }],
        activePreviewKey: "file:mac-1:/workspace/01-alpha/README.md",
        previewSeq: 2,
      });

      const launch = makeLaunch({ id: "local-new-1", cwd: "/workspace/01-alpha" });
      putLaunch(launch);
      const stop = revealLaunchedAgentInSidePanel(launch.id, "mac-1", "/workspace/01-alpha");

      const whileStarting = getPanel();
      expect(whileStarting?.kind).toBe("project");
      if (whileStarting?.kind === "project") {
        expect(whileStarting.tab).toBe("agent");
        expect(whileStarting.sid).toBe("local-new-1");
        expect(whileStarting.previews?.length).toBe(1);
      }

      // Server returns created session.
      putLaunch({
        ...launch,
        phase: "sending",
        session: makeSession({ session_id: "real-sid-99", cwd: "/workspace/01-alpha", state: "working", status: "working" }),
      });

      const afterCreated = getPanel();
      expect(afterCreated?.kind).toBe("project");
      if (afterCreated?.kind === "project") {
        expect(afterCreated.tab).toBe("agent");
        expect(afterCreated.sid).toBe("real-sid-99");
        expect(afterCreated.previews?.length).toBe(1);
      }
      stop();
    });

    it("opens the agent side panel for non-project directories without leaving main chat", async () => {
      apiMock.mockResolvedValue({ revision: 1, columns: [], cards: [] });
      await refreshHeaderProjects(true);

      const launch = makeLaunch({ id: "local-other-1", cwd: "/tmp/scratch" });
      putLaunch(launch);
      const stop = revealLaunchedAgentInSidePanel(launch.id, "mac-1", "/tmp/scratch");

      putLaunch({
        ...launch,
        phase: "ready",
        session: makeSession({ session_id: "scratch-sid-7", cwd: "/tmp/scratch", state: "working", status: "working" }),
      });

      expect(getPanel()).toEqual({ kind: "agent", mid: "mac-1", sid: "scratch-sid-7" });
      stop();
    });
  });
});
