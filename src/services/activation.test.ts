import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
const warnMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

vi.mock("./logs", () => ({
  warn: warnMock,
}));

import { reportActivation } from "./activation";

describe("activation service", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    warnMock.mockReset();
  });

  it("invokes the backend without client-supplied data", async () => {
    invokeMock.mockResolvedValue(undefined);

    await reportActivation();

    expect(invokeMock).toHaveBeenCalledWith("report_activation");
    expect(warnMock).not.toHaveBeenCalled();
  });

  it("keeps reporting failures silent and retryable", async () => {
    invokeMock.mockRejectedValue(new Error("offline"));

    await expect(reportActivation()).resolves.toBeUndefined();

    expect(warnMock).toHaveBeenCalledTimes(1);
  });
});
