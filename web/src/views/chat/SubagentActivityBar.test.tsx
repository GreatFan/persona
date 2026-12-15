import { describe, expect, it } from "vitest";
import { launchedTaskID } from "../../lib/task-association";
import { buildTaskIndex, isLaunchReceipt } from "../../lib/tasks";
import type { Item } from "../../lib/types";
import { collectSubagentEntries } from "./SubagentActivityBar";

describe("agy subagent tracking & SubagentActivityBar", () => {
  it("extracts conversationId from agy invoke_subagent launch receipt and links completion notice", () => {
    const receiptText = [
      "Created At: 2026-12-11T17:20:31+08:00",
      "Completed At: 2026-12-11T17:20:42+08:00",
      "Created the following subagent:",
      "{",
      '  "conversationId":  "6bf7f50b-c2fe-4792-94fa-fcd243ec73bb",',
      '  "logAbsoluteUri":  "file:///tmp/transcript.jsonl"',
      "}",
    ].join("\n");

    expect(launchedTaskID(receiptText)).toBe("6bf7f50b-c2fe-4792-94fa-fcd243ec73bb");

    const launchResult: Item = {
      id: "r1",
      seq: 2,
      role: "assistant",
      kind: "tool_result",
      tool_use_id: "call_1",
      text: receiptText,
    };
    expect(isLaunchReceipt(launchResult)).toBe(true);

    const runningItems: Item[] = [
      { id: "u1", seq: 0, role: "user", kind: "text", text: "analyze diff" },
      {
        id: "c1",
        seq: 1,
        role: "assistant",
        kind: "tool_use",
        tool_use_id: "call_1",
        tool_name: "Agent",
        tool_input: { description: "Residual Diff Root-Cause Analyst" },
        ts: "2026-12-11T09:20:31Z",
      },
      launchResult,
    ];

    const runningTasks = buildTaskIndex(runningItems);
    const liveMap = new Map<string, boolean>([["agy-6bf7f50b-c2fe-4792-94fa-fcd243ec73bb", true]]);
    const runningEntries = collectSubagentEntries(runningItems, runningTasks, undefined, [], false, liveMap);
    expect(runningEntries).toHaveLength(1);
    expect(runningEntries[0]).toMatchObject({
      callId: "call_1",
      taskId: "6bf7f50b-c2fe-4792-94fa-fcd243ec73bb",
      title: "Residual Diff Root-Cause Analyst",
      state: "running",
    });

    const completedItems: Item[] = [
      ...runningItems,
      {
        id: "n1",
        seq: 3,
        role: "system",
        kind: "notice",
        text: "子 Agent 完成 · Top 8 高收益点",
        task: {
          kind: "agent",
          status: "completed",
          task_id: "6bf7f50b-c2fe-4792-94fa-fcd243ec73bb",
          title: "Top 8 高收益点",
          detail: "Full report body",
        },
      },
    ];
    const doneTasks = buildTaskIndex(completedItems);
    expect(doneTasks.reports.get("call_1")).toHaveLength(1);
    // Completed subagents are not surfaced in the active subagent pill/tray.
    const doneEntries = collectSubagentEntries(completedItems, doneTasks, undefined, [], false, new Map());
    expect(doneEntries).toEqual([]);

    // Subagents stopped by a broadcast restart/cancellation notice are excluded even when parent turn is live.
    const stoppedItems: Item[] = [
      ...runningItems,
      {
        id: "stop1",
        seq: 4,
        role: "system",
        kind: "notice",
        text: "[Notice] All your subagents and background tasks have been stopped due to user force cancellation.",
      },
    ];
    expect(collectSubagentEntries(stoppedItems, buildTaskIndex(stoppedItems), undefined, [], true, new Map(), {
      hasLiveSessionsSnapshot: true,
      nowMs: Date.parse("2026-12-11T16:11:00Z"),
    })).toEqual([]);

    // Stale agy subagent (>30s old, not working in live session snapshot) is excluded.
    const staleEntries = collectSubagentEntries(runningItems, runningTasks, undefined, [], true, new Map(), {
      hasLiveSessionsSnapshot: true,
      nowMs: Date.parse("2026-12-11T16:11:00Z"),
    });
    expect(staleEntries).toEqual([]);

    // Live streaming agy subagent calls emit an empty placeholder tool_result before the turn flushes.
    const livePlaceholderItems: Item[] = [
      { id: "u2", seq: 10, role: "user", kind: "text", text: "audit gaps" },
      {
        id: "c2",
        seq: 11,
        role: "assistant",
        kind: "tool_use",
        tool_use_id: "live_call_13_0",
        tool_name: "Agent",
        tool_input: { description: "Upstream TS Syntax & Stdlib Gap Auditor" },
        ts: "2026-12-11T10:54:51Z",
      },
      { id: "r2", seq: 12, role: "user", kind: "tool_result", tool_use_id: "live_call_13_0" },
    ];
    const livePlaceholderTasks = buildTaskIndex(livePlaceholderItems);
    const liveActive = collectSubagentEntries(livePlaceholderItems, livePlaceholderTasks, undefined, [], true, new Map(), {
      hasLiveSessionsSnapshot: true,
      nowMs: Date.parse("2026-12-11T10:56:41Z"),
    });
    expect(liveActive).toHaveLength(1);
    expect(liveActive[0]).toMatchObject({
      callId: "live_call_13_0",
      title: "Upstream TS Syntax & Stdlib Gap Auditor",
      state: "running",
    });
    // Once the live turn ends without flushing a running task id, placeholder is no longer active.
    expect(collectSubagentEntries(livePlaceholderItems, livePlaceholderTasks, undefined, [], false, new Map())).toEqual([]);

    // agy completion notice without an explicit task.status still marks the subagent done immediately.
    const statuslessDoneItems: Item[] = [
      ...runningItems,
      {
        id: "n2",
        seq: 3,
        role: "system",
        kind: "notice",
        text: "子 Agent · 已完成排查",
        task: {
          kind: "agent",
          status: "",
          task_id: "6bf7f50b-c2fe-4792-94fa-fcd243ec73bb",
          title: "已完成排查",
          detail: "Full findings",
        },
      },
    ];
    expect(
      collectSubagentEntries(statuslessDoneItems, buildTaskIndex(statuslessDoneItems), undefined, [], true, new Map(), {
        hasLiveSessionsSnapshot: true,
        nowMs: Date.parse("2026-12-11T09:20:40Z"),
      }),
    ).toEqual([]);
  });
});
