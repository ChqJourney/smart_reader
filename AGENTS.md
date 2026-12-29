# SpecReader AI 项目指南

> 本文件供 AI coding agent 阅读，用于快速理解项目结构、技术栈、构建流程与开发约定。

## 1. 项目概述

**SpecReader AI**（内部代号 `pdf-standard-agent`）是一款面向检测认证工程师的桌面端 AI 助手，用于降低阅读、理解和执行 IEC / ISO / EN / GB / UL / ASTM / IEEE 等标准 PDF 文件时的认知与智力开销。

当前处于**「超轻量版」**，核心闭环为：

```
打开本地 PDF → 本地渲染 → 选中文本 → AI 翻译 / 解读
```

已实现能力：

- 自定义标题栏（无边框窗口 `decorations: false`）：品牌区拖动 + 最近文件 / 打开 PDF（Ctrl/Cmd+O）/ 快捷键（「?」按钮）/ 设置 + 窗口控制按钮；中部为快捷状态区（TitleBarToggles）：悬停查词开关（仅词典已下载可用时可见）、智能文档查阅开关（仅当前平台已配置 API Key 时可见，开启前弹确认框提示 token 消耗大增，portal 到 body 避开标题栏 backdrop-filter 的 fixed 包含块）、当前平台/模型纯展示（仅已配置 Key 时可见），切换即时持久化到 settings。
- 键盘快捷键速查浮层（ShortcutsModal）：`Ctrl/Cmd+/` 或标题栏「?」按钮开合，按页面导航 / 搜索 / 视图 / 面板分组以 kbd 样式列出全部快捷键；清单在 `ShortcutsModal.tsx` 的 `GROUPS` 常量中维护，新增快捷键需同步。
- 首次启动配置向导（SetupWizard）：选平台 → 填 Key → 测试连接，全部平台未配置 Key 时才自动弹出，设置里可重跑。
- 多 PDF Tab 同时打开（数量不设固定上限，由内存预算调度休眠，见下），单视图下存活 tab 的 PdfViewer **常驻挂载（keep-alive）**：切 tab 仅切换 `display:none`，canvas 位图 / 滚动位置 / 页码 / 工具栏状态全部保留，切换瞬时完成；隐藏 viewer 通过 `isActive` prop 冻结 IO 可见性上报与滚动页码同步，激活时带回的同页 `pendingGotoPage` 由 useTabRestore 直接清除不跳转（若同时携带 `pendingGotoPdfY`，属于引用精确跳转，同页也执行）。**Tab 休眠（hibernation）**：打开新 tab 时若预测超预算（字节预算 = Σ存活文件大小×2 + 存活 viewer 数×52MB（canvas 位图估算，`BITMAP_BYTES_PER_ALIVE_VIEWER`），macOS 400MB / Windows 800MB；或存活 viewer 数 > 15，`services/memoryBudget.ts`），自动休眠最久未激活的隐藏 tab——卸载其 viewer、释放 `pdfCacheRef` 字节缓存，tab 外壳与状态记录（pageNum / scale / scrollTop / fileSize / lastActivatedAt）保留；active / 分屏 secondary / 5 分钟内激活过 / 有流式会话 / 共享路径的 tab 受保护，候选耗尽仍超预算则放行。唤醒透明：激活休眠 tab 时同拍复位 `hibernated` + `pendingGotoPage`，viewer 重新挂载走现有冷启动恢复路径（useTabRestore），唤醒同样会按预算顶替休眠他人；另有纯防御性硬上限 100 个 tab。支持左右并排对照两份 PDF。进入并排的入口：鼠标拖拽非激活 tab 到阅读区（带 drop-zone 遮罩，释放在阅读区外等于取消）、tab 栏「并排对照」按钮、最近文件面板的并排按钮、面板内 Alt+Enter（目标 tab 休眠时先经 `wakeTab` 唤醒）。首次同时打开 ≥2 个 PDF 时显示一次性并排对照引导气泡（`.split-coachmark`，点「知道了」或 12 秒超时后写入 localStorage 不再复现；气泡本身 `pointer-events:none` 不遮挡操作）。进入并排时两个屏自动 fit-to-width 一次（`autoFitToWidth`，在挂载恢复完成后执行，页码不变）。并排时两个 PDF 的暂存片段与解读记录合并显示在右侧面板，双屏均可选中文本暂存 / 解读（选区消费跟随产生选区的屏），可跨 PDF 勾选片段一起自定义解读。
- PDF 本地渲染、文本选区、缩放、页码跳转、连续滚动阅读模式。
- 拖拽 PDF 文件到窗口内直接打开（Tauri 系统级文件拖放，`hooks/useFileDrop.ts` 监听 `onDragDropEvent`，全窗口遮罩提示，非 PDF 静默忽略；复用 `openPdfByPath` 打开链路）。遮罩带看门狗：`enter`/`over` 事件喂定时器，事件流停顿 1.5s 或窗口 blur 时强制隐藏（慢网盘下原生 leave/drop 可能延迟或丢失）。打开链路为单遍读取：`addTab` 先 `read_pdf_bytes`（后端同遍算 SHA-256 预热 hash 缓存），随后 `get_pdf_hash` 仅 metadata 校验即命中，字节直接写入 App 级 `pdfCacheRef` 供 viewer 渲染——局域网文件从两遍网络传输降为一遍；路径去重优先于一切 I/O（重复拖入已打开文件零读盘）；在飞期间 `tabs.openingPaths` 驱动底部「正在打开」toast，失败经 `showMessage` 弹窗提示不再静默。注意：开启系统拖放后 WebView2 会接管页面内全部 HTML5 拖放事件，tab→分屏的拖拽因此是鼠标拖拽实现（mousedown + 阈值 + 全局 mousemove/mouseup，App.tsx 内局部实现），不是 HTML5 DnD。
- 右侧页码滑轨（PageRail）：替代原生垂直滚动条（CSS 隐藏，水平滚动条保留），拖动 / 悬停时显示页码 tooltip；拖动直接驱动连续滚动的 scrollTop。
- Cmd/Ctrl+G 跳页面板（PageJumpPanel）：手动输入页码回车跳转，跳转时阅读区中央闪现大数字页码闪卡（600ms 定时清除）；工具栏页码显示为按钮，点击同样打开跳页面板。
- 全文搜索（Ctrl / Cmd + F，支持跨 text item 短语匹配，结果逐页高亮、Enter / Shift+Enter 前后跳转，跳转精确滚动到匹配所在行——goToPage 携带匹配 pdfY，目标已在视口内则不滚动）。
- 大纲 / 目录导航面板（PDF 自带 outline 时可用，右缘可拖拽调宽，点击跳转章节，复用 useLinkPreviews 的 resolveLinkDest 解析 dest：XYZ 取完整 X/Y、FitH 取 Y 精确滚动到目标行，其余形态退化页首）。
- 选中文本后浮动工具条：加入暂存、解读、自定义解读（暂存所选并直达弹窗）、翻译、复制、批注（comment 浮层，可拖动编辑）。
- 翻译生成可拖动 / 隐藏 / 删除的浮层批注。
- 解读生成蓝色标记（生成中带呼吸态），点击标记打开 InterpretPopup 内联展示解读结果（流式/错误态、原文折叠、查看解读/重新解读/删除）；发起解读 / 自定义解读发送 / 重新解读后右侧面板直接进入新会话 chatbox 观看流式输出（`expandSessionRequest`，与自由提问一致）；右侧面板展示可点击跳转的解读记录（页码+类型徽章+LLM 一句话摘要，支持「当前文档/所有已打开 Tab/全部文档」范围下拉、排序下拉（最近活动/创建时间/按页码，按页码仅当前文档范围可选，选择持久化到 settings）与面板内删除会话），支持多轮追问。
- 自定义解读：把多个暂存片段一次性发给 LLM。暂存区按钮常驻显示片段数量并直达弹窗；解读要求弹窗内置可勾选片段清单（默认全选）与解读方式预设下拉（选中即把预定义 prompt 填入输入框，可继续编辑，手动编辑后回到「自由提问」，模板文案在 locales 的 `customInterpret.presets.*` 段），仅能通过「取消」/「发送」关闭；暂存不落盘为有意设计。
- 无选区自由提问：解读记录 tab 列表态底部常驻提问输入框（Enter 发送，无打开 PDF 时禁用），创建 `action: "custom"` + 空 `sources` 的会话并直接切入 chatbox 流式输出；会话经 `anchorFileHash`/`anchorFileName`（创建时 focused tab 快照）锚定到当前文档——归属过滤（`sessionBelongsToHashes`）、sessionIds 持久化反查、列表「提问」徽章与来源行回退都认锚点；Agent Tools 门控天然放行（action 为 custom）。system prompt 走专用模板（`llm.askWithToolsPrompt` / `llm.askNoToolsPrompt`，按 toolsEnabled 分流）：开启时引导模型主动 `list_open_pdfs` / `search_in_pdf` 查证当前文档，关闭时声明无法访问文档并引导用户开启；tools 关闭时提问框下方还有一行 UI 提示（`chat.askToolsHint`）。
- 提问 / 追问图片附件：仅当前平台模型 `modelSupportsVision()` 为 true 时提问框（AskInput）与追问框（FollowUpInput）显示图片入口（`visionCapable` prop，App 层计算）；支持系统对话框选择（png/jpg/jpeg/webp/gif/bmp，经 `read_user_image` 读字节）与剪贴板粘贴截图，最多 3 张，缩略图可单张删除，允许只发图（空文本用 `chat.askImageOnly` 兜底 prompt）。图片统一 canvas 转码 JPEG（铺白底、最长边 2048、quality 0.85，与截图工具参数一致），经 `save_session_image` 落盘 sessions 目录，user 消息持久化 `images` 文件名引用；发送时 `buildApiMessages` 的 userImageSpots 异步读盘把 content 改写为 parts（`hydrateUserImages`，图片只能出现在 user 消息），追问/重载同样回放；chatbox 中 user 消息渲染缩略图组（MessageImages，点击打开大图预览，支持 Escape / 点击遮罩 / 关闭按钮退出），分享导出以 `share.imagesLine` 占位行标注数量。
- 批注和解读记录按 PDF 文件 SHA-256 hash 持久化到本地 AppData。
- 打印（工具栏按钮 / Ctrl/Cmd+P）：弹窗可选页码范围（全部 / 当前页 / 自定义范围）与上纸内容（翻译批注、批注，均可独立勾选，默认都开）；生成带批注贴图的新 PDF（优先矢量直绘保留原页面，pdf-lib 解析失败、源文件加密（pdf-lib 无解密能力，重存会带出密文与 /Encrypt 尾条款）或内容对象丢失时自动降级为 pdfjs 整页栅格化，保证任何能打开的 PDF 都能正确打印；批注按屏幕浮层样式与位置 canvas 光栅化贴入，含用户拖动过的位置），用平台指定阅读器打开打印（macOS 预览 / Windows Edge，刻意不走系统默认 PDF 关联——若默认阅读器是本应用自身会回环成新 tab），也可导出带批注的 PDF 文件。
- 解读 / 自定义解读会话可分享：会话头部「分享」下拉支持复制结构化 Markdown 到剪贴板或导出 .md 文件（原文片段以引用块 + 来源行展示，有来源时跳过模板 prompt、无来源的自由提问会话保留首条提问，tool 消息 / 思考内容一律跳过，见 `services/share.ts`）。
- 回答引用可追溯：用户选区与 PDF 工具结果生成程序分配的 `SourceEvidence`（`services/citations.ts`），模型只能以 `[[cite:evidenceId]]` 引用；最终 assistant 消息持久化 `citations`，工具消息持久化 `evidence`。`MarkdownRenderer` 将有效证据显示为「已验证引用」并支持 fileHash + page + pdfY 精确跳转（含跨 Tab / 分屏 / 休眠唤醒）；普通页码、Clause/Section、Table/Figure（含中文表/图与 Annex 编号）显示为未验证导航，经 `services/pdfReferences.ts` 的按文件缓存标题索引定位——跨 text item 合并标题、过滤目录、重复编号弹候选、旋转页使用完整坐标转换；无文本层明确降级，不与无匹配混淆。页码默认按 PDF 物理页解析，`印刷页（PDF 页）`复合引用以 PDF 页为准，显式印刷页经 PageLabels 换算，重复标签提供候选。未知或伪造 ID 为无效引用，不算验证通过。分享导出保留已验证来源并剥离内部引用标记。
- 完整持久化数据备份：设置「系统设置」页可导出 / 恢复 ZIP（`services/backup.ts` + 后端 `backup.rs`），包含 annotations、会话及图片、settings（强制清空 apiKey）、recent_files；不含 PDF 原件、API Key、日志、词典、打印临时文件与有意不落盘的暂存片段。导出前 flush 防抖写入，流式中禁用；manifest 记录格式版本 / 文件大小 / SHA-256，恢复经路径白名单、JSON / 校验和检查、staging + rollback 替换，先生成恢复前备份，成功后重启。ZIP 未加密，UI 明示妥善保管。
- 匿名激活统计：首次 AI 面板会话成功收尾后由 Rust 后端异步发送一次仅含 `event` / `schema` 的事件，不携带标识符、文档或对话内容。成功后写入独立 `activation.json`（不进备份），失败静默且仅在下一次 AI 成功时重试；接口与服务端最小化日志要求见 `docs/ACTIVATION_API.md`，安装许可页末尾包含英文披露。
- 最近文件下拉面板：置顶常用标准、按文件名/路径搜索、显示目录/相对时间/上次读到的页码、失效文件置灰、单条移除与两段式清空、从列表直接在分屏打开对照（快捷键 Ctrl/Cmd+Shift+O 开合面板）。
- 鼠标悬停英文单词显示本地 ECDICT 词典翻译（设置中可开关，首次启用需下载离线词典）。
- 条款链接悬停预览（画中画）：默认关闭，设置「功能设置」页开启。悬停在 PDF 自带的文档内链接（条款号引用，带内部 dest）上 2 秒弹出小窗，复用 viewer 的 PDF 代理渲染目标页并自动滚动到 dest 位置（XYZ 取完整 X/Y、FitH 取 Y，其余形态退化页首）；小窗 portal 到 body，可拖动（复用 useDrag）、右下角调大小（拖动中 canvas CSS 拉伸、松手按新宽度重渲）、内容区原生滚动、内容可缩放（头部 ± 按钮或 Ctrl/Cmd+滚轮，0.5x–3x 步进 1.2、接近 1 时吸附回 1，缩放按内容比例锚定滚动位置；zoom=1 时 canvas CSS width:100% 跟随窗口拉伸，放大后按视口像素定宽走内容区滚动）、左键拖拽平移内容（复用 usePanScroll 常开，仅溢出时启动，grab/grabbing 手型）；右上角图钉固化后不随鼠标移出关闭，可多个并存（上限 10 个），未固化预览同时只保留一个、鼠标离开 400ms 宽限后自动关闭；同目标（页码+destX/destY）去重，外部 url 链接不参与；悬停链接时抑制悬停查词 tooltip。状态管理在 `hooks/useLinkPreviews.ts`，窗口组件 `components/LinkPreviewPopup.tsx`，PdfPage 仅上报悬停目标（`onLinkHover`），PdfViewer 按 `settings.linkPreviewEnabled` 门控上报并在开关关闭时清空已弹出窗口。
- 解读 / 自定义解读 / 追问时启用 **Agent Tools**：LLM 可通过 Function Calling 查阅当前打开的 PDF 原文（`list_open_pdfs`、`read_pdf_page`、`search_in_pdf`），辅助验证条款引用与跨页内容；视觉模型额外提供 `screenshot_pdf_page` 页面截图工具（整页或归一化区域，图像作为合成 user 消息发给模型，见 6.5）。另有独立开关的联网工具 `web_search` / `web_fetch`（DeepSeek Search/Fetch API，按次计费，复用 DeepSeek 平台钥匙串 Key，与当前聊天平台无关；设置「功能设置」页开关，默认关闭）。
- LLM 配置（Base URL、Model、目标语言等）保存于后端 AppData；API Key 按平台分条目存放于系统钥匙串（macOS Keychain / Windows Credential Manager / Linux Secret Service），不再落入 `settings.json`。
- LLM 请求整体后端代理化（`llm_proxy.rs`）：前端不再直接发起 HTTP 请求，API Key 不进入 webview。
- 软件自动更新：启动 3 秒后自动检查，设置「关于」页可手动检查；失败仅记日志。发现新版本时弹窗与「关于」页展示该版本更新内容（更新源 latest.json 的 `notes` 字段，发版时由 CHANGELOG.md 提取，`Update.body` 读取）；升级后首次启动弹「本次更新内容」弹窗（WhatsNewModal，内容取自打包进前端的 CHANGELOG.md 对应版本段落——`CHANGELOG.md?raw` 导入 + `utils/changelog.ts` 的 `extractVersionSection` 解析，离线可用），关闭后把当前版本写入 settings 的 `lastSeenVersion` 不再复现，首次安装（空串）不弹；「关于」页有「查看更新日志」入口可随时重看当前版本更新内容。
- 单实例 + 文件关联：通过 `open-pdf` 系统事件打开 PDF（如双击 .pdf 文件）；冷启动时丢失的 emit 由后端缓存，前端 listener 就绪后通过 `take_pending_open_pdfs` 取回并打开。
- i18n 框架接入（i18next + react-i18next）：当前 `lng` 硬编码 `zh-CN`、界面不可切换语言，`en.json` 为预埋；`targetLanguage` 是 LLM 输出语言，与 UI 语言无关。

明确未实现（已规划到后续版本）：

- Clause 索引、引用追踪。
- 术语表、测试清单生成。
- 用户主动框选的表格截图 + 多模态读取（agent 侧页面截图工具已由视觉模型可用，见 6.5）。
- License 激活校验。

## 2. 技术栈

| 层级          | 技术                                                       |
| ------------- | ---------------------------------------------------------- |
| 桌面框架      | Tauri 2.0（Rust 后端 + Web 前端）                          |
| Tauri 插件    | log / dialog / shell / updater / process / single-instance |
| 前端框架      | React 18 + TypeScript 5.6                                  |
| 构建工具      | Vite 6                                                     |
| PDF 渲染      | pdfjs-dist 4.8                                             |
| 打印 PDF 生成 | pdf-lib（批注贴图用 canvas 光栅化，免嵌 CJK 字体）         |
| UI 图标       | 自定义 `Icon` 组件（SVG 集合）                             |
| Markdown 渲染 | react-markdown（gfm / math / katex）                       |
| 国际化        | i18next + react-i18next                                    |
| 后端语言      | Rust（tauri 2.11, edition 2021）                           |
| 后端主要依赖  | reqwest / tokio / rusqlite / zip / keyring                 |
| 后端存储      | 本地 JSON 文件（AppData）                                  |
| 前端单元测试  | Vitest 4.1 + jsdom + @testing-library/react                |
| E2E 测试      | Playwright 1.61                                            |
| 后端测试      | `cargo test`                                               |

## 3. 开发环境要求

- Node.js >= 20.19（修复版 parse5 依赖的 entities 9 要求）
- Rust >= 1.90（tauri-plugin-updater 2.14.1 的 MSRV）
- Tauri CLI（可选，项目内已有 `@tauri-apps/cli`）

安装前端依赖：

```bash
npm install
```

## 4. 项目结构

```
.
├── docs/                              # 产品设计文档
│   ├── PRD.md                         # 产品需求文档（v0.5）
│   ├── AGENT_TOOLS_DESIGN.md          # 完整目标架构设计（Tools / Clause 索引等）
│   └── LLM_PLATFORM_COMPATIBILITY.md  # 各 LLM 平台 OpenAI 兼容性调研
├── src/                               # 前端源码
│   ├── App.tsx                        # 应用顶层：编排 hooks、双栏布局、wizard / focusedViewer / pdfCacheRef
│   ├── App.css                        # 全局样式（reset、壳层布局、tab 栏、分割条、icon-btn 基础样式）
│   ├── main.tsx                       # React 入口（ErrorBoundary 顶层包裹）
│   ├── vite-env.d.ts                  # Vite 类型声明
│   ├── components/                    # React 组件（每个组件配同名 {Component}.css，由组件文件顶部 import）
│   │   ├── PdfViewer.tsx              # PDF 渲染协调层、选区、键盘导航
│   │   ├── PdfPage.tsx                # 单页渲染（canvas / textLayer / 悬停取词）
│   │   ├── PageRail.tsx               # 右侧页码滑轨（替代垂直滚动条，拖动/悬停显示页码）
│   │   ├── PageJumpPanel.tsx          # Cmd/Ctrl+G 跳页面板（输入页码回车跳转）
│   │   ├── PrintModal.tsx             # 打印弹窗（页码范围 + 翻译/批注上纸勾选，生成后系统阅读器打开或导出）
│   │   ├── PdfAnnotations.tsx         # 按页渲染 markers 与 popup
│   │   ├── AnnotationMarker.tsx       # 可拖动的翻译/解读/暂存/批注标记
│   │   ├── SelectionToolbar.tsx       # 选区上方浮动工具条（暂存/解读/自定义解读/翻译/复制/批注）
│   │   ├── TranslatePopup.tsx         # 翻译浮层
│   │   ├── InterpretPopup.tsx         # 解读结果内联浮层（解读/已解读暂存标记共用，流式/错误态、原文折叠、重新解读）
│   │   ├── CommentPopup.tsx           # 批注浮层（拖动编辑、300ms 防抖保存、隐藏/删除）
│   │   ├── AiChatPanel.tsx            # 右侧面板（暂存区、解读记录（页码/类型徽章/LLM 摘要/范围过滤/排序下拉/会话删除）、列表态底部自由提问输入框 AskInput、流式中止）
│   │   ├── ContextWidget.tsx          # 会话上下文用量条（数据源 activeSession.lastPromptTokens，已接入 AiChatPanel）
│   │   ├── ReferenceCandidatesModal.tsx # 重复条款/Table/Figure 编号的页码与标题候选选择
│   │   ├── MarkdownRenderer.tsx       # react-markdown + gfm/math/katex（支持 \(...\) / \[...\] 归一化），自定义 sanitize schema；表格横向滚动/展开，内联与 fenced SVG 经独立 raw HTML 块解析后预览/源码/复制/导出/放大（保留空行与常见箭头/字体属性，SVG 内公式保留文本）；公式解析失败降级纯文本并随内容更新恢复
│   │   ├── ThinkingIndicator.tsx      # 思考中/已思考 tokens 指示（可展开 reasoningContent）
│   │   ├── SettingsModal.tsx          # 全局设置 Modal（左侧分页：模型设置 / 功能设置 / 系统设置 / 关于）
│   │   ├── SetupWizard.tsx            # 首次启动配置向导（选平台 → 填 Key → 测试连接）
│   │   ├── TitleBar.tsx               # 自定义标题栏（data-tauri-drag-region + RecentFilesBar + 快捷键/设置入口 + 窗口控制 + quickToggles 中部插槽）
│   │   ├── TitleBarToggles.tsx        # 标题栏中部快捷开关（悬停查词 / 智能查阅，含开启确认弹窗）与平台/模型显示
│   │   ├── RecentFilesBar.tsx         # 最近文件：触发按钮 + 下拉面板（置顶/搜索/分屏打开）
│   │   ├── CustomInterpretModal.tsx   # 自定义解读弹窗（片段勾选清单 + 解读方式预设下拉，App 层统一渲染）
│   │   ├── ShortcutsModal.tsx         # 键盘快捷键速查浮层（Ctrl/Cmd+/ 或标题栏「?」开合，分组 kbd 清单）
│   │   ├── WhatsNewModal.tsx          # 更新内容弹窗（更新前「发现新版本」带升级按钮 / 更新后「本次更新内容」，MarkdownRenderer 渲染 changelog 段落）
│   │   ├── ToolCallsIndicator.tsx     # 一轮对话内全部工具调用的气泡（工具阶段自动展开明细，正文输出后自动收拢）
│   │   ├── LinkPreviewPopup.tsx       # 条款链接悬停预览小窗（画中画：渲染目标页、拖动/调大小/缩放/固化，portal 到 body）
│   │   ├── WordTooltip.tsx            # 悬停单词翻译 tooltip
│   │   ├── HibernatedPlaceholder.tsx  # 休眠 tab 在 keep-alive 树里的占位（空 div，保持 key 稳定）
│   │   ├── ErrorBoundary.tsx          # 顶层错误边界
│   │   ├── IconSelect.tsx             # 自定义下拉选择器（已配置绿点 + 选中对勾，用于设置页平台/模型）
│   │   └── Icon.tsx                   # SVG 图标组件
│   ├── hooks/                         # 可复用状态逻辑
│   │   ├── useTabs.ts                 # Tab 管理
│   │   ├── usePersistence.ts          # 批注/会话/暂存状态与持久化（含 Agent loop runSessionStream）
│   │   ├── useRightPanelLayout.ts     # 右侧面板布局
│   │   ├── useRecentFiles.ts          # 最近文件列表（置顶/单条移除/lastPage 回写/配额）
│   │   ├── useSplitView.ts            # 双排视图状态
│   │   ├── useFileDrop.ts             # 系统文件拖放（onDragDropEvent，拖 PDF 进窗口即打开；遮罩带事件流停顿/blur 看门狗）
│   │   ├── useDictionaryStatus.tsx    # 本地词典下载状态与进度
│   │   ├── useWordLookup.ts           # 悬停取词查词逻辑（PdfPage 使用）
│   │   ├── usePdfDocument.ts          # PDF 加载/缓存/大纲
│   │   ├── useViewportManager.ts      # viewport 预加载/可见页/wrapper refs/自加载回写（条目带 scale）
│   │   ├── useZoomAnchor.ts           # 缩放锚点捕获与恢复
│   │   ├── useSearchDomain.ts         # 搜索索引/高亮/导航（跨 text item 短语匹配，PDF 原始坐标）
│   │   ├── useScrollPageSync.ts       # 连续滚动页码同步（含换页死区 + 停息重算收敛）+ scrollTop 上报
│   │   ├── useTabRestore.ts           # tab 状态恢复 + pending 页跳转
│   │   ├── useDrag.ts                 # 通用拖拽（全局监听 + 阈值）
│   │   ├── useClampedPopupPosition.ts # 浮层 clamp 定位（支持 yPercent）
│   │   ├── useStreaming.ts            # LLM 流式输出状态
│   │   ├── useLinkPreviews.ts         # 条款链接悬停预览状态（2s 悬停计时、同目标去重、单 transient + 多固化、400ms 宽限关闭、上限 10）
│   │   ├── usePanScroll.ts            # Space 按住临时 pan（手型工具拖拽滚动画布，仅溢出时生效，复用 useDrag）
│   │   ├── useImageAttachments.ts     # 提问/追问图片附件状态（≤3 张、上限提示、remove/clear 释放 object URL）
│   │   └── useModal.ts                # Modal 通用逻辑
│   ├── i18n/                          # i18next 初始化（index.ts，lng 硬编码 zh-CN）
│   ├── locales/                       # zh-CN.json / en.json（顶层 key 分组一致，en 为预埋）
│   ├── data/
│   │   └── platformPresets.ts         # LLM 平台预设（8 个，见 6.3）
│   ├── types/
│   │   └── llm.ts                     # LLM 相关类型（LlmProfile 等多 profile 类型为前瞻预留、未落地）
│   ├── utils/                         # 纯函数工具
│   │   ├── zoomAnchor.ts              # 缩放锚点几何计算
│   │   ├── fitToWidth.ts              # 适合宽度 scale 计算
│   │   ├── pageRail.ts                # 滑轨 pct↔页码映射、scrollTop→页码反查（viewport 缺失时按均高估算）
│   │   ├── popupPosition.ts           # 浮层定位 clamp 计算
│   │   ├── clipboard.ts               # 复制到剪贴板（navigator.clipboard + execCommand 回退）
│   │   ├── changelog.ts               # CHANGELOG.md 版本段落解析（extractVersionSection，供更新内容弹窗/关于页）
│   │   ├── time.ts                    # 相对时间格式化（最近文件列表）
│   │   └── path.ts                    # 路径工具（basename/dirname/中间省略）
│   ├── services/                      # 业务逻辑与 Tauri 命令封装
│   │   ├── annotations.ts             # Annotation 类型（含 "comment"）+ CRUD + 持久化调用
│   │   ├── backup.ts                  # 完整持久化数据 ZIP 备份 / 恢复的对话框与命令封装
│   │   ├── activation.ts              # 匿名激活上报命令封装（失败仅记日志，不影响会话）
│   │   ├── citations.ts               # SourceEvidence / CitationRef、引用校验与导航类型
│   │   ├── pdfReferences.ts           # 条款/Table/Figure 标题索引（跨 item 合并、缓存、候选与无文本层降级）
│   │   ├── settings.ts                # 应用设置 CRUD、PlatformId 联合类型、checkApiKey/deleteApiKey
│   │   ├── memoryBudget.ts            # Tab 休眠内存预算：字节/存活数双预算线、按 filePath 去重记账、LRU 候选选择（纯函数）
│   │   ├── dictionary.ts              # ECDICT 本地词典查询与下载进度监听
│   │   ├── llm.ts                     # streamChatCompletion（Channel 桥接后端代理）、Prompt 模板（i18n 化）
│   │   ├── llmError.ts                # LlmError → 友好中文文案的唯一入口（原始报错只进日志，不进 UI）
│   │   ├── pdfToolsRegistry.ts        # 当前打开 PDF 的轻量元数据注册表（Agent Tools 授权数据源）
│   │   ├── pdfjs.ts                   # pdfjs-dist 懒加载入口（loadPdfjs：动态 import + 一次性 workerSrc 设置，首屏不打入 pdfjs chunk）
│   │   ├── print.ts                   # 打印编排（缓存优先取字节 → 生成 → 系统阅读器打开 / 保存对话框导出）
│   │   ├── printPdf.ts                # 打印 PDF 生成（矢量直绘优先——同 context 不用 copyPages；解析失败、源文件加密或内容对象丢失时 pdfjs 整页栅格兜底）
│   │   ├── printBoxRenderer.ts        # 批注浮层 canvas 光栅化为 PNG（复刻浮层样式，2x 清晰度，免嵌 CJK 字体）
│   │   ├── pdfTools.ts                # Agent Tools 执行层（瞬态 ToolSession，web 工具路由到 webTools.ts）
│   │   ├── webTools.ts                # 联网搜索/网页抓取工具执行层（web_search / web_fetch，结果格式化与上下文截断）
│   │   ├── imageAttachments.ts        # 提问/追问图片附件：对话框选图（read_user_image）+ 统一 JPEG 转码（白底/最长边 2048/q0.85）
│   │   ├── recentFiles.ts             # 最近文件 CRUD + 文件存在性检查
│   │   ├── sessions.ts                # 解读会话数据结构与管理 + sortSessions 列表排序（纯函数）
│   │   ├── share.ts                   # 会话分享：buildShareMarkdown 纯函数（引用块原文+来源行+正文）+ 导出 .md
│   │   ├── stash.ts                   # 暂存片段数据结构与管理
│   │   ├── selection.ts               # SelectionState 类型
│   │   ├── dialog.ts                  # plugin-dialog 确认/消息框封装
│   │   ├── logs.ts                    # plugin-log 五级日志（所有消息先经 redactSensitiveInfo 脱敏 sk-/Bearer/主目录路径）
│   │   └── updater.ts                 # plugin-updater + plugin-process：checkUpdateInfo/installUpdate（latest.json 的 notes 经 Update.body 暴露更新内容）
│   └── test/                          # 测试工具
│       ├── setup.ts                   # Vitest 全局 setup / mock
│       └── mocks/tauri.ts             # mockTauriInvoke 辅助函数
├── src-tauri/                         # Tauri Rust 后端
│   ├── src/
│   │   ├── lib.rs                     # Tauri 命令注册与数据持久化（见 6.1）
│   │   ├── activation.rs              # 匿名激活上报（固定端点、5 秒超时、single-flight、独立成功状态）
│   │   ├── backup.rs                  # ZIP 备份 manifest / SHA-256 校验、staging 恢复与 rollback
│   │   ├── llm_proxy.rs               # LLM 请求后端代理（chat_completions_stream 等）+ 工具 schema
│   │   ├── web_tools.rs               # DeepSeek Search/Fetch API 代理（web_tools_search / web_tools_fetch）
│   │   ├── dictionary.rs              # ECDICT 本地词典下载（断点续传）、解压、查询
│   │   ├── paths.rs                   # AppData 路径（app_data_dir()）+ 旧目录递归迁移
│   │   ├── secure_storage.rs          # ApiKeyStorage trait + KeyringStorage / MemoryStorage（API Key 按平台分条目）
│   │   └── main.rs                    # 后端入口
│   ├── capabilities/                  # Tauri 权限配置
│   ├── icons/                         # 应用图标
│   ├── Cargo.toml
│   └── tauri.conf.json                # 窗口（decorations: false）、CSP、updater 插件、构建打包配置
├── e2e/                               # Playwright E2E 测试
│   ├── fixtures/                      # 测试用 PDF（含 60 页大文档 sample-long.pdf）
│   ├── app.spec.ts                    # 主布局 / 面板显隐 / 设置
│   ├── multi-tab-state.spec.ts        # 多 tab 状态隔离
│   ├── pdf-large-doc.spec.ts          # 大文档 fit 不偏移 / 深度缩放页码稳定 / 快速切 tab 恢复
│   ├── pdf-outline-jump.spec.ts       # 大纲点击精确跳转到 dest 所在行（sample-outline.pdf，XYZ dest 已知坐标）
│   ├── pdf-page-jump.spec.ts          # 连续滚动页码跳转 / Cmd+G 跳页面板 / 右侧滑轨拖动
│   ├── pdf-rapid-zoom.spec.ts         # 快速缩放回归
│   ├── pdf-selection-translate.spec.ts # 选区翻译流程
│   ├── pdf-space-pan.spec.ts          # Space 按住拖拽 pan（连续滚动模式 + 不按 Space 时选择不受影响）
│   ├── whats-new.spec.ts              # 升级后首启弹「本次更新内容」（mock 版本号与 lastSeenVersion 不一致）+ 关闭后写回已读版本
│   └── pdf-tab-budget.spec.ts         # Tab 休眠/唤醒回归 + per-tab 内存成本测量（init script 拨快假时间越过 5 分钟保护窗口）
├── scripts/                           # 辅助脚本
│   ├── gen-sample-pdf.mjs             # 生成测试 PDF
│   ├── gen-sample-short-pdf.mjs       # 生成短页测试 PDF
│   ├── gen-sample-long-pdf.mjs        # 生成 60 页大文档测试 PDF
│   ├── gen-sample-link-pdf.mjs        # 生成带内部交叉引用链接的演示 PDF（画中画录制素材）
│   ├── gen-sample-outline-pdf.mjs     # 生成带大纲（XYZ dest 指向已知行）的测试 PDF
│   ├── gen-sample-references-pdf.mjs  # 生成条款 / Table / Figure 标题、重复编号与旋转页测试 PDF
│   ├── bump-version.mjs               # 同步 package.json / Cargo.toml / Cargo.lock / tauri.conf.json 版本号
│   └── prepare-release.mjs            # 发布前固化 CHANGELOG 版本段落并提取 Release notes
├── CHANGELOG.md                       # 版本变更记录（GitHub Release notes 来源）
├── package.json
├── vite.config.ts                     # Vite + Vitest 配置
├── playwright.config.ts               # Playwright 配置
├── tsconfig.json                      # 前端 TS 配置
├── tsconfig.node.json                 # Vite 配置文件的 TS 项目引用
└── index.html
```

## 5. 构建与运行命令

### 5.1 开发

```bash
# 仅启动 Vite 前端开发服务器（端口 1420）
npm run dev

# 启动 Tauri 桌面应用开发模式
npm run tauri-dev
```

`tauri dev` 会先启动 `npm run dev`，再拉起 Rust 窗口。

### 5.2 构建

```bash
# 构建前端生产包到 dist/
npm run build

# 构建完整桌面应用安装包（nsis / dmg / app）
npm run tauri-build

# 仅构建可执行文件（CI 发布模式，不生成安装包）
npm run tauri build -- --no-bundle
```

### 5.3 发版流程

通过 GitHub Actions 手动触发一键发布（`.github/workflows/release.yml`），当前仅发布 Windows 安装包与可执行文件，不进行 Windows 代码签名。

1. 开发过程中把变更记录到 `CHANGELOG.md` 的 `## [Unreleased]` 段落下（发布时为空则流程失败，不会打 tag）。
2. GitHub 仓库 → Actions → Release → Run workflow，输入版本号（如 `0.8.2`）。
3. workflow 自动：
   - 运行快速门禁（type-check / lint / 单元测试），失败即终止。
   - 用 `scripts/bump-version.mjs` 同步 `package.json` / `Cargo.toml` / `Cargo.lock` / `tauri.conf.json` 版本号。
   - 用 `scripts/prepare-release.mjs` 把 CHANGELOG 的 `[Unreleased]` 固化为 `## [x.y.z] - 日期` 段落，并提取该段落作为 Release notes。
   - commit（`release: vx.y.z`）+ 打 tag 并 push 到 master。
   - 在 Windows runner 用 `tauri-action` 构建 NSIS 安装包，自动生成 `.sig` 与 `latest.json`，创建 **Draft Release**（notes 取自 CHANGELOG 对应段落），并附加独立 exe `SpecReader AI v{version}.exe`。
4. 下载 Draft Release 中的安装包人工冒烟测试，确认无误后在 Release 页面点击 Publish。发布后 `latest.json` 生效，客户端启动 3 秒后自动检查发现新版本并提示下载重启。

> 更新源：updater endpoints 按序回退——首选 Gitee 固定 release（`https://gitee.com/patrickchq/SpecReader/releases/download/updater/latest.json`，tag 固定为 `updater`，由人工保证存在；国内用户避免白等 GitHub 超时），备用 GitHub Release 的 `latest.json`。GitHub Release 点 Publish 后 `.github/workflows/gitee-sync.yml` 自动触发（也可手动 dispatch 补同步，tag 可不带 `v` 前缀）：全量下载 release 资产，由 `scripts/sync-gitee-release.mjs` 按「signature == `.sig` 文件内容」反查更新包文件名（Tauri v2 NSIS 更新包是 `-setup.exe` + `.sig`，不产 `.nsis.zip`），把 `latest.json` 的下载地址改写为 Gitee 附件直链，再通过 Gitee API 先删旧附件后上传。依赖 GitHub Secret `GITEE_TOKEN`（Gitee 私人令牌，projects 权限）。

> 注意：Tauri 更新包签名私钥保存在 `~/.tauri/specreader.key`，需配置为 GitHub Secret `TAURI_SIGNING_PRIVATE_KEY`。

### 5.4 测试与代码质量

```bash
# 前端单元 / 集成测试
npm run test

# 监听模式
npm run test:watch

# 覆盖率报告
npm run test:coverage

# E2E 测试（自动启动 Vite dev server）
npm run test:e2e

# E2E UI 模式
npm run test:e2e:ui

# 依次运行单元测试与 E2E 测试
npm run test:all

# TypeScript 类型检查
npm run type-check

# ESLint 代码检查
npm run lint

# Prettier 格式检查
npm run format:check

# 后端 Rust 测试
cd src-tauri && cargo test
```

## 6. 运行时架构

### 6.1 前端 - 后端边界

所有前端与 Rust 后端的通信均通过 Tauri `invoke` 完成，封装在 `src/services/*.ts` 中。

当前暴露的命令：

- `read_pdf_bytes(filePath: string)`：读取 PDF 原始字节；同一遍读取中算好 SHA-256 并写入 `pdf_hash_cache` 预热（`warm_pdf_hash_cache`），随后的 `get_pdf_hash` 仅 metadata 校验即命中缓存，局域网文件整条打开链路只需一遍网络传输。
- `get_pdf_hash(filePath: string)`：计算 PDF SHA-256 hash。
- `get_pdf_file_size(filePath: string)`：返回文件字节数（fs metadata，不读内容），供内存预算在加载字节前记账。
- `load_pdf_data(filePath: string)`：加载 `<AppData>/SpecReader/annotations/{hash}.json`。
- `save_pdf_data(filePath: string, data: PdfData)`：保存批注与会话引用。
- `load_session(sessionId: string)`：加载单个会话 JSON。
- `save_session(session: InterpretationSession)`：保存会话 JSON。
- `delete_session(sessionId: string)`：删除会话文件及关联的截图图片目录。
- `save_session_image(sessionId: string, data: Vec<u8>)`：会话图片（截图工具 / 用户上传附件）原子落盘到 `sessions/{session_id}/`（前端按 `Array.from(bytes)` 传输，同 `export_binary_file` 约定），返回文件名引用。
- `read_session_image(sessionId: string, file: string)`：读回会话图片字节（`file` 仅允许纯文件名，防路径穿越），追问回放图片消息与 chatbox 缩略图用。
- `read_user_image(filePath: string)`：读取用户经系统对话框选择的图片字节（提问/追问附件用）；扩展名白名单 png/jpg/jpeg/webp/gif/bmp + 20MB 上限（metadata 先查），不走 PDF 授权白名单。
- `authorize_pdf_path(filePath: string)`：将用户通过对话框选择的 PDF 路径加入后端授权白名单，`read_pdf_bytes` / `get_pdf_hash` 会校验该白名单；要求文件真实存在，白名单与校验两侧均以 canonicalize 后的路径比对（防符号链接 / `..` 别名绕过）。
- `load_settings()` / `save_settings(settings: AppSettings)`：加载 / 保存应用设置（LLM 平台/模型 + 目标语言 + Agent Tools 总开关 + 联网搜索开关 + 悬停翻译开关 + 条款链接悬停预览开关 + 日志级别 + 解读记录排序方式 + 界面主题 + lastSeenVersion）；`load_settings` 返回前强制 `apiKey=""`，Key 只经系统钥匙串按平台读写。
- `load_recent_files()` / `save_recent_files(files: RecentFile[])`：加载 / 保存最近打开文件列表（`RecentFile` 含 `pinned` 置顶与 `lastPage` 阅读页码字段，旧数据通过 `#[serde(default)]` 兼容）。
- `check_files_exist(paths: string[])`：批量检查文件是否仍存在于磁盘，最近文件面板用它置灰已移动/删除的条目。
- `export_text_file(file_path: string, content: string)`：把用户经系统保存对话框选定的路径写入文本文件（解读分享导出 .md、AI 回答 SVG 图导出 .svg 使用，原子写入，不走 PDF 授权白名单）；扩展名白名单 .md/.txt/.svg，拒绝写入 AppData 内部路径。
- `export_binary_file(file_path: string, data: Vec<u8>)`：同上但写二进制（带批注打印 PDF 导出，扩展名白名单 .pdf）；data 经 serde_json 数组传输（前端 `Array.from(bytes)`，嵌套 Uint8Array 会被序列化成对象不能用）。
- `export_data_backup(file_path)` / `restore_data_backup(file_path)`：导出 / 恢复完整持久化用户数据 ZIP。导出目标限 .zip 且拒绝 AppData 内部路径；备份含 annotations / sessions / 图片 / settings / recent_files，settings 的 apiKey 强制清空。恢复校验 manifest 格式版本、路径白名单、文件清单、JSON 和 SHA-256，先生成恢复前 ZIP，再经 staging + rollback 替换；不触碰 logs / dict / print。
- `open_print_file(request: ipc::Request)`：接收 IPC 原始字节（前端 `invoke(cmd, bytes)`），落盘 `<AppData>/SpecReader/print/`（文件名带纳秒+序号唯一后缀，先写新文件再清理 mtime 早于 10 分钟宽限期的旧 pdf，保护刚 spawn 给阅读器的文件）后用平台指定阅读器打开（macOS `open -a Preview` / Windows 经 `rundll32 url.dll,FileProtocolHandler` 调起 `microsoft-edge:` 协议打开 Edge——刻意不走 `cmd /c start`，cmd 的 %var% 变量扩展会吃掉 URL 中非 ASCII 用户名的百分号编码），不走系统默认 PDF 关联防止回环到本应用。
- `open_path(path: string)`：仅允许打开 `http://` / `https://` URL，禁止本地文件路径与目录。
- `open_logs_dir()`：打开应用日志目录，供用户导出排查。
- `check_dictionary()`：检查本地 ECDICT 词典是否存在及大小。
- `download_dictionary()`：下载 ECDICT SQLite 词典（支持断点续传），通过 `dictionary-download-progress` event 推送进度。
- `lookup_word(word: string)`：查询单词释义。
- `open_default_apps_settings()`：打开系统默认应用设置页（Windows），配合 PDF 文件关联引导。
- `check_api_key(platform_id)` / `delete_api_key(platform_id)`：按平台检查 / 删除钥匙串中的 API Key；key 按平台分条目存储（`llm_api_key_{platform_id}`，`secure_storage.rs`），旧单条目 `llm_api_key` 透明迁移。
- `chat_completions_stream(params, onEvent: Channel<StreamEvent>)`：LLM 请求后端代理（`llm_proxy.rs`），见 6.3。
- `cancel_chat_completions(request_id)`：中止进行中的 LLM 流。
- `web_tools_search(query, count, need_content)` / `web_tools_fetch(url)`：DeepSeek Search/Fetch API 代理（`web_tools.rs`），Key 固定取钥匙串 `deepseek` 平台条目；fetch 校验 URL scheme/host/凭据，402/429/404/401 等错误分类为面向模型的文案且不回显响应体（防 Key 泄漏）。
- `test_connection(...)`：测试当前平台配置连通性（配置向导与设置页使用）。
- `report_activation()`：匿名激活上报，无参数。后端固定向 `activation.rs` 的 `ACTIVATION_ENDPOINT`（`https://wetesting.cn/api/public/specreader/activations`）发送 `{"event":"ai_activated","schema":1}`，2xx 后写入 `activation.json`。
- `take_pending_open_pdfs()`：返回并清空后端缓存的冷启动待打开 PDF 路径（前端在 `open-pdf` listener 注册完成后调用一次）。

### 6.2 数据持久化

后端将数据存在 **AppData** 目录下，根目录由 `src-tauri/src/paths.rs` 的 `app_data_dir()` 统一返回 `<AppData>/SpecReader`；因 bundle identifier 变更，首次访问会把旧目录 `<data_dir>/photonee/SpecReader` 事务化迁移到新位置（先整体拷到同级 `SpecReader.migrating-<pid>` 临时目录，全部成功后原子 rename；失败清理临时目录下次启动重试，符号链接指向文件则复制目标内容、指向目录或 dangling 则跳过不中止）：

```
<AppData>/
└── SpecReader/
    ├── annotations/
    │   ├── {pdf_hash}.json        # 批注 + 关联 session ids
    │   └── sessions/
    │       ├── {session_id}.json  # 解读会话详情（图片只存文件名引用）
    │       └── {session_id}/      # 会话图片（截图工具 + 用户上传附件，delete_session 连带清理）
    │           └── {ts}-{seq}.jpg
    ├── dict/
    │   ├── ecdict.sqlite          # ECDICT 本地离线词典（首次启用悬停翻译时下载）
    │   └── ecdict.sqlite.extract/ # 解压临时目录
    ├── logs/
    │   └── app.log                # 应用运行日志（默认 Warn 级别，可在设置中调整，保留最近 3 个文件各 10 MB）
    ├── print/
    │   └── SpecReader-print-{nanos}-{seq}.pdf  # 打印临时文件（文件名唯一；open_print_file 先写新文件，再清理 mtime 早于 10 分钟宽限期的旧 pdf）
    ├── activation.json            # 匿名激活已成功标记（独立保存，不进入完整数据备份）
    ├── settings.json              # LLM 平台/模型 + 目标语言 + Agent Tools 开关 + 联网搜索开关 + 悬停翻译开关 + 条款链接悬停预览开关 + 日志级别 + 解读记录排序方式 + 界面主题 + lastSeenVersion（已读过更新内容的版本号）
    └── recent_files.json          # 最近打开文件列表
```

- 批注坐标以 **PDF 原始坐标（scale=1）**保存，渲染时乘以当前 scale。
- 文件 hash 用于识别同一 PDF，重命名不影响恢复。
- 旧版格式是纯 annotation 数组，后端仍兼容读取。

### 6.3 LLM 调用

LLM 流量已整体改为 **Rust 后端代理**（`src-tauri/src/llm_proxy.rs`），前端不再直接发起 HTTP 请求：

- 前端 `services/llm.ts` 的 `streamChatCompletion` 通过 `invoke("chat_completions_stream", { params, onEvent: Channel })` 建立流，AsyncGenerator 桥接 Channel 事件；abort 走 `cancel_chat_completions`。
- 后端从磁盘 settings 读 baseUrl / model、按 `platformId` 从钥匙串读 API Key，reqwest 流式 POST 后经 `tauri::ipc::Channel<StreamEvent>` 逐事件推给前端；SSE tool_call 片段按 `index` 累积，`finish_reason` 时一次性下发完整 toolCall。
- **API Key 不暴露给 webview**：`load_settings` 返回前强制 `apiKey=""`，旧版明文 key 自动迁移进钥匙串后从磁盘清除；`save_settings` 收到非空 key 只写钥匙串，钥匙串不可用则拒绝保存。
- Prompt 模板（`buildSelectionPrompt` 翻译/解读、`buildCustomInterpretPrompt` 自定义解读、`buildSystemPrompt`）仍在 `services/llm.ts`，已 i18n 化（走 `i18n.t`，模板文案在 locales JSON）；均接收 `targetLanguage` 参数。所有会话统一追加 `llm.pageNumberingAddendum`，规定页码默认为 PDF 从 1 开始的物理页序号、禁止自行推测印刷页换算。启用 Agent Tools 时 system prompt 追加 `llm.toolsSystemAddendum` 工具使用引导段（与用户可编辑 system prompt 解耦）；有选区证据或工具可用时另追加 `llm.citationSystemAddendum`，要求只用程序分配的来源 ID 输出 `[[cite:...]]`。
- 用户可见的 LLM 错误文案统一由 `services/llmError.ts` 的 `llmErrorToMessage()` 产出（配置向导 / 设置页 / 解读 / 翻译共用同一份友好中文，文案在 locales 的 `llm.error.*` 段）；后端原始报错（常为英文）只经 `services/logs.ts` 写日志，不进 UI。新增 LlmError kind 时需同步 `llmError.ts` 与两边 locales。
- LLM 配置与目标语言通过 `services/settings.ts` 持久化到后端 AppData；首次启动时会从旧的 `localStorage` 键 `standardread-llm-config` 迁移一次。
- 平台预设集中在 `src/data/platformPresets.ts`（9 个：`deepseek` / `kimi` / `xiaomimimo` / `bailian` / `glm` / `volcengine` / `openrouter` / `openai` / `custom`，含 `supportsTools` / `supportsThinking` / `supportsVision` / `contextWindow` / `apiKeyHelpUrl` 等字段）；`PlatformId` 联合类型就在本文件定义，`services/settings.ts` re-export。`supportsVision` 为模型级标记（视觉能力），按各平台官方文档逐型号标记（2026-12 核对：deepseek-flash、kimi-k3.1/k3、mimo-v2.6 全系、qwen4-max/qwen3.7-plus/qwen3.8-max/qwen3.8-flash、glm-5.4/glm-5.3-flash/glm-4.6v、doubao-seed-2.2/evolving/2.1 全系、gpt-5.6 全系及 openrouter 收录型号均为视觉模型），决定 agent loop 是否注入页面截图工具；判定走 `modelSupportsVision()`。默认平台 `deepseek`、默认模型 `deepseek-flash`，默认目标语言为 `中文`。
- 平台特例参数：thinking=enabled 时 `build_request_body` 统一附带 `reasoning_effort: "high"`；GLM-5.3 / 5.4 系列 thinking 只接受 `enabled`，Kimi K3.1 始终思考，后端对这些模型的 disabled 请求静默省略 thinking 参数（`llm_proxy.rs`），Kimi K3.1 另以 `reasoning_effort: "low"` 降低强制思考链路开销，避免翻译/摘要等请求被平台拒绝或默认使用 max 强度。

### 6.4 核心状态流

```
App.tsx（编排层，具体状态已下沉到 hooks）
├── useTabs：tabs / activeTabId / secondaryTabId   # PDF Tab 状态（单视图 + 并排视图）+ 休眠调度（addTab 唯一触发点、activateTab/wakeTab/gotoTabPage/关tab顶替时唤醒，`getHibernationContext` 由 App 以 ref 回填 secondary 与流式会话信息；所有 Tab 写入同步维护 tabsRef，hash 计算后的去重/预算/插入在无 await 的串行同步 commit 中完成）
├── usePersistence：annotations / sessions / stashes / selection（首轮成功收尾后 fire-and-forget 生成 `session.summary`（`summary-{id}` 流、thinking disabled）；`handleDeleteSession` 连带删除 PDF 标记与磁盘会话；`handleReinterpretSession` 沿用 sources+首条 prompt 另起新会话并重映射批注；`handleFreeQuestion` 创建空 sources 锚定会话并主动标脏锚定 hash——否则无批注变更时 sessionIds 永不写盘；首次加载按 hash single-flight 并与本地编辑合并，保存按 hash/sessionId 分队列串行、按 revision 清脏，flush 最多两轮 best-effort）
├── useRightPanelLayout：rightVisible / rightPanelWidth
├── useRecentFiles：recentFiles
├── useSplitView：splitPct                         # 并排视图左右面板比例
├── useFileDrop：isFileDragOver                    # 系统文件拖放（拖 PDF 进窗口即打开 + 全窗口遮罩，含看门狗兜底隐藏）
├── settings / settingsOpen                        # 全局设置与 Modal
├── dictionaryStatus                               # 本地 ECDICT 词典状态（存在性、下载进度）
├── wizardOpen                                     # 首次启动配置向导（settings 加载后对全部平台 checkApiKey，全未配置才自动弹出；设置里可重跑）
├── focusedViewer                                  # 分屏时决定选区消费（浮动工具条/暂存/解读）跟随哪个屏；面板暂存与解读记录为双屏合并显示
└── pdfCacheRef                                    # App 级 PDF bytes 缓存（filePath→Uint8Array），同步给 syncOpenPdfs

App.tsx 还接入：
├── TitleBar            # 自定义标题栏（品牌区 data-tauri-drag-region + RecentFilesBar + 打开PDF/设置 + 窗口控制）
├── SetupWizard         # 首次启动配置向导
├── updater             # 启动 3 秒后 checkUpdateInfo，有更新弹 WhatsNewModal（展示 notes 更新内容 + 马上升级/稍后），失败仅记日志；设置「关于」页可手动检查
├── whatsnew            # settingsLoaded 后比对 getVersion 与 settings.lastSeenVersion，不一致且 CHANGELOG 有对应段落则弹「本次更新内容」（首次安装不弹直接记录），关闭时写回 lastSeenVersion
└── `open-pdf` 系统事件监听 + `take_pending_open_pdfs`（单实例 / 文件关联打开 PDF，含冷启动补取）
（main.tsx 顶层以 ErrorBoundary 包裹整个应用）

PdfViewer.tsx（协调层：UI + 组合 hooks）
├── usePdfDocument                      # pdf / numPages / isLoading / outline
├── useViewportManager                  # pageViewports / visiblePages / 预加载
├── useZoomAnchor                       # 缩放锚点（isZooming 抑制）
├── useSearchDomain                     # 跨 text item 短语搜索索引/高亮/导航（PDF 原始坐标）
├── useScrollPageSync                   # 滚动页码同步 + scrollTop 上报
├── useTabRestore                       # tab 状态恢复（keep-alive：仅 tab 首次打开时挂载恢复）+ pending 跳转（激活带回的同页 pending 直接清除）
├── pageNum / scale                     # 本组件持有的页码与缩放状态
├── jumpOpen / flashPage                # Cmd/Ctrl+G 跳页面板与跳页闪卡（面板提交才闪，600ms 定时清除）
├── useLinkPreviews                     # 条款链接悬停预览（PdfPage onLinkHover 上报 → 计时弹窗；LinkPreviewPopup 列表）
├── usePanScroll + spaceHeld            # Space 按住临时 pan（手型工具）：直写 scrollTop/scrollLeft，仅溢出时生效；keyup/blur 复位
├── PageRail                            # 右侧页码滑轨（连续模式拖动直写 scrollTop，页码由 useScrollPageSync 停息重算收敛）
├── 文本选区 → onSelection
└── PdfPage                             # 单页渲染组件；悬停取词（useWordLookup + WordTooltip）已下沉到 PdfPage

AiChatPanel.tsx
├── expandedId / expandedStashIds / sessionScope（「当前文档/所有已打开 Tab/全部文档」过滤）/ sortMode（排序方式，受控于 App 的 settings.sessionSortMode）
├── tabRequest（App 传入的 tab 激活请求：PDF 侧加入暂存 → 暂存 tab，按 nonce 变化生效）
├── expandSessionRequest（App 传入的 chatbox 进入请求：发起解读 / 自定义解读发送 / 重新解读后直接进入新会话 chatbox 观看流式输出，点击主屏或副屏解读标记的「查看解读」也经同一入口展开；含切到解读 tab，按 nonce 变化生效，重复点击同一标记也可重新进入，与自由提问行为一致）
└── 检测到 isStreaming 会话时启动流；一轮对话（含多个工具轮次）的 reasoningContent 与全部 `toolEvents` 由 `sessions.ts` 的 `collectTurnProcess` 归组到该轮最终 assistant 消息上——AI 侧一轮最多两个框：过程气泡（思考 + 工具调用，`.ai-chat-process`）与正文气泡；长 user 消息折叠 + 来源片段卡片（可跳原文）；assistant 气泡 hover 复制 / 头部复制全部 / 删除会话；MarkdownRenderer 处理已验证 / 无效 / 普通未验证引用并回调 App 精确跳转，重复标题经 ReferenceCandidatesModal 选择

ToolCallsIndicator.tsx
└── 工具调用气泡：工具阶段（流式且最终正文未输出）自动展开全部调用明细，正文开始输出或流结束后自动收拢为一行摘要（可点击展开回看）

SettingsModal.tsx
└── 左侧分页设置弹窗：模型设置（平台/模型/Key）、功能设置（语言/悬停翻译/条款链接悬停预览（默认关闭）/Agent Tools 开关（默认关闭，开启后显示 maxToolRounds 轮次设置）/系统提示词）、系统设置（日志/默认打开方式/重跑向导）、关于（版本/软件更新/联系方式（点击复制邮箱）/License）
```

### 6.5 Agent Tools 工作流

仅作用于 **解读 / 自定义解读 / 追问**（翻译不启用）：

```
runSessionStream（usePersistence.ts）
├── pdfToolsEnabled = agentToolsEnabled && preset.supportsTools && action ∈ {explain, custom}
├── webSearchEnabled = settings.webSearchEnabled && preset.supportsTools && action ∈ {explain, custom}（独立开关）
├── toolsEnabled = pdfToolsEnabled || webSearchEnabled；若启用：beginToolSession() 创建瞬态 ToolSession（finally 中 dispose）
├── 每轮 streamChatCompletion 可能返回 toolCall 事件（options 分别传 enableTools / enableWebSearch，后端据此组装工具集）
│   └── onToolCall 更新最终 assistant 消息的 toolEvents（running）
├── 轮次结束有 toolCalls 且未达 maxToolRounds：
│   ├── 插入 assistant(toolCalls + reasoningContent) 消息并落盘
│   ├── 执行 toolSession.executeToolCall（web_search / web_fetch 路由到 webTools.ts，其余走 PDF 工具；同参去重，错误转文本；PDF 工具返回程序分配的 SourceEvidence）
│   ├── 更新 toolEvents 为 done
│   └── 插入 tool(toolCallId, content, evidence) 消息并落盘 → 进入下一轮
└── 无 toolCalls 或达轮次上限：提取最终回答的 [[cite:...]] 为 citations，收尾写入累计 usage，finishStreaming
```

- PDF 文档实例为**瞬态**：每个 agent loop 内按需懒建 `PDFDocumentProxy`，loop 结束 `dispose` 销毁；不与 viewer 共享，避免切 tab 时生命周期耦合。
- 授权边界：白名单由前端 `pdfToolsRegistry.ts` 执行，只保留当前打开 tab 的轻量元数据（`fileHash` / `fileName` / `filePath` / `numPages`），工具只服务登记在册的 hash；`getPdfBytes` 优先复用 App 级 bytes 缓存，未命中时回退 `read_pdf_bytes`。（后端 `StreamParams.authorized_file_hashes` 为保留字段，未启用。）
- 工具消息（assistant-tool + tool result）会持久化到会话，追问时原样回放，并携带 `toolCalls` / `toolCallId` / `reasoningContent`；PDF 工具消息另携带 `evidence`，最终回答的 `citations` 只引用这些程序生成的证据或 session.sources，前端校验失败即无效，不能人工确认。
- 页面截图工具 `screenshot_pdf_page`（仅视觉模型，`modelSupportsVision` 门控，经 `StreamParams.enableVision` 让后端注入 schema）：前端把页面渲染成 JPEG（≤144 DPI、最长边 2048px、铺白底、quality 0.85，支持 0-1 归一化区域裁剪、原点左上），先 `save_session_image` 落盘，tool 消息只持久化 `images` 文件名引用；图片以合成 user 消息（content parts：`llm.toolImageContext` 文本 + base64 data URL）发给模型——各平台视觉 API 都只允许 user 消息带图，且同一批 toolCalls 的全部 tool 响应必须紧跟 assistant 消息（DeepSeek 会校验 adjacency），因此合成图片消息一律插在该批 tool 响应的末尾。合成消息不落盘，追问/重载时由 `buildApiMessages` + `read_session_image` 从引用重建（文件缺失则跳过图片）；同参去重命中只复用文本、不重复注入图片；落盘失败降级为纯文本结果。后端 `ChatMessage.content` 为 untagged enum（string 或 parts 数组），图片 parts 原样透传。
- 轮次上限：`settings.maxToolRounds`（默认 **20**，见 `settings.ts` 的 `DEFAULT_SETTINGS`；UI 输入范围 **5–200**，失焦与保存时校正边界）。
- 联网工具 `web_search` / `web_fetch`：独立于「智能文档查阅」的开关 `settings.webSearchEnabled`（默认关闭），schema 由后端 `web_tools()` 在 `enable_web_search` 时注入（即使 `enable_tools=false`）；前端执行层 `services/webTools.ts` 经 `web_tools_search` / `web_tools_fetch` 命令走 DeepSeek Search/Fetch API（Key 固定取 deepseek 平台钥匙串条目，与当前聊天平台无关），结果截断（单条 content 4000 / 搜索整体 16000 / fetch 正文 12000 字符）后作为 tool 消息回喂；未配置 Key 或计费/限流等错误都转为引导性 result 文本，不中断会话。system prompt 按开关分别追加 `llm.toolsSystemAddendum`（PDF 工具）与 `llm.webSearchSystemAddendum`（联网工具）。
- 超限优雅收尾：最后一轮把 tool 消息改写为 user 上下文、剥掉 assistant `toolCalls` 并追加 system 指令（i18n key `llm.toolLimitFinalInstruction`）；若模型仍返回 toolCalls 且无正文，用 `llm.toolLimitReachedFallback` 文案兜底。
- 降级：两个开关都关闭或平台 `supportsTools=false` 时行为同未启用工具的旧流程。

## 7. 代码组织约定

### 7.1 文件组织

- 每个 React 组件单独文件，同文件可包含私有子组件。
- 组件单元测试与组件同目录，命名 `{Component}.test.tsx`。
- 纯业务逻辑放在 `services/`，并配套 `{service}.test.ts`。
- 类型定义优先放在消费侧（如 `services/annotations.ts` 中定义 `Annotation`）。

### 7.2 命名与风格

- React 组件使用 **PascalCase**。
- 文件路径、函数、变量使用 **camelCase**。
- 类型 / 接口使用 **PascalCase**。
- Hook 与工具函数优先使用 `useCallback` / `useMemo` 避免不必要重渲染，尤其是传给子组件的回调。
- 副作用使用 `useEffect`，并注意清理（定时器、事件监听、IntersectionObserver、render task cancel）。

### 7.3 TypeScript

- `tsconfig.json` 开启 `strict`、`noUnusedLocals`、`noUnusedParameters`、`noFallthroughCasesInSwitch`。
- 模块为 `ESNext` + `bundler` 解析。
- 不要添加未使用的 import 或变量，否则会编译失败。

### 7.4 CSS

- 全局样式（reset、壳层布局、tab 栏、分割条、icon-btn 基础样式）集中在 `src/App.css`（已收缩）。
- 每个组件另有同名 `{Component}.css`，由组件文件顶部 `import`；未使用 CSS Modules / Tailwind。
- 类名使用连字符（kebab-case），状态类如 `.active`、`.expanded`、`.streaming`、`.highlighted`。

### 7.5 注释

- 复杂交互逻辑（如连续滚动页码检测、跳转锁）需要写清楚原因。
- 中文注释与文档保持一致。

## 8. 测试策略

### 8.1 前端单元 / 集成测试

- **Vitest** 配置在 `vite.config.ts`：
  - `globals: true`
  - `environment: "jsdom"`
  - setup 文件：`src/test/setup.ts`
  - 匹配：`src/**/*.{test,spec}.{ts,tsx}`
  - 覆盖率 provider：`v8`
- 测试文件已 40+ 个，与源码同目录（`{name}.test.ts(x)`），按类别概括：
  - `services/`：annotations / settings / llm（Channel 流桥接、Prompt 构建）/ sessions / stash / pdfTools / pdfToolsRegistry / updater / clipboard 等，覆盖 CRUD、invoke mock、错误转文本、白名单拒绝等路径。
  - `hooks/`：usePersistence（Agent loop 全流程、流式中断、tab 清理）、useViewportManager / useZoomAnchor / useScrollPageSync / useTabRestore / useSearchDomain（页码、缩放、恢复回归的重灾区）、useRecentFiles / useSplitView / useDrag 等。
  - `components/`：PdfViewer（pageJump / state）、PdfPage、AiChatPanel、SettingsModal、RecentFilesBar、SelectionToolbar、AnnotationMarker、ToolCallsIndicator、SetupWizard 等渲染与交互。
  - `utils/`：zoomAnchor / fitToWidth / popupPosition / clipboard 等纯函数基准。
  - 完整清单直接看代码内 `*.test.*` 文件与 `TESTING.md`（含历史 bug 修复记录）。
- Mock 策略：
  - `setup.ts` 中全局 mock `crypto.randomUUID`、`localStorage`、`matchMedia`、`IntersectionObserver`、`ResizeObserver`。
  - 相关测试用 `vi.doMock("@tauri-apps/api/core")` mock `invoke`。
  - `App.test.tsx` mock `PdfViewer` 避免加载 pdfjs-dist。
  - `AiChatPanel.test.tsx` mock `streamChatCompletion`。
  - 涉及悬停翻译的测试还需 mock `@tauri-apps/api/event` 的 `listen`，并为 `check_dictionary` / `download_dictionary` 提供 handler。

### 8.2 E2E 测试

- Playwright 启动 `npm run dev` 作为 webServer，访问 `http://localhost:1420`，共 15 个 spec：
  - `app.spec.ts`：主布局、顶部最近文件入口、设置 Modal、面板显隐。
  - `pdf-page-jump.spec.ts`：连续滚动模式下页码跳转正确性、Cmd/Ctrl+G 跳页面板（输入回车跳转 + 闪卡）、右侧滑轨拖动跳页，使用 mock 的 Tauri `invoke` 返回 PDF 字节。
  - `pdf-outline-jump.spec.ts`：大纲点击精确跳转到 dest 所在行（fixtures `sample-outline.pdf` 由 `gen-sample-outline-pdf.mjs` 生成，XYZ dest 指向已知行位置，断言 scrollTop = 页首 + pdfY×scale − 留白）。
  - `multi-tab-state.spec.ts`：多 tab 页码/批注隔离、关闭 tab 后状态保持。
  - `pdf-large-doc.spec.ts`：>50 页大文档回归——适合宽度不横向偏移、深度缩放页码不抖动、快速切换 tab 恢复页码（fixtures 含 `gen-sample-long-pdf.mjs` 生成的 60 页 PDF）。
  - `pdf-rapid-zoom.spec.ts`：快速缩放回归。
  - `pdf-selection-translate.spec.ts`：选区翻译流程。
  - `pdf-interpret-stream.spec.ts`：发起解读后自动进入会话 chatbox 并流式输出回答；覆盖含空行/箭头的 SVG 与 `\(...\)` / `\[...\]` 公式渲染。
  - `pdf-reference-navigation.spec.ts`：AI 回复中的条款 / Table / Figure 标题精确跳转、重复编号候选与旋转页定位；复合页码以 PDF 物理页为准，印刷页经 PageLabels 跳转（fixtures `sample-references.pdf` 由 `gen-sample-references-pdf.mjs` 生成）。
  - `pdf-search.spec.ts`：全文搜索命中高亮并滚动到所在页、Enter / Shift+Enter 匹配间跳转、无匹配空态。
  - `pdf-link-preview.spec.ts`：条款链接悬停预览（悬停弹窗渲染目标页、移开自动关闭）。
  - `pdf-split-view.spec.ts`：并排对照（tab 栏按钮进入/退出分屏、拖拽 tab 到阅读区进入分屏、释放在阅读区外取消）。
  - `pdf-space-pan.spec.ts`：Space 按住拖拽 pan（连续滚动模式下滚动位置不弹回、不按 Space 时拖拽仍是文字选择）。
  - `pdf-tab-budget.spec.ts`：Tab 休眠/唤醒回归（字节预算与存活 viewer 数两条预算线、唤醒后页码恢复）+ per-tab 内存成本测量；init script 在每次 `get_pdf_hash` 时拨快假时间 6 分钟，越过 5 分钟休眠保护窗口。
  - `whats-new.spec.ts`：升级后首次启动弹「本次更新内容」（mock `plugin:app|version` 与 settings 的 `lastSeenVersion` 不一致），断言内容取自 CHANGELOG 对应版本段落、关闭后 `save_settings` 写回当前版本；版本一致时不弹。
- 单实例与文件关联需在打包后的安装包上手动验证，E2E 较难覆盖。

### 8.3 后端测试

- `src-tauri/src/lib.rs` 包含 `#[cfg(test)]` 模块。
- 覆盖：hash 计算、文件大小 metadata 读取、annotation 路径确定性、批注持久化往返、旧格式兼容、会话 CRUD、session id 路径穿越防护、PDF 路径授权、原子文件写入、最近文件 pinned/lastPage 字段兼容、`check_files_exist` 存在性判断、`check_dictionary` / `lookup_word` 非阻塞 I/O。
- `src-tauri/src/secure_storage.rs` 包含 `MemoryStorage` 测试实现，覆盖 API Key 钥匙串存取、失败降级。
- 纯逻辑与 `tauri::AppHandle` 解耦，便于测试。

## 9. 安全与隐私注意事项

- **PDF 不上传云端**：文件仅在本地读取和渲染。
- **仅主动选择的内容发送给 LLM**：翻译 / 解读只发送用户选中的文本片段，不会自动上传整篇文档。
- **API Key 存储**：API Key 通过 Rust `keyring` crate 按平台分条目存入系统钥匙串（`llm_api_key_{platform_id}`，旧单条目自动迁移，迁移确认新条目写入成功后才删旧条目）；`settings.json` 中只保留空占位，且 `load_settings` 返回前强制 `apiKey=""`，Key 不回传 webview（LLM 请求走后端代理）。钥匙串不可用时 `save_settings` 会明确拒绝保存并返回错误，不回退明文存储。
- **Base URL 强制 https**：后端发 LLM 请求前校验 baseUrl scheme，明文 `http://` 仅放行 localhost / 127.0.0.1 / ::1（本地网关），其余拒绝并以 `insecureBaseUrl` 错误提示（见 §6.3 与 `llmError.ts`）。空 `apiKey` 沿用钥匙串 Key 时，目标只能是平台官方端点或当前已保存配置的同源地址；切换到新的自定义源必须重新输入 Key，防止被污染的 webview 改 Base URL 后经后端代理外发已有 Key。
- **不要在前端日志中打印 API Key 或完整文件内容**；`services/logs.ts` 的 `redactSensitiveInfo` 会统一脱敏 `sk-` / `Bearer` / 主目录路径。
- Tauri CSP 已配置（`tauri.conf.json`：`default-src 'self'`；`connect-src 'self'` + localhost，不含 `https:`——webview 无任何外联需求，引入新的外部资源时需同步收紧）。webview 视为半信任面：导出命令限扩展名白名单 + 拒绝 AppData 内部路径，PDF 授权要求文件真实存在且按 canonicalize 路径比对。联网搜索/抓取请求同样只经后端 `web_tools.rs` 代理发出（DeepSeek Key 不进 webview），webview CSP 无需放开。

## 10. 常见改动注意事项

### 10.1 修改 Tauri 命令

1. 在 `src-tauri/src/lib.rs` 添加 `#[tauri::command]` 函数。
2. 在 `run()` 的 `generate_handler![...]` 中注册。
3. 在 `src/services/*.ts` 中封装 TypeScript 调用。
4. 如有需要，在 `src/test/mocks/tauri.ts` 或相关测试中添加 mock handler。

### 10.2 修改数据模型

- Rust 与 TypeScript 的 `Annotation`、`InterpretationSession`、`StashSource`、`AppSettings`、`RecentFile` 等类型需要**保持同步**。
- 新增字段尽量使用 `#[serde(default)]` 和 `?` / `skip_serializing_if`，保持旧数据兼容。
- 如需破坏性变更，请同时编写旧数据迁移逻辑。

### 10.3 修改本地词典

- ECDICT 下载源、临时文件路径、最终文件路径集中在 `src-tauri/src/dictionary.rs` 顶部常量；`SPECREADER_DICT_URL` 环境变量可覆盖下载源。
- 下载支持断点续传：依赖服务器 `Accept-Ranges: bytes`，临时文件为 `ecdict.sqlite.zip.tmp`，最终文件为 `dict/ecdict.sqlite`（解压临时目录 `ecdict.sqlite.extract/`）。
- 下载过程带重试机制：单块读取超时、连接中断或服务器返回非成功状态码时，会自动从已下载位置重试最多 5 次，并继续通过 `dictionary-download-progress` event 推送进度。
- 解压防 zip 炸弹：总解压大小上限 1.5GB；预留 sha256 校验常量（当前为空串，跳过校验）。
- 解压后的 SQLite 文件通过文件头魔数 `SQLite format 3\0` 定位，不依赖 zip 内的文件名（避免中文文件名编码问题）。
- 解压后的校验（`verify_sqlite_dict` 查 stardict 表 + sha256）任一分支失败，都会在返回 Err 前删除 final_path 上的残留损坏文件（`remove_corrupt_dict_file`），否则 `download_dictionary` 因 final_path.exists() 直接返回成功、下载永久锁死。
- 替换词库时，建议同时删除旧 `ecdict.sqlite` 与 `.tmp`，并清空 `DICT_CONNECTION` 缓存。

### 10.4 修改 Prompt

- Prompt 模板函数集中在 `src/services/llm.ts`，模板文案已 i18n 化，实际文案在 `locales/zh-CN.json` / `en.json` 的 `llm.*` 段，改文案需两边同步。
- 修改后检查 `services/llm.test.ts` 中相关断言是否仍然成立。

### 10.5 修改 UI 布局

- 双栏宽度、最小宽度、默认比例等常量在 `App.tsx` 顶部：
  - `MIN_PANEL_WIDTH = 240`
  - `RIGHT_PANEL_MIN_WIDTH = 280`
  - `RIGHT_PANEL_DEFAULT_FRACTION = 3 / 8`
- 连续滚动相关常量（padding、spacing）同时在 `PdfViewer.tsx` 与 CSS 中定义，修改时需两边同步。

### 10.6 修改 Agent Tools

- 工具 schema 与累积逻辑在后端 `src-tauri/src/llm_proxy.rs`；工具名固定 snake_case（`list_open_pdfs` / `read_pdf_page` / `search_in_pdf` / `screenshot_pdf_page` / `web_search` / `web_fetch`，前三个定义在 `builtin_tools()`，截图工具在 `vision_tools()` 且仅 `enable_vision` 时注入，联网工具在 `web_tools()` 且仅 `enable_web_search` 时注入），新增/修改工具需同步前端 `pdfTools.ts`（web 工具进一步路由到 `webTools.ts`）。
- 前端工具实现在 `src/services/pdfTools.ts`（PDF 工具）与 `src/services/webTools.ts`（联网工具，后端命令在 `src-tauri/src/web_tools.rs`）；任何错误都应捕获并转为 result 文本，不得向 loop 抛异常。`read_pdf_page` / `search_in_pdf` 对无文本层返回 `TEXT_LAYER_UNAVAILABLE`，引导视觉截图或 OCR，不得误报为空页或无匹配。
- 授权与元数据在 `src/services/pdfToolsRegistry.ts`；`App.tsx` 通过 `syncOpenPdfs(tabs, getCachedBytes)` 同步当前打开 tab。修改注册表接口时需同步 `App.tsx` 调用点与 `pdfToolsRegistry.test.ts`。
- Agent loop 在 `hooks/usePersistence.ts` 的 `runSessionStream`；修改轮次、去重、收尾逻辑时需同步 `usePersistence.test.tsx`。
- UI 状态组件为 `components/ToolCallsIndicator.tsx`。
- 相关 i18n key 在 `locales/zh-CN.json` / `en.json` 的 `tools.*`、`settings.webSearch*` 与 `llm.toolsSystemAddendum` / `llm.webSearchSystemAddendum` / `llm.citationSystemAddendum` 段，修改后需两边同步。

## 11. 持续集成

CI 分层触发，避免每次 push 都跑全量：

| Workflow       | 触发                               | 内容                                                                                                                                                             |
| -------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci-quick.yml` | 非 master 分支 push                | type-check / lint / 单元测试（目标 < 5 分钟）                                                                                                                    |
| `ci-full.yml`  | master push / PR                   | 上述全部 + 前端 build + cargo test / clippy / audit + Windows cargo check（windows-latest 原生 job）+ 双浏览器 E2E + npm audit（四个 job 并行，Rust 依赖有缓存） |
| `release.yml`  | 手动 dispatch（输入版本号）        | 一键发布，见 5.3 发版流程                                                                                                                                        |
| `landing.yml`  | master 上 `landing/**` 变更 / 手动 | 部署 GitHub Pages                                                                                                                                                |

约定：

- `docs/**`、`landing/**`、`**.md` 的变更不触发 CI（paths-ignore）。
- 审计类检查（npm audit / cargo audit）只在 master 集成时运行，不作为日常 push 门禁；cargo-audit 通过 `taiki-e/install-action` 安装预编译二进制。
- 每个 workflow 都配置了 concurrency 自动取消同分支的旧 run。

本地仍可单独运行各层测试以加快反馈：

```bash
npm ci
npx playwright install chromium
npm run test
npm run test:e2e
cd src-tauri && cargo test
```

## 12. 参考文档

- `docs/PRD.md`：产品需求、MVP 范围、数据模型。
- `docs/AGENT_TOOLS_DESIGN.md`：完整目标架构（Tools、Clause 索引、术语表、测试清单、表格多模态读取）。
- `docs/TAB_HIBERNATION_DESIGN.md`：Tab 休眠设计（取消固定个数上限、双预算线、LRU 候选选择、唤醒恢复路径）。
- `docs/LLM_PLATFORM_COMPATIBILITY.md`：各 LLM 平台 OpenAI 兼容性调研（平台预设参考）。
- `docs/BACKLOG.md`：未修复工程项与未实施产品建议（整理自已删除的历史评审文档）。
- `docs/ACTIVATION_API.md`：匿名激活客户端流程、HTTP 契约、服务端计数与日志最小化设计。
- `TESTING.md`：详细测试说明与已发现的 bug 修复记录。
- `README.md`：快速开始与项目简介（英文主文档，中文版为 `README.zh-CN.md`）。

## 13. 版本信息

- 前端版本：`1.4.0`
- Tauri 应用版本：`1.4.0`
- 产品名称：`SpecReader AI`
- 应用标识：`com.photonee.specreader`
