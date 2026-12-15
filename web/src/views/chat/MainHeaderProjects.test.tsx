// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePanel } from "../../lib/panel";
import { refreshHeaderProjects } from "../../lib/project-workbench";
import { reset, upsertSession } from "../../lib/store";
import type { Session } from "../../lib/types";
import { MainHeaderProjects } from "./MainHeaderProjects";

const apiMock = vi.fn();
vi.mock("../../lib/api", async (original) => ({
  ...(await original<typeof import("../../lib/api")>()),
  api: (...args: unknown[]) => apiMock(...args),
}));

let mockListed: Session[] = [];
let mockFull: Session[] = [];
vi.mock("../../lib/sessions", () => ({
  useAgentSessions: () => mockListed,
  useFullAgentSessions: () => ({ sessions: mockFull, loaded: true, error: "" }),
}));

describe("MainHeaderProjects", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    closePanel();
    reset();
    mockListed = [];
    mockFull = [];
    apiMock.mockReset();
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

  it("supports drag-and-drop reordering of project pills", () => {
    act(() => {
      root.render(<MainHeaderProjects />);
    });

    const getOrder = () =>
      [...host.querySelectorAll<HTMLButtonElement>("[data-header-project]")].map((el) => el.dataset.headerProject);
    expect(getOrder()).toEqual(["01-alpha", "02-beta", "03-gamma"]);

    const first = host.querySelector<HTMLButtonElement>('[data-header-project="01-alpha"]')!;
    const third = host.querySelector<HTMLButtonElement>('[data-header-project="03-gamma"]')!;
    expect(first.draggable).toBe(true);
    expect(third.draggable).toBe(true);

    vi.spyOn(first, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 100,
      top: 0,
      bottom: 28,
      width: 100,
      height: 28,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const store: Record<string, string> = {};
    const dt = {
      effectAllowed: "",
      dropEffect: "",
      setData: (type: string, val: string) => {
        store[type] = val;
      },
      getData: (type: string) => store[type] ?? "",
    };

    act(() => {
      const startEvt = new Event("dragstart", { bubbles: true, cancelable: true });
      Object.defineProperty(startEvt, "dataTransfer", { value: dt });
      third.dispatchEvent(startEvt);
    });

    act(() => {
      const overEvt = new MouseEvent("dragover", { bubbles: true, cancelable: true, clientX: 10 });
      Object.defineProperty(overEvt, "dataTransfer", { value: dt });
      first.dispatchEvent(overEvt);
    });

    expect(first.dataset.dropSide).toBe("before");

    act(() => {
      const dropEvt = new MouseEvent("drop", { bubbles: true, cancelable: true, clientX: 10 });
      Object.defineProperty(dropEvt, "dataTransfer", { value: dt });
      first.dispatchEvent(dropEvt);
    });

    expect(getOrder()).toEqual(["03-gamma", "01-alpha", "02-beta"]);
  });

  it("shows spinner on previous project when its agent restarts after switching away despite stale store.sessions", () => {
    // Previous project's ChatView left a stale idle detail snapshot in store.sessions before unmounting.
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
    } as Session);

    // Hub list reports the agent restarted.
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
      } as Session,
    ];

    act(() => {
      root.render(<MainHeaderProjects />);
    });

    const alphaBtn = host.querySelector<HTMLButtonElement>('[data-header-project="01-alpha"]')!;
    expect(alphaBtn.querySelector("svg.animate-spin")).not.toBeNull();
  });
});
