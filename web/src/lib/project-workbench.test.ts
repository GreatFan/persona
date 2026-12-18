// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePanel, getPanel, openPanel } from "./panel";
import {
  headerTasksFromTodos,
  mergeProjectSessions,
  projectActivityStatus,
  projectAgentLabel,
  projectSessions,
  refreshHeaderProjects,
  revealLaunchedAgentInSidePanel,
  sortProjectsByRecentActivity,
  sortTasksByRecentActivity,
  taskActivityStatus,
  taskScopedSessions,
  type HeaderProject,
} from "./project-workbench";
import type { AgentLaunch } from "./new-agent";
import { putLaunch, reset } from "./store";
import type { Todo } from "./todos";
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

  describe("header project ordering (3-day natural tier + older by recent activity)", () => {
    const p1 = makeProject("c1", "/workspace/01-alpha", "01-alpha");
    const p2 = makeProject("c2", "/workspace/02-beta", "02-beta");
    const p3 = makeProject("c3", "/workspace/03-gamma", "03-gamma");
    const p4 = makeProject("c4", "/workspace/04-delta", "04-delta");
    const p5 = makeProject("c5", "/workspace/05-epsilon", "05-epsilon");
    const now = Date.parse("2026-12-16T12:00:00Z");

    it("keeps projects active within 3 days in natural order on the left, and sorts >3-day projects by recent activity after them", () => {
      const sessions = [
        makeSession({ session_id: "s-1", cwd: "/workspace/01-alpha", updated_at: "2026-12-11T10:00:00Z" }), // 5d ago
        makeSession({ session_id: "s-2", cwd: "/workspace/02-beta", updated_at: "2026-12-15T09:00:00Z" }), // 1d ago (recent)
        makeSession({ session_id: "s-3", cwd: "/workspace/03-gamma", updated_at: "2026-12-06T10:00:00Z" }), // 10d ago
        makeSession({ session_id: "s-4", cwd: "/workspace/04-delta", updated_at: "2026-12-16T11:30:00Z" }), // 30m ago (recent)
        makeSession({ session_id: "s-5", cwd: "/workspace/05-epsilon", updated_at: "2026-12-12T10:00:00Z" }), // 4d ago
      ];
      const ordered = sortProjectsByRecentActivity([p1, p2, p3, p4, p5], sessions, undefined, now);
      // Recent tier keeps natural order (02-beta before 04-delta despite 04-delta being newer);
      // older tier sorts by activity descending (05-epsilon 4d, 01-alpha 5d, 03-gamma 10d).
      expect(ordered.map((p) => p.title)).toEqual([
        "02-beta",
        "04-delta",
        "05-epsilon",
        "01-alpha",
        "03-gamma",
      ]);
    });

    it("does not promote an idle >3-day project into the recent tier merely because state_since changed on read", () => {
      const sessions = [
        makeSession({
          session_id: "s-alpha",
          cwd: "/workspace/01-alpha",
          state: "idle",
          status: "idle",
          updated_at: "2026-12-10T09:00:00Z", // 6d ago
          state_since: "2026-12-16T11:50:00Z", // bumped on read
        }),
        makeSession({
          session_id: "s-beta",
          cwd: "/workspace/02-beta",
          state: "idle",
          status: "idle",
          updated_at: "2026-12-15T11:00:00Z", // 1d ago
          state_since: "2026-12-15T11:00:00Z",
        }),
      ];
      const ordered = sortProjectsByRecentActivity([p1, p2, p3], sessions, undefined, now);
      expect(ordered.map((p) => p.title)).toEqual(["02-beta", "01-alpha", "03-gamma"]);
    });

    it("promotes a newly started running agent or active local launch into the recent natural-order tier", () => {
      const sessions = [
        makeSession({
          session_id: "s-alpha",
          cwd: "/workspace/01-alpha",
          state: "idle",
          status: "idle",
          updated_at: "2026-12-15T11:00:00Z", // recent
        }),
        makeSession({
          session_id: "s-beta",
          cwd: "/workspace/02-beta",
          state: "idle",
          status: "idle",
          updated_at: "2026-12-10T10:00:00Z", // >3d
        }),
        makeSession({
          session_id: "s-gamma",
          cwd: "/workspace/03-gamma",
          state: "working",
          status: "working",
          updated_at: "2026-12-10T10:00:00Z",
          state_since: "2026-12-16T11:59:00Z", // just started -> recent
        }),
      ];
      // Recent tier keeps natural order (01-alpha, 03-gamma), followed by older 02-beta.
      expect(sortProjectsByRecentActivity([p1, p2, p3], sessions, undefined, now).map((p) => p.title)).toEqual([
        "01-alpha",
        "03-gamma",
        "02-beta",
      ]);

      // Active launch on 02-beta also brings it back into the recent natural-order tier (01, 02, 03).
      const launching = { "local-beta": makeLaunch({ id: "local-beta", cwd: "/workspace/02-beta", phase: "creating" }) };
      expect(sortProjectsByRecentActivity([p1, p2, p3], sessions, launching, now).map((p) => p.title)).toEqual([
        "01-alpha",
        "02-beta",
        "03-gamma",
      ]);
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

    it("filters completed agy runtime subagents even when they have last_text, while keeping titled runtime sessions and explicitly picked sessions", () => {
      const main = makeSession({ session_id: "main-1", title: "Fix DirectJS Regressions", agent: "agy", started_by_persona: true });
      const titledExternal = makeSession({
        session_id: "ext-1",
        title: "Handoff Document Review",
        agent: "agy",
        source_kind: "runtime",
        started_by_persona: false,
        last_text: "Ready for review",
      });
      const completedSubagent = makeSession({
        session_id: "sub-1",
        title: "01-alpha",
        space_name: "01-alpha",
        agent: "agy",
        source_kind: "runtime",
        started_by_persona: false,
        last_text: "Survey completed and sent to the caller agent.",
      });
      const filteredWithoutKeep = projectSessions([main, titledExternal, completedSubagent], "mac-1", "/workspace/01-alpha");
      expect(filteredWithoutKeep.map((s) => s.session_id).sort()).toEqual(["ext-1", "main-1"]);

      const keptWithPick = projectSessions([main, titledExternal, completedSubagent], "mac-1", "/workspace/01-alpha", "sub-1");
      expect(keptWithPick.map((s) => s.session_id)).toContain("sub-1");
    });

    it("replaces noisy [To-do context handoff ...] titles with todo.title in projectAgentLabel", () => {
      const handoff = makeSession({
        session_id: "h-1",
        title: "[To-do context handoff · internal co",
        todo: { id: "todo_1", title: "Fix parser regression and open PR" },
      });
      expect(projectAgentLabel(handoff)).toBe("Fix parser regression and open PR");
      const normal = makeSession({ session_id: "n-1", title: "Fix DirectJS" });
      expect(projectAgentLabel(normal)).toBe("Fix DirectJS");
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

  describe("native Persona task header helpers", () => {
    function makeTodo(overrides: Partial<Todo> & { id: string; title: string }): Todo {
      return {
        created_at: "2026-12-10T00:00:00Z",
        updated_at: "2026-12-10T00:00:00Z",
        agents: [],
        ...overrides,
      } as Todo;
    }

    it("extracts open tasks, excludes closed todos, filters by directionId, and picks running linked session", () => {
      const sRunning = makeSession({
        session_id: "s-run",
        cwd: "/workspace/task-a",
        state: "working",
        status: "working",
        updated_at: "2026-12-18T10:00:00Z",
        todo: { id: "t-1", title: "Task 1" },
      });
      const sIdle = makeSession({
        session_id: "s-idle",
        cwd: "/workspace/task-a",
        state: "idle",
        status: "idle",
        updated_at: "2026-12-18T11:00:00Z",
        todo: { id: "t-1", title: "Task 1" },
      });
      const todos: Todo[] = [
        makeTodo({
          id: "t-1",
          title: "Task 1",
          supervision: { supervisor: "dir-1" } as Todo["supervision"],
          agents: [
            { machine_id: "mac-1", session_id: "s-idle", linked_at: "2026-12-18T09:00:00Z", cwd: "/workspace/task-a" },
            { machine_id: "mac-1", session_id: "s-run", linked_at: "2026-12-18T09:30:00Z", cwd: "/workspace/task-a" },
          ],
        }),
        makeTodo({
          id: "t-2",
          title: "Task 2",
          origin: "dir-2",
          agents: [{ machine_id: "mac-1", session_id: "s-other", linked_at: "2026-12-18T09:00:00Z", cwd: "/workspace/task-b" }],
        }),
        makeTodo({
          id: "t-done",
          title: "Closed Task",
          done_at: "2026-12-18T09:00:00Z",
        }),
      ];

      const all = headerTasksFromTodos(todos, [sIdle, sRunning]);
      expect(all.map((t) => t.todoId)).toEqual(["t-1", "t-2"]);
      expect(all[0].preferredSid).toBe("s-run");
      expect(taskActivityStatus(all[0], [sIdle, sRunning])).toBe("running");

      const dir1 = headerTasksFromTodos(todos, [sIdle, sRunning], { directionId: "dir-1" });
      expect(dir1.map((t) => t.todoId)).toEqual(["t-1"]);

      const mainOnly = headerTasksFromTodos(
        [
          ...todos,
          makeTodo({ id: "t-dir-manual", title: "Manual Direction Task", direction_id: "dir-1", effective_direction_id: "dir-1" }),
          makeTodo({ id: "t-main", title: "Main Task", origin: "main-chat" }),
        ],
        [sIdle, sRunning],
        { excludeDirectionIds: new Set(["dir-1", "dir-2"]) },
      );
      expect(mainOnly.map((t) => t.todoId)).toEqual(["t-main"]);

      const dir1WithManual = headerTasksFromTodos(
        [
          ...todos,
          makeTodo({ id: "t-dir-manual", title: "Manual Direction Task", direction_id: "dir-1", effective_direction_id: "dir-1" }),
        ],
        [sIdle, sRunning],
        { directionId: "dir-1" },
      );
      expect(dir1WithManual.map((t) => t.todoId).sort()).toEqual(["t-1", "t-dir-manual"]);
    });

    it("scopes sessions to the selected task when two tasks share the same directory", () => {
      const s1 = makeSession({ session_id: "s-1", cwd: "/workspace/shared", todo: { id: "t-1", title: "Task 1" } });
      const s2 = makeSession({ session_id: "s-2", cwd: "/workspace/shared", todo: { id: "t-2", title: "Task 2" } });
      const t1 = makeTodo({
        id: "t-1",
        title: "Task 1",
        agents: [{ machine_id: "mac-1", session_id: "s-1", linked_at: "2026-12-18T09:00:00Z", cwd: "/workspace/shared" }],
      });

      const scoped = taskScopedSessions([s1, s2], "mac-1", "/workspace/shared", "t-1", t1);
      expect(scoped.map((s) => s.session_id)).toEqual(["s-1"]);
    });

    it("applies the 3-day two-tier sorting rule to header tasks", () => {
      const now = Date.parse("2026-12-18T12:00:00Z");
      const todos: Todo[] = [
        makeTodo({ id: "t-1", title: "01-old", updated_at: "2026-12-10T10:00:00Z" }),
        makeTodo({ id: "t-2", title: "02-recent-a", updated_at: "2026-12-17T10:00:00Z" }),
        makeTodo({ id: "t-3", title: "03-recent-b", updated_at: "2026-12-18T11:00:00Z" }),
        makeTodo({ id: "t-4", title: "04-older", updated_at: "2026-12-12T10:00:00Z" }),
      ];
      const tasks = headerTasksFromTodos(todos, []);
      const sorted = sortTasksByRecentActivity(tasks, [], undefined, now);
      expect(sorted.map((t) => t.title)).toEqual(["02-recent-a", "03-recent-b", "04-older", "01-old"]);
    });
  });
});
