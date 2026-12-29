import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRef } from "react";
import {
  render,
  screen,
  waitFor,
  fireEvent,
  act,
} from "@testing-library/react";
import PdfViewer, {
  computeContinuousScrollTop,
  JUMP_TARGET_TOP_MARGIN,
  PageViewportInfo,
  type PdfViewerHandle,
} from "./PdfViewer";
import { invoke } from "@tauri-apps/api/core";
import { DEFAULT_SETTINGS } from "../services/settings";

// --- Helpers for computeContinuousScrollTop unit tests ---

function makeElement(rect: Partial<DOMRect>): HTMLDivElement {
  return {
    getBoundingClientRect: () =>
      ({
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
        toJSON: () => "",
        ...rect,
      }) as DOMRect,
  } as HTMLDivElement;
}

function makeContainer(
  rect: Partial<DOMRect>,
  scrollTop: number
): HTMLDivElement {
  return {
    getBoundingClientRect: () =>
      ({
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
        toJSON: () => "",
        ...rect,
      }) as DOMRect,
    scrollTop,
  } as HTMLDivElement;
}

// --- Mock pdfjs-dist worker URL import and module ---

vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({
  default: "/mock-pdf-worker.js",
}));

const mockGetDocument = vi.hoisted(() => vi.fn());

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: { workerSrc: "" },
  getDocument: mockGetDocument,
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

// --- Component integration test setup ---

const SCALE = 1.5;
const PAGE_HEIGHTS = [200, 250, 300, 350, 400, 450, 500, 550, 600, 650];
const NUM_PAGES = PAGE_HEIGHTS.length;
const PAGE_SPACING = 24;

function createMockPdf() {
  return {
    numPages: NUM_PAGES,
    getOutline: vi.fn(() => Promise.resolve([])),
    getPage: vi.fn(async (pageNum: number) => {
      const height = PAGE_HEIGHTS[pageNum - 1] ?? 300;
      return {
        // Honor the requested scale: outline dest resolution converts with a
        // scale=1 viewport while the viewer layout uses the live scale.
        getViewport: ({ scale = 1 }: { scale?: number } = {}) => ({
          width: 200 * scale,
          height: height * scale,
          scale,
          convertToViewportPoint: (x: number, y: number) => [
            x * scale,
            y * scale,
          ],
        }),
        render: () => ({ promise: Promise.resolve() }),
        getTextContent: () => Promise.resolve({ items: [] }),
        getAnnotations: () => Promise.resolve([]),
      };
    }),
    destroy: vi.fn(),
  };
}

function expectedScrollTopForPage(targetPage: number): number {
  let top = 0;
  for (let i = 1; i < targetPage; i++) {
    top += PAGE_HEIGHTS[i - 1] * SCALE + PAGE_SPACING;
  }
  return top;
}

/**
 * Wait until the viewport preload batch has been committed, observable via
 * each page wrapper's controlled inline height (400px placeholder before).
 * goToPage reads pageViewportsRef synchronously: if Enter is pressed before
 * the batch lands, computeContinuousScrollTop falls back to DOM geometry,
 * which is all zeros in jsdom and scrolls to top 0 (flaky on loaded CI
 * runners). The ref-sync effect flushes in the same commit as the heights,
 * so seeing them guarantees the jump math will use viewport accumulation.
 */
async function waitForViewportsReady(container: HTMLElement): Promise<void> {
  await waitFor(() => {
    for (let p = 1; p <= NUM_PAGES; p++) {
      const wrapper = container.querySelector<HTMLElement>(
        `.pdf-page-wrapper[data-page="${p}"]`
      );
      const expected = `${PAGE_HEIGHTS[p - 1] * SCALE}px`;
      if (!wrapper || wrapper.style.height !== expected) {
        throw new Error(`page ${p} viewport not ready yet`);
      }
    }
  });
}

describe("computeContinuousScrollTop", () => {
  it("uses DOM geometry when the target wrapper is available and viewport data is incomplete", () => {
    // Container border-box top is at viewport y=100, content area starts at y=124 (padding-top 24).
    const container = makeContainer({ top: 100 }, 500);
    // Target wrapper top is at viewport y=224.
    // At scrollTop=500, its top relative to content origin is
    // (224 - 100 + 500 - 24) = 600.
    const target = makeElement({ top: 224 });

    const top = computeContinuousScrollTop(
      3,
      container,
      () => target,
      new Map<number, PageViewportInfo>(),
      SCALE
    );

    expect(top).toBe(600);
  });

  it("falls back to viewport accumulation when the wrapper is not yet available", () => {
    const container = makeContainer({ top: 0 }, 0);
    const viewports = new Map<number, PageViewportInfo>([
      [1, { width: 100, height: 200, scale: 1 }],
      [2, { width: 100, height: 250, scale: 1 }],
    ]);

    // Page 3 top = (page1 height + spacing) + (page2 height + spacing)
    //            = (200 + 24) + (250 + 24) = 498
    const top = computeContinuousScrollTop(
      3,
      container,
      () => null,
      viewports,
      1
    );

    expect(top).toBe(498);
  });

  it("rescales stale-scale entries to the live scale when accumulating", () => {
    const container = makeContainer({ top: 0 }, 0);
    // Entries were computed at scale 1; the live scale is now 2, and the DOM
    // renders pages rescaled to 2x — the accumulation must match.
    const viewports = new Map<number, PageViewportInfo>([
      [1, { width: 100, height: 200, scale: 1 }],
      [2, { width: 100, height: 250, scale: 1 }],
    ]);

    // Page 3 top = (200*2 + 24) + (250*2 + 24) = 424 + 524 = 948
    const top = computeContinuousScrollTop(
      3,
      container,
      () => null,
      viewports,
      2
    );

    expect(top).toBe(948);
  });

  it("returns 0 for the first page", () => {
    const container = makeContainer({ top: 100 }, 0);
    const first = makeElement({ top: 124 });

    const top = computeContinuousScrollTop(
      1,
      container,
      () => first,
      new Map<number, PageViewportInfo>(),
      SCALE
    );

    expect(top).toBe(0);
  });

  it("is independent of the wrapper's offsetParent", () => {
    // Simulate a wrapper whose offsetTop is wrong (relative to body, not container),
    // but getBoundingClientRect is correct. This was the root cause of the original bug.
    const container = makeContainer({ top: 300 }, 0);
    const target = makeElement({ top: 324 });
    Object.defineProperty(target, "offsetTop", {
      value: 900, // wrong, would be relative to body
      configurable: true,
    });

    const top = computeContinuousScrollTop(
      2,
      container,
      () => target,
      new Map<number, PageViewportInfo>(),
      SCALE
    );

    expect(top).toBe(0);
  });

  it("prefers authoritative viewport sizes over incomplete DOM geometry", () => {
    // This is the regression case for the continuous-mode page jump bug:
    // the target wrapper exists in the DOM, but earlier pages have not finished
    // sizing themselves, so getBoundingClientRect reports an inaccurate position.
    const viewports = new Map<number, PageViewportInfo>([
      [1, { width: 100, height: 200, scale: 1 }],
      [2, { width: 100, height: 250, scale: 1 }],
      [3, { width: 100, height: 300, scale: 1 }],
    ]);

    const container = makeContainer({ top: 100 }, 0);
    // The DOM thinks earlier pages are only 50px tall (placeholders), so page 3
    // appears at y=100 + 24 + 50 + 24 + 50 + 24 = 272. The correct position based
    // on viewports is y=100 + 24 + 200 + 24 + 250 + 24 = 622.
    const target = makeElement({ top: 272, height: 300 });

    const top = computeContinuousScrollTop(
      3,
      container,
      () => target,
      viewports,
      1
    );

    // scrollTop should align page 3 at the top: (200+24) + (250+24) = 498
    expect(top).toBe(498);
  });
});

describe("PdfViewer continuous mode page jump", () => {
  let scrollToSpy: ReturnType<typeof vi.spyOn>;
  let originalScrollToRef: unknown;
  let originalScrollTopDescriptor: PropertyDescriptor | undefined;
  const scrollTops = new WeakMap<Element, number>();

  beforeEach(() => {
    vi.mocked(invoke).mockResolvedValue([1, 2, 3]);

    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(createMockPdf()),
    });

    // jsdom does not implement scrollTop/scrollTo consistently, so we install
    // our own scrollTop storage and a scrollTo mock that writes into it.
    originalScrollTopDescriptor = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "scrollTop"
    );
    Object.defineProperty(Element.prototype, "scrollTop", {
      get: function (this: Element) {
        return scrollTops.get(this) ?? 0;
      },
      set: function (this: Element, value: number) {
        scrollTops.set(this, value);
      },
      configurable: true,
    });

    const originalScrollTo = (Element.prototype as any).scrollTo;
    (Element.prototype as any).scrollTo = vi.fn(function (
      this: Element,
      options: ScrollToOptions | number
    ) {
      const top = typeof options === "number" ? options : (options?.top ?? 0);
      this.scrollTop = top;
    });
    scrollToSpy = vi.spyOn(Element.prototype, "scrollTo" as any);
    originalScrollToRef = originalScrollTo;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalScrollToRef !== undefined) {
      (Element.prototype as any).scrollTo = originalScrollToRef;
    }
    if (originalScrollTopDescriptor) {
      Object.defineProperty(
        Element.prototype,
        "scrollTop",
        originalScrollTopDescriptor
      );
    }
    scrollTops.delete(document.body);
  });

  it("jumps to the requested page and scrolls to the correct position", async () => {
    const { container } = render(
      <PdfViewer filePath="/fake/test.pdf" settings={DEFAULT_SETTINGS} />
    );

    // Wait until the viewer has loaded the PDF and viewports are ready.
    const pageInput = await waitFor<HTMLButtonElement>(() => {
      const input = screen.getByLabelText("页码") as HTMLButtonElement;
      if (!input || input.disabled) {
        throw new Error("page input not ready yet");
      }
      return input;
    });
    await waitForViewportsReady(container);

    expect(pageInput.textContent).toBe("1");

    const targetPage = 5;

    // Simulate the user opening the jump panel, typing a page number and
    // pressing Enter.
    fireEvent.click(pageInput);
    const jumpInput = screen.getByLabelText("跳转到页");
    fireEvent.change(jumpInput, { target: { value: String(targetPage) } });
    fireEvent.keyDown(jumpInput, { key: "Enter", code: "Enter" });

    // Wait for the jump to be processed (smooth scroll is mocked, but the
    // component still holds a jump lock for a short period).
    await waitFor(() => {
      expect(pageInput.textContent).toBe(String(targetPage));
    });

    // Verify the displayed page number matches the requested page.
    expect(pageInput.textContent).toBe(String(targetPage));

    // Verify the container was scrolled to the exact position that puts the
    // target page at the top of the viewport.
    const canvasContainer = container.querySelector(
      ".pdf-canvas-container.continuous"
    );
    expect(canvasContainer).not.toBeNull();
    expect(scrollToSpy).toHaveBeenCalled();
    expect(canvasContainer!.scrollTop).toBe(
      expectedScrollTopForPage(targetPage)
    );
  });

  it("fits page width to container when fit-to-width button is clicked", async () => {
    const { container } = render(
      <PdfViewer filePath="/fake/test.pdf" settings={DEFAULT_SETTINGS} />
    );

    // Wait until the viewer has loaded the PDF and viewports are ready.
    await waitFor<HTMLButtonElement>(() => {
      const input = screen.getByLabelText("页码") as HTMLButtonElement;
      if (!input || input.disabled) {
        throw new Error("page input not ready yet");
      }
      return input;
    });

    const scaleInput = await waitFor<HTMLInputElement>(() => {
      const input = screen.getByLabelText("缩放比例") as HTMLInputElement;
      if (!input || input.disabled) {
        throw new Error("scale input not ready yet");
      }
      return input;
    });
    expect(scaleInput.value).toBe("150%");

    // Provide a stable container width for the fit calculation.
    const canvasContainer = container.querySelector(
      ".pdf-canvas-container.continuous"
    ) as HTMLDivElement;
    expect(canvasContainer).not.toBeNull();
    Object.defineProperty(canvasContainer, "clientWidth", {
      value: 400,
      configurable: true,
    });
    vi.spyOn(window, "getComputedStyle").mockReturnValue({
      paddingLeft: "24px",
    } as CSSStyleDeclaration);

    const fitButton = screen.getByLabelText("适合宽度");
    fireEvent.click(fitButton);

    // newScale = (400 - 24 * 2) / (200 * 1.5 / 1.5) = 352 / 200 = 1.76
    await waitFor(() => {
      expect(scaleInput.value).toBe("176%");
    });
  });

  it("turns pages with prev/next buttons in continuous mode", async () => {
    const { container } = render(
      <PdfViewer filePath="/fake/test.pdf" settings={DEFAULT_SETTINGS} />
    );

    const pageInput = await waitFor<HTMLButtonElement>(() => {
      const input = screen.getByLabelText("页码") as HTMLButtonElement;
      if (!input || input.disabled) {
        throw new Error("page input not ready yet");
      }
      return input;
    });
    // Same gate as the page-jump test: the assertions below check exact
    // scrollTop values, which require the viewport batch to be committed.
    await waitForViewportsReady(container);

    expect(pageInput.textContent).toBe("1");

    const nextButton = container.querySelector(
      '.pdf-controls-center button[aria-label^="下一页"]'
    ) as HTMLButtonElement;
    const prevButton = container.querySelector(
      '.pdf-controls-center button[aria-label^="上一页"]'
    ) as HTMLButtonElement;
    expect(nextButton).not.toBeNull();
    expect(prevButton).not.toBeNull();

    fireEvent.click(nextButton);
    await waitFor(() => {
      expect(pageInput.textContent).toBe("2");
    });

    const canvasContainer = container.querySelector(
      ".pdf-canvas-container.continuous"
    );
    expect(canvasContainer).not.toBeNull();
    expect(canvasContainer!.scrollTop).toBe(expectedScrollTopForPage(2));

    fireEvent.click(prevButton);
    await waitFor(() => {
      expect(pageInput.textContent).toBe("1");
    });
    expect(canvasContainer!.scrollTop).toBe(expectedScrollTopForPage(1));
  });

  it("keeps page number stable while rapidly scrolling back and forth", async () => {
    const CONTAINER_PADDING_TOP = 24;
    const CONTAINER_HEIGHT = 300;

    const { container } = render(
      <PdfViewer filePath="/fake/test.pdf" settings={DEFAULT_SETTINGS} />
    );

    const pageInput = await waitFor<HTMLButtonElement>(() => {
      const input = screen.getByLabelText("页码") as HTMLButtonElement;
      if (!input || input.disabled) {
        throw new Error("page input not ready yet");
      }
      return input;
    });

    const canvasContainer = container.querySelector(
      ".pdf-canvas-container.continuous"
    ) as HTMLDivElement;
    expect(canvasContainer).not.toBeNull();

    const wrappers = Array.from(
      container.querySelectorAll(".pdf-page-wrapper")
    ) as HTMLDivElement[];
    expect(wrappers.length).toBe(NUM_PAGES);

    // Execute RAF callbacks synchronously so we can fire many scroll events
    // in sequence without waiting for real animation frames.
    const originalRAF = globalThis.requestAnimationFrame;
    const rafCallbacks: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    };
    const flushRaf = () => {
      const pending = rafCallbacks.splice(0, rafCallbacks.length);
      pending.forEach((cb) => cb(performance.now()));
    };

    vi.useFakeTimers();

    // Mock container geometry once.
    vi.spyOn(canvasContainer, "getBoundingClientRect").mockReturnValue({
      top: 0,
      left: 0,
      right: 400,
      bottom: CONTAINER_HEIGHT,
      width: 400,
      height: CONTAINER_HEIGHT,
      x: 0,
      y: 0,
      toJSON: () => "",
    } as DOMRect);

    // Helper to update wrapper geometry for a given scrollTop.
    const applyScrollTop = (scrollTop: number) => {
      canvasContainer.scrollTop = scrollTop;
      wrappers.forEach((wrapper) => {
        const page = parseInt(wrapper.getAttribute("data-page")!, 10);
        const height = PAGE_HEIGHTS[page - 1] * SCALE;
        const top =
          CONTAINER_PADDING_TOP - scrollTop + expectedScrollTopForPage(page);
        vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue({
          top,
          left: 0,
          right: 200 * SCALE,
          bottom: top + height,
          width: 200 * SCALE,
          height,
          x: 0,
          y: top,
          toJSON: () => "",
        } as DOMRect);
      });
    };

    // Rapidly scroll past page 5, then back to page 3, simulating a user
    // dragging the scrollbar back and forth. The debounced handler should
    // only sync the page after scrolling pauses, using the latest position.
    applyScrollTop(expectedScrollTopForPage(5));
    fireEvent.scroll(canvasContainer);

    applyScrollTop(expectedScrollTopForPage(4));
    fireEvent.scroll(canvasContainer);

    applyScrollTop(expectedScrollTopForPage(6));
    fireEvent.scroll(canvasContainer);

    applyScrollTop(expectedScrollTopForPage(3));
    fireEvent.scroll(canvasContainer);

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    act(flushRaf);

    expect(pageInput.textContent).toBe("3");

    vi.useRealTimers();
    globalThis.requestAnimationFrame = originalRAF;
  });

  // 回归：300ms 内连续两次跳页时，旧跳转注册的 scroll 监听器/定时器必须先
  // 清理——否则旧闭包会以第一次跳转的目标页配上当前 scrollTop 上报过期
  // 状态，污染 tab 记录（切回 tab 时会被拉回旧页）。
  it("快速连续两次跳页：旧跳转的残留监听器不上报过期页码", async () => {
    const onStateChange = vi.fn();
    const { container } = render(
      <PdfViewer
        filePath="/fake/test.pdf"
        settings={DEFAULT_SETTINGS}
        onStateChange={onStateChange}
      />
    );

    const pageInput = await waitFor<HTMLButtonElement>(() => {
      const input = screen.getByLabelText("页码") as HTMLButtonElement;
      if (!input || input.disabled) {
        throw new Error("page input not ready yet");
      }
      return input;
    });
    await waitForViewportsReady(container);

    const canvasContainer = container.querySelector(
      ".pdf-canvas-container.continuous"
    ) as HTMLDivElement;
    expect(canvasContainer).not.toBeNull();

    vi.useFakeTimers();

    const jumpTo = (page: number) => {
      fireEvent.click(pageInput);
      const jumpInput = screen.getByLabelText("跳转到页");
      fireEvent.change(jumpInput, { target: { value: String(page) } });
      fireEvent.keyDown(jumpInput, { key: "Enter", code: "Enter" });
    };

    // 300ms 内连续跳两次：先跳 5，紧接着跳 3。
    jumpTo(5);
    jumpTo(3);
    expect(canvasContainer.scrollTop).toBe(expectedScrollTopForPage(3));

    // 第二次跳转后的 scroll 事件会喂给残留的第一次跳转监听器（若有）。
    fireEvent.scroll(canvasContainer);
    await act(async () => {
      vi.advanceTimersByTime(500);
    });

    // 带 scrollTop 的上报只可能来自跳转收尾/滚动同步；残留的旧监听器会以
    // pageNum=5 配上第二次跳转后的 scrollTop 上报错配状态。
    const staleReport = onStateChange.mock.calls.some(
      ([state]) =>
        state.pageNum === 5 && state.scrollTop === expectedScrollTopForPage(3)
    );
    expect(staleReport).toBe(false);

    vi.useRealTimers();
  });

  it("在已可见目标处连续精确跳转后仍释放滚动页码同步锁", async () => {
    const ref = createRef<PdfViewerHandle>();
    const { container } = render(
      <PdfViewer
        ref={ref}
        filePath="/fake/test.pdf"
        settings={DEFAULT_SETTINGS}
      />
    );

    const pageInput = await waitFor<HTMLButtonElement>(() => {
      const input = screen.getByLabelText("页码") as HTMLButtonElement;
      if (!input || input.disabled) throw new Error("page input not ready yet");
      return input;
    });
    await waitForViewportsReady(container);

    const canvasContainer = container.querySelector(
      ".pdf-canvas-container.continuous"
    ) as HTMLDivElement;
    Object.defineProperty(canvasContainer, "clientHeight", {
      value: 800,
      configurable: true,
    });
    vi.spyOn(canvasContainer, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 800,
      left: 0,
      right: 400,
      width: 400,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => "",
    } as DOMRect);

    vi.useFakeTimers();
    const expectedTargetTop =
      expectedScrollTopForPage(5) + 200 * SCALE - JUMP_TARGET_TOP_MARGIN;
    act(() => ref.current!.goToPage(5, 200));
    expect(canvasContainer.scrollTop).toBe(expectedTargetTop);
    // 第二次目标恰好位于视口舒适区上沿，会走「不滚动」提前返回分支；
    // 它不能取消第一次跳转的解锁定时器后把锁留在 true。
    act(() => ref.current!.goToPage(5, 200));
    await act(async () => {
      vi.advanceTimersByTime(500);
    });

    canvasContainer.scrollTop = 0;
    const wrappers = Array.from(
      container.querySelectorAll<HTMLDivElement>(".pdf-page-wrapper")
    );
    wrappers.forEach((wrapper, index) => {
      const page = index + 1;
      const top = 24 + expectedScrollTopForPage(page);
      const height = PAGE_HEIGHTS[index] * SCALE;
      vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue({
        top,
        bottom: top + height,
        left: 0,
        right: 300,
        width: 300,
        height,
        x: 0,
        y: top,
        toJSON: () => "",
      } as DOMRect);
    });
    fireEvent.scroll(canvasContainer);
    await act(async () => {
      vi.advanceTimersByTime(500);
    });

    expect(pageInput.textContent).toBe("1");
  });

  it("opens the search bar with Ctrl+F and starts from the current page", async () => {
    const mockPdfWithText = {
      numPages: NUM_PAGES,
      getOutline: vi.fn(() => Promise.resolve([])),
      getPageIndex: vi.fn(() => Promise.resolve(0)),
      destroy: vi.fn(),
      getPage: vi.fn(async (pageNum: number) => {
        const height = PAGE_HEIGHTS[pageNum - 1] ?? 300;
        const viewport = {
          width: 200 * SCALE,
          height: height * SCALE,
          scale: SCALE,
          convertToViewportPoint: (x: number, y: number) => [
            x * SCALE,
            y * SCALE,
          ],
        };
        return {
          getViewport: () => viewport,
          render: () => ({ promise: Promise.resolve() }),
          getTextContent: () =>
            Promise.resolve({
              items: [
                {
                  str:
                    pageNum === 2 || pageNum === 4
                      ? "searchable term"
                      : "other text",
                  dir: "ltr",
                  width: 80,
                  height: 12,
                  transform: [12, 0, 0, 12, 10, 20],
                  fontName: "g_d0_f1",
                },
              ],
            }),
          getAnnotations: () => Promise.resolve([]),
        };
      }),
    };

    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(mockPdfWithText),
    });

    render(<PdfViewer filePath="/fake/test.pdf" settings={DEFAULT_SETTINGS} />);

    const pageInput = await waitFor<HTMLButtonElement>(() => {
      const input = screen.getByLabelText("页码") as HTMLButtonElement;
      if (!input || input.disabled) {
        throw new Error("page input not ready yet");
      }
      return input;
    });

    // Navigate to page 3 first.
    fireEvent.click(pageInput);
    const jumpInput = screen.getByLabelText("跳转到页");
    fireEvent.change(jumpInput, { target: { value: "3" } });
    fireEvent.keyDown(jumpInput, { key: "Enter", code: "Enter" });
    await waitFor(() => {
      expect(pageInput.textContent).toBe("3");
    });

    fireEvent.keyDown(window, { key: "f", code: "KeyF", ctrlKey: true });

    const searchInput = await waitFor(() =>
      screen.getByLabelText("搜索 PDF 内容")
    );
    expect(searchInput).toBeInTheDocument();

    fireEvent.change(searchInput, { target: { value: "searchable" } });

    // There are matches on pages 2 and 4. Starting from page 3, the first
    // match should be on page 4 (the second match in document order).
    await waitFor(() => {
      expect(screen.getByText(/第 2 \/ 共 2 个/)).toBeInTheDocument();
    });
  });

  it("opens the outline sidebar and renders outline items", async () => {
    const outlineItems = [
      {
        title: "Section 1",
        dest: [null, { name: "XYZ" }, 0, 0, 0],
        url: null,
        items: [],
      },
      {
        title: "Section 2",
        dest: [null, { name: "XYZ" }, 0, 0, 0],
        url: null,
        items: [],
      },
    ];

    const mockPdfWithOutline = {
      ...createMockPdf(),
      getOutline: vi.fn(() => Promise.resolve(outlineItems)),
    };

    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(mockPdfWithOutline),
    });

    render(<PdfViewer filePath="/fake/test.pdf" settings={DEFAULT_SETTINGS} />);

    await waitFor<HTMLButtonElement>(() => {
      const input = screen.getByLabelText("页码") as HTMLButtonElement;
      if (!input || input.disabled) {
        throw new Error("page input not ready yet");
      }
      return input;
    });

    const outlineButton = screen.getByLabelText("目录");
    expect(outlineButton).not.toBeDisabled();

    fireEvent.click(outlineButton);

    await waitFor(() => {
      expect(screen.getByText("Section 1")).toBeInTheDocument();
      expect(screen.getByText("Section 2")).toBeInTheDocument();
    });
  });

  it("resizes the outline sidebar by dragging and clamps its width", async () => {
    const mockPdfWithOutline = {
      ...createMockPdf(),
      getOutline: vi.fn(() =>
        Promise.resolve([
          {
            title: "Section 1",
            dest: [null, { name: "XYZ" }, 0, 0, 0],
            url: null,
            items: [],
          },
        ])
      ),
    };
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(mockPdfWithOutline),
    });

    const { container } = render(
      <PdfViewer filePath="/fake/test.pdf" settings={DEFAULT_SETTINGS} />
    );
    await waitFor(() => {
      expect(screen.getByLabelText("目录")).not.toBeDisabled();
    });
    fireEvent.click(screen.getByLabelText("目录"));

    const sidebar = container.querySelector<HTMLElement>(
      ".pdf-outline-sidebar"
    )!;
    const viewerBody =
      container.querySelector<HTMLElement>(".pdf-viewer-body")!;
    const resizer = container.querySelector<HTMLElement>(
      ".pdf-outline-resizer"
    )!;
    expect(sidebar.style.width).toBe("240px");
    vi.spyOn(viewerBody, "getBoundingClientRect").mockReturnValue({
      width: 800,
    } as DOMRect);

    fireEvent.mouseDown(resizer, { clientX: 240, clientY: 100 });
    expect(document.body.style.cursor).toBe("col-resize");
    expect(document.body.style.userSelect).toBe("none");

    fireEvent.mouseMove(window, { clientX: 340, clientY: 100 });
    expect(sidebar.style.width).toBe("340px");

    fireEvent.mouseMove(window, { clientX: 1000, clientY: 100 });
    expect(sidebar.style.width).toBe("560px");

    fireEvent.mouseMove(window, { clientX: -1000, clientY: 100 });
    expect(sidebar.style.width).toBe("160px");

    fireEvent.mouseUp(window);
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
  });

  it("jumps to the outline destination's exact Y position, not just the page top", async () => {
    // dest 为 XYZ 形态，带用户空间 Y=400；mock 的 scale=1 viewport 转换后
    // pdfY 同为 400，跳转应滚到「页首 + 400 × live scale − 上方留白」。
    const DEST_USER_Y = 400;
    const outlineItems = [
      {
        title: "Deep Section",
        dest: [{ num: 5, gen: 0 }, { name: "XYZ" }, 0, DEST_USER_Y, 0],
        url: null,
        items: [],
      },
    ];

    const mockPdfWithOutline = {
      ...createMockPdf(),
      getOutline: vi.fn(() => Promise.resolve(outlineItems)),
      getPageIndex: vi.fn(() => Promise.resolve(4)), // → 第 5 页
    };

    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(mockPdfWithOutline),
    });

    const { container } = render(
      <PdfViewer filePath="/fake/test.pdf" settings={DEFAULT_SETTINGS} />
    );

    const pageInput = await waitFor<HTMLButtonElement>(() => {
      const input = screen.getByLabelText("页码") as HTMLButtonElement;
      if (!input || input.disabled) {
        throw new Error("page input not ready yet");
      }
      return input;
    });
    await waitForViewportsReady(container);

    fireEvent.click(screen.getByLabelText("目录"));
    fireEvent.click(await screen.findByText("Deep Section"));

    const canvasContainer = container.querySelector(
      ".pdf-canvas-container.continuous"
    ) as HTMLDivElement;
    expect(canvasContainer).not.toBeNull();

    await waitFor(() => {
      expect(canvasContainer.scrollTop).toBe(
        expectedScrollTopForPage(5) +
          DEST_USER_Y * SCALE -
          JUMP_TARGET_TOP_MARGIN
      );
    });
    expect(pageInput.textContent).toBe("5");
  });

  it("uses both XYZ coordinates when jumping to a rotated outline destination", async () => {
    const DEST_LEFT = 120;
    const DEST_USER_Y = 400;
    const outlineItems = [
      {
        title: "Rotated Section",
        dest: [{ num: 5, gen: 0 }, { name: "XYZ" }, DEST_LEFT, DEST_USER_Y, 0],
        url: null,
        items: [],
      },
    ];
    const basePdf = createMockPdf();
    const getPage = basePdf.getPage;
    const mockPdfWithOutline = {
      ...basePdf,
      getOutline: vi.fn(() => Promise.resolve(outlineItems)),
      getPageIndex: vi.fn(() => Promise.resolve(4)),
      getPage: vi.fn(async (pageNum: number) => {
        const page = await getPage(pageNum);
        return {
          ...page,
          getViewport: ({ scale = 1 }: { scale?: number } = {}) => ({
            ...page.getViewport({ scale }),
            // 90° 旋转：viewport X 来自 user-space Y，viewport Y 来自 X。
            convertToViewportPoint: (x: number, y: number) => [
              y * scale,
              x * scale,
            ],
          }),
        };
      }),
    };
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(mockPdfWithOutline),
    });

    const { container } = render(
      <PdfViewer filePath="/fake/test.pdf" settings={DEFAULT_SETTINGS} />
    );
    const pageInput = await waitFor<HTMLButtonElement>(() => {
      const input = screen.getByLabelText("页码") as HTMLButtonElement;
      if (!input || input.disabled) throw new Error("page input not ready yet");
      return input;
    });
    await waitForViewportsReady(container);

    fireEvent.click(screen.getByLabelText("目录"));
    fireEvent.click(await screen.findByText("Rotated Section"));

    const canvasContainer = container.querySelector(
      ".pdf-canvas-container.continuous"
    ) as HTMLDivElement;
    await waitFor(() => {
      expect(canvasContainer.scrollTop).toBe(
        expectedScrollTopForPage(5) + DEST_LEFT * SCALE - JUMP_TARGET_TOP_MARGIN
      );
    });
    expect(pageInput.textContent).toBe("5");
  });

  it("does not scroll when the jump target is already inside the viewport", async () => {
    // dest 指向第 1 页中部（pdfY=200 → live 坐标 300px），容器高 800px：
    // 目标已在视口舒适区内，跳转应只更新页码、不触发滚动。
    const outlineItems = [
      {
        title: "Top Section",
        dest: [{ num: 1, gen: 0 }, { name: "XYZ" }, 0, 200, 0],
        url: null,
        items: [],
      },
    ];

    const mockPdfWithOutline = {
      ...createMockPdf(),
      getOutline: vi.fn(() => Promise.resolve(outlineItems)),
      getPageIndex: vi.fn(() => Promise.resolve(0)),
    };

    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(mockPdfWithOutline),
    });

    const { container } = render(
      <PdfViewer filePath="/fake/test.pdf" settings={DEFAULT_SETTINGS} />
    );

    await waitFor<HTMLButtonElement>(() => {
      const input = screen.getByLabelText("页码") as HTMLButtonElement;
      if (!input || input.disabled) {
        throw new Error("page input not ready yet");
      }
      return input;
    });
    await waitForViewportsReady(container);

    const canvasContainer = container.querySelector(
      ".pdf-canvas-container.continuous"
    ) as HTMLDivElement;
    expect(canvasContainer).not.toBeNull();
    Object.defineProperty(canvasContainer, "clientHeight", {
      value: 800,
      configurable: true,
    });

    fireEvent.click(screen.getByLabelText("目录"));
    scrollToSpy.mockClear();
    fireEvent.click(await screen.findByText("Top Section"));

    // 让大纲点击的异步 dest 解析链跑完。
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(scrollToSpy).not.toHaveBeenCalled();
  });

  it("auto fits to width after mount restore when autoFitToWidth is set, keeping the page number", async () => {
    // 模拟进入并排模式：viewer 以 autoFitToWidth 重新挂载，initialState 带
    // 回 tab 记录的页码/缩放/滚动位置。fit 必须在 scrollTop 恢复之后执行，
    // 且页码保持 3 不变。
    const { container } = render(
      <PdfViewer
        filePath="/fake/test.pdf"
        settings={DEFAULT_SETTINGS}
        autoFitToWidth
        initialState={{
          pageNum: 3,
          scale: SCALE,
          scrollTop: expectedScrollTopForPage(3),
        }}
      />
    );

    // fit 在挂载恢复完成后立即自动执行，clientWidth / padding mock 必须
    // 在 viewport 加载完成前就位（容器 div 首次渲染即存在）。
    const canvasContainer = container.querySelector(
      ".pdf-canvas-container.continuous"
    ) as HTMLDivElement;
    expect(canvasContainer).not.toBeNull();
    Object.defineProperty(canvasContainer, "clientWidth", {
      value: 400,
      configurable: true,
    });
    vi.spyOn(window, "getComputedStyle").mockReturnValue({
      paddingLeft: "24px",
    } as CSSStyleDeclaration);

    const pageInput = await waitFor<HTMLButtonElement>(() => {
      const input = screen.getByLabelText("页码") as HTMLButtonElement;
      if (!input || input.disabled) {
        throw new Error("page input not ready yet");
      }
      return input;
    });

    // 不等待 1.5x 的 viewport 高度就位：自动 fit 会把 scale 改为 1.76，
    // wrapper 高度随之按 live scale 重算。直接等 fit 完成（scale 变化），
    // 它本身就意味着挂载恢复与 viewport 加载都已完成。
    // newScale = (400 - 24 * 2) / (200 * 1.5 / 1.5) = 352 / 200 = 1.76
    const scaleInput = screen.getByLabelText("缩放比例") as HTMLInputElement;
    await waitFor(() => {
      expect(scaleInput.value).toBe("176%");
    });

    // 页码不变：仍是 initialState 恢复的第 3 页。
    expect(pageInput.textContent).toBe("3");
  });
});
