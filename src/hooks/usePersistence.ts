import i18n from "i18next";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Annotation,
  createAnnotation,
  loadPdfData,
  savePdfData,
} from "../services/annotations";
import { showConfirm } from "../services/dialog";
import { reportActivation } from "../services/activation";
import { error, info, warn } from "../services/logs";
import { SelectionState } from "../services/selection";
import {
  InterpretationMessage,
  InterpretationSession,
  SessionAction,
  SessionImageRef,
  ToolEvent,
  appendUserMessage,
  bytesToBase64,
  createSession,
  deleteSession,
  deleteSessionOnDisk,
  loadSession,
  readSessionImage,
  saveSession,
  saveSessionImage,
  sessionBelongsToHashes,
  startAssistantResponse,
} from "../services/sessions";
import {
  StashItem,
  addStash,
  createStashItem,
  removeStash,
  updateStash,
} from "../services/stash";
import {
  buildCustomInterpretPrompt,
  buildSelectionPrompt,
  buildSystemPrompt,
  SelectionAction,
  ChatMessage,
  ToolCall,
} from "../services/llm";
import type { ContentPart, TokenUsage } from "../types/llm";
import { AppSettings } from "../services/settings";
import { PLATFORM_PRESETS, modelSupportsVision } from "../data/platformPresets";
import { PdfTab } from "./useTabs";
import { useStreaming } from "./useStreaming";
import { beginToolSession, ToolSession } from "../services/pdfTools";
import { getOpenFileHashes } from "../services/pdfToolsRegistry";
import {
  extractCitationRefs,
  type SourceEvidence,
} from "../services/citations";

export type { SelectionState } from "../services/selection";

// 流式 chunk 合批间隔：SSE chunk 频率远高于渲染吞吐，逐 chunk setSessions
// 会让每个 chunk 都触发整棵子树重渲染（可见 PdfPage + 每条消息的
// react-markdown 全量重跑）。ref 累积 + 50ms 定时 flush 一次即可。
const STREAM_FLUSH_INTERVAL = 50;

// 流式期间 chunk 合批每 50ms 触发一次 setSessions，会持续重置下面的 500ms
// 保存防抖，长回答期间若不加干预将零落盘（崩溃丢整段已生成内容）。防抖
// 重建时若距上次实际落盘已超过该间隔，则不再推迟、直接落盘。
const FORCE_PERSIST_INTERVAL = 5000;

export interface UsePersistenceProps {
  activeTab: PdfTab | null;
  activeTabId: string | null;
  secondaryTab: PdfTab | null;
  isSplitView: boolean;
  focusedTab: PdfTab | null;
  openRightPanel: () => void;
  settings: AppSettings;
}

export interface UsePersistenceReturn {
  annotations: Annotation[];
  visibleTabAnnotations: Annotation[];
  /** 按 fileHash 分桶的批注（keep-alive viewer 按 tab 各自传递）。 */
  annotationsByHash: Record<string, Annotation[]>;
  setAnnotations: React.Dispatch<React.SetStateAction<Annotation[]>>;
  stashes: StashItem[];
  setStashes: React.Dispatch<React.SetStateAction<StashItem[]>>;
  sessions: InterpretationSession[];
  setSessions: React.Dispatch<React.SetStateAction<InterpretationSession[]>>;
  visibleTabStashes: StashItem[];
  visibleTabSessions: InterpretationSession[];
  focusedTabStashes: StashItem[];
  focusedTabSessions: InterpretationSession[];
  handleAddToStash: (selection: SelectionState, text: string) => void;
  handleAddComment: (selection: SelectionState, text: string) => void;
  handleRemoveStash: (id: string) => void;
  handleClearStashes: () => void;
  /** 自定义解读：返回新会话 id 供面板直接切入 chatbox；无片段/无聚焦 tab 时返回 null */
  handleCustomInterpret: (
    prompt: string,
    visibleStashes: StashItem[]
  ) => string | null;
  /** 无选区自由提问：创建空 sources 的锚定会话，返回新会话 id（无锚定文档时 null）；
   *  images 为归一化后的 JPEG 字节（视觉模型限定，空文本时允许只发图） */
  handleFreeQuestion: (prompt: string, images?: Uint8Array[]) => string | null;
  /** 选区动作：explain 时返回新会话 id 供面板切入 chatbox，其余动作返回 null */
  handleSelectionAction: (
    selection: SelectionState,
    action: SelectionAction,
    text: string
  ) => string | null;
  handleFollowUp: (
    sessionId: string,
    prompt: string,
    images?: Uint8Array[]
  ) => void;
  handleInterruptSession: (sessionId: string) => void;
  handleSessionUpdate: (updatedSession: InterpretationSession) => void;
  handleAnnotationUpdate: (
    id: string,
    patch: Partial<Omit<Annotation, "id">>
  ) => void;
  handleAnnotationDelete: (id: string) => Promise<void>;
  handleDeleteSession: (sessionId: string) => Promise<void>;
  /** 重新解读：返回新会话 id 供面板切入 chatbox；会话缺失/流式中返回 null */
  handleReinterpretSession: (sessionId: string) => string | null;
  handleUpdateStash: (id: string, text: string) => void;
  findSessionIdByAnnotationId: (id: string) => string | undefined;
  abortSessionsForTab: (
    tabId: string,
    fileHash: string,
    openTabIds: string[]
  ) => void;
  /** 退出前立即落盘：清掉防抖定时器，同步保存所有脏 hash 与变更会话。 */
  flushPendingSaves: () => Promise<void>;
}

type KeyedTaskQueues = Map<string, Promise<void>>;

function enqueueKeyedTask(
  queues: KeyedTaskQueues,
  key: string,
  task: () => Promise<void>
): Promise<void> {
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  const tracked = run.finally(() => {
    if (queues.get(key) === tracked) queues.delete(key);
  });
  queues.set(key, tracked);
  return tracked;
}

export function usePersistence({
  activeTab,
  activeTabId,
  secondaryTab,
  isSplitView,
  focusedTab,
  openRightPanel,
  settings,
}: UsePersistenceProps): UsePersistenceReturn {
  // Annotations are stored per fileHash so that switching tabs never leaks
  // one PDF's markers into another.
  const [annotationsByHash, setAnnotationsByHashState] = useState<
    Record<string, Annotation[]>
  >({});

  // 任何批注变更都把对应 fileHash 标脏：防抖保存只落「脏 ∩ 已加载」的桶，
  // 切 tab/关 tab/退出时对脏 hash 做立即 flush，不再只看当前可见 tab。
  const dirtyHashesRef = useRef<Set<string>>(new Set());
  const annotationRevisionsRef = useRef<Map<string, number>>(new Map());
  // hash → filePath 映射：保存时需要路径，但脏 hash 所属 tab 可能已切换
  // 或关闭，不能依赖当前 active/secondary tab 反查。
  const filePathByHashRef = useRef<Map<string, string>>(new Map());
  const annotationsByHashRef = useRef(annotationsByHash);
  useEffect(() => {
    annotationsByHashRef.current = annotationsByHash;
  }, [annotationsByHash]);

  const setAnnotationsByHash = useCallback(
    (value: React.SetStateAction<Record<string, Annotation[]>>) => {
      const prev = annotationsByHashRef.current;
      const next = typeof value === "function" ? value(prev) : value;
      if (next === prev) return;
      annotationsByHashRef.current = next;
      const hashes = new Set([...Object.keys(prev), ...Object.keys(next)]);
      for (const hash of hashes) {
        if (next[hash] === prev[hash]) continue;
        dirtyHashesRef.current.add(hash);
        annotationRevisionsRef.current.set(
          hash,
          (annotationRevisionsRef.current.get(hash) ?? 0) + 1
        );
      }
      setAnnotationsByHashState(next);
    },
    []
  );
  const [stashes, setStashes] = useState<StashItem[]>([]);
  const [sessions, setSessionsState] = useState<InterpretationSession[]>([]);

  // Backwards-compatible setter that re-buckets annotations by fileHash.
  // Primarily exposed for tests; prefer the bucket-aware helpers in production.
  const setAnnotations = useCallback(
    (value: React.SetStateAction<Annotation[]>) => {
      const bucket = (annotations: Annotation[]) => {
        const next: Record<string, Annotation[]> = {};
        for (const a of annotations) {
          const hash = a.fileHash || "";
          if (!next[hash]) next[hash] = [];
          next[hash].push(a);
        }
        return next;
      };

      if (typeof value === "function") {
        setAnnotationsByHash((prev) => {
          const all = Object.values(prev).flat();
          return bucket(value(all));
        });
      } else {
        setAnnotationsByHash(bucket(value));
      }
    },
    [setAnnotationsByHash]
  );

  const sessionsRef = useRef<InterpretationSession[]>(sessions);
  const sessionRevisionsRef = useRef<Map<string, number>>(new Map());
  const setSessions = useCallback(
    (value: React.SetStateAction<InterpretationSession[]>) => {
      const prev = sessionsRef.current;
      const next = typeof value === "function" ? value(prev) : value;
      if (next === prev) return;
      sessionsRef.current = next;
      const previousById = new Map(
        prev.map((session) => [session.id, session])
      );
      const nextIds = new Set(next.map((session) => session.id));
      for (const session of next) {
        if (previousById.get(session.id) === session) continue;
        sessionRevisionsRef.current.set(
          session.id,
          (sessionRevisionsRef.current.get(session.id) ?? 0) + 1
        );
      }
      for (const session of prev) {
        if (nextIds.has(session.id)) continue;
        sessionRevisionsRef.current.set(
          session.id,
          (sessionRevisionsRef.current.get(session.id) ?? 0) + 1
        );
      }
      setSessionsState(next);
    },
    []
  );
  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionSaveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  // 两路防抖各自的上次实际落盘时间（供 FORCE_PERSIST_INTERVAL 判定）。
  // 0 表示尚未落盘过，首次挂起防抖时初始化为当时时间（render 期不能调
  // Date.now()，react-hooks/purity）。
  const lastPdfPersistAtRef = useRef(0);
  const lastSessionPersistAtRef = useRef(0);
  const savedSessionsRef = useRef<Record<string, InterpretationSession>>({});
  const pdfSaveQueuesRef = useRef<KeyedTaskQueues>(new Map());
  const sessionSaveQueuesRef = useRef<KeyedTaskQueues>(new Map());
  const settingsRef = useRef<AppSettings>(settings);
  const streaming = useStreaming();
  const { abortAll } = streaming;
  // 流式合批尚未触发的 flush 定时器集合，组件卸载时统一清理。
  const streamFlushTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(
    new Set()
  );
  // Allow handleInterruptSession to stop the agent loop even between LLM rounds
  // (e.g. while tool calls are being executed). Each active loop registers an
  // abort callback that is checked before starting a new round or running a tool.
  // 按 messageId 键控而非 session.id：中止后用户可立即追问，同一 session 上会
  // 并存旧 loop（迟到收尾）与新 loop，按 session 键控会被旧 loop 的 finally
  // 误删新 loop 的回调。
  const agentLoopAbortRef = useRef<Map<string, () => void>>(new Map());
  // 待落盘的用户图片（sessionId → 归一化 JPEG 字节）：handleFreeQuestion /
  // handleFollowUp 在启动流之前同步登记，runSessionStream 的 agent loop
  // 启动时先落盘并把文件名引用写到最新 user 消息上，保证 buildApiMessages
  // 读得到引用（saveSessionImage 是异步 invoke，无法在同步创建链路里完成）。
  const pendingUserImagesRef = useRef<Map<string, Uint8Array[]>>(new Map());

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  const visibleTabIds = useMemo(() => {
    const ids = new Set<string>();
    if (activeTabId) ids.add(activeTabId);
    if (isSplitView && secondaryTab?.id) ids.add(secondaryTab.id);
    return ids;
  }, [activeTabId, isSplitView, secondaryTab?.id]);

  const visibleFileHashes = useMemo(() => {
    const hashes = new Set<string>();
    if (activeTab?.fileHash) hashes.add(activeTab.fileHash);
    if (isSplitView && secondaryTab?.fileHash)
      hashes.add(secondaryTab.fileHash);
    return hashes;
  }, [activeTab?.fileHash, isSplitView, secondaryTab?.fileHash]);

  // 同步可见 tab 的 hash → filePath 映射（映射不随关 tab 清除，供后续 flush）。
  useEffect(() => {
    if (activeTab?.fileHash && activeTab.filePath) {
      filePathByHashRef.current.set(activeTab.fileHash, activeTab.filePath);
    }
    if (isSplitView && secondaryTab?.fileHash && secondaryTab.filePath) {
      filePathByHashRef.current.set(
        secondaryTab.fileHash,
        secondaryTab.filePath
      );
    }
  }, [
    activeTab?.fileHash,
    activeTab?.filePath,
    isSplitView,
    secondaryTab?.fileHash,
    secondaryTab?.filePath,
  ]);

  const visibleTabStashes = useMemo(
    () => stashes.filter((s) => visibleTabIds.has(s.source.tabId)),
    [stashes, visibleTabIds]
  );

  const visibleTabSessions = useMemo(
    () => sessions.filter((s) => sessionBelongsToHashes(s, visibleFileHashes)),
    [sessions, visibleFileHashes]
  );

  // The right panel follows the focused viewer in split view. When not split,
  // the focused tab is always the active tab.
  const focusedTabStashes = useMemo(
    () => stashes.filter((s) => s.source.tabId === focusedTab?.id),
    [stashes, focusedTab?.id]
  );

  const focusedTabSessions = useMemo(
    () =>
      sessions.filter((s) => {
        if (!focusedTab?.fileHash) return false;
        return sessionBelongsToHashes(s, new Set([focusedTab.fileHash]));
      }),
    [sessions, focusedTab?.fileHash]
  );

  // Flattened view of all annotations, kept for internal lookups.
  const annotations = useMemo(() => {
    return Object.values(annotationsByHash).flat();
  }, [annotationsByHash]);

  const visibleTabAnnotations = useMemo(() => {
    const result: Annotation[] = [];
    for (const hash of visibleFileHashes) {
      result.push(...(annotationsByHash[hash] || []));
    }
    return result;
  }, [annotationsByHash, visibleFileHashes]);

  const loadedFileHashesRef = useRef<Set<string>>(new Set());
  const pdfLoadsRef = useRef<Map<string, Promise<void>>>(new Map());

  // Maintain the set of file hashes considered "loaded". When a bucket is
  // removed (e.g. tab closed and hash no longer referenced), drop the hash so
  // reopening the same file later triggers a fresh load.
  // 注意只在桶「不存在」时移除：成功加载空文件、或用户删光该文件全部批注后
  // 桶为空数组但仍属已加载，若此时摘掉 loaded 标记，后续保存会被 loaded
  // 门槛拦截，删除操作永远无法落盘。
  useEffect(() => {
    for (const hash of loadedFileHashesRef.current) {
      if (!(hash in annotationsByHash)) {
        loadedFileHashesRef.current.delete(hash);
      }
    }
  }, [annotationsByHash]);

  // 把「脏 ∩ 已成功加载」的 hash 落盘；onlyHashes 用于定向 flush（如切 tab）。
  // 加载失败的 hash 不在 loadedFileHashes 中，永远不会被保存——这是防止
  // 「加载失败 → 空数据覆盖写回」的关键门槛。同一 hash 串行写入，成功时只清
  // 快照对应 revision 的脏标记，保存期间的新修改留给后续任务。
  const persistDirtyHashes = useCallback(
    async (onlyHashes?: ReadonlySet<string>) => {
      const shouldSaveAnnotation = (a: Annotation) =>
        (a.type !== "stash" || a.interpretedGroupSize !== undefined) &&
        a.fileHash;
      const hashes = new Set([
        ...dirtyHashesRef.current,
        ...pdfSaveQueuesRef.current.keys(),
      ]);
      const pending: Promise<void>[] = [];

      for (const fileHash of hashes) {
        if (onlyHashes && !onlyHashes.has(fileHash)) continue;
        if (!loadedFileHashesRef.current.has(fileHash)) continue;
        const filePath = filePathByHashRef.current.get(fileHash);
        if (!filePath) continue;
        if (!dirtyHashesRef.current.has(fileHash)) {
          const inFlight = pdfSaveQueuesRef.current.get(fileHash);
          if (inFlight) pending.push(inFlight);
          continue;
        }

        pending.push(
          enqueueKeyedTask(pdfSaveQueuesRef.current, fileHash, async () => {
            if (!dirtyHashesRef.current.has(fileHash)) return;
            const revision = annotationRevisionsRef.current.get(fileHash) ?? 0;
            const fileAnnotations =
              annotationsByHashRef.current[fileHash] || [];
            const fileSessionIds = sessionsRef.current
              .filter((s) => sessionBelongsToHashes(s, new Set([fileHash])))
              .map((s) => s.id);
            try {
              await savePdfData(filePath, {
                annotations: fileAnnotations.filter(shouldSaveAnnotation),
                sessionIds: fileSessionIds,
              });
              if (
                (annotationRevisionsRef.current.get(fileHash) ?? 0) === revision
              ) {
                dirtyHashesRef.current.delete(fileHash);
              }
              info(
                `savePdfData succeeded: fileHash=${fileHash} annotations=${fileAnnotations.length} sessions=${fileSessionIds.length}`
              );
            } catch (err) {
              error(`savePdfData failed: ${err}`);
            }
          })
        );
      }
      await Promise.all(pending);
    },
    []
  );

  const persistChangedSessions = useCallback(async () => {
    // Tab 关闭造成的内存移除不删除磁盘会话；显式删除走同一队列的 delete。
    let savedSessionCount = 0;
    const ids = new Set([
      ...sessionsRef.current.map((session) => session.id),
      ...sessionSaveQueuesRef.current.keys(),
    ]);
    const pending: Promise<void>[] = [];
    for (const id of ids) {
      const session = sessionsRef.current.find((item) => item.id === id);
      if (!session) {
        const inFlight = sessionSaveQueuesRef.current.get(id);
        if (inFlight) pending.push(inFlight);
        continue;
      }
      const saved = savedSessionsRef.current[id];
      if (saved && JSON.stringify(saved) === JSON.stringify(session)) continue;
      pending.push(
        enqueueKeyedTask(sessionSaveQueuesRef.current, id, async () => {
          const latest = sessionsRef.current.find((item) => item.id === id);
          if (!latest) return;
          const latestSaved = savedSessionsRef.current[id];
          if (
            latestSaved &&
            JSON.stringify(latestSaved) === JSON.stringify(latest)
          ) {
            return;
          }
          try {
            await saveSession(latest);
            savedSessionsRef.current[id] = latest;
            savedSessionCount += 1;
          } catch (err) {
            error(`saveSession failed: ${err}`);
          }
        })
      );
    }
    await Promise.all(pending);
    if (savedSessionCount > 0) {
      info(`saveSession succeeded: count=${savedSessionCount}`);
    }
  }, []);

  const deleteQueuedSession = useCallback(async (sessionId: string) => {
    await enqueueKeyedTask(
      sessionSaveQueuesRef.current,
      sessionId,
      async () => {
        await deleteSessionOnDisk(sessionId);
        delete savedSessionsRef.current[sessionId];
      }
    );
  }, []);

  // 退出/备份前做有界 best-effort flush：只追调用时的目标 revisions，
  // 最多两轮，避免持续流式写入让关窗 drain 永不结束。
  const flushPendingSaves = useCallback(async () => {
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }
    if (sessionSaveTimeoutRef.current) {
      clearTimeout(sessionSaveTimeoutRef.current);
      sessionSaveTimeoutRef.current = null;
    }
    const pdfTargets = new Map(annotationRevisionsRef.current);
    const sessionTargets = new Map(sessionRevisionsRef.current);
    const hasAdvanced = (
      targets: Map<string, number>,
      current: Map<string, number>
    ) =>
      Array.from(targets).some(
        ([id, revision]) => (current.get(id) ?? 0) > revision
      );

    for (let round = 0; round < 2; round++) {
      await persistDirtyHashes();
      await persistChangedSessions();
      const pdfAdvanced = hasAdvanced(
        pdfTargets,
        annotationRevisionsRef.current
      );
      const sessionsAdvanced = hasAdvanced(
        sessionTargets,
        sessionRevisionsRef.current
      );
      if (!pdfAdvanced && !sessionsAdvanced) break;
    }
    lastPdfPersistAtRef.current = Date.now();
    lastSessionPersistAtRef.current = Date.now();
  }, [persistDirtyHashes, persistChangedSessions]);

  // 同一 hash 的首次加载 single-flight。磁盘数据只作基底，当前内存中的
  // 同 id 项优先，加载期间（或此前加载失败后）的新批注不会被旧快照覆盖。
  const loadPdfFile = useCallback(
    async (filePath: string, fileHash: string) => {
      if (loadedFileHashesRef.current.has(fileHash)) return;
      const existing = pdfLoadsRef.current.get(fileHash);
      if (existing) return existing;

      const promise = (async () => {
        try {
          const data = await loadPdfData(filePath);
          const loaded = data.annotations
            .filter(
              (a) => a.type !== "stash" || a.interpretedGroupSize !== undefined
            )
            .map((a) => ({ ...a, fileHash: a.fileHash || fileHash }));
          const current = annotationsByHashRef.current[fileHash] ?? [];
          const currentById = new Map(current.map((a) => [a.id, a]));
          const loadedIds = new Set(loaded.map((a) => a.id));
          const merged = [
            ...loaded.map((a) => currentById.get(a.id) ?? a),
            ...current.filter((a) => !loadedIds.has(a.id)),
          ];
          annotationsByHashRef.current = {
            ...annotationsByHashRef.current,
            [fileHash]: merged,
          };
          setAnnotationsByHashState(annotationsByHashRef.current);
          loadedFileHashesRef.current.add(fileHash);
          filePathByHashRef.current.set(fileHash, filePath);

          const loadedSessions = await Promise.all(
            (data.sessionIds || []).map((id) => loadSession(id))
          );
          setSessions((prev) => {
            const existingIds = new Set(prev.map((s) => s.id));
            const newSessions = loadedSessions.filter(
              (s): s is InterpretationSession =>
                s !== null && !existingIds.has(s.id)
            );
            return newSessions.length > 0 ? [...prev, ...newSessions] : prev;
          });
        } catch (err) {
          // 加载失败不标记 loaded、不写空桶，后续重试仍需保留本地编辑。
          warn(
            `Load PDF data failed, skip persistence for fileHash=${fileHash}: ${err}`
          );
        } finally {
          pdfLoadsRef.current.delete(fileHash);
        }
      })();
      pdfLoadsRef.current.set(fileHash, promise);
      return promise;
    },
    [setSessions]
  );

  useEffect(() => {
    if (!activeTab?.filePath || !activeTab.fileHash) return;
    void loadPdfFile(activeTab.filePath, activeTab.fileHash);
  }, [activeTab?.filePath, activeTab?.fileHash, loadPdfFile]);

  useEffect(() => {
    if (!isSplitView || !secondaryTab?.filePath || !secondaryTab.fileHash)
      return;
    void loadPdfFile(secondaryTab.filePath, secondaryTab.fileHash);
  }, [
    isSplitView,
    secondaryTab?.filePath,
    secondaryTab?.fileHash,
    loadPdfFile,
  ]);

  // Persist PDF data with debounce (annotations + session references).
  // 保存目标为「脏 ∩ 已加载」的 hash，而非仅当前可见 tab——否则切 tab/关 tab
  // 时 cleanup 清掉未触发的定时器，旧 tab 在 500ms 窗口内的改动会丢失。
  useEffect(() => {
    if (!activeTab?.filePath || !activeTab.fileHash) return;
    if (saveTimeoutRef.current) {
      // 防抖被连续变更（典型为流式合批）反复重置：距上次实际落盘超过
      // FORCE_PERSIST_INTERVAL 时直接 flush，长流式期间保证至多数秒落盘一次。
      if (Date.now() - lastPdfPersistAtRef.current >= FORCE_PERSIST_INTERVAL) {
        clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
        lastPdfPersistAtRef.current = Date.now();
        void persistDirtyHashes();
        return;
      }
      clearTimeout(saveTimeoutRef.current);
    }
    if (lastPdfPersistAtRef.current === 0)
      lastPdfPersistAtRef.current = Date.now();
    saveTimeoutRef.current = setTimeout(() => {
      saveTimeoutRef.current = null;
      lastPdfPersistAtRef.current = Date.now();
      void persistDirtyHashes();
    }, 500);
    return () => {
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    };
  }, [
    annotationsByHash,
    sessions,
    activeTab?.filePath,
    activeTab?.fileHash,
    isSplitView,
    secondaryTab?.filePath,
    secondaryTab?.fileHash,
    persistDirtyHashes,
  ]);

  // 切 tab / 关 tab：离开可见集合的 hash 若有脏数据，立即 flush 不等防抖。
  // （不能在防抖 effect 的 cleanup 里 flush——cleanup 在每次批注变更时也触发，
  // 会把 500ms 防抖退化成每次按键都落盘。）
  const prevVisibleHashesRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const previous = prevVisibleHashesRef.current;
    prevVisibleHashesRef.current = new Set(visibleFileHashes);
    const removed = [...previous].filter((h) => !visibleFileHashes.has(h));
    if (removed.length > 0) {
      void persistDirtyHashes(new Set(removed));
    }
  }, [visibleFileHashes, persistDirtyHashes]);

  // Persist modified sessions with debounce. Tab 关闭只中断流、不删磁盘；
  // 用户显式删除会话时经 deleteQueuedSession 与保存共用同一队列。
  useEffect(() => {
    if (sessionSaveTimeoutRef.current) {
      // 同上面的批注防抖：流式合批持续重置防抖时，到阈值强制落盘。
      if (
        Date.now() - lastSessionPersistAtRef.current >=
        FORCE_PERSIST_INTERVAL
      ) {
        clearTimeout(sessionSaveTimeoutRef.current);
        sessionSaveTimeoutRef.current = null;
        lastSessionPersistAtRef.current = Date.now();
        void persistChangedSessions();
        return;
      }
      clearTimeout(sessionSaveTimeoutRef.current);
    }
    if (lastSessionPersistAtRef.current === 0)
      lastSessionPersistAtRef.current = Date.now();
    sessionSaveTimeoutRef.current = setTimeout(() => {
      sessionSaveTimeoutRef.current = null;
      lastSessionPersistAtRef.current = Date.now();
      void persistChangedSessions();
    }, 500);
    return () => {
      if (sessionSaveTimeoutRef.current)
        clearTimeout(sessionSaveTimeoutRef.current);
    };
  }, [sessions, persistChangedSessions]);

  // Abort any running streams when the hook unmounts (e.g. app close).
  useEffect(() => {
    const pendingFlushTimers = streamFlushTimersRef.current;
    return () => {
      // 清掉未触发的合批 flush 定时器，避免卸载后 setState。
      pendingFlushTimers.forEach((timer) => clearTimeout(timer));
      pendingFlushTimers.clear();
      abortAll();
    };
  }, [abortAll]);

  const findSessionIdByAnnotationId = useCallback(
    (id: string) => {
      for (const list of Object.values(annotationsByHash)) {
        const annotation = list.find((a) => a.id === id);
        if (annotation) return annotation.sessionId;
      }
      return undefined;
    },
    [annotationsByHash]
  );

  /** Build a human-readable summary of a tool call for UI status lines. */
  const toolSummary = useCallback((name: string, argsJson: string): string => {
    try {
      const args = JSON.parse(argsJson);
      if (name === "read_pdf_page") {
        return i18n.t("tools.callReadPage", { page: args.page_number ?? "?" });
      }
      if (name === "search_in_pdf") {
        return i18n.t("tools.callSearch", { query: args.query ?? "?" });
      }
      if (name === "list_open_pdfs") {
        return i18n.t("tools.callList");
      }
      if (name === "screenshot_pdf_page") {
        return i18n.t("tools.callScreenshot", {
          page: args.page_number ?? "?",
        });
      }
      if (name === "web_search") {
        return i18n.t("tools.callWebSearch", { query: args.query ?? "?" });
      }
      if (name === "web_fetch") {
        const url = String(args.url ?? "?");
        return i18n.t("tools.callWebFetch", {
          url: url.length > 60 ? `${url.slice(0, 60)}…` : url,
        });
      }
    } catch {
      // fall through
    }
    return name;
  }, []);

  const runSessionStream = useCallback(
    (session: InterpretationSession, messageId: string) => {
      const sessionRef = { current: session };
      let loopAborted = false;
      agentLoopAbortRef.current.set(messageId, () => {
        loopAborted = true;
      });
      const currentSettings = settingsRef.current;
      const preset = PLATFORM_PRESETS[currentSettings.platformId];
      const supportsTools = preset?.supportsTools ?? false;
      const isAgentAction =
        sessionRef.current.action === "explain" ||
        sessionRef.current.action === "custom";
      // PDF 文档工具与联网搜索是两个独立开关；任一开启即进入 agent loop。
      const pdfToolsEnabled =
        currentSettings.agentToolsEnabled && supportsTools && isAgentAction;
      const webSearchEnabled =
        currentSettings.webSearchEnabled && supportsTools && isAgentAction;
      const toolsEnabled = pdfToolsEnabled || webSearchEnabled;
      // 视觉门控：仅当前模型标记为视觉模型时，后端才会注入页面截图工具
      const visionEnabled =
        pdfToolsEnabled &&
        modelSupportsVision(
          currentSettings.platformId,
          currentSettings.llm.model
        );
      const maxRounds =
        currentSettings.maxToolRounds > 0 ? currentSettings.maxToolRounds : 5;
      const toolSession: ToolSession | null = toolsEnabled
        ? beginToolSession()
        : null;

      // 无选区自由提问（空 sources 的 custom 会话）：没有片段可供「基于片段回答」，
      // 沿用 explain 模板会让模型以为用户忘了贴文本而拒答；改用专用 prompt——
      // tools 开启时明确引导模型主动用 list_open_pdfs / search_in_pdf 查证当前文档，
      // tools 关闭时则声明无法访问文档、需要原文才能作答的问题引导用户开启工具或选中文本。
      const isFreeQuestion =
        sessionRef.current.action === "custom" &&
        sessionRef.current.sources.length === 0;

      // 工具引导按开启的工具集分别追加：PDF 文档工具一段、联网搜索一段。
      const buildToolsAddendum = () => {
        const addenda: string[] = [];
        if (sessionRef.current.sources.length > 0 || toolsEnabled) {
          addenda.push(i18n.t("llm.citationSystemAddendum"));
        }
        if (pdfToolsEnabled) addenda.push(i18n.t("llm.toolsSystemAddendum"));
        if (webSearchEnabled)
          addenda.push(i18n.t("llm.webSearchSystemAddendum"));
        return addenda.join("\n\n");
      };

      const buildSystemContent = () => {
        if (isFreeQuestion) {
          const base = i18n.t(
            toolsEnabled ? "llm.askWithToolsPrompt" : "llm.askNoToolsPrompt",
            { targetLanguage: currentSettings.targetLanguage }
          );
          const addendum = buildToolsAddendum();
          return [base, i18n.t("llm.pageNumberingAddendum"), addendum]
            .filter(Boolean)
            .join("\n\n");
        }
        const base = buildSystemPrompt(
          sessionRef.current.action ?? "explain",
          currentSettings.targetLanguage,
          currentSettings.systemPrompts
        );
        const addendum = buildToolsAddendum();
        return addendum ? `${base}\n\n${addendum}` : base;
      };

      /**
       * 截图图片的合成 user 消息：图片只能出现在 user 消息的 content parts
       * （各平台视觉 API 的共同约束，assistant/tool 消息带图会被 400 拒绝）。
       * 该消息不落盘，每次由 tool 消息上的 images 引用重建。
       */
      const buildImageUserMessage = (
        ref: SessionImageRef,
        base64: string
      ): ChatMessage => ({
        role: "user",
        content: [
          {
            type: "text",
            text: i18n.t("llm.toolImageContext", { page: ref.page }),
          },
          {
            type: "image_url",
            image_url: { url: `data:image/jpeg;base64,${base64}` },
          },
        ],
      });

      /**
       * 同步构建 API 消息；带截图引用的 tool 消息把图片位置记录到
       * imageSpots，由 replaySessionImages 异步读盘补齐；带图片引用的
       * user 消息记录到 userImageSpots，由 hydrateUserImages 异步把
       * content 改写为 parts。拆分同步/异步是为了无图片的会话保持 loop
       * 同步启动（已有测试依赖该时序）。
       */
      const buildApiMessages = (): {
        messages: ChatMessage[];
        imageSpots: { afterIndex: number; ref: SessionImageRef }[];
        userImageSpots: { messageIndex: number; refs: SessionImageRef[] }[];
      } => {
        const sourceMessages = sessionRef.current.messages.filter(
          (m) => !(m.role === "assistant" && m.id === messageId)
        );
        // 防御：中止曾可能留下没有 tool 响应消息的 assistant.toolCalls
        // （历史脏数据），原样回放会被 OpenAI 兼容 API 的消息序列校验直接
        // 400 拒绝，且该会话此后所有追问都失败。为缺失响应的 toolCall 在
        // assistant 消息之后补一条占位 tool 消息，让会话可以自愈继续追问。
        const answeredCallIds = new Set(
          sessionRef.current.messages
            .filter((m) => m.role === "tool" && m.toolCallId)
            .map((m) => m.toolCallId as string)
        );
        const repaired: ChatMessage[] = [];
        const imageSpots: { afterIndex: number; ref: SessionImageRef }[] = [];
        const userImageSpots: {
          messageIndex: number;
          refs: SessionImageRef[];
        }[] = [];
        for (const m of sourceMessages) {
          repaired.push({
            role: m.role,
            content: m.content,
            toolCallId: m.toolCallId,
            toolCalls: m.toolCalls,
            reasoningContent: m.reasoningContent,
          } as ChatMessage);
          if (m.role === "assistant" && m.toolCalls) {
            for (const call of m.toolCalls) {
              if (!answeredCallIds.has(call.id)) {
                repaired.push({
                  role: "tool",
                  content: i18n.t("llm.toolCallCancelled"),
                  toolCallId: call.id,
                });
              }
            }
          }
          if (m.role === "tool" && m.images?.length) {
            for (const ref of m.images) {
              imageSpots.push({ afterIndex: repaired.length - 1, ref });
            }
          }
          if (m.role === "user" && m.images?.length) {
            userImageSpots.push({
              messageIndex: repaired.length - 1,
              refs: m.images,
            });
          }
        }
        return {
          messages: [
            { role: "system", content: buildSystemContent() },
            ...repaired,
          ],
          // afterIndex / messageIndex 相对 repaired；加上 system 消息的偏移 1
          imageSpots: imageSpots.map((s) => ({
            afterIndex: s.afterIndex + 1,
            ref: s.ref,
          })),
          userImageSpots: userImageSpots.map((s) => ({
            messageIndex: s.messageIndex + 1,
            refs: s.refs,
          })),
        };
      };

      /**
       * 把 user 消息上的图片引用从磁盘读回，content 改写为 parts
       * （文本 + image_url）。user 消息位置天然合法（视觉 API 只允许 user
       * 消息带图），原地替换即可，无需像截图那样调整插入点。文件缺失的图
       * 跳过；全部缺失时保留纯文本，不阻塞提问。
       */
      const hydrateUserImages = async (
        base: ChatMessage[],
        userImageSpots: { messageIndex: number; refs: SessionImageRef[] }[]
      ): Promise<ChatMessage[]> => {
        const result = [...base];
        for (const spot of userImageSpots) {
          const target = result[spot.messageIndex];
          if (!target || typeof target.content !== "string") continue;
          const parts: ContentPart[] = [{ type: "text", text: target.content }];
          for (const ref of spot.refs) {
            const bytes = await readSessionImage(
              sessionRef.current.id,
              ref.file
            );
            if (!bytes) continue;
            parts.push({
              type: "image_url",
              image_url: {
                url: `data:image/jpeg;base64,${bytesToBase64(bytes)}`,
              },
            });
          }
          if (parts.length > 1) {
            result[spot.messageIndex] = { ...target, content: parts };
          }
        }
        return result;
      };

      /** 把 imageSpots 记录的截图从磁盘读回，重建合成 user 图片消息。 */
      const replaySessionImages = async (
        base: ChatMessage[],
        imageSpots: { afterIndex: number; ref: SessionImageRef }[]
      ): Promise<ChatMessage[]> => {
        // 插入点必须落在该 tool 消息所属批次的末尾（同一 assistant 的
        // toolCalls 的全部 tool 响应之后）：DeepSeek 等平台校验 tool 消息
        // 必须紧跟 assistant(toolCalls)，中间夹 user 图片消息会 400。
        const insertions: { index: number; ref: SessionImageRef }[] = [];
        for (const spot of imageSpots) {
          let end = spot.afterIndex;
          while (end + 1 < base.length && base[end + 1].role === "tool") end++;
          insertions.push({ index: end + 1, ref: spot.ref });
        }
        const result = [...base];
        let inserted = 0;
        for (const ins of insertions) {
          const bytes = await readSessionImage(
            sessionRef.current.id,
            ins.ref.file
          );
          // 文件缺失时跳过图片只留文本，不阻塞追问。
          if (!bytes) continue;
          result.splice(
            ins.index + inserted,
            0,
            buildImageUserMessage(ins.ref, bytesToBase64(bytes))
          );
          inserted++;
        }
        return result;
      };

      const buildFinalNoToolsMessages = (
        sourceMessages: ChatMessage[]
      ): ChatMessage[] => {
        const finalMessages: ChatMessage[] = [];

        for (const message of sourceMessages) {
          if (message.role === "tool") {
            finalMessages.push({
              role: "user",
              content: i18n.t("llm.toolResultContext", {
                content: message.content,
              }),
            });
            continue;
          }

          if (message.toolCalls && message.toolCalls.length > 0) {
            const assistantContent =
              typeof message.content === "string" ? message.content.trim() : "";
            if (assistantContent) {
              finalMessages.push({
                role: "assistant",
                content: assistantContent,
              });
            }
            continue;
          }

          finalMessages.push({
            role: message.role,
            content: message.content,
          });
        }

        finalMessages.push({
          role: "system",
          content: i18n.t("llm.toolLimitFinalInstruction", { maxRounds }),
        });

        return finalMessages;
      };

      const runOneRound = async (
        round: number,
        messages: ChatMessage[],
        toolFlags: { enableTools: boolean; enableWebSearch: boolean }
      ): Promise<{
        content: string;
        reasoning: string;
        toolCalls: ToolCall[];
        usage?: TokenUsage;
        aborted: boolean;
        hadError: boolean;
      }> => {
        return new Promise((resolve) => {
          const key = `${messageId}-${round}`;
          let content = "";
          let reasoning = "";
          let usage: TokenUsage | undefined;
          const toolCalls: ToolCall[] = [];
          const toolEventsMap = new Map<string, ToolEvent>();

          const updateMessageInState = (
            updater: (
              m: InterpretationMessage
            ) => InterpretationMessage | undefined
          ) => {
            setSessions((prev) =>
              prev.map((s) => {
                if (s.id !== sessionRef.current.id) return s;
                const nextMessages = s.messages.map((m) =>
                  m.id === messageId ? (updater(m) ?? m) : m
                );
                const updated: InterpretationSession = {
                  ...s,
                  messages: nextMessages,
                };
                sessionRef.current = updated;
                return updated;
              })
            );
          };

          // 流式合批：content / reasoning 先累积在闭包变量里，50ms 定时
          // flush 一次到 state；流结束 / 出错 / 中止前强制 flush 最后一次，
          // 保证最终内容完整。toolEvents 更新频率低，不走合批。
          let flushTimer: ReturnType<typeof setTimeout> | null = null;
          let chunkDirty = false;

          const flushAccumulatedChunks = () => {
            if (flushTimer) {
              clearTimeout(flushTimer);
              streamFlushTimersRef.current.delete(flushTimer);
              flushTimer = null;
            }
            if (!chunkDirty) return;
            chunkDirty = false;
            const nextContent = content;
            const nextReasoning = reasoning;
            updateMessageInState((m) => ({
              ...m,
              content: nextContent,
              // 本轮没有 reasoning chunk 时保持原值，不用空串覆盖。
              ...(nextReasoning ? { reasoningContent: nextReasoning } : {}),
            }));
          };

          const scheduleChunkFlush = () => {
            chunkDirty = true;
            if (flushTimer) return;
            flushTimer = setTimeout(() => {
              if (flushTimer) streamFlushTimersRef.current.delete(flushTimer);
              flushTimer = null;
              flushAccumulatedChunks();
            }, STREAM_FLUSH_INTERVAL);
            streamFlushTimersRef.current.add(flushTimer);
          };

          streaming.run(
            key,
            messages,
            {
              onChunk: (_chunk, accumulated) => {
                content = accumulated;
                scheduleChunkFlush();
              },
              onReasoningChunk: (_chunk, accumulated) => {
                reasoning = accumulated;
                scheduleChunkFlush();
              },
              onToolCall: (name, args, callId) => {
                toolCalls.push({
                  id: callId,
                  type: "function",
                  function: { name, arguments: args },
                });
                toolEventsMap.set(callId, {
                  name,
                  summary: toolSummary(name, args),
                  status: "running",
                });
                updateMessageInState((m) => ({
                  ...m,
                  toolEvents: Array.from(toolEventsMap.values()),
                }));
              },
              onUsage: (u) => {
                usage = u;
              },
              onError: (message, error) => {
                // 强制 flush，保证已到达但未落状态的 chunk 不丢失。
                flushAccumulatedChunks();
                // content 保存本轮最新累积（含刚 flush 的部分）；sessionRef
                // 要等 React 处理完才更新，这里优先用本地变量。
                const currentContent =
                  content ||
                  sessionRef.current.messages.find((m) => m.id === messageId)
                    ?.content ||
                  "";
                const accumulated = `${currentContent}\n\n${i18n.t(
                  "common.errorPrefix"
                )} ${message}`;
                updateMessageInState((m) => ({
                  ...m,
                  content: accumulated,
                  error,
                }));
                resolve({
                  content,
                  reasoning,
                  toolCalls,
                  usage,
                  aborted: false,
                  hadError: true,
                });
              },
              onDone: () => {
                // 流正常结束：强制 flush 最后一次，再交回 agent loop 收尾。
                flushAccumulatedChunks();
                resolve({
                  content,
                  reasoning,
                  toolCalls,
                  usage,
                  aborted: false,
                  hadError: false,
                });
              },
              onAbort: () => {
                // 中止同样强制 flush，保留中止前已收到的内容。
                flushAccumulatedChunks();
                resolve({
                  content,
                  reasoning,
                  toolCalls,
                  usage,
                  aborted: true,
                  hadError: false,
                });
              },
            },
            {
              thinking: currentSettings.thinking,
              enableTools: toolFlags.enableTools,
              enableVision: visionEnabled && toolFlags.enableTools,
              enableWebSearch: toolFlags.enableWebSearch,
              authorizedFileHashes: getOpenFileHashes(),
            }
          );
        });
      };

      const appendAssistantToolMessage = (
        content: string,
        reasoning: string,
        toolCalls: ToolCall[],
        toolEvents: ToolEvent[]
      ) => {
        const assistantMsg: InterpretationMessage = {
          id: crypto.randomUUID(),
          role: "assistant",
          content,
          createdAt: Date.now(),
          reasoningContent: reasoning || undefined,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          toolEvents: toolEvents.length > 0 ? toolEvents : undefined,
        };
        setSessions((prev) =>
          prev.map((s) => {
            if (s.id !== sessionRef.current.id) return s;
            // Insert before the streaming placeholder message so the final
            // assistant message stays last.
            const index = s.messages.findIndex((m) => m.id === messageId);
            const messages = [...s.messages];
            if (index !== -1) {
              messages.splice(index, 0, assistantMsg);
            } else {
              messages.push(assistantMsg);
            }
            // 将 toolEvents 固化到新消息后，清空 streaming placeholder 上的
            // 临时 running 状态，避免下一轮无新工具时仍显示旧 spinner。
            const nextMessages = messages.map((m) =>
              m.id === messageId ? { ...m, toolEvents: undefined } : m
            );
            const updated = { ...s, messages: nextMessages };
            sessionRef.current = updated;
            return updated;
          })
        );
        return assistantMsg;
      };

      const appendToolResultMessage = (
        toolCallId: string,
        name: string,
        result: string,
        images?: SessionImageRef[],
        evidence?: SourceEvidence[]
      ) => {
        const toolMsg: InterpretationMessage = {
          id: crypto.randomUUID(),
          role: "tool",
          content: result,
          createdAt: Date.now(),
          toolCallId,
          name,
          images,
          evidence,
        };
        setSessions((prev) =>
          prev.map((s) => {
            if (s.id !== sessionRef.current.id) return s;
            const index = s.messages.findIndex((m) => m.id === messageId);
            const messages = [...s.messages];
            if (index !== -1) {
              messages.splice(index, 0, toolMsg);
            } else {
              messages.push(toolMsg);
            }
            const updated = { ...s, messages };
            sessionRef.current = updated;
            return updated;
          })
        );
        return toolMsg;
      };

      const finalizeCitations = (content: string) => {
        const citations = extractCitationRefs(content);
        setSessions((prev) =>
          prev.map((s) => {
            if (s.id !== sessionRef.current.id) return s;
            const updated = {
              ...s,
              messages: s.messages.map((m) =>
                m.id === messageId ? { ...m, citations } : m
              ),
            };
            sessionRef.current = updated;
            return updated;
          })
        );
      };

      const finishStreaming = () => {
        // 竞态守卫：中止后用户可能已立即追问（同一 session 的新 loop、新
        // streamingMessageId），本 loop 迟到的收尾不得清掉新流的流式状态。
        setSessions((prev) =>
          prev.map((s) =>
            s.id === sessionRef.current.id && s.streamingMessageId === messageId
              ? {
                  ...s,
                  isStreaming: false,
                  streamingMessageId: undefined,
                  updatedAt: Date.now(),
                }
              : s
          )
        );
      };

      // 首轮成功收尾后生成一句话摘要（fire-and-forget）：供会话列表展示。
      // 不走 agent loop、不带工具；失败仅记日志，下次成功收尾时重试。
      const maybeGenerateSummary = (finalContent: string) => {
        const current = sessionRef.current;
        if (current.summary) return;
        const firstUser = current.messages.find((m) => m.role === "user");
        const truncate = (text: string, max: number) =>
          text.length > max ? text.slice(0, max) : text;
        let acc = "";
        void streaming.run(
          `summary-${current.id}`,
          [
            {
              role: "user",
              content: i18n.t("llm.summarizePrompt", {
                targetLanguage: currentSettings.targetLanguage,
                request: truncate(firstUser?.content ?? "", 1500),
                answer: truncate(finalContent, 1500),
              }),
            },
          ],
          {
            onChunk: (_chunk, accumulated) => {
              acc = accumulated;
            },
            onDone: () => {
              const summary = acc.trim();
              if (!summary) return;
              setSessions((prev) =>
                prev.map((s) => (s.id === current.id ? { ...s, summary } : s))
              );
            },
            onError: (message) => {
              warn(`Session summary generation failed: ${message}`);
            },
          },
          // 摘要是机械任务，关闭思考模式以缩短延迟。
          { thinking: "disabled" }
        );
      };

      /**
       * 把登记的用户图片落盘，文件名引用写到最新一条 user 消息（提问/追问
       * 刚追加的那条）。同步更新 sessionRef（buildApiMessages 的数据源）与
       * 全局会话状态（持久化/UI 缩略图）。全部落盘失败时按纯文本继续。
       */
      const attachPendingUserImages = async () => {
        const pending = pendingUserImagesRef.current.get(sessionRef.current.id);
        pendingUserImagesRef.current.delete(sessionRef.current.id);
        if (!pending || pending.length === 0) return;
        const refs: SessionImageRef[] = [];
        for (const data of pending) {
          const file = await saveSessionImage(sessionRef.current.id, data);
          if (file) refs.push({ file });
        }
        if (refs.length === 0) return;
        const withImages = (
          s: InterpretationSession
        ): InterpretationSession => {
          const messages = [...s.messages];
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i].role === "user") {
              messages[i] = { ...messages[i], images: refs };
              break;
            }
          }
          return { ...s, messages };
        };
        sessionRef.current = withImages(sessionRef.current);
        setSessions((prev) =>
          prev.map((s) => (s.id === sessionRef.current.id ? withImages(s) : s))
        );
      };

      const runAgentLoop = async () => {
        // has() 同步预检：无待落盘图片时不引入额外 microtask（已有测试依赖
        // 无图片会话的同步启动时序）。
        if (pendingUserImagesRef.current.has(sessionRef.current.id)) {
          await attachPendingUserImages();
        }
        const built = buildApiMessages();
        // 无图片引用的会话保持同步启动（不引入额外 microtask）。
        // 先 hydrate（原地替换 user 消息 content，不改变数组长度），
        // 再 replay 截图（按索引插入，索引基于同一 base，不受 hydrate 影响）。
        let messages = built.messages;
        if (built.userImageSpots.length > 0) {
          messages = await hydrateUserImages(messages, built.userImageSpots);
        }
        if (built.imageSpots.length > 0) {
          messages = await replaySessionImages(messages, built.imageSpots);
        }
        const seenCalls = new Map<string, string>();
        const seenEvidence = new Map<string, SourceEvidence[]>();
        let totalUsage: TokenUsage | undefined;
        try {
          for (let round = 0; round <= maxRounds; round++) {
            if (loopAborted) {
              finishStreaming();
              return;
            }
            const isLastChance = round >= maxRounds;
            const roundMessages =
              isLastChance && toolsEnabled
                ? buildFinalNoToolsMessages(messages)
                : messages;
            const { content, reasoning, toolCalls, usage, aborted, hadError } =
              await runOneRound(round, roundMessages, {
                enableTools: pdfToolsEnabled && !isLastChance,
                enableWebSearch: webSearchEnabled && !isLastChance,
              });

            if (usage) {
              if (!totalUsage) {
                totalUsage = { ...usage };
              } else {
                totalUsage.promptTokens += usage.promptTokens;
                totalUsage.completionTokens += usage.completionTokens;
                totalUsage.totalTokens += usage.totalTokens;
                if (usage.reasoningTokens !== undefined) {
                  totalUsage.reasoningTokens =
                    (totalUsage.reasoningTokens ?? 0) + usage.reasoningTokens;
                }
                if (usage.cachedTokens !== undefined) {
                  totalUsage.cachedTokens =
                    (totalUsage.cachedTokens ?? 0) + usage.cachedTokens;
                }
              }
            }

            if (aborted || hadError) {
              finishStreaming();
              return;
            }

            if (isLastChance || toolCalls.length === 0) {
              if (isLastChance && toolCalls.length > 0) {
                const finalContent =
                  content.trim() || i18n.t("llm.toolLimitReachedFallback");
                setSessions((prev) =>
                  prev.map((s) =>
                    s.id === sessionRef.current.id
                      ? {
                          ...s,
                          messages: s.messages.map((m) =>
                            m.id === messageId
                              ? {
                                  ...m,
                                  content: finalContent,
                                  toolEvents: undefined,
                                }
                              : m
                          ),
                        }
                      : s
                  )
                );
              }

              finalizeCitations(content);
              // Persist accumulated usage on the final assistant message.
              if (totalUsage) {
                setSessions((prev) =>
                  prev.map((s) =>
                    s.id === sessionRef.current.id
                      ? {
                          ...s,
                          lastPromptTokens: totalUsage!.promptTokens,
                          messages: s.messages.map((m) =>
                            m.id === messageId ? { ...m, usage: totalUsage } : m
                          ),
                        }
                      : s
                  )
                );
              }
              finishStreaming();
              void reportActivation();
              maybeGenerateSummary(content);
              return;
            }

            // Build the assistant tool-calls message (persisted for replay).
            const runningEvents = toolCalls.map((call) => ({
              name: call.function.name,
              summary: toolSummary(call.function.name, call.function.arguments),
              status: "running" as const,
            }));
            const assistantMsg = appendAssistantToolMessage(
              content,
              reasoning,
              toolCalls,
              runningEvents
            );

            // Rebuild messages with the new assistant message and tool results.
            messages = [
              ...messages,
              {
                role: assistantMsg.role,
                content: assistantMsg.content,
                toolCalls: assistantMsg.toolCalls,
                reasoningContent: assistantMsg.reasoningContent,
              } as ChatMessage,
            ];

            // 同一批 toolCalls 的全部 tool 响应必须紧跟 assistant 消息
            // （DeepSeek 等平台会校验 adjacency，中间插入 user 消息直接 400）。
            // 因此合成 user 图片消息先攒在 roundImageMessages，整批 tool
            // 响应推送完毕后再统一追加。
            const roundImageMessages: ChatMessage[] = [];
            for (let i = 0; i < toolCalls.length; i++) {
              const call = toolCalls[i];
              if (loopAborted) {
                // 中止时必须为尚未执行的 toolCalls 补写占位 tool 结果消息：
                // 否则持久化的 assistant(toolCalls) 缺对应响应，追问回放会
                // 被 API 消息序列校验直接 400 拒绝，该会话此后无法追问。
                for (const pending of toolCalls.slice(i)) {
                  const cancelledMsg = appendToolResultMessage(
                    pending.id,
                    pending.function.name,
                    i18n.t("llm.toolCallCancelled")
                  );
                  messages.push({
                    role: "tool",
                    content: cancelledMsg.content,
                    toolCallId: cancelledMsg.toolCallId,
                  } as ChatMessage);
                }
                finishStreaming();
                return;
              }
              const callKey = `${call.function.name}:${call.function.arguments}`;
              let result: string;
              let imageRefs: SessionImageRef[] | undefined;
              let evidence = seenEvidence.get(callKey)?.map((item) => ({
                ...item,
                toolCallId: call.id,
              }));
              if (seenCalls.has(callKey)) {
                // 去重命中只复用文本：图像已在历史消息里，不重复注入。
                result = seenCalls.get(callKey)!;
              } else {
                const toolResult = await toolSession!.executeToolCall(
                  call.function.name,
                  call.function.arguments
                );
                result = toolResult.result;
                seenCalls.set(callKey, result);
                if (toolResult.evidence?.length) {
                  seenEvidence.set(callKey, toolResult.evidence);
                  evidence = toolResult.evidence.map((item) => ({
                    ...item,
                    toolCallId: call.id,
                  }));
                }
                // 截图图片：先落盘拿文件名引用（失败降级为纯文本结果），
                // 同时生成待发模型的合成 user 图片消息（loop 内使用，
                // 不落盘；持久化回放由 buildApiMessages 从引用重建）。
                if (toolResult.images?.length) {
                  const refs: SessionImageRef[] = [];
                  for (const image of toolResult.images) {
                    const file = await saveSessionImage(
                      sessionRef.current.id,
                      image.data
                    );
                    if (!file) continue;
                    const ref: SessionImageRef = {
                      file,
                      page: image.page,
                      region: image.region,
                    };
                    refs.push(ref);
                    roundImageMessages.push(
                      buildImageUserMessage(ref, bytesToBase64(image.data))
                    );
                  }
                  if (refs.length > 0) {
                    imageRefs = refs;
                  } else {
                    result += "\n(Failed to attach the screenshot image.)";
                  }
                }
              }

              // Mark tool event as done on the assistant message.
              setSessions((prev) =>
                prev.map((s) => {
                  if (s.id !== sessionRef.current.id) return s;
                  return {
                    ...s,
                    messages: s.messages.map((m) => {
                      if (m.id !== assistantMsg.id || !m.toolEvents) return m;
                      return {
                        ...m,
                        toolEvents: m.toolEvents.map((e) =>
                          e.name === call.function.name &&
                          e.summary ===
                            toolSummary(
                              call.function.name,
                              call.function.arguments
                            )
                            ? { ...e, status: "done" as const }
                            : e
                        ),
                      };
                    }),
                  };
                })
              );

              const toolMsg = appendToolResultMessage(
                call.id,
                call.function.name,
                result,
                imageRefs,
                evidence
              );
              messages.push({
                role: "tool",
                content: toolMsg.content,
                toolCallId: toolMsg.toolCallId,
              } as ChatMessage);
            }
            // 整批 tool 响应推送完毕后，再追加本批的合成 user 图片消息
            messages.push(...roundImageMessages);
          }
          // Should never reach here; maxRounds forces a final no-tools round.
          finishStreaming();
        } catch (err) {
          error(`Agent loop error: ${err}`);
          finishStreaming();
        } finally {
          agentLoopAbortRef.current.delete(messageId);
          await toolSession?.dispose();
        }
      };

      // Start the loop. Aborting the original messageId also cancels any round.
      runAgentLoop();
    },
    [streaming, toolSummary, setSessions]
  );

  const startSessionFromStashes = useCallback(
    (
      prompt: string,
      sources: StashItem[],
      action: SessionAction = "explain",
      anchor?: { fileHash: string; fileName: string },
      userImages?: Uint8Array[]
    ) => {
      const session = createSession(sources, prompt, action, anchor);
      // 用户图片：流启动前同步登记（key 为 session id），agent loop 启动时
      // 落盘并回填引用——见 pendingUserImagesRef 注释。
      if (userImages?.length) {
        pendingUserImagesRef.current.set(session.id, userImages);
      }
      const streamingSession = startAssistantResponse(session);
      const sessionId = streamingSession.id;
      const messageId = streamingSession.streamingMessageId!;
      setSessions((prev) => [...prev, streamingSession]);
      openRightPanel();

      // Mark each source stash annotation as interpreted, with group size and self index,
      // and link it to the session so the marker can be deleted together with the session.
      // 片段可能来自不同 PDF（分屏对照解读），按 fileHash 逐桶更新，
      // 否则第二个文件的 stash 批注不会被标记为已解读，重启后会被加载过滤器丢弃。
      // 空 sources（自由提问会话）下整段标记为 no-op，但流必须照常启动。
      const stashIds = new Set(sources.map((s) => s.id));
      const fileHashes = new Set(
        sources.map((s) => s.source.fileHash).filter(Boolean)
      );
      if (fileHashes.size > 0) {
        setAnnotationsByHash((prev) => {
          const next = { ...prev };
          for (const fileHash of fileHashes) {
            const list = next[fileHash] || [];
            next[fileHash] = list.map((a) =>
              a.type === "stash" && a.stashId && stashIds.has(a.stashId)
                ? {
                    ...a,
                    interpretedGroupSize: sources.length,
                    interpretedIndex: sources.findIndex(
                      (s) => s.id === a.stashId
                    ),
                    sessionId,
                  }
                : a
            );
          }
          return next;
        });
      }

      runSessionStream(streamingSession, messageId);

      return { sessionId, session: streamingSession };
    },
    [openRightPanel, runSessionStream, setAnnotationsByHash, setSessions]
  );

  const handleAddToStash = useCallback(
    (selection: SelectionState, text: string) => {
      // 跟随焦点屏：分屏下在副屏选中文本时，暂存归属副屏 tab。
      if (!focusedTab) return;

      const stashItem = createStashItem(
        {
          tabId: focusedTab.id,
          fileName: focusedTab.fileName,
          filePath: focusedTab.filePath,
          fileHash: focusedTab.fileHash,
          page: selection.page,
          pdfX: selection.pdfX,
          pdfY: selection.pdfY,
        },
        text
      );

      setStashes((prev) => addStash(prev, stashItem));
      const stashAnnotation = createAnnotation(
        "stash",
        text,
        selection.page,
        selection.pdfX,
        selection.pdfY,
        {
          stashId: stashItem.id,
          width: selection.width,
          height: selection.height,
          fileHash: focusedTab.fileHash,
        }
      );
      setAnnotationsByHash((prev) => {
        const fileHash = focusedTab.fileHash;
        const list = prev[fileHash] || [];
        return { ...prev, [fileHash]: [...list, stashAnnotation] };
      });
      openRightPanel();
    },
    [focusedTab, openRightPanel, setAnnotationsByHash]
  );

  const handleAddComment = useCallback(
    (selection: SelectionState, text: string) => {
      if (!focusedTab) return;

      const commentAnnotation = createAnnotation(
        "comment",
        text,
        selection.page,
        selection.pdfX,
        selection.pdfY,
        {
          width: selection.width,
          height: selection.height,
          fileHash: focusedTab.fileHash,
        }
      );
      setAnnotationsByHash((prev) => {
        const fileHash = focusedTab.fileHash;
        const list = prev[fileHash] || [];
        return { ...prev, [fileHash]: [...list, commentAnnotation] };
      });
    },
    [focusedTab, setAnnotationsByHash]
  );

  const handleRemoveStash = useCallback(
    (id: string) => {
      setStashes((prev) => removeStash(prev, id));
      setAnnotationsByHash((prev) => {
        const next: Record<string, Annotation[]> = {};
        for (const [hash, list] of Object.entries(prev)) {
          next[hash] = list.filter((a) => a.stashId !== id);
        }
        return next;
      });
    },
    [setAnnotationsByHash]
  );

  const handleClearStashes = useCallback(() => {
    const tabIdsToClear = new Set(visibleTabIds);
    const hashesToClear = new Set(
      stashes
        .filter((s) => tabIdsToClear.has(s.source.tabId))
        .map((s) => s.source.fileHash)
    );

    setStashes((prev) =>
      prev.filter((s) => !tabIdsToClear.has(s.source.tabId))
    );
    setAnnotationsByHash((prev) => {
      const next: Record<string, Annotation[]> = {};
      for (const [hash, list] of Object.entries(prev)) {
        if (hashesToClear.has(hash)) {
          next[hash] = list.filter(
            (a) =>
              a.type !== "stash" ||
              a.interpretedGroupSize !== undefined ||
              !tabIdsToClear.has(
                stashes.find((s) => s.id === a.stashId)?.source.tabId ?? ""
              )
          );
        } else {
          next[hash] = list;
        }
      }
      return next;
    });
  }, [visibleTabIds, stashes, setAnnotationsByHash]);

  const handleCustomInterpret = useCallback(
    (prompt: string, visibleStashes: StashItem[]): string | null => {
      if (visibleStashes.length === 0 || !focusedTab) return null;
      const enrichedPrompt = buildCustomInterpretPrompt(
        prompt,
        visibleStashes.map((s) => ({
          id: s.id,
          fileName: s.source.fileName,
          page: s.source.page,
          text: s.text,
        })),
        settingsRef.current.targetLanguage
      );
      const { sessionId } = startSessionFromStashes(
        enrichedPrompt,
        visibleStashes,
        "custom"
      );

      // Persistence of the session and its PDF references is handled by the
      // debounced effects; avoid manual writes here to prevent clobbering.
      const stashIdsToRemove = new Set(visibleStashes.map((s) => s.id));
      const hashesToClear = new Set(
        visibleStashes.map((s) => s.source.fileHash)
      );

      setStashes((prev) => prev.filter((s) => !stashIdsToRemove.has(s.id)));
      setAnnotationsByHash((prev) => {
        const next: Record<string, Annotation[]> = {};
        for (const [hash, list] of Object.entries(prev)) {
          if (hashesToClear.has(hash)) {
            next[hash] = list.filter(
              (a) =>
                a.type !== "stash" ||
                a.interpretedGroupSize !== undefined ||
                !stashIdsToRemove.has(a.stashId ?? "")
            );
          } else {
            next[hash] = list;
          }
        }
        return next;
      });
      return sessionId;
    },
    [focusedTab, startSessionFromStashes, setAnnotationsByHash]
  );

  // 无选区自由提问：空 sources 的 custom 会话，经 anchorFileHash 锚定到
  // 创建时 focused tab 的文档（可见性过滤与持久化反查都认锚点）。
  // 不套 buildCustomInterpretPrompt 模板——没有片段可填，模板只会稀释问题；
  // action 复用 "custom"，Agent Tools 门控（action ∈ {explain, custom}）零改动放行。
  // 返回新会话 id 供面板直接切入 chatbox；无可锚定文档时返回 null。
  /** 视觉模型防御门控：UI 已隐藏入口，这里再挡一次（如旧会话追问链路）。 */
  const filterUserImages = useCallback(
    (images?: Uint8Array[]): Uint8Array[] | undefined => {
      if (!images?.length) return undefined;
      const { platformId, llm } = settingsRef.current;
      return modelSupportsVision(platformId, llm.model) ? images : undefined;
    },
    []
  );

  const handleFreeQuestion = useCallback(
    (prompt: string, images?: Uint8Array[]): string | null => {
      const trimmed = prompt.trim();
      const usableImages = filterUserImages(images);
      if ((!trimmed && !usableImages) || !focusedTab?.fileHash) return null;
      // 只发图无文本时用兜底 prompt，避免空 user 消息
      const effectivePrompt = trimmed || i18n.t("chat.askImageOnly");
      const { sessionId } = startSessionFromStashes(
        effectivePrompt,
        [],
        "custom",
        {
          fileHash: focusedTab.fileHash,
          fileName: focusedTab.fileName,
        },
        usableImages
      );
      // 自由提问不产生批注变更，锚定 hash 不会因 setAnnotationsByHash 标脏；
      // 不主动标脏则 persistDirtyHashes 永不写回该文件的 sessionIds，
      // 会话 JSON 虽已落盘但重开 PDF 后无人引用它，等于丢失。
      // （加载失败的 hash 不在 loadedFileHashes 中，persistDirtyHashes 仍会跳过，
      // 不会引入「空数据覆盖写回」。）
      dirtyHashesRef.current.add(focusedTab.fileHash);
      return sessionId;
    },
    [focusedTab, startSessionFromStashes, filterUserImages]
  );

  const handleSelectionAction = useCallback(
    (
      selection: SelectionState,
      action: SelectionAction,
      text: string
    ): string | null => {
      if (!focusedTab) return null;

      const newAnnotation = createAnnotation(
        action,
        text,
        selection.page,
        selection.pdfX,
        selection.pdfY,
        {
          fileHash: focusedTab.fileHash,
        }
      );
      setAnnotationsByHash((prev) => {
        const fileHash = focusedTab.fileHash;
        const list = prev[fileHash] || [];
        return { ...prev, [fileHash]: [...list, newAnnotation] };
      });

      if (action === "explain") {
        const sourceStash = createStashItem(
          {
            tabId: focusedTab.id,
            fileName: focusedTab.fileName,
            filePath: focusedTab.filePath,
            fileHash: focusedTab.fileHash,
            page: selection.page,
            pdfX: selection.pdfX,
            pdfY: selection.pdfY,
          },
          text
        );
        const prompt = buildSelectionPrompt(
          "explain",
          text,
          settingsRef.current.targetLanguage,
          {
            fileName: focusedTab.fileName,
            page: selection.page,
            evidenceId: `stash-${sourceStash.id}`,
          }
        );
        const { sessionId } = startSessionFromStashes(
          prompt,
          [sourceStash],
          action
        );

        // Link the annotation to the session; persistence is handled by debounced effects.
        setAnnotationsByHash((prev) => {
          const fileHash = focusedTab.fileHash;
          const list = prev[fileHash] || [];
          return {
            ...prev,
            [fileHash]: list.map((a) =>
              a.id === newAnnotation.id
                ? { ...a, stashId: sourceStash.id, sessionId }
                : a
            ),
          };
        });
        return sessionId;
      }
      return null;
    },
    [focusedTab, startSessionFromStashes, setAnnotationsByHash]
  );

  const handleFollowUp = useCallback(
    (sessionId: string, prompt: string, images?: Uint8Array[]) => {
      // Compute the updated session outside the state updater so the side effect
      // of starting a stream is not duplicated when React StrictMode double-
      // invokes updater functions in development.
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      // 流式中的会话不允许追问（面板入口已禁用，这里防御：否则新 loop 会与
      // 进行中的旧 loop 在同一 session 上交错写消息与流式状态）。
      if (!session || session.isStreaming) return;

      const trimmed = prompt.trim();
      const usableImages = filterUserImages(images);
      // 文本与图片全空时不发起追问（面板入口已禁用，这里防御）
      if (!trimmed && !usableImages) return;
      const effectivePrompt = trimmed || i18n.t("chat.askImageOnly");
      const withUserMessage = appendUserMessage(session, effectivePrompt);
      const streamingSession = startAssistantResponse(withUserMessage);

      // 用户图片在流启动前同步登记，agent loop 启动时落盘并回填引用
      if (usableImages) {
        pendingUserImagesRef.current.set(sessionId, usableImages);
      }

      setSessions((prev) => {
        // Guard against the session having been removed since we read the ref.
        if (!prev.some((s) => s.id === sessionId)) return prev;
        return prev.map((s) => (s.id === sessionId ? streamingSession : s));
      });

      if (streamingSession.streamingMessageId) {
        runSessionStream(streamingSession, streamingSession.streamingMessageId);
      }
    },
    [runSessionStream, filterUserImages, setSessions]
  );

  const handleInterruptSession = useCallback(
    (sessionId: string) => {
      const session = sessions.find((s) => s.id === sessionId);
      if (!session?.streamingMessageId) return;
      // Signal the agent loop to stop before starting the next round or tool.
      // abort 回调按 messageId 键控，用会话当前的 streamingMessageId 查找。
      agentLoopAbortRef.current.get(session.streamingMessageId)?.();
      streaming.abortPrefix(session.streamingMessageId);
      setSessions((prev) =>
        prev.map((s) =>
          s.id === sessionId
            ? { ...s, isStreaming: false, streamingMessageId: undefined }
            : s
        )
      );
    },
    [sessions, streaming, setSessions]
  );

  const handleSessionUpdate = useCallback(
    (updatedSession: InterpretationSession) => {
      setSessions((prev) =>
        prev.map((s) => (s.id === updatedSession.id ? updatedSession : s))
      );
    },
    [setSessions]
  );

  const handleAnnotationUpdate = useCallback(
    (id: string, patch: Partial<Omit<Annotation, "id">>) => {
      setAnnotationsByHash((prev) => {
        const next: Record<string, Annotation[]> = {};
        for (const [hash, list] of Object.entries(prev)) {
          next[hash] = list.map((a) => (a.id === id ? { ...a, ...patch } : a));
        }
        return next;
      });
    },
    [setAnnotationsByHash]
  );

  const handleAnnotationDelete = useCallback(
    async (id: string) => {
      let annotation: Annotation | undefined;
      for (const list of Object.values(annotationsByHash)) {
        annotation = list.find((a) => a.id === id);
        if (annotation) break;
      }
      const isInterpretedStash =
        annotation?.type === "stash" &&
        typeof annotation.interpretedGroupSize === "number";

      if (annotation && (annotation.type === "explain" || isInterpretedStash)) {
        const confirmed = await showConfirm(
          i18n.t("confirm.deleteTitle"),
          i18n.t("confirm.deleteExplainBody")
        );
        if (!confirmed) return;
        if (annotation.sessionId) {
          const sessionId = annotation.sessionId;
          // 流式进行中的会话先中止再删：否则 agent loop 仍会对已删除的会话
          // 收尾写 state/落盘，LLM 流也会空跑到结束（对齐 handleDeleteSession）。
          const linkedSession = sessions.find((s) => s.id === sessionId);
          if (linkedSession?.streamingMessageId) {
            handleInterruptSession(sessionId);
          }
          setSessions((prev) => deleteSession(prev, sessionId));
          // Explicitly delete the session file from disk (user-initiated delete)
          try {
            await deleteQueuedSession(sessionId);
          } catch (err) {
            error(`deleteSessionOnDisk failed: ${err}`);
          }
        }
      }
      setAnnotationsByHash((prev) => {
        const next: Record<string, Annotation[]> = {};
        for (const [hash, list] of Object.entries(prev)) {
          next[hash] = list.filter((a) => a.id !== id);
        }
        return next;
      });
    },
    [
      annotationsByHash,
      sessions,
      handleInterruptSession,
      setAnnotationsByHash,
      deleteQueuedSession,
      setSessions,
    ]
  );

  // 从右侧面板按 session 删除：中止进行中的流、删除会话（含磁盘文件），
  // 并连带删除 PDF 上关联该 session 的所有标记（explain 标记与已解读暂存
  // 标记都带 sessionId），保证面板与页面两处一致。
  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      const session = sessions.find((s) => s.id === sessionId);
      if (!session) return;
      const confirmed = await showConfirm(
        i18n.t("confirm.deleteTitle"),
        i18n.t("confirm.deleteSessionBody")
      );
      if (!confirmed) return;
      if (session.streamingMessageId) {
        handleInterruptSession(sessionId);
      }
      setSessions((prev) => deleteSession(prev, sessionId));
      try {
        await deleteQueuedSession(sessionId);
      } catch (err) {
        error(`deleteSessionOnDisk failed: ${err}`);
      }
      setAnnotationsByHash((prev) => {
        const next: Record<string, Annotation[]> = {};
        for (const [hash, list] of Object.entries(prev)) {
          next[hash] = list.filter((a) => a.sessionId !== sessionId);
        }
        return next;
      });
    },
    [
      sessions,
      handleInterruptSession,
      setAnnotationsByHash,
      deleteQueuedSession,
      setSessions,
    ]
  );

  // 重新解读：沿用旧会话的来源片段与首条请求另起新会话并立即开始流式；
  // 旧会话删除（含磁盘），关联标记重新指向新会话，列表摘要沿用。
  // 流式中的会话不允许重跑（入口已禁用，这里防御）。
  const handleReinterpretSession = useCallback(
    (sessionId: string): string | null => {
      const session = sessions.find((s) => s.id === sessionId);
      if (!session || session.isStreaming) return null;
      const firstUser = session.messages.find((m) => m.role === "user");
      if (!firstUser) return null;

      const { sessionId: newSessionId } = startSessionFromStashes(
        firstUser.content,
        session.sources,
        session.action ?? "explain"
      );

      setSessions((prev) => {
        const removed = deleteSession(prev, sessionId);
        if (!session.summary) return removed;
        return removed.map((s) =>
          s.id === newSessionId ? { ...s, summary: session.summary } : s
        );
      });
      void deleteQueuedSession(sessionId);
      setAnnotationsByHash((prev) => {
        const next: Record<string, Annotation[]> = {};
        for (const [hash, list] of Object.entries(prev)) {
          next[hash] = list.map((a) =>
            a.sessionId === sessionId ? { ...a, sessionId: newSessionId } : a
          );
        }
        return next;
      });
      return newSessionId;
    },
    [
      sessions,
      startSessionFromStashes,
      setAnnotationsByHash,
      deleteQueuedSession,
      setSessions,
    ]
  );

  // When a tab is closed, abort its streaming sessions but KEEP the sessions
  // and annotations in state (and on disk) so they can be restored when the
  // PDF is reopened. Only streaming is interrupted; no data is deleted.
  // 关联判定除 sources.tabId 外还认 anchorFileHash：无选区自由提问会话
  // （空 sources）只靠锚点归属文档，不关流会让它在 tab 关闭后空跑到底。
  const abortSessionsForTab = useCallback(
    (tabId: string, fileHash: string, _openTabIds: string[]) => {
      sessions.forEach((session) => {
        const associated =
          session.sources.some((item) => item.source.tabId === tabId) ||
          session.anchorFileHash === fileHash;
        if (!associated) return;

        if (session.streamingMessageId) {
          handleInterruptSession(session.id);
        }
      });
    },
    [sessions, handleInterruptSession]
  );

  const handleUpdateStash = useCallback(
    (id: string, text: string) => {
      setStashes((prev) => updateStash(prev, id, text));
      setAnnotationsByHash((prev) => {
        const next: Record<string, Annotation[]> = {};
        for (const [hash, list] of Object.entries(prev)) {
          next[hash] = list.map((a) => (a.stashId === id ? { ...a, text } : a));
        }
        return next;
      });
    },
    [setAnnotationsByHash]
  );

  // 返回对象用 useMemo 固定引用：流式输出期间 sessions 高频变化，
  // 若每次渲染都返回新对象，App 层依赖 persistence 的回调会全部重建，
  // 击穿 PdfViewer / PdfPage 的 memo（成员本身都已是 useCallback/useMemo）。
  return useMemo(
    () => ({
      annotations,
      visibleTabAnnotations,
      annotationsByHash,
      setAnnotations,
      stashes,
      setStashes,
      sessions,
      setSessions,
      visibleTabStashes,
      visibleTabSessions,
      focusedTabStashes,
      focusedTabSessions,
      handleAddToStash,
      handleAddComment,
      handleRemoveStash,
      handleClearStashes,
      handleCustomInterpret,
      handleFreeQuestion,
      handleSelectionAction,
      handleFollowUp,
      handleInterruptSession,
      handleSessionUpdate,
      handleAnnotationUpdate,
      handleAnnotationDelete,
      handleDeleteSession,
      handleReinterpretSession,
      handleUpdateStash,
      findSessionIdByAnnotationId,
      abortSessionsForTab,
      flushPendingSaves,
    }),
    [
      annotations,
      visibleTabAnnotations,
      annotationsByHash,
      setAnnotations,
      stashes,
      sessions,
      setSessions,
      visibleTabStashes,
      visibleTabSessions,
      focusedTabStashes,
      focusedTabSessions,
      handleAddToStash,
      handleAddComment,
      handleRemoveStash,
      handleClearStashes,
      handleCustomInterpret,
      handleFreeQuestion,
      handleSelectionAction,
      handleFollowUp,
      handleInterruptSession,
      handleSessionUpdate,
      handleAnnotationUpdate,
      handleAnnotationDelete,
      handleDeleteSession,
      handleReinterpretSession,
      handleUpdateStash,
      findSessionIdByAnnotationId,
      abortSessionsForTab,
      flushPendingSaves,
    ]
  );
}
