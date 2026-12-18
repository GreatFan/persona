// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePanel, getPanel, openPanel } from "../../lib/panel";
import { reset, updateTodoCache, upsertSession } from "../../lib/store";
import type { Todo } from "../../lib/todos";
import type { Session } from "../../lib/types";
import { MainHeaderProjects } from "./MainHeaderProjects";

const apiMock = vi.fn();
vi.mock("../../lib/api", async (original) => ({
  ...(await original<typeof import("../../lib/api")>()),
  api: (...args: unknown[]) => apiMock(...args),
}));

let mockListed: Session[] = [];
let mockFull: Session[] = [];
let mockDirections: Array<{ id: string; secretary?: boolean }> = [];
vi.mock("../../lib/sessions", () => ({
  useAgentSessions: () => mockListed,
  useFullAgentSessions: () => ({ sessions: mockFull, loaded: true, error: "" }),
}));
vi.mock("../../lib/direction-tree", async (original) => ({
  ...(await original<typeof import("../../lib/direction-tree")>()),
  useDirectionTree: () => ({ directions: mockDirections }),
}));

function makeTodo(overrides: Partial<Todo> & { id: string; title: string }): Todo {
  return {
    created_at: "2026-12-10T00:00:00Z",
    updated_at: "2026-12-10T00:00:00Z",
    agents: [],
    ...overrides,
  } as Todo;
}

describe("MainHeaderProjects (Persona native open tasks only)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    closePanel();
    reset();
    mockListed = [];
    mockFull = [];
    mockDirections = [];
    apiMock.mockReset();

    const now = Date.now();
    const daysAgo = (d: number) => new Date(now - d * 24 * 3600_000).toISOString();
    updateTodoCache(() => ({
      todosLoaded: true,
      todos: [
        makeTodo({
          id: "todo_alpha",
          title: "01-alpha",
          updated_at: daysAgo(6),
          supervision: { supervisor: "dir-a" } as Todo["supervision"],
          agents: [{ machine_id: "mac-1", session_id: "s-alpha", linked_at: daysAgo(6), cwd: "/workspace/01-alpha" }],
        }),
        makeTodo({
          id: "todo_beta",
          title: "02-beta",
          updated_at: daysAgo(6),
          supervision: { supervisor: "dir-b" } as Todo["supervision"],
          agents: [{ machine_id: "mac-1", session_id: "s-beta", linked_at: daysAgo(6), cwd: "/workspace/02-beta" }],
        }),
        makeTodo({
          id: "todo_gamma",
          title: "03-gamma",
          updated_at: daysAgo(6),
          origin: "dir-a",
          agents: [{ machine_id: "mac-1", session_id: "s-gamma", linked_at: daysAgo(6), cwd: "/workspace/03-gamma" }],
        }),
        makeTodo({
          id: "todo_closed",
          title: "04-closed",
          done_at: daysAgo(1),
          updated_at: daysAgo(1),
          agents: [{ machine_id: "mac-1", session_id: "s-closed", linked_at: daysAgo(2), cwd: "/workspace/04-closed" }],
        }),
      ],
    }));

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    closePanel();
    localStorage.clear();
  });

  it("shows only open native tasks (excluding closed todos and never directions) with 3-day two-tier ordering", () => {
    const now = Date.now();
    const hoursAgo = (h: number) => new Date(now - h * 3600_000).toISOString();
    const daysAgo = (d: number) => new Date(now - d * 24 * 3600_000).toISOString();
    mockListed = [
      {
        machine_id: "mac-1",
        session_id: "s-alpha",
        cwd: "/workspace/01-alpha",
        title: "Alpha Agent",
        status: "idle",
        state: "idle",
        updated_at: daysAgo(5),
        todo: { id: "todo_alpha", title: "01-alpha" },
      } as Session,
      {
        machine_id: "mac-1",
        session_id: "s-beta",
        cwd: "/workspace/02-beta",
        title: "Beta Agent",
        status: "idle",
        state: "idle",
        updated_at: hoursAgo(12),
        todo: { id: "todo_beta", title: "02-beta" },
      } as Session,
      {
        machine_id: "mac-1",
        session_id: "s-gamma",
        cwd: "/workspace/03-gamma",
        title: "Gamma Agent",
        status: "idle",
        state: "idle",
        updated_at: hoursAgo(1),
        todo: { id: "todo_gamma", title: "03-gamma" },
      } as Session,
    ];

    act(() => {
      root.render(<MainHeaderProjects />);
    });

    const buttons = [...host.querySelectorAll<HTMLButtonElement>("[data-header-project]")];
    // 02-beta and 03-gamma are within 3 days -> keep natural order; 01-alpha (>3d) follows; 04-closed is excluded.
    expect(buttons.map((el) => el.dataset.headerProject)).toEqual(["02-beta", "03-gamma", "01-alpha"]);
    expect(buttons.every((el) => !el.draggable)).toBe(true);
  });

  it("filters to the direction's own open tasks inside a Direction Leader chat and excludes direction tasks from Main Chat", () => {
    mockDirections = [
      { id: "main-sid", secretary: true },
      { id: "dir-a" },
      { id: "dir-b" },
    ];
    const now = new Date().toISOString();
    updateTodoCache((cache) => ({
      todosLoaded: true,
      todos: [
        ...cache.todos,
        makeTodo({
          id: "todo_main_only",
          title: "Main Own Task",
          origin: "main-sid",
          updated_at: now,
          agents: [{ machine_id: "mac-1", session_id: "s-main", linked_at: now, cwd: "/workspace/main" }],
        }),
      ],
    }));

    act(() => {
      root.render(<MainHeaderProjects />);
    });
    const mainButtons = [...host.querySelectorAll<HTMLButtonElement>("[data-header-task]")];
    expect(mainButtons.map((el) => el.dataset.headerTask)).toEqual(["todo_main_only"]);

    act(() => {
      root.render(<MainHeaderProjects chatSid="dir-a" isMain={false} />);
    });

    const buttons = [...host.querySelectorAll<HTMLButtonElement>("[data-header-task]")];
    expect(buttons.map((el) => el.dataset.headerTask)).toEqual(["todo_alpha", "todo_gamma"]);
  });

  it("shows spinner on previous task when its agent restarts after switching away despite stale store.sessions", () => {
    upsertSession({
      machine_id: "mac-1",
      session_id: "s-alpha",
      cwd: "/workspace/01-alpha",
      title: "Alpha Agent",
      status: "idle",
      state: "idle",
      rev: 5,
      updated_at: "2026-12-15T10:00:00Z",
      state_since: "2026-12-15T10:00:00Z",
      todo: { id: "todo_alpha", title: "01-alpha" },
    } as Session);

    mockListed = [
      {
        machine_id: "mac-1",
        session_id: "s-alpha",
        cwd: "/workspace/01-alpha",
        title: "Alpha Agent",
        status: "working",
        state: "working",
        waiting: false,
        rev: 5,
        updated_at: "2026-12-15T10:02:00Z",
        state_since: "2026-12-15T10:02:00Z",
        todo: { id: "todo_alpha", title: "01-alpha" },
      } as Session,
    ];

    act(() => {
      root.render(<MainHeaderProjects />);
    });

    const alphaBtn = host.querySelector<HTMLButtonElement>('[data-header-task="todo_alpha"]')!;
    expect(alphaBtn.querySelector("svg.animate-spin")).not.toBeNull();
  });

  it("never closes the right panel when clicking the active task pill and distinguishes tasks sharing the same cwd", () => {
    const now = new Date().toISOString();
    updateTodoCache(() => ({
      todosLoaded: true,
      todos: [
        makeTodo({
          id: "todo_shared_1",
          title: "Shared Task 1",
          updated_at: now,
          agents: [{ machine_id: "mac-1", session_id: "s-1", linked_at: now, cwd: "/workspace/shared" }],
        }),
        makeTodo({
          id: "todo_shared_2",
          title: "Shared Task 2",
          updated_at: now,
          agents: [{ machine_id: "mac-1", session_id: "s-2", linked_at: now, cwd: "/workspace/shared" }],
        }),
        makeTodo({
          id: "todo_no_cwd",
          title: "Pure Note Task",
          updated_at: now,
          agents: [],
        }),
      ],
    }));

    openPanel(
      { kind: "project", mid: "mac-1", cwd: "/workspace/shared", title: "Shared Task 1", todoId: "todo_shared_1", sid: "s-1" },
      { push: false },
    );

    act(() => {
      root.render(<MainHeaderProjects />);
    });

    const t1 = host.querySelector<HTMLButtonElement>('[data-header-task="todo_shared_1"]')!;
    const t2 = host.querySelector<HTMLButtonElement>('[data-header-task="todo_shared_2"]')!;
    const t3 = host.querySelector<HTMLButtonElement>('[data-header-task="todo_no_cwd"]')!;

    expect(t1.getAttribute("aria-pressed")).toBe("true");
    expect(t2.getAttribute("aria-pressed")).toBe("false");

    // Clicking active task keeps right panel open.
    act(() => {
      t1.click();
    });
    expect(getPanel()).toMatchObject({ kind: "project", todoId: "todo_shared_1", sid: "s-1" });

    // Clicking sibling task on the same cwd switches todoId & sid cleanly.
    act(() => {
      t2.click();
    });
    expect(getPanel()).toMatchObject({ kind: "project", todoId: "todo_shared_2", sid: "s-2" });

    // Clicking task with no cwd falls back to Persona native task panel.
    act(() => {
      t3.click();
    });
    expect(getPanel()).toMatchObject({ kind: "task", todo: "todo_no_cwd" });
  });
});
