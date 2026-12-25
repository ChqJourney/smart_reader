import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import type { InvokeArgs } from "@tauri-apps/api/core";
import {
  usePersistence,
  UsePersistenceReturn,
  UsePersistenceProps,
} from "./usePersistence";
import { DEFAULT_SETTINGS } from "../services/settings";
import {
  InterpretationSession,
  InterpretationMessage,
} from "../services/sessions";
import { Annotation } from "../services/annotations";
import type { PdfTab } from "./useTabs";

// Mock Tauri core invoke for all persistence-related commands.
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn((command: string, _args?: Record<string, unknown>) => {
    switch (command) {
      case "load_pdf_data":
        return Promise.resolve({ annotations: [], sessionIds: [] });
      case "save_pdf_data":
      case "save_session":
      case "delete_session":
      case "log_error":
        return Promise.resolve(null);
      default:
        return Promise.reject(
          new Error(`No mock handler for command: ${command}`)
        );
    }
  }),
}));

// Mock LLM streaming so we can count calls and control chunks.
vi.mock("../services/llm", async () => {
  const actual =
    await vi.importActual<typeof import("../services/llm")>("../services/llm");
  return {
    ...actual,
    streamChatCompletion: vi.fn(),
  };
});

vi.mock("../services/activation", () => ({
  reportActivation: vi.fn(),
}));

// Mock Tauri event bridge (dictionary download progress is not used here).
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));

// Mock confirmation dialog to always confirm in tests.
vi.mock("../services/dialog", () => ({
  showConfirm: vi.fn(() => Promise.resolve(true)),
}));

// Mock PDF tool session for agent-loop tests.
const toolMocks = vi.hoisted(() => ({
  executeToolCall: vi.fn(),
  dispose: vi.fn(),
  beginToolSession: vi.fn(() => ({
    executeToolCall: toolMocks.executeToolCall,
    dispose: toolMocks.dispose,
  })),
}));

vi.mock("../services/pdfTools", () => ({
  beginToolSession: toolMocks.beginToolSession,
}));

function makeMockStream(chunks: string[] = ["hello"]) {
  return async function* () {
    for (const chunk of chunks) {
      yield { type: "chunk" as const, content: chunk };
    }
  };
}

function makeExplainSession(
  messages: InterpretationMessage[] = []
): InterpretationSession {
  return {
    id: "session-explain",
    sources: [],
    messages:
      messages.length > 0
        ? messages
        : [
            {
              id: "msg-user",
              role: "user",
              content: "请解读",
              createdAt: 1000,
            },
          ],
    isStreaming: false,
    action: "explain",
    createdAt: 1000,
    updatedAt: 1000,
  };
}

async function* toolCallRoundEvents(callId = "call-1") {
  yield {
    type: "toolCall" as const,
    name: "search_in_pdf",
    args: JSON.stringify({ file_hash: "hash-a", query: "clause" }),
    callId,
  };
  yield { type: "done" as const };
}

async function* finalAnswerEvents() {
  yield { type: "chunk" as const, content: "Final answer based on PDF." };
  yield { type: "done" as const };
}

function TestHarness({
  onHook,
}: {
  onHook: (hook: UsePersistenceReturn) => void;
}) {
  const hook = usePersistence({
    activeTab: null,
    activeTabId: null,
    secondaryTab: null,
    isSplitView: false,
    focusedTab: null,
    openRightPanel: vi.fn(),
    // 多数用例经过解读流程，保持工具开启以覆盖工具链路；
    // 默认关闭的行为由 "disables tools when agentToolsEnabled is false" 用例验证。
    settings: { ...DEFAULT_SETTINGS, agentToolsEnabled: true },
  });
  onHook(hook);
  return null;
}

function ConfigurableHarness({
  props,
  onHook,
}: {
  props: UsePersistenceProps;
  onHook: (hook: UsePersistenceReturn) => void;
}) {
  const hook = usePersistence(props);
  onHook(hook);
  return null;
}

describe("usePersistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("initializes with empty state", () => {
    let hookRef: UsePersistenceReturn;
    render(
      <StrictMode>
        <TestHarness
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    expect(hookRef!.annotations).toEqual([]);
    expect(hookRef!.stashes).toEqual([]);
    expect(hookRef!.sessions).toEqual([]);
  });

  // C-1 regression test: handleFollowUp must start exactly one stream even when
  // React StrictMode double-invokes the setSessions updater.
  it("does not double-start stream on handleFollowUp in StrictMode", async () => {
    const { streamChatCompletion } = await import("../services/llm");
    const streamSpy = vi
      .mocked(streamChatCompletion)
      .mockImplementation(makeMockStream());

    let hookRef: UsePersistenceReturn;
    render(
      <StrictMode>
        <TestHarness
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    const session: InterpretationSession = {
      id: "session-1",
      sources: [],
      messages: [
        { id: "msg-1", role: "user", content: "initial", createdAt: 1000 },
      ],
      isStreaming: false,
      createdAt: 1000,
      updatedAt: 1000,
    };

    act(() => {
      hookRef!.setSessions([session]);
    });

    act(() => {
      hookRef!.handleFollowUp("session-1", "follow up prompt");
    });

    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(1);
    });

    // Advance timers so the debounced save effects settle.
    act(() => {
      vi.runAllTimers();
    });
  });

  it("reports anonymous activation after a successful AI response", async () => {
    const { streamChatCompletion } = await import("../services/llm");
    const { reportActivation } = await import("../services/activation");
    vi.mocked(streamChatCompletion).mockImplementation(makeMockStream());

    let hookRef: UsePersistenceReturn;
    render(
      <TestHarness
        onHook={(hook) => {
          hookRef = hook;
        }}
      />
    );
    act(() => {
      hookRef!.setSessions([
        {
          id: "session-activation",
          sources: [],
          messages: [
            { id: "msg-1", role: "user", content: "initial", createdAt: 1000 },
          ],
          isStreaming: false,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ]);
    });

    act(() => {
      hookRef!.handleFollowUp("session-activation", "follow up prompt");
    });

    await waitFor(() => {
      expect(reportActivation).toHaveBeenCalled();
    });
  });

  it("aborts a running stream via handleInterruptSession", async () => {
    const { streamChatCompletion } = await import("../services/llm");
    let capturedSignal: AbortSignal | undefined;

    vi.mocked(streamChatCompletion).mockImplementation(
      async function* (_messages, options) {
        capturedSignal = options?.signal;
        yield { type: "chunk" as const, content: "first" };
        // Simulate an ongoing stream; advancing timers is required to reach the next chunk.
        await new Promise((resolve) => setTimeout(resolve, 1000));
        yield { type: "chunk" as const, content: "second" };
      }
    );

    let hookRef: UsePersistenceReturn;
    render(
      <StrictMode>
        <TestHarness
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    const session: InterpretationSession = {
      id: "session-1",
      sources: [],
      messages: [
        { id: "msg-1", role: "user", content: "initial", createdAt: 1000 },
      ],
      isStreaming: false,
      createdAt: 1000,
      updatedAt: 1000,
    };

    act(() => {
      hookRef!.setSessions([session]);
    });

    act(() => {
      hookRef!.handleFollowUp("session-1", "follow up prompt");
    });

    // Wait for the stream to start and capture its signal.
    await waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });

    expect(capturedSignal!.aborted).toBe(false);

    act(() => {
      hookRef!.handleInterruptSession("session-1");
    });

    expect(capturedSignal!.aborted).toBe(true);
    expect(
      hookRef!.sessions.find((s) => s.id === "session-1")?.isStreaming
    ).toBe(false);
  });

  it("removes an explain annotation and its session via handleAnnotationDelete", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    const invokeSpy = vi.mocked(invoke);

    let hookRef: UsePersistenceReturn;
    render(
      <StrictMode>
        <TestHarness
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    const annotation: Annotation = {
      id: "anno-1",
      type: "explain",
      text: "source text",
      position: { page: 1, x: 10, y: 20 },
      content: "interpretation content",
      isStreaming: false,
      createdAt: 1000,
      sessionId: "session-1",
    };

    const session: InterpretationSession = {
      id: "session-1",
      sources: [],
      messages: [
        { id: "msg-1", role: "user", content: "请解读", createdAt: 1000 },
      ],
      isStreaming: false,
      createdAt: 1000,
      updatedAt: 1000,
    };

    act(() => {
      hookRef!.setAnnotations([annotation]);
      hookRef!.setSessions([session]);
    });

    // Let the debounced session effect record the session as saved first,
    // so that removing it later is detected as a deletion.
    await act(async () => {
      vi.runAllTimers();
    });

    await act(async () => {
      await hookRef!.handleAnnotationDelete("anno-1");
    });

    expect(hookRef!.annotations).toHaveLength(0);
    expect(hookRef!.sessions).toHaveLength(0);

    // The session file deletion is also deferred to the debounced effect.
    await act(async () => {
      vi.runAllTimers();
    });

    expect(invokeSpy).toHaveBeenCalledWith("delete_session", {
      sessionId: "session-1",
    });
  });

  // M-F2 回归：删除流式进行中的批注会话前必须先中止其 LLM 流，否则 agent
  // loop 会对已删除的会话继续收尾写 state/落盘，流也空跑到结束。
  it("aborts the in-flight stream when deleting a streaming annotation session", async () => {
    const { streamChatCompletion } = await import("../services/llm");
    let capturedSignal: AbortSignal | undefined;

    vi.mocked(streamChatCompletion).mockImplementation(
      async function* (_messages, options) {
        capturedSignal = options?.signal;
        yield { type: "chunk" as const, content: "partial" };
        // 流挂起，保持 isStreaming；中止后由 shouldAdvanceTime 放行结束。
        await new Promise((resolve) => setTimeout(resolve, 1000));
        yield { type: "done" as const };
      }
    );

    let hookRef: UsePersistenceReturn;
    render(
      <StrictMode>
        <TestHarness
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    const annotation: Annotation = {
      id: "anno-1",
      type: "explain",
      text: "source text",
      position: { page: 1, x: 10, y: 20 },
      content: "",
      isStreaming: false,
      createdAt: 1000,
      sessionId: "session-1",
    };

    const session: InterpretationSession = {
      id: "session-1",
      sources: [],
      messages: [
        { id: "msg-1", role: "user", content: "请解读", createdAt: 1000 },
      ],
      isStreaming: false,
      createdAt: 1000,
      updatedAt: 1000,
    };

    act(() => {
      hookRef!.setAnnotations([annotation]);
      hookRef!.setSessions([session]);
    });

    act(() => {
      hookRef!.handleFollowUp("session-1", "追问");
    });

    await waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    expect(capturedSignal!.aborted).toBe(false);

    await act(async () => {
      await hookRef!.handleAnnotationDelete("anno-1");
    });

    expect(capturedSignal!.aborted).toBe(true);
    expect(hookRef!.sessions).toHaveLength(0);
    expect(hookRef!.annotations).toHaveLength(0);
  });

  // H-5: split view must keep annotations separated by fileHash.
  it("loads secondary PDF annotations and keeps them separate by fileHash", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockImplementation(
      (command: string, args?: InvokeArgs) => {
        if (command === "load_pdf_data") {
          const filePath = (args as { filePath: string } | undefined)?.filePath;
          if (filePath === "/a.pdf") {
            return Promise.resolve({
              annotations: [
                {
                  id: "a1",
                  type: "translate",
                  text: "a",
                  position: { page: 1, x: 0, y: 0 },
                  content: "",
                  isStreaming: false,
                  createdAt: 1,
                },
              ],
              sessionIds: [],
            });
          }
          if (filePath === "/b.pdf") {
            return Promise.resolve({
              annotations: [
                {
                  id: "b1",
                  type: "translate",
                  text: "b",
                  position: { page: 1, x: 0, y: 0 },
                  content: "",
                  isStreaming: false,
                  createdAt: 1,
                },
              ],
              sessionIds: [],
            });
          }
        }
        if (
          [
            "save_pdf_data",
            "save_session",
            "delete_session",
            "log_error",
          ].includes(command)
        ) {
          return Promise.resolve(null);
        }
        return Promise.reject(
          new Error(`No mock handler for command: ${command}`)
        );
      }
    );

    const activeTab = {
      id: "tab-a",
      filePath: "/a.pdf",
      fileName: "a.pdf",
      fileHash: "hash-a",
    };
    const secondaryTab = {
      id: "tab-b",
      filePath: "/b.pdf",
      fileName: "b.pdf",
      fileHash: "hash-b",
    };

    let hookRef: UsePersistenceReturn;
    const { rerender } = render(
      <ConfigurableHarness
        props={{
          activeTab,
          activeTabId: "tab-a",
          secondaryTab: null,
          isSplitView: false,
          focusedTab: null,
          openRightPanel: vi.fn(),
          settings: DEFAULT_SETTINGS,
        }}
        onHook={(hook) => {
          hookRef = hook;
        }}
      />
    );

    await waitFor(() => {
      expect(hookRef!.annotations).toHaveLength(1);
    });
    expect(hookRef!.annotations[0].fileHash).toBe("hash-a");

    rerender(
      <ConfigurableHarness
        props={{
          activeTab,
          activeTabId: "tab-a",
          secondaryTab,
          isSplitView: true,
          focusedTab: secondaryTab,
          openRightPanel: vi.fn(),
          settings: DEFAULT_SETTINGS,
        }}
        onHook={(hook) => {
          hookRef = hook;
        }}
      />
    );

    await waitFor(() => {
      expect(hookRef!.annotations).toHaveLength(2);
    });
    const hashes = hookRef!.annotations.map((a) => a.fileHash);
    expect(hashes).toContain("hash-a");
    expect(hashes).toContain("hash-b");
  });

  // H-6: closing a tab aborts its streams and cleans up exclusive sessions/annotations.
  it("aborts streaming sessions and removes exclusive resources when closing a tab", async () => {
    const { streamChatCompletion } = await import("../services/llm");
    let capturedSignal: AbortSignal | undefined;

    vi.mocked(streamChatCompletion).mockImplementation(
      async function* (_messages, options) {
        capturedSignal = options?.signal;
        yield { type: "chunk" as const, content: "first" };
        await new Promise((resolve) => setTimeout(resolve, 1000));
        yield { type: "chunk" as const, content: "second" };
      }
    );

    let hookRef: UsePersistenceReturn;
    render(
      <ConfigurableHarness
        props={{
          activeTab: null,
          activeTabId: null,
          secondaryTab: null,
          isSplitView: false,
          focusedTab: null,
          openRightPanel: vi.fn(),
          settings: DEFAULT_SETTINGS,
        }}
        onHook={(hook) => {
          hookRef = hook;
        }}
      />
    );

    const session: InterpretationSession = {
      id: "session-1",
      sources: [
        {
          id: "stash-1",
          source: {
            tabId: "tab-1",
            fileName: "a.pdf",
            filePath: "/a.pdf",
            fileHash: "hash-1",
            page: 1,
            pdfX: 0,
            pdfY: 0,
          },
          text: "stash text",
          createdAt: 1,
        },
      ],
      messages: [
        { id: "msg-1", role: "user", content: "initial", createdAt: 1 },
      ],
      isStreaming: false,
      createdAt: 1,
      updatedAt: 1,
    };

    const annotation: Annotation = {
      id: "anno-1",
      type: "explain",
      text: "source",
      position: { page: 1, x: 0, y: 0 },
      content: "",
      isStreaming: false,
      createdAt: 1,
      fileHash: "hash-1",
      sessionId: "session-1",
    };

    act(() => {
      hookRef!.setAnnotations([annotation]);
      hookRef!.setSessions([session]);
    });

    act(() => {
      hookRef!.handleFollowUp("session-1", "follow up");
    });

    await waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    expect(capturedSignal!.aborted).toBe(false);

    act(() => {
      hookRef!.abortSessionsForTab("tab-1", "hash-1", []);
    });

    expect(capturedSignal!.aborted).toBe(true);
    // Sessions and annotations are KEPT (not removed) so they can be restored
    // when the PDF is reopened. Only streaming is interrupted.
    expect(hookRef!.sessions).toHaveLength(1);
  });

  it("exposes only visible tab annotations", () => {
    let hookRef: UsePersistenceReturn;
    const baseProps: UsePersistenceProps = {
      activeTab: null,
      activeTabId: null,
      secondaryTab: null,
      isSplitView: false,
      focusedTab: null,
      openRightPanel: vi.fn(),
      settings: DEFAULT_SETTINGS,
    };

    const { rerender } = render(
      <StrictMode>
        <ConfigurableHarness
          props={baseProps}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    act(() => {
      hookRef!.setAnnotations([
        {
          id: "a1",
          type: "translate",
          text: "a",
          position: { page: 1, x: 0, y: 0 },
          content: "",
          isStreaming: false,
          createdAt: 1,
          fileHash: "hash-a",
        },
        {
          id: "b1",
          type: "translate",
          text: "b",
          position: { page: 1, x: 0, y: 0 },
          content: "",
          isStreaming: false,
          createdAt: 1,
          fileHash: "hash-b",
        },
      ]);
    });

    expect(hookRef!.annotations).toHaveLength(2);
    expect(hookRef!.visibleTabAnnotations).toHaveLength(0);

    const activeTab: PdfTab = {
      id: "tab-a",
      filePath: "/a.pdf",
      fileName: "a.pdf",
      fileHash: "hash-a",
    };

    rerender(
      <StrictMode>
        <ConfigurableHarness
          props={{
            ...baseProps,
            activeTab,
            activeTabId: "tab-a",
          }}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    expect(hookRef!.visibleTabAnnotations).toHaveLength(1);
    expect(hookRef!.visibleTabAnnotations[0].fileHash).toBe("hash-a");
  });

  it("does not remove stash annotations from other tabs when clearing stashes", () => {
    let hookRef: UsePersistenceReturn;
    const baseProps: UsePersistenceProps = {
      activeTab: null,
      activeTabId: null,
      secondaryTab: null,
      isSplitView: false,
      focusedTab: null,
      openRightPanel: vi.fn(),
      settings: DEFAULT_SETTINGS,
    };

    const { rerender } = render(
      <StrictMode>
        <ConfigurableHarness
          props={baseProps}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    act(() => {
      hookRef!.setStashes([
        {
          id: "stash-a",
          source: {
            tabId: "tab-a",
            fileName: "a.pdf",
            filePath: "/a.pdf",
            fileHash: "hash-a",
            page: 1,
            pdfX: 0,
            pdfY: 0,
          },
          text: "a",
          createdAt: 1,
        },
        {
          id: "stash-b",
          source: {
            tabId: "tab-b",
            fileName: "b.pdf",
            filePath: "/b.pdf",
            fileHash: "hash-b",
            page: 1,
            pdfX: 0,
            pdfY: 0,
          },
          text: "b",
          createdAt: 1,
        },
      ]);
      hookRef!.setAnnotations([
        {
          id: "anno-a",
          type: "stash",
          text: "a",
          position: { page: 1, x: 0, y: 0 },
          content: "",
          isStreaming: false,
          createdAt: 1,
          fileHash: "hash-a",
          stashId: "stash-a",
        },
        {
          id: "anno-b",
          type: "stash",
          text: "b",
          position: { page: 1, x: 0, y: 0 },
          content: "",
          isStreaming: false,
          createdAt: 1,
          fileHash: "hash-b",
          stashId: "stash-b",
        },
      ]);
    });

    const activeTab: PdfTab = {
      id: "tab-a",
      filePath: "/a.pdf",
      fileName: "a.pdf",
      fileHash: "hash-a",
    };

    rerender(
      <StrictMode>
        <ConfigurableHarness
          props={{
            ...baseProps,
            activeTab,
            activeTabId: "tab-a",
          }}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    act(() => {
      hookRef!.handleClearStashes();
    });

    expect(hookRef!.stashes).toHaveLength(1);
    expect(hookRef!.stashes[0].id).toBe("stash-b");
    expect(hookRef!.annotations).toHaveLength(1);
    expect(hookRef!.annotations[0].fileHash).toBe("hash-b");
  });

  it("buckets annotations by fileHash via setAnnotations", () => {
    let hookRef: UsePersistenceReturn;
    const baseProps: UsePersistenceProps = {
      activeTab: null,
      activeTabId: null,
      secondaryTab: null,
      isSplitView: false,
      focusedTab: null,
      openRightPanel: vi.fn(),
      settings: DEFAULT_SETTINGS,
    };

    const { rerender } = render(
      <StrictMode>
        <ConfigurableHarness
          props={baseProps}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    act(() => {
      hookRef!.setAnnotations([
        {
          id: "a1",
          type: "translate",
          text: "a",
          position: { page: 1, x: 0, y: 0 },
          content: "",
          isStreaming: false,
          createdAt: 1,
          fileHash: "hash-a",
        },
        {
          id: "b1",
          type: "translate",
          text: "b",
          position: { page: 1, x: 0, y: 0 },
          content: "",
          isStreaming: false,
          createdAt: 1,
          fileHash: "hash-b",
        },
      ]);
    });

    const activeTab: PdfTab = {
      id: "tab-a",
      filePath: "/a.pdf",
      fileName: "a.pdf",
      fileHash: "hash-a",
    };

    rerender(
      <StrictMode>
        <ConfigurableHarness
          props={{
            ...baseProps,
            activeTab,
            activeTabId: "tab-a",
          }}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    expect(hookRef!.visibleTabAnnotations).toHaveLength(1);
    expect(hookRef!.visibleTabAnnotations[0].id).toBe("a1");
  });

  it("focuses right-panel stashes on the selected tab", () => {
    let hookRef: UsePersistenceReturn;
    const baseProps: UsePersistenceProps = {
      activeTab: null,
      activeTabId: null,
      secondaryTab: null,
      isSplitView: false,
      focusedTab: null,
      openRightPanel: vi.fn(),
      settings: DEFAULT_SETTINGS,
    };

    const { rerender } = render(
      <StrictMode>
        <ConfigurableHarness
          props={baseProps}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    act(() => {
      hookRef!.setStashes([
        {
          id: "stash-a",
          source: {
            tabId: "tab-a",
            fileName: "a.pdf",
            filePath: "/a.pdf",
            fileHash: "hash-a",
            page: 1,
            pdfX: 0,
            pdfY: 0,
          },
          text: "a",
          createdAt: 1,
        },
        {
          id: "stash-b",
          source: {
            tabId: "tab-b",
            fileName: "b.pdf",
            filePath: "/b.pdf",
            fileHash: "hash-b",
            page: 1,
            pdfX: 0,
            pdfY: 0,
          },
          text: "b",
          createdAt: 1,
        },
      ]);
    });

    const focusedTab: PdfTab = {
      id: "tab-b",
      filePath: "/b.pdf",
      fileName: "b.pdf",
      fileHash: "hash-b",
    };

    rerender(
      <StrictMode>
        <ConfigurableHarness
          props={{ ...baseProps, focusedTab }}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    expect(hookRef!.focusedTabStashes).toHaveLength(1);
    expect(hookRef!.focusedTabStashes[0].id).toBe("stash-b");

    rerender(
      <StrictMode>
        <ConfigurableHarness
          props={{
            ...baseProps,
            focusedTab: {
              id: "tab-a",
              filePath: "/a.pdf",
              fileName: "a.pdf",
              fileHash: "hash-a",
            },
          }}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    expect(hookRef!.focusedTabStashes).toHaveLength(1);
    expect(hookRef!.focusedTabStashes[0].id).toBe("stash-a");
  });

  it("focuses right-panel sessions by the focused tab's fileHash", () => {
    let hookRef: UsePersistenceReturn;
    const baseProps: UsePersistenceProps = {
      activeTab: null,
      activeTabId: null,
      secondaryTab: null,
      isSplitView: false,
      focusedTab: null,
      openRightPanel: vi.fn(),
      settings: DEFAULT_SETTINGS,
    };

    const { rerender } = render(
      <StrictMode>
        <ConfigurableHarness
          props={baseProps}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    const sessionA: InterpretationSession = {
      id: "session-a",
      sources: [
        {
          id: "stash-a",
          source: {
            tabId: "old-tab-a",
            fileName: "a.pdf",
            filePath: "/a.pdf",
            fileHash: "hash-a",
            page: 1,
            pdfX: 0,
            pdfY: 0,
          },
          text: "a",
          createdAt: 1,
        },
      ],
      messages: [],
      isStreaming: false,
      createdAt: 1,
      updatedAt: 1,
    };

    const sessionB: InterpretationSession = {
      id: "session-b",
      sources: [
        {
          id: "stash-b",
          source: {
            tabId: "tab-b",
            fileName: "b.pdf",
            filePath: "/b.pdf",
            fileHash: "hash-b",
            page: 1,
            pdfX: 0,
            pdfY: 0,
          },
          text: "b",
          createdAt: 1,
        },
      ],
      messages: [],
      isStreaming: false,
      createdAt: 1,
      updatedAt: 1,
    };

    act(() => {
      hookRef!.setSessions([sessionA, sessionB]);
    });

    const focusedTab: PdfTab = {
      id: "tab-a",
      filePath: "/a.pdf",
      fileName: "a.pdf",
      fileHash: "hash-a",
    };

    rerender(
      <StrictMode>
        <ConfigurableHarness
          props={{ ...baseProps, focusedTab }}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    expect(hookRef!.focusedTabSessions).toHaveLength(1);
    expect(hookRef!.focusedTabSessions[0].id).toBe("session-a");
  });

  it("merges stashes and sessions across visible tabs in split view", () => {
    let hookRef: UsePersistenceReturn;
    const activeTab: PdfTab = {
      id: "tab-a",
      filePath: "/a.pdf",
      fileName: "a.pdf",
      fileHash: "hash-a",
    };
    const secondaryTab: PdfTab = {
      id: "tab-b",
      filePath: "/b.pdf",
      fileName: "b.pdf",
      fileHash: "hash-b",
    };
    const props: UsePersistenceProps = {
      activeTab,
      activeTabId: "tab-a",
      secondaryTab,
      isSplitView: true,
      focusedTab: activeTab,
      openRightPanel: vi.fn(),
      settings: DEFAULT_SETTINGS,
    };

    render(
      <StrictMode>
        <ConfigurableHarness
          props={props}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    const makeStash = (id: string, tabId: string, fileHash: string) => ({
      id,
      source: {
        tabId,
        fileName: `${tabId}.pdf`,
        filePath: `/${tabId}.pdf`,
        fileHash,
        page: 1,
        pdfX: 0,
        pdfY: 0,
      },
      text: id,
      createdAt: 1,
    });

    act(() => {
      hookRef!.setStashes([
        makeStash("stash-a", "tab-a", "hash-a"),
        makeStash("stash-b", "tab-b", "hash-b"),
      ]);
      hookRef!.setSessions([
        {
          id: "session-a",
          sources: [makeStash("src-a", "tab-a", "hash-a")],
          messages: [],
          isStreaming: false,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "session-b",
          sources: [makeStash("src-b", "tab-b", "hash-b")],
          messages: [],
          isStreaming: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ]);
    });

    // 分屏下右侧面板合并显示两个可见 tab 的暂存与解读记录
    expect(hookRef!.visibleTabStashes.map((s) => s.id)).toEqual([
      "stash-a",
      "stash-b",
    ]);
    expect(hookRef!.visibleTabSessions.map((s) => s.id)).toEqual([
      "session-a",
      "session-b",
    ]);
  });

  it("adds stash and comment for the focused tab instead of the active tab", () => {
    let hookRef: UsePersistenceReturn;
    const activeTab: PdfTab = {
      id: "tab-a",
      filePath: "/a.pdf",
      fileName: "a.pdf",
      fileHash: "hash-a",
    };
    const focusedTab: PdfTab = {
      id: "tab-b",
      filePath: "/b.pdf",
      fileName: "b.pdf",
      fileHash: "hash-b",
    };
    const props: UsePersistenceProps = {
      activeTab,
      activeTabId: "tab-a",
      secondaryTab: focusedTab,
      isSplitView: true,
      focusedTab,
      openRightPanel: vi.fn(),
      settings: DEFAULT_SETTINGS,
    };

    render(
      <StrictMode>
        <ConfigurableHarness
          props={props}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    const selection = {
      text: "selected",
      x: 10,
      y: 20,
      pdfX: 5,
      pdfY: 6,
      page: 2,
    };

    act(() => {
      hookRef!.handleAddToStash(selection, "selected");
      hookRef!.handleAddComment(selection, "note");
    });

    // 暂存归属焦点屏 tab，批注落到焦点屏的 fileHash 桶
    expect(hookRef!.stashes).toHaveLength(1);
    expect(hookRef!.stashes[0].source.tabId).toBe("tab-b");
    expect(hookRef!.stashes[0].source.fileHash).toBe("hash-b");
    const hashes = hookRef!.annotations.map((a) => a.fileHash);
    expect(hashes).toEqual(["hash-b", "hash-b"]);
  });

  it("marks interpreted stash annotations across file hashes", async () => {
    const { streamChatCompletion } = await import("../services/llm");
    vi.mocked(streamChatCompletion).mockImplementation(
      makeMockStream(["done"])
    );

    let hookRef: UsePersistenceReturn;
    const focusedTab: PdfTab = {
      id: "tab-a",
      filePath: "/a.pdf",
      fileName: "a.pdf",
      fileHash: "hash-a",
    };
    const secondaryTab: PdfTab = {
      id: "tab-b",
      filePath: "/b.pdf",
      fileName: "b.pdf",
      fileHash: "hash-b",
    };
    const props: UsePersistenceProps = {
      activeTab: focusedTab,
      activeTabId: "tab-a",
      secondaryTab,
      isSplitView: true,
      focusedTab,
      openRightPanel: vi.fn(),
      settings: DEFAULT_SETTINGS,
    };

    render(
      <StrictMode>
        <ConfigurableHarness
          props={props}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      </StrictMode>
    );

    const makeStash = (id: string, tabId: string, fileHash: string) => ({
      id,
      source: {
        tabId,
        fileName: `${tabId}.pdf`,
        filePath: `/${tabId}.pdf`,
        fileHash,
        page: 1,
        pdfX: 0,
        pdfY: 0,
      },
      text: id,
      createdAt: 1,
    });
    const stashA = makeStash("stash-a", "tab-a", "hash-a");
    const stashB = makeStash("stash-b", "tab-b", "hash-b");

    act(() => {
      hookRef!.setStashes([stashA, stashB]);
      hookRef!.setAnnotations([
        {
          id: "anno-a",
          type: "stash",
          text: "a",
          position: { page: 1, x: 0, y: 0 },
          content: "",
          isStreaming: false,
          createdAt: 1,
          fileHash: "hash-a",
          stashId: "stash-a",
        },
        {
          id: "anno-b",
          type: "stash",
          text: "b",
          position: { page: 1, x: 0, y: 0 },
          content: "",
          isStreaming: false,
          createdAt: 1,
          fileHash: "hash-b",
          stashId: "stash-b",
        },
      ]);
    });

    let returnedSessionId: string | null = null;
    act(() => {
      returnedSessionId = hookRef!.handleCustomInterpret("请分析", [
        stashA,
        stashB,
      ]);
    });

    // 返回新会话 id 供面板直接切入 chatbox
    expect(returnedSessionId).not.toBeNull();

    // 跨 PDF 自定义解读：两个 fileHash 桶里的 stash 批注都被标记为已解读，
    // 否则第二个文件的批注会在解读后被误删、重启后也会丢失。
    const annoA = hookRef!.annotations.find((a) => a.id === "anno-a");
    const annoB = hookRef!.annotations.find((a) => a.id === "anno-b");
    expect(annoA).toMatchObject({
      interpretedGroupSize: 2,
      interpretedIndex: 0,
    });
    expect(annoB).toMatchObject({
      interpretedGroupSize: 2,
      interpretedIndex: 1,
    });
    expect(annoA?.sessionId).toBeDefined();
    expect(annoB?.sessionId).toBe(annoA?.sessionId);
    expect(returnedSessionId).toBe(annoA?.sessionId);
    expect(hookRef!.stashes).toHaveLength(0);
  });

  describe("session id returns for chatbox auto-entry", () => {
    const focusedTab: PdfTab = {
      id: "tab-a",
      filePath: "/a.pdf",
      fileName: "a.pdf",
      fileHash: "hash-a",
    };
    const props: UsePersistenceProps = {
      activeTab: focusedTab,
      activeTabId: "tab-a",
      secondaryTab: null,
      isSplitView: false,
      focusedTab,
      openRightPanel: vi.fn(),
      settings: DEFAULT_SETTINGS,
    };
    const selection = {
      text: "selected",
      x: 10,
      y: 20,
      pdfX: 5,
      pdfY: 6,
      page: 2,
    };

    it("handleSelectionAction returns the new session id for explain, null for translate", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      vi.mocked(streamChatCompletion).mockImplementation(
        makeMockStream(["done"])
      );

      let hookRef: UsePersistenceReturn;
      render(
        <StrictMode>
          <ConfigurableHarness
            props={props}
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        </StrictMode>
      );

      let explainSessionId: string | null = null;
      act(() => {
        explainSessionId = hookRef!.handleSelectionAction(
          selection,
          "explain",
          "selected"
        );
      });
      expect(explainSessionId).not.toBeNull();
      expect(hookRef!.sessions.some((s) => s.id === explainSessionId)).toBe(
        true
      );

      let translateResult: string | null = null;
      act(() => {
        translateResult = hookRef!.handleSelectionAction(
          selection,
          "translate",
          "selected"
        );
      });
      expect(translateResult).toBeNull();
    });

    it("handleReinterpretSession returns the new session id and null on guards", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      vi.mocked(streamChatCompletion).mockImplementation(
        makeMockStream(["done"])
      );

      let hookRef: UsePersistenceReturn;
      render(
        <StrictMode>
          <ConfigurableHarness
            props={props}
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        </StrictMode>
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });

      let newSessionId: string | null = null;
      act(() => {
        newSessionId = hookRef!.handleReinterpretSession("session-explain");
      });
      expect(newSessionId).not.toBeNull();
      expect(newSessionId).not.toBe("session-explain");
      expect(hookRef!.sessions.some((s) => s.id === newSessionId)).toBe(true);
      // 旧会话被删除
      expect(hookRef!.sessions.some((s) => s.id === "session-explain")).toBe(
        false
      );

      // 会话缺失返回 null
      let missing: string | null = null;
      act(() => {
        missing = hookRef!.handleReinterpretSession("no-such-session");
      });
      expect(missing).toBeNull();
    });
  });

  describe("data-loss prevention", () => {
    const selection = {
      text: "selected",
      x: 10,
      y: 20,
      pdfX: 5,
      pdfY: 6,
      page: 2,
    };

    const tabA: PdfTab = {
      id: "tab-a",
      filePath: "/a.pdf",
      fileName: "a.pdf",
      fileHash: "hash-a",
    };
    const tabB: PdfTab = {
      id: "tab-b",
      filePath: "/b.pdf",
      fileName: "b.pdf",
      fileHash: "hash-b",
    };

    function propsFor(tab: PdfTab): UsePersistenceProps {
      return {
        activeTab: tab,
        activeTabId: tab.id,
        secondaryTab: null,
        isSplitView: false,
        focusedTab: tab,
        openRightPanel: vi.fn(),
        settings: DEFAULT_SETTINGS,
      };
    }

    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    }

    function mockInvokeWithLoad(
      loadImpl: (args?: InvokeArgs) => Promise<unknown>
    ) {
      return (command: string, args?: InvokeArgs): Promise<any> => {
        if (command === "load_pdf_data") return loadImpl(args);
        if (
          [
            "save_pdf_data",
            "save_session",
            "delete_session",
            "log_error",
          ].includes(command)
        ) {
          return Promise.resolve(null);
        }
        return Promise.reject(
          new Error(`No mock handler for command: ${command}`)
        );
      };
    }

    it("does not persist a hash whose initial load failed", async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      const invokeSpy = vi
        .mocked(invoke)
        .mockImplementation(
          mockInvokeWithLoad(() => Promise.reject(new Error("disk error")))
        );

      let hookRef: UsePersistenceReturn;
      render(
        <ConfigurableHarness
          props={propsFor(tabA)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );

      // 加载失败后用户仍做了编辑（内存中的新批注）
      act(() => {
        hookRef!.handleAddComment(selection, "note");
      });
      expect(hookRef!.annotations).toHaveLength(1);

      await act(async () => {
        vi.runAllTimers();
      });

      // 该 hash 从未成功加载，任何情况下都不得写回磁盘——否则「加载失败 →
      // 空数据覆盖」会静默清空该 PDF 的已有批注。
      const saveCalls = invokeSpy.mock.calls.filter(
        ([cmd]) => cmd === "save_pdf_data"
      );
      expect(saveCalls).toHaveLength(0);
    });

    it("preserves edits during a shared initial load", async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      const load = deferred<{ annotations: never[]; sessionIds: never[] }>();
      let loadCalls = 0;
      vi.mocked(invoke).mockImplementation((command: string) => {
        if (command === "load_pdf_data") {
          loadCalls += 1;
          return load.promise;
        }
        return Promise.resolve(null);
      });

      let hookRef: UsePersistenceReturn;
      render(
        <ConfigurableHarness
          props={{
            ...propsFor(tabA),
            secondaryTab: tabA,
            isSplitView: true,
          }}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );
      act(() => {
        hookRef!.handleAddComment(selection, "created during load");
      });
      await act(async () => {
        load.resolve({ annotations: [], sessionIds: [] });
        await load.promise;
      });

      expect(hookRef!.annotations.map((a) => a.text)).toEqual([
        "created during load",
      ]);
      expect(loadCalls).toBe(1);
    });

    it("preserves edits made before a failed load is retried", async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      let tabALoads = 0;
      vi.mocked(invoke).mockImplementation(
        mockInvokeWithLoad((args) => {
          if (
            (args as { filePath?: string } | undefined)?.filePath === "/a.pdf"
          ) {
            tabALoads += 1;
            if (tabALoads === 1) {
              return Promise.reject(new Error("transient read failure"));
            }
          }
          return Promise.resolve({ annotations: [], sessionIds: [] });
        })
      );

      let hookRef: UsePersistenceReturn;
      const { rerender } = render(
        <ConfigurableHarness
          props={propsFor(tabA)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );
      await act(async () => {});
      act(() => {
        hookRef!.handleAddComment(selection, "created after failure");
      });

      rerender(
        <ConfigurableHarness
          props={propsFor(tabB)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );
      await act(async () => {});
      rerender(
        <ConfigurableHarness
          props={propsFor(tabA)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );
      await act(async () => {});

      expect(tabALoads).toBe(2);
      expect(
        hookRef!.annotations.some((a) => a.text === "created after failure")
      ).toBe(true);
    });

    it("keeps edits dirty when an older save completes", async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      const firstSave = deferred<null>();
      let saveCount = 0;
      const savedPayloads: { annotations: { text: string }[] }[] = [];
      vi.mocked(invoke).mockImplementation(
        (command: string, args?: InvokeArgs) => {
          if (command === "load_pdf_data") {
            return Promise.resolve({ annotations: [], sessionIds: [] });
          }
          if (command === "save_pdf_data") {
            saveCount += 1;
            savedPayloads.push(
              (args as { data: { annotations: { text: string }[] } }).data
            );
            return saveCount === 1 ? firstSave.promise : Promise.resolve(null);
          }
          return Promise.resolve(null);
        }
      );

      let hookRef: UsePersistenceReturn;
      const { rerender } = render(
        <ConfigurableHarness
          props={propsFor(tabA)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );
      await act(async () => {});
      act(() => {
        hookRef!.handleAddComment(selection, "first");
      });
      let flush!: Promise<void>;
      act(() => {
        flush = hookRef!.flushPendingSaves();
      });
      await waitFor(() => expect(saveCount).toBe(1));

      act(() => {
        hookRef!.handleAddComment(selection, "second");
      });
      await act(async () => {
        firstSave.resolve(null);
        await flush;
      });
      rerender(
        <ConfigurableHarness
          props={propsFor(tabB)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );
      await act(async () => {
        await hookRef!.flushPendingSaves();
        vi.runAllTimers();
      });

      expect(
        savedPayloads[savedPayloads.length - 1]?.annotations.map(
          (annotation) => annotation.text
        )
      ).toEqual(["first", "second"]);
    });

    it("serializes older and newer session saves", async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      const firstSave = deferred<null>();
      let saveCount = 0;
      let diskContent = "";
      vi.mocked(invoke).mockImplementation(
        (command: string, args?: InvokeArgs) => {
          if (command === "load_pdf_data") {
            return Promise.resolve({ annotations: [], sessionIds: [] });
          }
          if (command === "save_session") {
            saveCount += 1;
            const session = (
              args as { session: { messages: { content: string }[] } }
            ).session;
            const content = session.messages[0].content;
            if (saveCount === 1) {
              return firstSave.promise.then((value) => {
                diskContent = content;
                return value;
              });
            }
            diskContent = content;
            return Promise.resolve(null);
          }
          return Promise.resolve(null);
        }
      );

      let hookRef: UsePersistenceReturn;
      render(
        <ConfigurableHarness
          props={propsFor(tabA)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );
      await act(async () => {});
      const original = makeExplainSession([
        { id: "m1", role: "user", content: "old", createdAt: 1 },
      ]);
      act(() => {
        hookRef!.setSessions([original]);
      });
      let firstFlush!: Promise<void>;
      act(() => {
        firstFlush = hookRef!.flushPendingSaves();
      });
      await waitFor(() => expect(saveCount).toBe(1));

      act(() => {
        hookRef!.setSessions([
          {
            ...original,
            messages: [
              { id: "m1", role: "user", content: "new", createdAt: 1 },
            ],
          },
        ]);
      });
      let secondFlush!: Promise<void>;
      act(() => {
        secondFlush = hookRef!.flushPendingSaves();
      });
      await act(async () => {
        firstSave.resolve(null);
        await Promise.all([firstFlush, secondFlush]);
      });

      expect(diskContent).toBe("new");
    });

    it("bounds flush to two rounds while sessions keep changing", async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      const saveResolvers: (() => void)[] = [];
      vi.mocked(invoke).mockImplementation((command: string) => {
        if (command === "load_pdf_data") {
          return Promise.resolve({ annotations: [], sessionIds: [] });
        }
        if (command === "save_session") {
          return new Promise<null>((resolve) => {
            saveResolvers.push(() => resolve(null));
          });
        }
        return Promise.resolve(null);
      });

      let hookRef: UsePersistenceReturn;
      render(
        <ConfigurableHarness
          props={propsFor(tabA)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );
      await act(async () => {});
      const original = makeExplainSession();
      act(() => {
        hookRef!.setSessions([original]);
      });
      let flush!: Promise<void>;
      act(() => {
        flush = hookRef!.flushPendingSaves();
      });
      await waitFor(() => expect(saveResolvers).toHaveLength(1));

      act(() => {
        hookRef!.setSessions([{ ...original, summary: "v1" }]);
        saveResolvers[0]();
      });
      await waitFor(() => expect(saveResolvers).toHaveLength(2));
      act(() => {
        hookRef!.setSessions([{ ...original, summary: "v2" }]);
        saveResolvers[1]();
      });
      await act(async () => {
        await flush;
      });

      expect(saveResolvers).toHaveLength(2);
    });

    it("does not recreate a deleted session from an older queued save", async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      const firstSave = deferred<null>();
      let diskExists = true;
      vi.mocked(invoke).mockImplementation((command: string) => {
        if (command === "load_pdf_data") {
          return Promise.resolve({ annotations: [], sessionIds: [] });
        }
        if (command === "save_session") {
          return firstSave.promise.then((value) => {
            diskExists = true;
            return value;
          });
        }
        if (command === "delete_session") {
          diskExists = false;
          return Promise.resolve(null);
        }
        return Promise.resolve(null);
      });

      let hookRef: UsePersistenceReturn;
      render(
        <ConfigurableHarness
          props={propsFor(tabA)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );
      await act(async () => {});
      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });
      let flush!: Promise<void>;
      act(() => {
        flush = hookRef!.flushPendingSaves();
      });
      let deletion!: Promise<void>;
      act(() => {
        deletion = hookRef!.handleDeleteSession("session-explain");
      });
      await act(async () => {
        firstSave.resolve(null);
        await Promise.all([flush, deletion]);
      });

      expect(diskExists).toBe(false);
    });

    it("flushes dirty annotations of the previous tab immediately on tab switch", async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      const invokeSpy = vi
        .mocked(invoke)
        .mockImplementation(
          mockInvokeWithLoad(() =>
            Promise.resolve({ annotations: [], sessionIds: [] })
          )
        );

      let hookRef: UsePersistenceReturn;
      const { rerender } = render(
        <ConfigurableHarness
          props={propsFor(tabA)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );

      // 等加载完成（hash-a 被标记为已加载）
      await act(async () => {});

      act(() => {
        hookRef!.handleAddComment(selection, "note");
      });

      // 立即切 tab（<500ms 防抖窗口内，不推进任何计时器）
      rerender(
        <ConfigurableHarness
          props={propsFor(tabB)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );
      // 只让 flush 的微任务落地；500ms 防抖定时器确定未触发
      await act(async () => {});

      const saveCalls = invokeSpy.mock.calls.filter(
        ([cmd, args]) =>
          cmd === "save_pdf_data" &&
          (args as { filePath?: string } | undefined)?.filePath === "/a.pdf"
      );
      expect(saveCalls).toHaveLength(1);
      const savedData = (
        saveCalls[0][1] as { data: { annotations: { text: string }[] } }
      ).data;
      expect(savedData.annotations.some((a) => a.text === "note")).toBe(true);
    });

    it("flushPendingSaves persists dirty annotations and changed sessions immediately", async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      const invokeSpy = vi
        .mocked(invoke)
        .mockImplementation(
          mockInvokeWithLoad(() =>
            Promise.resolve({ annotations: [], sessionIds: [] })
          )
        );

      let hookRef: UsePersistenceReturn;
      render(
        <ConfigurableHarness
          props={propsFor(tabA)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );
      await act(async () => {});

      const session: InterpretationSession = {
        id: "session-1",
        sources: [
          {
            id: "stash-1",
            source: {
              tabId: "tab-a",
              fileName: "a.pdf",
              filePath: "/a.pdf",
              fileHash: "hash-a",
              page: 1,
              pdfX: 0,
              pdfY: 0,
            },
            text: "stash text",
            createdAt: 1,
          },
        ],
        messages: [{ id: "msg-1", role: "user", content: "hi", createdAt: 1 }],
        isStreaming: false,
        createdAt: 1,
        updatedAt: 1,
      };

      act(() => {
        hookRef!.handleAddComment(selection, "note");
        hookRef!.setSessions([session]);
      });

      // 不推进 500ms 防抖，直接 flush（模拟退出前落盘）
      await act(async () => {
        await hookRef!.flushPendingSaves();
      });

      const pdfSaves = invokeSpy.mock.calls.filter(
        ([cmd, args]) =>
          cmd === "save_pdf_data" &&
          (args as { filePath?: string } | undefined)?.filePath === "/a.pdf"
      );
      expect(pdfSaves.length).toBeGreaterThan(0);
      const sessionSaves = invokeSpy.mock.calls.filter(
        ([cmd, args]) =>
          cmd === "save_session" &&
          (args as { session?: { id?: string } } | undefined)?.session?.id ===
            "session-1"
      );
      expect(sessionSaves.length).toBeGreaterThan(0);

      // flush 后脏标记已清、防抖定时器已取消，推进计时器不应重复保存
      invokeSpy.mockClear();
      await act(async () => {
        vi.runAllTimers();
      });
      expect(
        invokeSpy.mock.calls.filter(([cmd]) => cmd === "save_pdf_data")
      ).toHaveLength(0);
      expect(
        invokeSpy.mock.calls.filter(([cmd]) => cmd === "save_session")
      ).toHaveLength(0);
    });

    it("保存失败保留脏标记，后端恢复后 flush 重试落盘", async () => {
      // M-F1/TS1 回归：savePdfData 失败会 reject，persistDirtyHashes 捕获后
      // 保留脏标记；若吞错，这次编辑将永久丢失（防抖不会再触发）。
      const { invoke } = await import("@tauri-apps/api/core");
      let failSave = true;
      const invokeSpy = vi
        .mocked(invoke)
        .mockImplementation((command: string): Promise<any> => {
          if (command === "load_pdf_data") {
            return Promise.resolve({ annotations: [], sessionIds: [] });
          }
          if (command === "save_pdf_data") {
            return failSave
              ? Promise.reject(new Error("disk full"))
              : Promise.resolve(null);
          }
          if (
            ["save_session", "delete_session", "log_error"].includes(command)
          ) {
            return Promise.resolve(null);
          }
          return Promise.reject(
            new Error(`No mock handler for command: ${command}`)
          );
        });

      let hookRef: UsePersistenceReturn;
      render(
        <ConfigurableHarness
          props={propsFor(tabA)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );
      await act(async () => {});

      act(() => {
        hookRef!.handleAddComment(selection, "note");
      });

      // 防抖触发，保存失败：脏标记必须保留
      await act(async () => {
        vi.runAllTimers();
      });
      const failedCalls = invokeSpy.mock.calls.filter(
        ([cmd]) => cmd === "save_pdf_data"
      );
      expect(failedCalls.length).toBeGreaterThan(0);

      // 后端恢复后 flush：未重试则数据丢失
      failSave = false;
      await act(async () => {
        await hookRef!.flushPendingSaves();
      });

      const saveCalls = invokeSpy.mock.calls.filter(
        ([cmd, args]) =>
          cmd === "save_pdf_data" &&
          (args as { filePath?: string } | undefined)?.filePath === "/a.pdf"
      );
      expect(saveCalls.length).toBeGreaterThanOrEqual(2);
      const lastData = (
        saveCalls[saveCalls.length - 1][1] as {
          data: { annotations: { text: string }[] };
        }
      ).data;
      expect(lastData.annotations.some((a) => a.text === "note")).toBe(true);

      // 重试成功脏标记已清：再推进计时器不应重复保存
      invokeSpy.mockClear();
      await act(async () => {
        vi.runAllTimers();
      });
      expect(
        invokeSpy.mock.calls.filter(([cmd]) => cmd === "save_pdf_data")
      ).toHaveLength(0);
    });
  });

  describe("agent loop", () => {
    beforeEach(() => {
      toolMocks.executeToolCall.mockReset();
      toolMocks.dispose.mockReset();
      toolMocks.beginToolSession.mockClear();
      toolMocks.executeToolCall.mockResolvedValue({
        summary: "搜索 clause",
        result: "PDF search result",
      });
    });

    it("executes tool call and continues to a final answer", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      let round = 0;
      vi.mocked(streamChatCompletion).mockImplementation(async function* () {
        if (round++ === 0) {
          yield* toolCallRoundEvents("call-1");
        } else {
          yield* finalAnswerEvents();
        }
      });

      let hookRef: UsePersistenceReturn;
      render(
        <StrictMode>
          <TestHarness
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        </StrictMode>
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });

      act(() => {
        hookRef!.handleFollowUp("session-explain", "follow up prompt");
      });

      await waitFor(() => {
        const session = hookRef!.sessions.find(
          (s) => s.id === "session-explain"
        );
        expect(session?.isStreaming).toBe(false);
      });

      const session = hookRef!.sessions.find(
        (s) => s.id === "session-explain"
      )!;
      expect(session.messages.some((m) => m.role === "tool")).toBe(true);
      const toolMsg = session.messages.find((m) => m.role === "tool")!;
      expect(toolMsg.toolCallId).toBe("call-1");
      expect(toolMsg.content).toBe("PDF search result");

      const assistantToolMsg = session.messages.find(
        (m) => m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0
      )!;
      expect(assistantToolMsg.toolCalls?.[0].function.name).toBe(
        "search_in_pdf"
      );
      expect(assistantToolMsg.toolEvents).toEqual([
        { name: "search_in_pdf", summary: "搜索 “clause”", status: "done" },
      ]);

      const finalAssistant = session.messages.find(
        (m) =>
          m.role === "assistant" && m.content === "Final answer based on PDF."
      );
      expect(finalAssistant).toBeDefined();

      expect(toolMocks.executeToolCall).toHaveBeenCalledTimes(1);
      expect(toolMocks.dispose).toHaveBeenCalledTimes(1);
    });

    it("replays persisted tool messages on follow-up", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      const calls: { messages: unknown[]; options: unknown }[] = [];
      vi.mocked(streamChatCompletion).mockImplementation(
        async function* (messages, options) {
          calls.push({ messages: messages as unknown[], options });
          yield { type: "chunk" as const, content: "answer" };
          yield { type: "done" as const };
        }
      );

      const priorToolAssistant: InterpretationMessage = {
        id: "msg-tool-assistant",
        role: "assistant",
        content: "",
        createdAt: 1000,
        toolCalls: [
          {
            id: "call-prior",
            type: "function",
            function: {
              name: "search_in_pdf",
              arguments: JSON.stringify({ file_hash: "hash-a", query: "x" }),
            },
          },
        ],
        reasoningContent: "reasoning",
      };
      const priorToolResult: InterpretationMessage = {
        id: "msg-tool-result",
        role: "tool",
        content: "prior result",
        createdAt: 1001,
        toolCallId: "call-prior",
        name: "search_in_pdf",
      };

      let hookRef: UsePersistenceReturn;
      render(
        <StrictMode>
          <TestHarness
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        </StrictMode>
      );

      act(() => {
        hookRef!.setSessions([
          makeExplainSession([priorToolAssistant, priorToolResult]),
        ]);
      });

      act(() => {
        hookRef!.handleFollowUp("session-explain", "继续追问");
      });

      await waitFor(() => {
        expect(calls.length).toBeGreaterThan(0);
      });

      const firstCallMessages = calls[0].messages as Array<{
        role: string;
        content?: string;
        toolCalls?: unknown[];
        toolCallId?: string;
        reasoningContent?: string;
      }>;
      const toolAssistantInApi = firstCallMessages.find(
        (m) => m.role === "assistant" && m.toolCalls
      );
      expect(toolAssistantInApi).toBeDefined();
      expect(toolAssistantInApi!.toolCalls).toEqual(
        priorToolAssistant.toolCalls
      );
      expect(toolAssistantInApi!.reasoningContent).toBe("reasoning");

      const toolResultInApi = firstCallMessages.find((m) => m.role === "tool");
      expect(toolResultInApi).toBeDefined();
      expect(toolResultInApi!.toolCallId).toBe("call-prior");
    });

    it("deduplicates identical tool calls within a response", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      let round = 0;
      vi.mocked(streamChatCompletion).mockImplementation(async function* () {
        if (round++ === 0) {
          yield {
            type: "toolCall" as const,
            name: "search_in_pdf",
            args: JSON.stringify({ file_hash: "hash-a", query: "clause" }),
            callId: "call-a",
          };
          yield {
            type: "toolCall" as const,
            name: "search_in_pdf",
            args: JSON.stringify({ file_hash: "hash-a", query: "clause" }),
            callId: "call-b",
          };
          yield { type: "done" as const };
        } else {
          yield { type: "chunk" as const, content: "Final" };
          yield { type: "done" as const };
        }
      });

      let hookRef: UsePersistenceReturn;
      render(
        <StrictMode>
          <TestHarness
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        </StrictMode>
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });

      act(() => {
        hookRef!.handleFollowUp("session-explain", "追问");
      });

      await waitFor(() => {
        const session = hookRef!.sessions.find(
          (s) => s.id === "session-explain"
        );
        expect(session?.isStreaming).toBe(false);
      });

      // The tool executor should be invoked once even though two calls were emitted.
      expect(toolMocks.executeToolCall).toHaveBeenCalledTimes(1);

      const session = hookRef!.sessions.find(
        (s) => s.id === "session-explain"
      )!;
      const toolResults = session.messages.filter((m) => m.role === "tool");
      expect(toolResults).toHaveLength(2);
      expect(toolResults[0].content).toBe("PDF search result");
      expect(toolResults[1].content).toBe("PDF search result");
    });

    it("forces a final no-tools round when maxRounds is reached", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      const requests: {
        messages: unknown[];
        options: { enableTools?: boolean };
      }[] = [];
      vi.mocked(streamChatCompletion).mockImplementation(
        async function* (messages, options) {
          requests.push({
            messages,
            options: { enableTools: options?.enableTools },
          });
          yield {
            type: "toolCall" as const,
            name: "search_in_pdf",
            args: JSON.stringify({ file_hash: "hash-a", query: "clause" }),
            callId: `call-${requests.length}`,
          };
          yield { type: "done" as const };
        }
      );

      let hookRef: UsePersistenceReturn;
      render(
        <StrictMode>
          <ConfigurableHarness
            props={{
              activeTab: null,
              activeTabId: null,
              secondaryTab: null,
              isSplitView: false,
              focusedTab: null,
              openRightPanel: vi.fn(),
              settings: {
                ...DEFAULT_SETTINGS,
                maxToolRounds: 1,
                agentToolsEnabled: true,
              },
            }}
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        </StrictMode>
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });

      act(() => {
        hookRef!.handleFollowUp("session-explain", "追问");
      });

      await waitFor(() => {
        const session = hookRef!.sessions.find(
          (s) => s.id === "session-explain"
        );
        expect(session?.isStreaming).toBe(false);
      });

      expect(requests.length).toBeGreaterThanOrEqual(2);
      expect(requests[0].options.enableTools).toBe(true);
      expect(requests[1].options.enableTools).toBe(false);
      expect(requests[1].messages).toEqual(
        expect.not.arrayContaining([
          expect.objectContaining({ role: "tool" }),
          expect.objectContaining({ toolCalls: expect.anything() }),
        ])
      );
      expect(JSON.stringify(requests[1].messages)).toContain(
        "文档查阅工具调用已达到本次上限"
      );

      const session = hookRef!.sessions.find(
        (s) => s.id === "session-explain"
      )!;
      const finalMessage = session.messages[session.messages.length - 1];
      expect(finalMessage.content).toContain("已达到本次文档查阅工具调用上限");
      expect(finalMessage.toolEvents).toBeUndefined();
      expect(toolMocks.dispose).toHaveBeenCalledTimes(1);
    });

    it("disables tools when agentToolsEnabled is false", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      const optionsList: { enableTools?: boolean }[] = [];
      vi.mocked(streamChatCompletion).mockImplementation(
        async function* (_messages, options) {
          optionsList.push({ enableTools: options?.enableTools });
          yield { type: "chunk" as const, content: "answer" };
          yield { type: "done" as const };
        }
      );

      let hookRef: UsePersistenceReturn;
      render(
        <StrictMode>
          <ConfigurableHarness
            props={{
              activeTab: null,
              activeTabId: null,
              secondaryTab: null,
              isSplitView: false,
              focusedTab: null,
              openRightPanel: vi.fn(),
              settings: { ...DEFAULT_SETTINGS, agentToolsEnabled: false },
            }}
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        </StrictMode>
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });

      act(() => {
        hookRef!.handleFollowUp("session-explain", "追问");
      });

      await waitFor(() => {
        expect(optionsList.length).toBeGreaterThan(0);
      });

      expect(optionsList[0].enableTools).toBe(false);
      expect(toolMocks.beginToolSession).not.toHaveBeenCalled();
    });

    it("enables web tools independently of agentToolsEnabled", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      const optionsList: {
        enableTools?: boolean;
        enableWebSearch?: boolean;
      }[] = [];
      vi.mocked(streamChatCompletion).mockImplementation(
        async function* (_messages, options) {
          optionsList.push({
            enableTools: options?.enableTools,
            enableWebSearch: options?.enableWebSearch,
          });
          yield { type: "chunk" as const, content: "answer" };
          yield { type: "done" as const };
        }
      );

      let hookRef: UsePersistenceReturn;
      render(
        <StrictMode>
          <ConfigurableHarness
            props={{
              activeTab: null,
              activeTabId: null,
              secondaryTab: null,
              isSplitView: false,
              focusedTab: null,
              openRightPanel: vi.fn(),
              settings: {
                ...DEFAULT_SETTINGS,
                agentToolsEnabled: false,
                webSearchEnabled: true,
              },
            }}
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        </StrictMode>
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });

      act(() => {
        hookRef!.handleFollowUp("session-explain", "追问");
      });

      await waitFor(() => {
        expect(optionsList.length).toBeGreaterThan(0);
      });

      // 联网搜索独立开关：PDF 工具关闭时仍下发 web 工具，agent loop 照常启用
      expect(optionsList[0].enableTools).toBe(false);
      expect(optionsList[0].enableWebSearch).toBe(true);
      expect(toolMocks.beginToolSession).toHaveBeenCalledTimes(1);
    });

    it("disposes the tool session when the stream errors", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      vi.mocked(streamChatCompletion).mockImplementation(async function* () {
        yield {
          type: "error" as const,
          message: "boom",
          error: { kind: "unknown" as const, status: 500, body: "boom" },
        };
      });

      let hookRef: UsePersistenceReturn;
      render(
        <StrictMode>
          <TestHarness
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        </StrictMode>
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });

      act(() => {
        hookRef!.handleFollowUp("session-explain", "追问");
      });

      await waitFor(() => {
        expect(toolMocks.dispose).toHaveBeenCalledTimes(1);
      });
    });

    it("disposes the tool session when the stream is aborted", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      let capturedSignal: AbortSignal | undefined;

      vi.mocked(streamChatCompletion).mockImplementation(
        async function* (_messages, options) {
          capturedSignal = options?.signal;
          yield {
            type: "toolCall" as const,
            name: "search_in_pdf",
            args: JSON.stringify({ file_hash: "hash-a", query: "clause" }),
            callId: "call-1",
          };
          await new Promise((resolve) => setTimeout(resolve, 50));
          yield { type: "done" as const };
        }
      );

      let hookRef: UsePersistenceReturn;
      render(
        <StrictMode>
          <TestHarness
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        </StrictMode>
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });

      act(() => {
        hookRef!.handleFollowUp("session-explain", "追问");
      });

      await waitFor(() => {
        expect(capturedSignal).toBeDefined();
      });

      act(() => {
        hookRef!.handleInterruptSession("session-explain");
      });

      await waitFor(() => {
        expect(toolMocks.dispose).toHaveBeenCalledTimes(1);
      });
    });

    // 回归：一轮返回多个 toolCalls 时，abort 发生在某个 call 的 await 期间，
    // 剩余未执行的 call 必须补写占位 tool 消息——否则持久化的
    // assistant(toolCalls) 缺对应响应，追问回放会被 API 消息序列校验 400
    // 拒绝，该会话此后无法追问。
    it("工具执行中途中止：未执行的 toolCalls 补写占位 tool 消息", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      vi.mocked(streamChatCompletion).mockImplementation(async function* () {
        yield {
          type: "toolCall" as const,
          name: "search_in_pdf",
          args: JSON.stringify({ file_hash: "hash-a", query: "clause" }),
          callId: "call-1",
        };
        yield {
          type: "toolCall" as const,
          name: "read_pdf_page",
          args: JSON.stringify({ file_hash: "hash-a", page: 3 }),
          callId: "call-2",
        };
        yield { type: "done" as const };
      });

      // call-1 的执行挂起，直到测试中止后才放行。
      let releaseTool: (() => void) | null = null;
      toolMocks.executeToolCall.mockImplementation(
        () =>
          new Promise((resolve) => {
            releaseTool = () =>
              resolve({ summary: "done", result: "tool result" });
          })
      );

      let hookRef: UsePersistenceReturn;
      render(
        <StrictMode>
          <TestHarness
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        </StrictMode>
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });

      act(() => {
        hookRef!.handleFollowUp("session-explain", "追问");
      });

      // 等到 call-1 开始执行（挂起中）。
      await waitFor(() => {
        expect(toolMocks.executeToolCall).toHaveBeenCalledTimes(1);
      });

      act(() => {
        hookRef!.handleInterruptSession("session-explain");
      });

      // 放行 call-1：loop 在下一个 call 前检测到 loopAborted，为 call-2
      // 补写占位 tool 消息后收尾。
      await act(async () => {
        releaseTool!();
      });

      await waitFor(() => {
        const session = hookRef!.sessions.find(
          (s) => s.id === "session-explain"
        )!;
        expect(session.isStreaming).toBe(false);
        const toolMsgs = session.messages.filter((m) => m.role === "tool");
        expect(toolMsgs.map((m) => m.toolCallId).sort()).toEqual([
          "call-1",
          "call-2",
        ]);
      });

      // call-2 不应真的执行。
      expect(toolMocks.executeToolCall).toHaveBeenCalledTimes(1);

      const session = hookRef!.sessions.find(
        (s) => s.id === "session-explain"
      )!;
      const call1Msg = session.messages.find((m) => m.toolCallId === "call-1")!;
      expect(call1Msg.content).toBe("tool result");
      const call2Msg = session.messages.find((m) => m.toolCallId === "call-2")!;
      expect(call2Msg.content).toContain("被用户中止");
      // assistant 消息仍带两个 toolCalls，与两条 tool 消息一一对应。
      const assistantMsg = session.messages.find((m) => m.toolCalls?.length);
      expect(assistantMsg?.toolCalls?.map((c) => c.id).sort()).toEqual([
        "call-1",
        "call-2",
      ]);

      await waitFor(() => {
        expect(toolMocks.dispose).toHaveBeenCalledTimes(1);
      });
    });

    // M-F3 回归：agentLoopAbortRef 按 messageId 键控 + finishStreaming 守卫。
    // 中止后立即追问（同一 session），旧 loop 迟到的 finishStreaming/finally
    // 不得清掉新 loop 的流式状态、也不得误删新 loop 的 abort 回调。
    it("中止后立即追问：旧 loop 迟到收尾不误伤新 loop", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      const signals: (AbortSignal | undefined)[] = [];
      const releasers: (() => void)[] = [];
      vi.mocked(streamChatCompletion).mockImplementation(
        async function* (_messages, options) {
          const idx = signals.length;
          signals.push(options?.signal);
          yield { type: "chunk" as const, content: `answer-${idx}` };
          // 流挂起，由测试手动放行，模拟旧 loop 迟到收尾。
          await new Promise<void>((resolve) => releasers.push(resolve));
          yield { type: "done" as const };
        }
      );

      let hookRef: UsePersistenceReturn;
      render(
        <StrictMode>
          <TestHarness
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        </StrictMode>
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });
      act(() => {
        hookRef!.handleFollowUp("session-explain", "first");
      });
      await waitFor(() => {
        expect(signals.length).toBe(1);
      });

      // 中止旧 loop 并立即追问：新 loop 以新 messageId 启动
      act(() => {
        hookRef!.handleInterruptSession("session-explain");
      });
      expect(signals[0]!.aborted).toBe(true);
      act(() => {
        hookRef!.handleFollowUp("session-explain", "second");
      });
      await waitFor(() => {
        expect(signals.length).toBe(2);
      });
      const newMessageId = hookRef!.sessions.find(
        (s) => s.id === "session-explain"
      )!.streamingMessageId;
      expect(newMessageId).toBeDefined();

      // 旧流此刻才结束：旧 loop 的 finishStreaming / finally 迟到执行
      await act(async () => {
        releasers[0]!();
      });
      await waitFor(() => {
        expect(toolMocks.dispose).toHaveBeenCalledTimes(1);
      });

      // 新 loop 的流式状态未被旧收尾清掉
      const session = hookRef!.sessions.find(
        (s) => s.id === "session-explain"
      )!;
      expect(session.isStreaming).toBe(true);
      expect(session.streamingMessageId).toBe(newMessageId);

      // 新 loop 的 abort 回调未被旧 finally 删除：仍可中止
      act(() => {
        hookRef!.handleInterruptSession("session-explain");
      });
      expect(signals[1]!.aborted).toBe(true);

      await act(async () => {
        releasers[1]!();
      });
      await waitFor(() => {
        expect(
          hookRef!.sessions.find((s) => s.id === "session-explain")?.isStreaming
        ).toBe(false);
      });
    });

    // 回归（防御）：流式中的会话直接追问会被拒绝，避免两个 loop 在同一
    // session 上交错写消息与流式状态。
    it("流式中的会话追问被拒绝", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      const streamSpy = vi
        .mocked(streamChatCompletion)
        .mockImplementation(async function* () {
          yield { type: "chunk" as const, content: "partial" };
          // 流挂起保持 isStreaming
          await new Promise(() => {});
        });

      let hookRef: UsePersistenceReturn;
      render(
        <StrictMode>
          <TestHarness
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        </StrictMode>
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });
      act(() => {
        hookRef!.handleFollowUp("session-explain", "first");
      });
      await waitFor(() => {
        expect(streamSpy).toHaveBeenCalledTimes(1);
      });
      expect(
        hookRef!.sessions.find((s) => s.id === "session-explain")?.isStreaming
      ).toBe(true);

      act(() => {
        hookRef!.handleFollowUp("session-explain", "second");
      });

      // 未启动第二条流、未追加 user 消息（第一条追问自带一个 user 消息，
      // 被拒绝的第二条不得再增加）
      expect(streamSpy).toHaveBeenCalledTimes(1);
      const session = hookRef!.sessions.find(
        (s) => s.id === "session-explain"
      )!;
      expect(session.messages.filter((m) => m.role === "user")).toHaveLength(2);
      expect(
        session.messages.some(
          (m) => m.role === "user" && m.content === "second"
        )
      ).toBe(false);
    });

    // 回归（防御）：历史遗留的悬空 toolCalls（中止修复前产生的脏数据）在
    // 追问回放时自动补占位 tool 消息，会话可自愈继续追问。
    it("追问回放时为历史遗留的悬空 toolCalls 补占位 tool 消息", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      const streamSpy = vi
        .mocked(streamChatCompletion)
        .mockImplementation(makeMockStream());

      let hookRef: UsePersistenceReturn;
      render(
        <StrictMode>
          <TestHarness
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        </StrictMode>
      );

      const polluted = makeExplainSession([
        { id: "msg-user", role: "user", content: "请解读", createdAt: 1000 },
        {
          id: "msg-assistant-tools",
          role: "assistant",
          content: "",
          createdAt: 1001,
          toolCalls: [
            {
              id: "call-answered",
              type: "function" as const,
              function: { name: "search_in_pdf", arguments: "{}" },
            },
            {
              id: "call-orphan",
              type: "function" as const,
              function: { name: "read_pdf_page", arguments: "{}" },
            },
          ],
        },
        {
          id: "msg-tool-1",
          role: "tool",
          content: "查阅结果",
          createdAt: 1002,
          toolCallId: "call-answered",
          name: "search_in_pdf",
        },
      ]);

      act(() => {
        hookRef!.setSessions([polluted]);
      });

      act(() => {
        hookRef!.handleFollowUp("session-explain", "追问");
      });

      await waitFor(() => {
        expect(streamSpy).toHaveBeenCalled();
      });

      const apiMessages = streamSpy.mock.calls[0][0];
      const assistantIdx = apiMessages.findIndex(
        (m) => m.role === "assistant" && m.toolCalls?.length
      );
      expect(assistantIdx).toBeGreaterThan(-1);
      // 悬空 call 的占位消息紧随 assistant 消息之后。
      expect(apiMessages[assistantIdx + 1]).toMatchObject({
        role: "tool",
        toolCallId: "call-orphan",
      });
      // 已有响应的 call 不重复补。
      const toolMsgs = apiMessages.filter((m) => m.role === "tool");
      expect(toolMsgs.map((m) => m.toolCallId).sort()).toEqual([
        "call-answered",
        "call-orphan",
      ]);
    });
  });

  describe("agent loop 视觉截图", () => {
    const makeVisionProps = (): UsePersistenceProps => ({
      activeTab: null,
      activeTabId: null,
      secondaryTab: null,
      isSplitView: false,
      focusedTab: null,
      openRightPanel: vi.fn(),
      settings: {
        ...DEFAULT_SETTINGS,
        agentToolsEnabled: true,
        platformId: "kimi",
        llm: { ...DEFAULT_SETTINGS.llm, model: "kimi-k3.1-pro" },
      },
    });

    async function* screenshotRoundEvents(callId: string) {
      yield {
        type: "toolCall" as const,
        name: "screenshot_pdf_page",
        args: JSON.stringify({ file_hash: "hash-a", page_number: 2 }),
        callId,
      };
      yield { type: "done" as const };
    }

    const screenshotToolResult = () => ({
      summary: "截取第 2 页",
      result: 'Screenshot captured: page 2 of "a.pdf".',
      images: [
        {
          data: new Uint8Array([5, 6, 7]),
          mimeType: "image/jpeg" as const,
          fileHash: "hash-a",
          fileName: "a.pdf",
          page: 2,
        },
      ],
    });

    /** 在默认 invoke mock 基础上追加图片存取命令，返回恢复函数。 */
    const mockImageCommands = async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      const invokeMock = vi.mocked(invoke);
      const defaultImpl = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation(((command: string, args?: unknown) => {
        if (command === "save_session_image")
          return Promise.resolve("img-1.jpg");
        if (command === "read_session_image") return Promise.resolve([1, 2, 3]);
        return defaultImpl(command, args as Record<string, unknown>);
      }) as typeof invoke);
      return () => invokeMock.mockImplementation(defaultImpl);
    };

    const isImageUserMessage = (m: unknown): boolean => {
      const msg = m as { role?: string; content?: unknown };
      return msg.role === "user" && Array.isArray(msg.content);
    };

    it("视觉模型开启时 enableVision 传给后端", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      const calls: {
        options?: { enableTools?: boolean; enableVision?: boolean };
      }[] = [];
      vi.mocked(streamChatCompletion).mockImplementation(
        async function* (_messages, options) {
          calls.push({ options });
          yield* finalAnswerEvents();
        }
      );

      let hookRef: UsePersistenceReturn;
      render(
        <ConfigurableHarness
          props={makeVisionProps()}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });
      act(() => {
        hookRef!.handleFollowUp("session-explain", "追问");
      });

      await waitFor(() => {
        expect(calls.length).toBeGreaterThan(0);
      });
      expect(calls[0].options?.enableVision).toBe(true);
    });

    it("非视觉模型不开 enableVision", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      const calls: {
        options?: { enableTools?: boolean; enableVision?: boolean };
      }[] = [];
      vi.mocked(streamChatCompletion).mockImplementation(
        async function* (_messages, options) {
          calls.push({ options });
          yield* finalAnswerEvents();
        }
      );

      let hookRef: UsePersistenceReturn;
      render(
        <StrictMode>
          <ConfigurableHarness
            props={{
              ...makeVisionProps(),
              settings: {
                ...DEFAULT_SETTINGS,
                agentToolsEnabled: true,
                platformId: "deepseek",
                llm: { ...DEFAULT_SETTINGS.llm, model: "deepseek-v4-pro" },
              },
            }}
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        </StrictMode>
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });
      act(() => {
        hookRef!.handleFollowUp("session-explain", "追问");
      });

      await waitFor(() => {
        expect(calls.length).toBeGreaterThan(0);
      });
      // deepseek-v4-pro 为纯文本模型（视觉由 deepseek-flash 承担）
      expect(calls[0].options?.enableTools).toBe(true);
      expect(calls[0].options?.enableVision).toBe(false);
    });

    it("截图工具结果落盘并作为合成 user 图片消息注入下一轮", async () => {
      const restoreInvoke = await mockImageCommands();
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const { streamChatCompletion } = await import("../services/llm");
        const calls: { messages: unknown[] }[] = [];
        let round = 0;
        vi.mocked(streamChatCompletion).mockImplementation(
          async function* (messages) {
            calls.push({ messages: messages as unknown[] });
            if (round++ === 0) {
              // 混编批次：截图 + 读页（复刻 DeepSeek 400 回归场景）
              yield {
                type: "toolCall" as const,
                name: "screenshot_pdf_page",
                args: JSON.stringify({ file_hash: "hash-a", page_number: 2 }),
                callId: "call-shot",
              };
              yield {
                type: "toolCall" as const,
                name: "read_pdf_page",
                args: JSON.stringify({ file_hash: "hash-a", page_number: 5 }),
                callId: "call-read",
              };
              yield { type: "done" as const };
            } else {
              yield* finalAnswerEvents();
            }
          }
        );
        toolMocks.executeToolCall.mockImplementation((name: string) =>
          Promise.resolve(
            name === "screenshot_pdf_page"
              ? screenshotToolResult()
              : { summary: "读取第 5 页", result: "page text" }
          )
        );

        let hookRef: UsePersistenceReturn;
        render(
          <ConfigurableHarness
            props={makeVisionProps()}
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        );

        act(() => {
          hookRef!.setSessions([makeExplainSession()]);
        });
        act(() => {
          hookRef!.handleFollowUp("session-explain", "追问");
        });

        await waitFor(() => {
          const session = hookRef!.sessions.find(
            (s) => s.id === "session-explain"
          );
          expect(session?.isStreaming).toBe(false);
        });

        // 图片字节落盘，拿到文件名引用
        expect(vi.mocked(invoke)).toHaveBeenCalledWith("save_session_image", {
          sessionId: "session-explain",
          data: [5, 6, 7],
        });

        // session 的 tool 消息只存引用，不存 base64
        const session = hookRef!.sessions.find(
          (s) => s.id === "session-explain"
        )!;
        const toolMsg = session.messages.find(
          (m) => m.role === "tool" && m.images
        )!;
        expect(toolMsg.images).toMatchObject([{ file: "img-1.jpg", page: 2 }]);

        // 下一轮请求里，合成 user 图片消息必须跟在整批 tool 响应之后
        // （DeepSeek 校验 tool 消息必须紧跟 assistant(toolCalls)，
        // 图片消息夹在一批 tool 响应中间会被 400 拒绝）。
        const round1 = calls[1].messages as {
          role: string;
          content: unknown;
        }[];
        const imageIdx = round1.findIndex(isImageUserMessage);
        expect(imageIdx).toBeGreaterThan(-1);
        expect(round1[imageIdx - 1].role).toBe("tool");
        expect(round1[imageIdx - 2].role).toBe("tool");
        const parts = round1[imageIdx].content as {
          type: string;
          image_url?: { url: string };
        }[];
        expect(parts[0].type).toBe("text");
        expect(parts[1].image_url?.url).toBe("data:image/jpeg;base64,BQYH");
      } finally {
        restoreInvoke();
      }
    });

    it("同参去重命中时不重复注入图片", async () => {
      const restoreInvoke = await mockImageCommands();
      try {
        const { streamChatCompletion } = await import("../services/llm");
        const calls: { messages: unknown[] }[] = [];
        let round = 0;
        vi.mocked(streamChatCompletion).mockImplementation(
          async function* (messages) {
            calls.push({ messages: messages as unknown[] });
            if (round++ === 0) {
              // 两个完全相同的截图调用
              yield {
                type: "toolCall" as const,
                name: "screenshot_pdf_page",
                args: JSON.stringify({ file_hash: "hash-a", page_number: 2 }),
                callId: "call-a",
              };
              yield {
                type: "toolCall" as const,
                name: "screenshot_pdf_page",
                args: JSON.stringify({ file_hash: "hash-a", page_number: 2 }),
                callId: "call-b",
              };
              yield { type: "done" as const };
            } else {
              yield* finalAnswerEvents();
            }
          }
        );
        toolMocks.executeToolCall.mockResolvedValue(screenshotToolResult());

        let hookRef: UsePersistenceReturn;
        render(
          <ConfigurableHarness
            props={makeVisionProps()}
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        );

        act(() => {
          hookRef!.setSessions([makeExplainSession()]);
        });
        act(() => {
          hookRef!.handleFollowUp("session-explain", "追问");
        });

        await waitFor(() => {
          const session = hookRef!.sessions.find(
            (s) => s.id === "session-explain"
          );
          expect(session?.isStreaming).toBe(false);
        });

        expect(toolMocks.executeToolCall).toHaveBeenCalledTimes(1);
        const round1 = calls[1].messages as unknown[];
        expect(round1.filter(isImageUserMessage)).toHaveLength(1);
      } finally {
        restoreInvoke();
      }
    });

    it("图片落盘失败时降级为纯文本结果", async () => {
      // 默认 invoke mock 没有 save_session_image handler，会 reject。
      const { streamChatCompletion } = await import("../services/llm");
      const calls: { messages: unknown[] }[] = [];
      let round = 0;
      vi.mocked(streamChatCompletion).mockImplementation(
        async function* (messages) {
          calls.push({ messages: messages as unknown[] });
          if (round++ === 0) {
            yield* screenshotRoundEvents("call-shot");
          } else {
            yield* finalAnswerEvents();
          }
        }
      );
      toolMocks.executeToolCall.mockResolvedValue(screenshotToolResult());

      let hookRef: UsePersistenceReturn;
      render(
        <ConfigurableHarness
          props={makeVisionProps()}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });
      act(() => {
        hookRef!.handleFollowUp("session-explain", "追问");
      });

      await waitFor(() => {
        const session = hookRef!.sessions.find(
          (s) => s.id === "session-explain"
        );
        expect(session?.isStreaming).toBe(false);
      });

      const session = hookRef!.sessions.find(
        (s) => s.id === "session-explain"
      )!;
      const toolMsg = session.messages.find((m) => m.role === "tool")!;
      expect(toolMsg.images).toBeUndefined();
      expect(toolMsg.content).toContain("Failed to attach");
      const round1 = calls[1].messages as unknown[];
      expect(round1.filter(isImageUserMessage)).toHaveLength(0);
    });

    it("追问回放时从磁盘读回截图重建图片消息", async () => {
      const restoreInvoke = await mockImageCommands();
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const { streamChatCompletion } = await import("../services/llm");
        const calls: { messages: unknown[] }[] = [];
        vi.mocked(streamChatCompletion).mockImplementation(
          async function* (messages) {
            calls.push({ messages: messages as unknown[] });
            yield* finalAnswerEvents();
          }
        );

        const sessionWithImage = makeExplainSession([
          { id: "msg-user", role: "user", content: "请解读", createdAt: 1000 },
          {
            id: "msg-assistant",
            role: "assistant",
            content: "",
            createdAt: 1001,
            toolCalls: [
              {
                id: "call-shot",
                type: "function" as const,
                function: {
                  name: "screenshot_pdf_page",
                  arguments: JSON.stringify({
                    file_hash: "hash-a",
                    page_number: 3,
                  }),
                },
              },
              {
                id: "call-read",
                type: "function" as const,
                function: {
                  name: "read_pdf_page",
                  arguments: JSON.stringify({
                    file_hash: "hash-a",
                    page_number: 4,
                  }),
                },
              },
            ],
          },
          {
            id: "msg-tool",
            role: "tool",
            content: "Screenshot captured: page 3.",
            createdAt: 1002,
            toolCallId: "call-shot",
            name: "screenshot_pdf_page",
            images: [{ file: "img-9.jpg", page: 3 }],
          },
          {
            id: "msg-tool-2",
            role: "tool",
            content: "page 4 text",
            createdAt: 1003,
            toolCallId: "call-read",
            name: "read_pdf_page",
          },
        ]);

        let hookRef: UsePersistenceReturn;
        render(
          <ConfigurableHarness
            props={makeVisionProps()}
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        );

        act(() => {
          hookRef!.setSessions([sessionWithImage]);
        });
        act(() => {
          hookRef!.handleFollowUp("session-explain", "追问");
        });

        await waitFor(() => {
          expect(calls.length).toBeGreaterThan(0);
        });

        expect(vi.mocked(invoke)).toHaveBeenCalledWith("read_session_image", {
          sessionId: "session-explain",
          file: "img-9.jpg",
        });

        const apiMessages = calls[0].messages as {
          role: string;
          content: unknown;
          toolCallId?: string;
        }[];
        const imageIdx = apiMessages.findIndex(
          (m) => m.role === "user" && Array.isArray(m.content)
        );
        expect(imageIdx).toBeGreaterThan(-1);
        // 合成 user 图片消息插在整批 tool 响应（call-shot + call-read）
        // 之后，而不是夹在两条 tool 消息中间（DeepSeek adjacency 校验）。
        expect(apiMessages[imageIdx - 1].toolCallId).toBe("call-read");
        expect(apiMessages[imageIdx - 2].toolCallId).toBe("call-shot");
        const parts = apiMessages[imageIdx].content as {
          type: string;
          image_url?: { url: string };
        }[];
        expect(parts[1].image_url?.url).toBe("data:image/jpeg;base64,AQID");
      } finally {
        restoreInvoke();
      }
    });
  });

  describe("流式合批", () => {
    // 返回值引用稳定：状态未变化时 re-render 必须复用同一对象，
    // 否则 App 层依赖 persistence 的回调会每次渲染重建。
    it("返回对象引用在无关 re-render 间保持稳定", () => {
      const props: UsePersistenceProps = {
        activeTab: null,
        activeTabId: null,
        secondaryTab: null,
        isSplitView: false,
        focusedTab: null,
        openRightPanel: vi.fn(),
        settings: DEFAULT_SETTINGS,
      };
      const refs: UsePersistenceReturn[] = [];
      const { rerender } = render(
        <ConfigurableHarness props={props} onHook={(hook) => refs.push(hook)} />
      );
      rerender(
        <ConfigurableHarness props={props} onHook={(hook) => refs.push(hook)} />
      );

      expect(refs.length).toBeGreaterThan(1);
      const last = refs[refs.length - 1];
      for (const ref of refs) {
        expect(ref).toBe(last);
      }
    });

    it("快速到达的多个 chunk 只触发有限次渲染，且 flush 后内容完整", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      const chunks = Array.from({ length: 30 }, (_, i) => `chunk-${i} `);
      vi.mocked(streamChatCompletion).mockImplementation(async function* () {
        for (const chunk of chunks) {
          yield { type: "chunk" as const, content: chunk };
        }
        yield { type: "done" as const };
      });

      let hookRef: UsePersistenceReturn;
      let renderCount = 0;
      render(
        <TestHarness
          onHook={(hook) => {
            hookRef = hook;
            renderCount += 1;
          }}
        />
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });

      const rendersBeforeStream = renderCount;

      act(() => {
        hookRef!.handleFollowUp("session-explain", "追问");
      });

      await waitFor(() => {
        const session = hookRef!.sessions.find(
          (s) => s.id === "session-explain"
        );
        expect(session?.isStreaming).toBe(false);
      });

      // 逐 chunk setSessions 时 30 个 chunk 至少触发 30 次渲染；
      // 合批后流期间的渲染次数应远小于 chunk 数。
      expect(renderCount - rendersBeforeStream).toBeLessThan(chunks.length);

      const assistantMessage = hookRef!.sessions
        .find((s) => s.id === "session-explain")!
        .messages.find((m) => m.role === "assistant");
      expect(assistantMessage?.content).toBe(chunks.join(""));
    });

    it("流未结束时按定时器 flush 已累积内容", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      let releaseStream: () => void = () => {};
      vi.mocked(streamChatCompletion).mockImplementation(async function* () {
        yield { type: "chunk" as const, content: "partial" };
        // 流挂起：验证 50ms flush 定时器在流未结束时也会落状态。
        await new Promise<void>((resolve) => {
          releaseStream = resolve;
        });
        yield { type: "done" as const };
      });

      let hookRef: UsePersistenceReturn;
      render(
        <TestHarness
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });

      act(() => {
        hookRef!.handleFollowUp("session-explain", "追问");
      });

      // fake timers 开启 shouldAdvanceTime，50ms flush 定时器会随真实时间触发；
      // 流仍挂起时内容已落状态。
      await waitFor(() => {
        const session = hookRef!.sessions.find(
          (s) => s.id === "session-explain"
        );
        const assistantMessage = session?.messages.find(
          (m) => m.role === "assistant"
        );
        expect(assistantMessage?.content).toBe("partial");
      });
      expect(
        hookRef!.sessions.find((s) => s.id === "session-explain")?.isStreaming
      ).toBe(true);

      // 放行流结束，收尾正常。
      await act(async () => {
        releaseStream();
      });
      await waitFor(() => {
        const session = hookRef!.sessions.find(
          (s) => s.id === "session-explain"
        );
        expect(session?.isStreaming).toBe(false);
      });
    });

    // M-F17 回归：流式合批每 50ms 更新一次 sessions，会持续重置 500ms 保存
    // 防抖，长流式期间零落盘、崩溃丢整段回答。距上次落盘超阈值（5s）后
    // 防抖重建必须直接强制落盘，而不是无限推迟。
    it("长流式期间保存防抖被持续重置时按阈值强制落盘", async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      const invokeSpy = vi.mocked(invoke);
      const { streamChatCompletion } = await import("../services/llm");
      let yieldNext: (() => void) | null = null;
      vi.mocked(streamChatCompletion).mockImplementation(async function* () {
        // 持续输出的长流：每个 chunk 后挂起，由测试逐拍放行。
        while (true) {
          yield { type: "chunk" as const, content: "x" };
          await new Promise<void>((resolve) => {
            yieldNext = resolve;
          });
        }
      });

      let hookRef: UsePersistenceReturn;
      render(
        <TestHarness
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );

      act(() => {
        hookRef!.setSessions([makeExplainSession()]);
      });
      act(() => {
        hookRef!.handleFollowUp("session-explain", "追问");
      });

      await waitFor(() => {
        expect(yieldNext).not.toBeNull();
      });
      invokeSpy.mockClear();

      // 每拍放行一个 chunk 并推进 50ms：合批 flush 让 sessions 每拍变化，
      // 500ms 防抖被持续重置永不触发；累计超 5s 阈值后必须强制落盘。
      for (let i = 0; i < 130; i++) {
        await act(async () => {
          yieldNext!();
          vi.advanceTimersByTime(50);
        });
      }

      // 流仍在进行中，但会话已被强制落盘过
      expect(
        hookRef!.sessions.find((s) => s.id === "session-explain")?.isStreaming
      ).toBe(true);
      const sessionSaves = invokeSpy.mock.calls.filter(
        ([cmd]) => cmd === "save_session"
      );
      expect(sessionSaves.length).toBeGreaterThan(0);

      // 收尾：中止会话，避免悬挂流泄漏到后续用例
      act(() => {
        hookRef!.handleInterruptSession("session-explain");
      });
      await act(async () => {
        yieldNext!();
      });
    });
  });

  describe("handleFreeQuestion（无选区自由提问）", () => {
    const freeQuestionTab: PdfTab = {
      id: "tab-a",
      filePath: "/a.pdf",
      fileName: "a.pdf",
      fileHash: "hash-a",
    };

    function freeQuestionProps(tab: PdfTab | null): UsePersistenceProps {
      return {
        activeTab: tab,
        activeTabId: tab?.id ?? null,
        secondaryTab: null,
        isSplitView: false,
        focusedTab: tab,
        openRightPanel: vi.fn(),
        settings: DEFAULT_SETTINGS,
      };
    }

    it("creates an anchored empty-sources session and starts streaming", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      const streamSpy = vi
        .mocked(streamChatCompletion)
        .mockImplementation(makeMockStream());

      let hookRef: UsePersistenceReturn;
      render(
        <ConfigurableHarness
          props={freeQuestionProps(freeQuestionTab)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );

      let sessionId: string | null = null;
      act(() => {
        sessionId = hookRef!.handleFreeQuestion("爬电距离的要求是什么？");
      });

      expect(sessionId).not.toBeNull();
      const session = hookRef!.sessions.find((s) => s.id === sessionId);
      expect(session).toMatchObject({
        action: "custom",
        anchorFileHash: "hash-a",
        anchorFileName: "a.pdf",
      });
      expect(session!.sources).toEqual([]);
      expect(session!.messages[0]).toMatchObject({
        role: "user",
        content: "爬电距离的要求是什么？",
      });
      await waitFor(() => {
        expect(streamSpy).toHaveBeenCalledTimes(1);
      });

      act(() => {
        vi.runAllTimers();
      });
    });

    it("returns null without a focused tab or with an empty prompt", () => {
      let hookRef: UsePersistenceReturn;
      render(
        <ConfigurableHarness
          props={freeQuestionProps(null)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );

      act(() => {
        expect(hookRef!.handleFreeQuestion("问题")).toBeNull();
      });
      expect(hookRef!.sessions).toHaveLength(0);

      // 有锚定文档但问题为空 / 全空白：同样拒绝
      render(
        <ConfigurableHarness
          props={freeQuestionProps(freeQuestionTab)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );
      act(() => {
        expect(hookRef!.handleFreeQuestion("   ")).toBeNull();
      });
      expect(hookRef!.sessions).toHaveLength(0);
    });

    it("includes anchored sessions in visible/focused tab session lists", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      vi.mocked(streamChatCompletion).mockImplementation(makeMockStream());

      let hookRef: UsePersistenceReturn;
      render(
        <ConfigurableHarness
          props={freeQuestionProps(freeQuestionTab)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );

      act(() => {
        hookRef!.handleFreeQuestion("问题");
      });

      // 空 sources 会话必须经 anchorFileHash 归属到当前文档，
      // 否则「当前文档」范围下不可见。
      expect(hookRef!.visibleTabSessions).toHaveLength(1);
      expect(hookRef!.focusedTabSessions).toHaveLength(1);

      act(() => {
        vi.runAllTimers();
      });
    });

    it("uses the dedicated no-tools ask prompt when agent tools are disabled", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      // 首轮收尾后会 fire-and-forget 生成 summary（也是一次 streamChatCompletion
      // 调用且首条是 user 消息），必须按调用次序取第一次调用的消息。
      const calls: { role: string; content: unknown }[][] = [];
      vi.mocked(streamChatCompletion).mockImplementation(
        async function* (messages) {
          calls.push(messages as (typeof calls)[number]);
          yield { type: "chunk" as const, content: "answer" };
          yield { type: "done" as const };
        }
      );

      let hookRef: UsePersistenceReturn;
      render(
        <ConfigurableHarness
          props={freeQuestionProps(freeQuestionTab)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );

      act(() => {
        hookRef!.handleFreeQuestion("当前标准是针对什么产品的？");
      });

      await waitFor(() => {
        expect(calls.length).toBeGreaterThan(0);
      });
      const system = calls[0][0];
      expect(system.role).toBe("system");
      // 专用自由提问 prompt：不含「基于用户提供的文档片段」（否则模型会等片段拒答），
      // 且声明无法访问文档并引导开启智能文档查阅。
      expect(system.content as string).not.toContain("基于用户提供的文档片段");
      expect(system.content as string).toContain("无法访问该文档内容");
      expect(system.content as string).toContain("智能文档查阅");

      act(() => {
        vi.runAllTimers();
      });
    });

    it("uses the tools-guided ask prompt when agent tools are enabled", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      const calls: { role: string; content: unknown }[][] = [];
      vi.mocked(streamChatCompletion).mockImplementation(
        async function* (messages) {
          calls.push(messages as (typeof calls)[number]);
          yield { type: "chunk" as const, content: "answer" };
          yield { type: "done" as const };
        }
      );

      let hookRef: UsePersistenceReturn;
      render(
        <ConfigurableHarness
          props={{
            ...freeQuestionProps(freeQuestionTab),
            settings: { ...DEFAULT_SETTINGS, agentToolsEnabled: true },
          }}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );

      act(() => {
        hookRef!.handleFreeQuestion("当前标准是针对什么产品的？");
      });

      await waitFor(() => {
        expect(calls.length).toBeGreaterThan(0);
      });
      const system = calls[0][0];
      expect(system.role).toBe("system");
      // tools 开启时：明确引导模型主动使用工具查证（具体工具说明在 addendum 中）
      expect(system.content as string).toContain("主动使用可用的工具");
      expect(system.content as string).toContain("search_in_pdf");

      act(() => {
        vi.runAllTimers();
      });
    });

    it("persists the anchored session id into the PDF data file", async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      const invokeSpy = vi.mocked(invoke);
      const { streamChatCompletion } = await import("../services/llm");
      vi.mocked(streamChatCompletion).mockImplementation(makeMockStream());

      let hookRef: UsePersistenceReturn;
      render(
        <ConfigurableHarness
          props={freeQuestionProps(freeQuestionTab)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );

      // 等 load_pdf_data 完成，hash-a 标记为已加载（未加载的 hash 不会被保存）
      await act(async () => {});

      let sessionId: string | null = null;
      act(() => {
        sessionId = hookRef!.handleFreeQuestion("问题");
      });

      // 推进 500ms 防抖：自由提问不产生批注变更，靠 handler 主动标脏锚定 hash
      await act(async () => {
        vi.advanceTimersByTime(600);
      });

      const saveCalls = invokeSpy.mock.calls.filter(
        ([cmd, args]) =>
          cmd === "save_pdf_data" &&
          (args as { filePath?: string } | undefined)?.filePath === "/a.pdf"
      );
      expect(saveCalls.length).toBeGreaterThan(0);
      const savedData = saveCalls[saveCalls.length - 1][1] as {
        data: { sessionIds: string[] };
      };
      expect(savedData.data.sessionIds).toContain(sessionId);
    });

    // T2 回归：自由提问会话 sources 为空，sources.tabId 关联判定覆盖不到；
    // 关 tab 时必须经 anchorFileHash 匹配中止其进行中的流。
    it("closing the anchored tab aborts an in-flight free-question session", async () => {
      const { streamChatCompletion } = await import("../services/llm");
      let capturedSignal: AbortSignal | undefined;
      vi.mocked(streamChatCompletion).mockImplementation(
        async function* (_messages, options) {
          capturedSignal = options?.signal;
          yield { type: "chunk" as const, content: "partial" };
          // 流挂起保持 isStreaming；中止后由 shouldAdvanceTime 放行结束。
          await new Promise((resolve) => setTimeout(resolve, 1000));
          yield { type: "done" as const };
        }
      );

      let hookRef: UsePersistenceReturn;
      render(
        <ConfigurableHarness
          props={freeQuestionProps(freeQuestionTab)}
          onHook={(hook) => {
            hookRef = hook;
          }}
        />
      );

      let sessionId: string | null = null;
      act(() => {
        sessionId = hookRef!.handleFreeQuestion("问题");
      });

      await waitFor(() => {
        expect(capturedSignal).toBeDefined();
      });
      expect(capturedSignal!.aborted).toBe(false);
      const session = hookRef!.sessions.find((s) => s.id === sessionId)!;
      expect(session.sources).toEqual([]);
      expect(session.isStreaming).toBe(true);

      act(() => {
        hookRef!.abortSessionsForTab("tab-a", "hash-a", []);
      });

      expect(capturedSignal!.aborted).toBe(true);
      // 会话保留（重开 PDF 可恢复），仅流被中止
      expect(hookRef!.sessions).toHaveLength(1);
      expect(hookRef!.sessions[0].isStreaming).toBe(false);
    });
  });

  describe("用户图片附件（提问/追问带图）", () => {
    const imageTab: PdfTab = {
      id: "tab-a",
      filePath: "/a.pdf",
      fileName: "a.pdf",
      fileHash: "hash-a",
    };

    function imageProps(
      tab: PdfTab | null,
      model = "deepseek-flash"
    ): UsePersistenceProps {
      return {
        activeTab: tab,
        activeTabId: tab?.id ?? null,
        secondaryTab: null,
        isSplitView: false,
        focusedTab: tab,
        openRightPanel: vi.fn(),
        settings: {
          ...DEFAULT_SETTINGS,
          llm: { ...DEFAULT_SETTINGS.llm, model },
        },
      };
    }

    /** 追加图片存取命令 mock，返回恢复函数。 */
    const mockImageCommands = async (saveImpl: () => Promise<string>) => {
      const { invoke } = await import("@tauri-apps/api/core");
      const invokeMock = vi.mocked(invoke);
      const defaultImpl = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation(((command: string, args?: unknown) => {
        if (command === "save_session_image") return saveImpl();
        if (command === "read_session_image") return Promise.resolve([1, 2, 3]);
        return defaultImpl(command, args as Record<string, unknown>);
      }) as typeof invoke);
      return () => invokeMock.mockImplementation(defaultImpl);
    };

    const captureStreamCalls = async () => {
      const { streamChatCompletion } = await import("../services/llm");
      const calls: { role: string; content: unknown }[][] = [];
      vi.mocked(streamChatCompletion).mockImplementation(
        async function* (messages) {
          calls.push(messages as (typeof calls)[number]);
          yield { type: "chunk" as const, content: "answer" };
          yield { type: "done" as const };
        }
      );
      return calls;
    };

    it("自由提问带图：落盘后引用写入 user 消息并作为 parts 发给模型", async () => {
      const calls = await captureStreamCalls();
      const restore = await mockImageCommands(() =>
        Promise.resolve("img-1.jpg")
      );
      try {
        let hookRef: UsePersistenceReturn;
        render(
          <ConfigurableHarness
            props={imageProps(imageTab)}
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        );

        let sessionId: string | null = null;
        act(() => {
          sessionId = hookRef!.handleFreeQuestion("看图", [
            new Uint8Array([9, 9]),
          ]);
        });
        expect(sessionId).not.toBeNull();

        await waitFor(() => {
          expect(calls.length).toBeGreaterThan(0);
        });

        const { invoke } = await import("@tauri-apps/api/core");
        expect(
          vi
            .mocked(invoke)
            .mock.calls.some(([cmd]) => cmd === "save_session_image")
        ).toBe(true);

        // 引用写入会话首条 user 消息（持久化/UI 缩略图数据源）
        const session = hookRef!.sessions.find((s) => s.id === sessionId)!;
        expect(session.messages[0].images).toEqual([{ file: "img-1.jpg" }]);

        // API 消息：user content 改写为 parts（文本 + image_url data URL）
        const userMsg = calls[0].find((m) => m.role === "user")!;
        expect(Array.isArray(userMsg.content)).toBe(true);
        const parts = userMsg.content as {
          type: string;
          text?: string;
          image_url?: { url: string };
        }[];
        expect(parts[0]).toEqual({ type: "text", text: "看图" });
        expect(parts[1]).toEqual({
          type: "image_url",
          image_url: { url: "data:image/jpeg;base64,AQID" },
        });

        act(() => {
          vi.runAllTimers();
        });
      } finally {
        restore();
      }
    });

    it("空文本只发图：使用兜底 prompt", async () => {
      const calls = await captureStreamCalls();
      const restore = await mockImageCommands(() =>
        Promise.resolve("img-1.jpg")
      );
      try {
        let hookRef: UsePersistenceReturn;
        render(
          <ConfigurableHarness
            props={imageProps(imageTab)}
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        );

        let sessionId: string | null = null;
        act(() => {
          sessionId = hookRef!.handleFreeQuestion("   ", [new Uint8Array([1])]);
        });
        expect(sessionId).not.toBeNull();

        await waitFor(() => {
          expect(calls.length).toBeGreaterThan(0);
        });
        const session = hookRef!.sessions.find((s) => s.id === sessionId)!;
        expect(session.messages[0].content).toBe("请解读这张图片");

        act(() => {
          vi.runAllTimers();
        });
      } finally {
        restore();
      }
    });

    it("非视觉模型忽略图片（不落盘、按纯文本发送）", async () => {
      const calls = await captureStreamCalls();
      const restore = await mockImageCommands(() =>
        Promise.resolve("img-1.jpg")
      );
      try {
        let hookRef: UsePersistenceReturn;
        render(
          <ConfigurableHarness
            // deepseek-v4-pro 为纯文本模型
            props={imageProps(imageTab, "deepseek-v4-pro")}
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        );

        let sessionId: string | null = null;
        act(() => {
          sessionId = hookRef!.handleFreeQuestion("看图", [
            new Uint8Array([9]),
          ]);
        });
        expect(sessionId).not.toBeNull();

        await waitFor(() => {
          expect(calls.length).toBeGreaterThan(0);
        });

        const { invoke } = await import("@tauri-apps/api/core");
        expect(
          vi
            .mocked(invoke)
            .mock.calls.some(([cmd]) => cmd === "save_session_image")
        ).toBe(false);
        const session = hookRef!.sessions.find((s) => s.id === sessionId)!;
        expect(session.messages[0].images).toBeUndefined();
        const userMsg = calls[0].find((m) => m.role === "user")!;
        expect(userMsg.content).toBe("看图");

        act(() => {
          vi.runAllTimers();
        });
      } finally {
        restore();
      }
    });

    it("图片落盘全部失败时降级为纯文本发送", async () => {
      const calls = await captureStreamCalls();
      const restore = await mockImageCommands(() =>
        Promise.reject(new Error("disk full"))
      );
      try {
        let hookRef: UsePersistenceReturn;
        render(
          <ConfigurableHarness
            props={imageProps(imageTab)}
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        );

        let sessionId: string | null = null;
        act(() => {
          sessionId = hookRef!.handleFreeQuestion("看图", [
            new Uint8Array([9]),
          ]);
        });
        expect(sessionId).not.toBeNull();

        await waitFor(() => {
          expect(calls.length).toBeGreaterThan(0);
        });
        const session = hookRef!.sessions.find((s) => s.id === sessionId)!;
        expect(session.messages[0].images).toBeUndefined();
        const userMsg = calls[0].find((m) => m.role === "user")!;
        expect(userMsg.content).toBe("看图");

        act(() => {
          vi.runAllTimers();
        });
      } finally {
        restore();
      }
    });

    it("追问带图：引用写入新 user 消息并作为 parts 回放", async () => {
      const calls = await captureStreamCalls();
      const restore = await mockImageCommands(() =>
        Promise.resolve("img-2.jpg")
      );
      try {
        let hookRef: UsePersistenceReturn;
        render(
          <ConfigurableHarness
            props={imageProps(null)}
            onHook={(hook) => {
              hookRef = hook;
            }}
          />
        );

        act(() => {
          hookRef!.setSessions([makeExplainSession()]);
        });
        act(() => {
          hookRef!.handleFollowUp("session-explain", "追问", [
            new Uint8Array([7]),
          ]);
        });

        await waitFor(() => {
          expect(calls.length).toBeGreaterThan(0);
        });

        const session = hookRef!.sessions.find(
          (s) => s.id === "session-explain"
        )!;
        const followUpMsg = session.messages.find(
          (m) => m.role === "user" && m.content === "追问"
        )!;
        expect(followUpMsg.images).toEqual([{ file: "img-2.jpg" }]);

        const partsMsg = calls[0].find(
          (m) => m.role === "user" && Array.isArray(m.content)
        )!;
        const parts = partsMsg.content as {
          type: string;
          text?: string;
          image_url?: { url: string };
        }[];
        expect(parts[0]).toEqual({ type: "text", text: "追问" });
        expect(parts[1]).toEqual({
          type: "image_url",
          image_url: { url: "data:image/jpeg;base64,AQID" },
        });

        act(() => {
          vi.runAllTimers();
        });
      } finally {
        restore();
      }
    });
  });
});
