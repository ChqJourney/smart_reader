import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  act,
} from "@testing-library/react";
import SettingsModal from "./SettingsModal";
import { DictionaryStatusProvider } from "../hooks/useDictionaryStatus";

function renderModal(props: React.ComponentProps<typeof SettingsModal>) {
  return render(
    <DictionaryStatusProvider>
      <SettingsModal {...props} />
    </DictionaryStatusProvider>
  );
}

const mockInvoke = vi.hoisted(() => vi.fn());
const mockListen = vi.hoisted(() => vi.fn());
const mockGetVersion = vi.hoisted(() => vi.fn());
const mockFetch = vi.hoisted(() => vi.fn());
const mockCheckUpdate = vi.hoisted(() => vi.fn());
const mockDownloadAndInstall = vi.hoisted(() => vi.fn());
const mockRelaunch = vi.hoisted(() => vi.fn());
const mockCopyToClipboard = vi.hoisted(() => vi.fn());
const mockBackup = vi.hoisted(() => ({
  chooseExport: vi.fn(),
  chooseRestore: vi.fn(),
  exportBackup: vi.fn(),
  restoreBackup: vi.fn(),
  confirm: vi.fn(),
  message: vi.fn(),
}));

vi.mock("../utils/clipboard", () => ({
  copyToClipboard: mockCopyToClipboard,
}));

vi.mock("../services/backup", () => ({
  chooseBackupExportPath: mockBackup.chooseExport,
  chooseBackupRestorePath: mockBackup.chooseRestore,
  exportDataBackup: mockBackup.exportBackup,
  restoreDataBackup: mockBackup.restoreBackup,
}));

vi.mock("../services/dialog", () => ({
  showConfirm: mockBackup.confirm,
  showMessage: mockBackup.message,
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mockInvoke,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: mockListen,
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: mockGetVersion,
}));

vi.mock("@tauri-apps/plugin-updater", () => ({
  check: mockCheckUpdate,
}));

vi.mock("@tauri-apps/plugin-process", () => ({
  relaunch: mockRelaunch,
}));

const defaultSettings = {
  llm: {
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "",
    model: "deepseek-flash",
  },
  platformId: "deepseek" as const,
  thinking: "auto" as const,
  maxToolRounds: 20,
  agentToolsEnabled: true,
  webSearchEnabled: false,
  targetLanguage: "中文",
  systemPrompts: {
    translate: "翻译提示词 {targetLanguage}",
    explain: "解读提示词 {targetLanguage}",
  },
  hoverTranslate: false,
  linkPreviewEnabled: false,
  logLevel: "warn" as const,
  rightPanelVisible: true,
  rightPanelWidth: 0,
  sessionSortMode: "recentActivity" as const,
  theme: "system" as const,
  lastSeenVersion: "",
};

function switchToFeaturePage() {
  fireEvent.click(screen.getByRole("button", { name: /功能设置/i }));
}

function switchToSystemPage() {
  fireEvent.click(screen.getByRole("button", { name: /系统设置/i }));
}

function switchToAboutPage() {
  fireEvent.click(screen.getByRole("button", { name: /关于/i }));
}

describe("SettingsModal", () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    mockListen.mockReset();
    mockGetVersion.mockReset();
    mockFetch.mockReset();
    mockCheckUpdate.mockReset();
    mockDownloadAndInstall.mockReset();
    mockRelaunch.mockReset();
    mockCopyToClipboard.mockReset();
    Object.values(mockBackup).forEach((mock) => mock.mockReset());
    mockBackup.chooseExport.mockResolvedValue("/tmp/backup.zip");
    mockBackup.chooseRestore.mockResolvedValue("/tmp/backup.zip");
    mockBackup.exportBackup.mockResolvedValue({ files: 5, bytes: 100 });
    mockBackup.restoreBackup.mockResolvedValue({
      files: 5,
      bytes: 100,
      safetyBackupPath: "/tmp/safety.zip",
    });
    mockBackup.confirm.mockResolvedValue(true);
    mockBackup.message.mockResolvedValue(undefined);
    mockRelaunch.mockResolvedValue(undefined);
    mockCopyToClipboard.mockResolvedValue(undefined);
    mockListen.mockResolvedValue(() => {});
    mockGetVersion.mockResolvedValue("0.1.0");
    mockFetch.mockResolvedValue({
      ok: true,
      text: () => Promise.resolve("SpecReader AI Proprietary License"),
    });
    globalThis.fetch = mockFetch;

    mockInvoke.mockImplementation((command: string) => {
      if (command === "check_dictionary") {
        return Promise.resolve({ exists: false, path: "" });
      }
      if (command === "download_dictionary") {
        return Promise.resolve(undefined);
      }
      if (command === "check_api_key") {
        return Promise.resolve(false);
      }
      if (command === "test_connection") {
        return Promise.resolve({ success: true, model: "deepseek-flash" });
      }
      return Promise.reject(
        new Error(`No mock handler for command: ${command}`)
      );
    });
  });

  it("does not render when closed", () => {
    renderModal({
      open: false,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });
    expect(screen.queryByText("设置")).not.toBeInTheDocument();
  });

  it("renders model settings page by default", () => {
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });
    expect(screen.getByLabelText(/API 地址/)).toHaveValue(
      "https://api.deepseek.com/v1"
    );
    expect(screen.getByLabelText(/API 密钥/)).toHaveValue("");
    expect(screen.getByLabelText("模型名称")).toHaveTextContent(
      "DeepSeek V4.1 Flash（快速，便宜，支持看图）"
    );
  });

  it("uses check_api_key and never fetches plaintext api key", async () => {
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("check_api_key", {
        platformId: "deepseek",
      });
    });
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "get_api_key",
      expect.anything()
    );
  });

  it("shows configured badge and clear button when backend has a key", async () => {
    mockInvoke.mockImplementation((command: string) => {
      if (command === "check_dictionary") {
        return Promise.resolve({ exists: false, path: "" });
      }
      if (command === "download_dictionary") {
        return Promise.resolve(undefined);
      }
      if (command === "check_api_key") {
        return Promise.resolve(true);
      }
      return Promise.reject(
        new Error(`No mock handler for command: ${command}`)
      );
    });

    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    await waitFor(() => {
      expect(screen.getByText("已配置")).toBeInTheDocument();
    });
    expect(screen.getByText("清除")).toBeInTheDocument();
  });

  it("calls delete_api_key and clears configured state when clear clicked", async () => {
    mockInvoke.mockImplementation((command: string) => {
      if (command === "check_dictionary") {
        return Promise.resolve({ exists: false, path: "" });
      }
      if (command === "download_dictionary") {
        return Promise.resolve(undefined);
      }
      if (command === "check_api_key") {
        return Promise.resolve(true);
      }
      if (command === "delete_api_key") {
        return Promise.resolve(undefined);
      }
      return Promise.reject(
        new Error(`No mock handler for command: ${command}`)
      );
    });

    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    await waitFor(() => {
      expect(screen.getByText("清除")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText("清除"));

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("delete_api_key", {
        platformId: "deepseek",
      });
    });
    expect(screen.queryByText("已配置")).not.toBeInTheDocument();
    expect(screen.queryByText("清除")).not.toBeInTheDocument();
  });

  it("saves updated settings", () => {
    const onSave = vi.fn();
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave,
    });

    fireEvent.click(screen.getByLabelText("模型名称"));
    fireEvent.click(
      screen.getByRole("option", { name: "DeepSeek V4 Pro（旗舰，最强）" })
    );

    switchToFeaturePage();
    fireEvent.change(screen.getByLabelText("目标语言"), {
      target: { value: "English" },
    });

    fireEvent.click(screen.getByText("保存"));

    expect(onSave).toHaveBeenCalledWith({
      llm: {
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "",
        model: "deepseek-v4-pro",
      },
      platformId: "deepseek",
      thinking: "auto",
      maxToolRounds: 20,
      agentToolsEnabled: true,
      webSearchEnabled: false,
      targetLanguage: "English",
      systemPrompts: defaultSettings.systemPrompts,
      hoverTranslate: false,
      linkPreviewEnabled: false,
      logLevel: "warn",
      rightPanelVisible: true,
      rightPanelWidth: 0,
      sessionSortMode: "recentActivity",
      theme: "system",
      lastSeenVersion: "",
    });
  });

  it("shows save error when onSave rejects", async () => {
    const onSave = vi.fn().mockRejectedValue(new Error("keyring unavailable"));
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave,
    });

    fireEvent.click(screen.getByText("保存"));

    await waitFor(() => {
      expect(screen.getByText(/保存失败/)).toBeInTheDocument();
    });
    // 原始报错（keyring unavailable）只进日志，不显示给用户。
    expect(screen.queryByText(/keyring unavailable/i)).not.toBeInTheDocument();
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("tests connection with current modal values without saving", async () => {
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    fireEvent.click(screen.getByLabelText("模型名称"));
    fireEvent.click(
      screen.getByRole("option", { name: "DeepSeek V4 Pro（旗舰，最强）" })
    );

    fireEvent.click(screen.getByText("测试连接"));

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("test_connection", {
        params: {
          platformId: "deepseek",
          baseUrl: "https://api.deepseek.com/v1",
          model: "deepseek-v4-pro",
          apiKey: "",
        },
      });
    });
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "save_settings",
      expect.anything()
    );
  });

  it("resets the test state to idle when the config changes after a success", async () => {
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    fireEvent.click(screen.getByText("测试连接"));
    await waitFor(() => {
      expect(screen.getByText(/连接成功/)).toBeInTheDocument();
    });

    // 修改配置后旧的成功结果失效，回到待测试状态。
    fireEvent.change(screen.getByLabelText(/API 地址/), {
      target: { value: "https://api.deepseek.com/other" },
    });
    expect(screen.queryByText(/连接成功/)).not.toBeInTheDocument();
  });

  it("discards a late test result when the config changed while in flight", async () => {
    let resolveTest: ((value: unknown) => void) | null = null;
    mockInvoke.mockImplementation((command: string) => {
      if (command === "check_dictionary") {
        return Promise.resolve({ exists: false, path: "" });
      }
      if (command === "download_dictionary") {
        return Promise.resolve(undefined);
      }
      if (command === "check_api_key") {
        return Promise.resolve(false);
      }
      if (command === "test_connection") {
        return new Promise((resolve) => {
          resolveTest = resolve;
        });
      }
      return Promise.reject(
        new Error(`No mock handler for command: ${command}`)
      );
    });

    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    fireEvent.click(screen.getByText("测试连接"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith(
        "test_connection",
        expect.anything()
      );
    });

    // 测试在飞期间修改配置：状态回到 idle。
    fireEvent.change(screen.getByLabelText(/API 地址/), {
      target: { value: "https://api.deepseek.com/other" },
    });

    // 旧测试迟到返回成功：不得覆盖 idle 状态。
    await waitFor(() => expect(resolveTest).not.toBeNull());
    await act(async () => {
      resolveTest!({ success: true, model: "deepseek-flash" });
    });
    expect(screen.queryByText(/连接成功/)).not.toBeInTheDocument();
  });

  it("renders system prompt tabs and switches between translate and explain", () => {
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    switchToFeaturePage();

    expect(screen.getByText("系统提示词")).toBeInTheDocument();
    expect(screen.getByLabelText("翻译系统提示词")).toHaveValue(
      "翻译提示词 {targetLanguage}"
    );

    fireEvent.click(screen.getByText("解读"));
    expect(screen.getByLabelText("解读系统提示词")).toHaveValue(
      "解读提示词 {targetLanguage}"
    );
  });

  it("resets active prompt to default", () => {
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    switchToFeaturePage();

    const textarea = screen.getByLabelText("翻译系统提示词");
    fireEvent.change(textarea, { target: { value: "modified" } });
    expect(textarea).toHaveValue("modified");

    fireEvent.click(screen.getByText("恢复默认"));
    expect(textarea).not.toHaveValue("modified");
    expect((textarea as HTMLTextAreaElement).value).toContain("翻译助手");
  });

  it("resets all settings to defaults", () => {
    const onSave = vi.fn();
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave,
    });

    fireEvent.click(screen.getByLabelText("模型名称"));
    fireEvent.click(
      screen.getByRole("option", { name: "DeepSeek V4 Pro（旗舰，最强）" })
    );
    fireEvent.click(screen.getByText("恢复全部默认"));
    fireEvent.click(screen.getByText("保存"));

    expect(onSave).toHaveBeenCalled();
    const saved = onSave.mock.calls[0][0];
    expect(saved.llm.model).toBe("deepseek-flash");
    expect(saved.systemPrompts.translate).toContain("翻译助手");
  });

  it("does not auto-save when toggling hover translate off", () => {
    const onSave = vi.fn();
    renderModal({
      open: true,
      initialSettings: { ...defaultSettings, hoverTranslate: true },
      onClose: vi.fn(),
      onSave,
    });

    switchToFeaturePage();

    const toggle = screen.getByLabelText("启用悬停取词翻译");
    fireEvent.click(toggle);

    expect(toggle).not.toBeChecked();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("shows max tool rounds only when agent tools are enabled", () => {
    renderModal({
      open: true,
      initialSettings: { ...defaultSettings, agentToolsEnabled: false },
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    // 模型设置页不再展示该设置
    fireEvent.click(screen.getByText("更多设置"));
    expect(
      screen.queryByLabelText(/^最大工具调用次数/)
    ).not.toBeInTheDocument();

    switchToFeaturePage();
    expect(
      screen.queryByLabelText(/^最大工具调用次数/)
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("启用智能查阅文档"));
    expect(screen.getByLabelText(/^最大工具调用次数/)).toHaveValue(20);

    fireEvent.click(screen.getByLabelText("启用智能查阅文档"));
    expect(
      screen.queryByLabelText(/^最大工具调用次数/)
    ).not.toBeInTheDocument();
  });

  it("limits max tool rounds to 5-200 and saves the normalized value", () => {
    const onSave = vi.fn();
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave,
    });

    switchToFeaturePage();
    const input = screen.getByLabelText(/^最大工具调用次数/);
    expect(input).toHaveAttribute("min", "5");
    expect(input).toHaveAttribute("max", "200");

    fireEvent.change(input, { target: { value: "1" } });
    fireEvent.change(input, { target: { value: "12" } });
    expect(input).toHaveValue(12);

    fireEvent.change(input, { target: { value: "201" } });
    fireEvent.blur(input);
    expect(input).toHaveValue(200);

    fireEvent.change(input, { target: { value: "4" } });
    fireEvent.blur(input);
    expect(input).toHaveValue(5);

    fireEvent.change(input, { target: { value: "201" } });
    fireEvent.click(screen.getByText("保存"));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ maxToolRounds: 200 })
    );
  });

  it("shows download confirm when toggling hover translate on without dictionary", () => {
    const onSave = vi.fn();
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave,
    });

    switchToFeaturePage();

    const toggle = screen.getByLabelText("启用悬停取词翻译");
    fireEvent.click(toggle);

    expect(screen.getByText("下载离线词典")).toBeInTheDocument();
    expect(screen.getByText("立即下载")).toBeInTheDocument();
    expect(
      document.querySelector(".dictionary-download-icon")
    ).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("shows byte-based progress when total size is unknown", async () => {
    let progressCallback: ((p: unknown) => void) | null = null;
    mockListen.mockImplementation(
      (_event: string, cb: (p: unknown) => void) => {
        progressCallback = cb;
        return Promise.resolve(() => {});
      }
    );

    const onSave = vi.fn();
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave,
    });

    switchToFeaturePage();
    fireEvent.click(screen.getByLabelText("启用悬停取词翻译"));
    fireEvent.click(screen.getByText("立即下载"));

    await waitFor(() => {
      expect(progressCallback).not.toBeNull();
    });

    progressCallback!({
      payload: {
        status: "downloading",
        downloaded: 128 * 1024,
        total: 0,
      },
    });

    await waitFor(() => {
      expect(screen.getByText(/已下载\s+128\.0 KB/)).toBeInTheDocument();
    });
  });

  it("calls onClose when close, cancel or save clicked, but not overlay", () => {
    const onClose = vi.fn();
    const onSave = vi.fn();
    const { container } = renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose,
      onSave,
    });

    fireEvent.click(screen.getByLabelText("关闭"));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText("取消"));
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByText("保存"));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.click(container.querySelector(".modal-overlay")!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("displays app info and license on about page", async () => {
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    switchToAboutPage();

    expect(screen.getByText("应用信息")).toBeInTheDocument();
    expect(screen.getByText("0.1.0")).toBeInTheDocument();
    // 应用标识默认隐藏，点击「更多信息」才显示
    expect(
      screen.queryByText("com.photonee.specreader")
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("更多信息"));
    expect(screen.getByText("com.photonee.specreader")).toBeInTheDocument();

    // License text is loaded asynchronously.
    await screen.findByText("SpecReader AI Proprietary License");
  });

  it("shows contact email on about page and copies it when clicked", async () => {
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    switchToAboutPage();

    expect(screen.getByText("联系我们")).toBeInTheDocument();
    expect(screen.getByText("定制或合作，联系")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "service@wetesting.cn" })
    );

    await waitFor(() => {
      expect(mockCopyToClipboard).toHaveBeenCalledWith("service@wetesting.cn");
    });
  });

  it("renders check for updates button on about page", () => {
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    switchToAboutPage();

    expect(screen.getByText("软件更新")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /检查更新/i })
    ).toBeInTheDocument();
  });

  it("shows no update available when check returns none", async () => {
    mockCheckUpdate.mockResolvedValue({ available: false });

    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    switchToAboutPage();

    fireEvent.click(screen.getByRole("button", { name: /检查更新/i }));

    await screen.findByText(/当前已是最新版本/i);
    expect(
      screen.queryByRole("button", { name: /检查更新/i })
    ).not.toBeInTheDocument();
  });

  it("shows upgrade button when an update is available", async () => {
    mockCheckUpdate.mockResolvedValue({
      available: true,
      version: "0.2.0",
      downloadAndInstall: mockDownloadAndInstall,
    });

    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    switchToAboutPage();

    fireEvent.click(screen.getByRole("button", { name: /检查更新/i }));

    await screen.findByText(/发现新版本 0\.2\.0/i);
    expect(
      screen.getByRole("button", { name: /马上升级/i })
    ).toBeInTheDocument();
  });

  it("downloads, installs and relaunches when upgrade is clicked", async () => {
    mockDownloadAndInstall.mockResolvedValue(undefined);
    mockCheckUpdate.mockResolvedValue({
      available: true,
      version: "0.2.0",
      downloadAndInstall: mockDownloadAndInstall,
    });

    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    switchToAboutPage();

    fireEvent.click(screen.getByRole("button", { name: /检查更新/i }));
    await screen.findByText(/发现新版本 0\.2\.0/i);

    fireEvent.click(screen.getByRole("button", { name: /马上升级/i }));

    await waitFor(() => {
      expect(mockDownloadAndInstall).toHaveBeenCalledTimes(1);
      expect(mockRelaunch).toHaveBeenCalledTimes(1);
    });
  });

  it("shows friendly message when no update package is available for current platform", async () => {
    mockCheckUpdate.mockRejectedValue(
      new Error(
        'None of the fallback platforms `["darwin-aarch64-app", "darwin-aarch64"]` were found in the response `platforms` object'
      )
    );

    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    switchToAboutPage();

    fireEvent.click(screen.getByRole("button", { name: /检查更新/i }));

    await screen.findByText(/当前暂无适用于本系统的更新包/i);
    expect(screen.queryByText(/检查更新失败/i)).not.toBeInTheDocument();
  });

  it("flushes pending data before exporting a backup", async () => {
    const onBeforeBackup = vi.fn().mockResolvedValue(undefined);
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
      onBeforeBackup,
    });
    switchToSystemPage();
    fireEvent.click(screen.getByRole("button", { name: "导出备份" }));

    await waitFor(() => {
      expect(onBeforeBackup).toHaveBeenCalledTimes(1);
      expect(mockBackup.exportBackup).toHaveBeenCalledWith("/tmp/backup.zip");
    });
    expect(onBeforeBackup.mock.invocationCallOrder[0]).toBeLessThan(
      mockBackup.exportBackup.mock.invocationCallOrder[0]
    );
    await screen.findByText("备份完成，共 5 个文件。");
  });

  it("disables backup actions while responses are streaming", () => {
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
      backupDisabled: true,
    });
    switchToSystemPage();
    expect(screen.getByRole("button", { name: "导出备份" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "从备份恢复" })).toBeDisabled();
  });

  it("confirms restore and relaunches after a successful import", async () => {
    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });
    switchToSystemPage();
    fireEvent.click(screen.getByRole("button", { name: "从备份恢复" }));

    await waitFor(() => {
      expect(mockBackup.confirm).toHaveBeenCalled();
      expect(mockBackup.restoreBackup).toHaveBeenCalledWith("/tmp/backup.zip");
      expect(mockRelaunch).toHaveBeenCalledTimes(1);
    });
  });

  it("shows error message when update check fails", async () => {
    mockCheckUpdate.mockRejectedValue(new Error("network error"));

    renderModal({
      open: true,
      initialSettings: defaultSettings,
      onClose: vi.fn(),
      onSave: vi.fn(),
    });

    switchToAboutPage();

    fireEvent.click(screen.getByRole("button", { name: /检查更新/i }));

    await screen.findByText(/检查更新失败/);
    // 原始报错（network error）只进日志，不显示给用户。
    expect(screen.queryByText(/network error/i)).not.toBeInTheDocument();
  });
});
