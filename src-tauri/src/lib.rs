use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;
use tauri::Emitter;
#[allow(unused_imports)]
use tauri::Manager;

const LOG_FILE_NAME: &str = "app";
const MAX_LOG_FILE_SIZE: u128 = 10 * 1024 * 1024; // 10 MB

mod activation;
mod backup;
mod dictionary;
mod llm_proxy;
mod paths;
mod secure_storage;
mod web_tools;

const OPEN_PDF_EVENT: &str = "open-pdf";

struct CachedHash {
    hash: String,
    modified: SystemTime,
    size: u64,
}

/// Application-wide state shared across Tauri commands.
///
/// `allowed_paths` tracks PDF files that the user has explicitly authorized
/// through the file dialog or recent-files list. Commands that read PDF bytes
/// or compute hashes must validate paths against this set to prevent arbitrary
/// file access from the webview.
///
/// `pdf_hash_cache` avoids re-reading large PDFs on every annotation save/load
/// by caching the SHA-256 hash keyed on file metadata (mtime + size).
///
/// `dict_connection` reuses a single SQLite connection for dictionary lookups
/// instead of opening a new connection per query. It is reset after a
/// dictionary download so the next lookup opens the new file.
struct AppState {
    allowed_paths: Mutex<HashSet<PathBuf>>,
    api_key_storage: Arc<dyn secure_storage::ApiKeyStorage>,
    pdf_hash_cache: Arc<Mutex<HashMap<PathBuf, CachedHash>>>,
    dict_connection: Arc<Mutex<Option<rusqlite::Connection>>>,
    /// Cancellation flags for in-flight LLM streaming requests, keyed by request_id.
    cancel_tokens: llm_proxy::CancelMap,
    /// PDF paths requested before the frontend listener is ready (e.g. cold
    /// start via file association). Every `open-pdf` emit also records the
    /// path here so the frontend can drain it on mount; hot-start emits are
    /// harmless duplicates because the frontend dedupes.
    pending_open_paths: Mutex<Vec<String>>,
}

impl AppState {
    fn new() -> Self {
        Self {
            allowed_paths: Mutex::new(HashSet::new()),
            api_key_storage: Arc::new(secure_storage::KeyringStorage),
            pdf_hash_cache: Arc::new(Mutex::new(HashMap::new())),
            dict_connection: Arc::new(Mutex::new(None)),
            cancel_tokens: Arc::new(Mutex::new(HashMap::new())),
            pending_open_paths: Mutex::new(Vec::new()),
        }
    }

    fn authorize_path(&self, path: &std::path::Path) {
        self.allowed_paths
            .lock()
            .unwrap()
            .insert(path.to_path_buf());
    }

    fn is_path_allowed(&self, path: &std::path::Path) -> bool {
        self.allowed_paths.lock().unwrap().contains(path)
    }

    fn record_pending_open_path(&self, path: &str) {
        self.pending_open_paths
            .lock()
            .unwrap()
            .push(path.to_string());
    }

    fn take_pending_open_paths(&self) -> Vec<String> {
        std::mem::take(&mut *self.pending_open_paths.lock().unwrap())
    }
}

fn is_pdf_path(path: &str) -> bool {
    std::path::Path::new(path)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("pdf"))
        .unwrap_or(false)
}

fn validate_pdf_access(state: &AppState, file_path: &str) -> Result<(), String> {
    let path = std::path::Path::new(file_path);
    if !is_pdf_path(file_path) {
        log::warn!(
            "Security audit: rejected non-PDF access attempt: {}",
            sanitize_path_for_log(file_path)
        );
        return Err(format!("Not a PDF file: {}", file_path));
    }
    // 白名单中存的是 canonicalize 后的路径，比对前对传入路径做同样处理。
    let canonical = std::fs::canonicalize(path)
        .map_err(|_| format!("PDF file does not exist: {}", file_path))?;
    if !state.is_path_allowed(&canonical) {
        log::warn!(
            "Security audit: unauthorized PDF access attempt: {}",
            sanitize_path_for_log(file_path)
        );
        return Err(format!("PDF path is not authorized: {}", file_path));
    }
    Ok(())
}

fn sanitize_path_for_log(path: &str) -> &str {
    std::path::Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(path)
}

fn extract_pdf_path(args: &[String]) -> Option<String> {
    // Skip the executable itself, then take the first argument that looks like a PDF path.
    args.iter()
        .skip(1)
        .find(|a| a.to_lowercase().ends_with(".pdf"))
        .cloned()
}

fn emit_open_pdf(app_handle: &tauri::AppHandle, args: &[String]) {
    if let Some(path) = extract_pdf_path(args) {
        log::info!(
            "Security audit: single-instance activation with PDF: {}",
            sanitize_path_for_log(&path)
        );
        notify_open_pdf(app_handle, path);
    }
}

/// Record the requested PDF path in `pending_open_paths` and emit the
/// `open-pdf` event. Recording happens before emitting so a cold-start
/// request (frontend listener not yet registered) is never lost: the
/// frontend drains the pending list via `take_pending_open_pdfs` on mount.
fn notify_open_pdf(app_handle: &tauri::AppHandle, path: String) {
    app_handle
        .state::<AppState>()
        .record_pending_open_path(&path);
    if let Err(e) = app_handle.emit(OPEN_PDF_EVENT, path) {
        log::warn!("Failed to emit open-pdf event: {}", e);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();

    // Register the single-instance plugin first so that file-association launches
    // are reliably forwarded to the already-running instance before other plugins
    // can spin up their own state.
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        emit_open_pdf(app, &args);
    }));

    let builder = builder
        .manage(AppState::new())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());

    let app = builder
        .setup(|app| {
            let handle = app.handle().clone();
            emit_open_pdf(&handle, &std::env::args().collect::<Vec<_>>());

            // Initialize logging for both debug and release builds so users can
            // provide logs when reporting issues. Logs are written under the app
            // data directory and never include sensitive content such as API keys,
            // full PDF text, or user file paths.
            let base_dir = paths::app_data_dir(app.handle())?;
            let logs_dir = base_dir.join("logs");
            if !logs_dir.exists() {
                std::fs::create_dir_all(&logs_dir)
                    .map_err(|e| format!("Failed to create logs directory: {}", e))?;
            }

            // Honor the log level from settings; fall back to Info in debug builds
            // and Warn in release builds if the setting is missing or invalid.
            let settings = load_settings_from_disk(&base_dir).unwrap_or_default();
            let log_level = parse_log_level(&settings.log_level)
                .or({
                    if cfg!(debug_assertions) {
                        Some(log::LevelFilter::Info)
                    } else {
                        Some(log::LevelFilter::Warn)
                    }
                })
                .unwrap();

            app.handle().plugin(
                tauri_plugin_log::Builder::default()
                    .level(log_level)
                    .target(tauri_plugin_log::Target::new(
                        tauri_plugin_log::TargetKind::Folder {
                            path: logs_dir,
                            file_name: Some(LOG_FILE_NAME.to_string()),
                        },
                    ))
                    .max_file_size(MAX_LOG_FILE_SIZE)
                    .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(3))
                    .timezone_strategy(tauri_plugin_log::TimezoneStrategy::UseLocal)
                    .build(),
            )?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            read_pdf_bytes,
            open_path,
            open_logs_dir,
            open_default_apps_settings,
            get_pdf_hash,
            get_pdf_file_size,
            authorize_pdf_path,
            take_pending_open_pdfs,
            load_pdf_data,
            save_pdf_data,
            load_session,
            save_session,
            delete_session,
            save_session_image,
            read_session_image,
            read_user_image,
            load_settings,
            save_settings,
            check_api_key,
            delete_api_key,
            load_recent_files,
            save_recent_files,
            check_files_exist,
            export_text_file,
            export_binary_file,
            export_data_backup,
            restore_data_backup,
            open_print_file,
            check_dictionary,
            download_dictionary,
            lookup_word,
            activation::report_activation,
            llm_proxy::chat_completions_stream,
            llm_proxy::cancel_chat_completions,
            llm_proxy::test_connection,
            web_tools::web_tools_search,
            web_tools::web_tools_fetch
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|_app_handle, _event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = _event {
            // Finder file-open / single-instance activation: pick the first PDF
            // URL and emit it to the frontend so the existing window opens it.
            for url in urls {
                // `url.to_string()` keeps the `file://` scheme; convert to a
                // real filesystem path instead. Skip URLs that are not files.
                let path = match url.to_file_path() {
                    Ok(p) => p.to_string_lossy().into_owned(),
                    Err(()) => {
                        log::warn!("Skipping non-file URL in open event: {}", url);
                        continue;
                    }
                };
                if is_pdf_path(&path) {
                    log::info!(
                        "Security audit: macOS open-url activation with PDF: {}",
                        sanitize_path_for_log(&path)
                    );
                    notify_open_pdf(_app_handle, path);
                    break;
                }
            }
        }
    });
}

#[tauri::command]
fn open_logs_dir(app: tauri::AppHandle) -> Result<(), String> {
    let base_dir = paths::app_data_dir(&app)?;
    let logs_dir = base_dir.join("logs");
    if !logs_dir.exists() {
        std::fs::create_dir_all(&logs_dir)
            .map_err(|e| format!("Failed to create logs directory: {}", e))?;
    }
    open::that(&logs_dir).map_err(|e| format!("Failed to open logs directory: {}", e))
}

#[tauri::command]
fn open_default_apps_settings() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        open::that("ms-settings:defaultapps")
            .map_err(|e| format!("Failed to open default apps settings: {}", e))
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("Setting the default PDF reader is only supported on Windows".to_string())
    }
}

#[tauri::command]
fn take_pending_open_pdfs(state: tauri::State<'_, AppState>) -> Vec<String> {
    state.take_pending_open_paths()
}

#[tauri::command]
async fn open_path(path: String) -> Result<(), String> {
    validate_open_url(&path)?;
    open::that(&path).map_err(|e| format!("Failed to open path: {}", e))
}

fn validate_open_url(path: &str) -> Result<(), String> {
    if path.starts_with("http://") || path.starts_with("https://") {
        Ok(())
    } else {
        Err(format!("open_path only supports http/https URLs: {}", path))
    }
}

#[tauri::command]
async fn authorize_pdf_path(
    state: tauri::State<'_, AppState>,
    file_path: String,
) -> Result<(), String> {
    authorize_pdf_path_core(state.inner(), &file_path)
}

fn authorize_pdf_path_core(state: &AppState, file_path: &str) -> Result<(), String> {
    if !is_pdf_path(file_path) {
        return Err(format!("Not a PDF file: {}", file_path));
    }
    let path = std::path::Path::new(file_path);
    // 威胁模型：webview 视为半信任面（可能被 XSS 污染），授权命令自身收窄——
    // 只授权磁盘上真实存在的 PDF 文件，并以 canonicalize 后的路径入白名单，
    // 消除符号链接 / `..` 别名绕过。残余风险（把磁盘已有 PDF 读进 webview
    // 内存）由 CSP 无外联通道（connect-src 不含 https:）兜底。
    if !path.is_file() {
        log::warn!(
            "Security audit: authorize attempt for non-existent/non-file path: {}",
            sanitize_path_for_log(file_path)
        );
        return Err(format!("PDF file does not exist: {}", file_path));
    }
    let canonical =
        std::fs::canonicalize(path).map_err(|e| format!("Failed to resolve PDF path: {}", e))?;
    state.authorize_path(&canonical);
    Ok(())
}

/// 导出用户可见文本文件（如分享出去的解读 Markdown）到系统保存对话框选定的
/// 路径。与批注/会话写入不同，该路径由用户显式选择，不走 PDF 授权白名单；
/// 但 webview 是半信任面，命令仍收窄：扩展名白名单（.md / .txt / .svg）+
/// 拒绝 AppData 内部路径（防止覆写应用自身数据），见 export_target_guard。
#[tauri::command]
fn export_text_file(
    app: tauri::AppHandle,
    file_path: String,
    content: String,
) -> Result<(), String> {
    let app_data_dir = paths::app_data_dir(&app)?;
    export_text_file_core(&file_path, &content, &app_data_dir)
}

fn export_text_file_core(
    file_path: &str,
    content: &str,
    app_data_dir: &Path,
) -> Result<(), String> {
    export_target_guard(file_path, &["md", "txt", "svg"], app_data_dir)?;
    atomic_write(&PathBuf::from(file_path), content.as_bytes())
        .map_err(|e| format!("Failed to export file: {}", e))
}

/// 导出二进制文件（如带批注的打印 PDF）到系统保存对话框选定的路径。
/// 与 export_text_file 同一安全模型：扩展名白名单（.pdf）+ 拒绝 AppData 内部路径。
/// data 经 serde_json 数组传输（前端 Array.from(bytes)）。
#[tauri::command]
fn export_binary_file(
    app: tauri::AppHandle,
    file_path: String,
    data: Vec<u8>,
) -> Result<(), String> {
    let app_data_dir = paths::app_data_dir(&app)?;
    export_binary_file_core(&file_path, &data, &app_data_dir)
}

fn export_binary_file_core(
    file_path: &str,
    data: &[u8],
    app_data_dir: &Path,
) -> Result<(), String> {
    export_target_guard(file_path, &["pdf"], app_data_dir)?;
    atomic_write(&PathBuf::from(file_path), data)
        .map_err(|e| format!("Failed to export file: {}", e))
}

#[tauri::command]
fn export_data_backup(
    app: tauri::AppHandle,
    file_path: String,
) -> Result<backup::BackupSummary, String> {
    let base_dir = paths::app_data_dir(&app)?;
    export_target_guard(&file_path, &["zip"], &base_dir)?;
    backup::export_backup(&base_dir, Path::new(&file_path))
}

#[tauri::command]
fn restore_data_backup(
    app: tauri::AppHandle,
    file_path: String,
) -> Result<backup::RestoreReport, String> {
    let base_dir = paths::app_data_dir(&app)?;
    let path = Path::new(&file_path);
    if path.extension().and_then(|ext| ext.to_str()) != Some("zip") {
        return Err("Backup file must have a .zip extension".to_string());
    }
    let metadata =
        std::fs::metadata(path).map_err(|e| format!("Failed to inspect backup file: {}", e))?;
    if !metadata.is_file() {
        return Err("Backup source must be a regular file".to_string());
    }
    backup::restore_backup(&base_dir, path)
}

/// 导出目标的共同防线：父目录必须存在、扩展名在白名单内、目标不得落在
/// AppData 目录内部（防止被污染的 webview 覆写 settings / annotations 等
/// 应用自身数据）。拒绝时记安全审计日志。
fn export_target_guard(
    file_path: &str,
    allowed_exts: &[&str],
    app_data_dir: &Path,
) -> Result<(), String> {
    let path = PathBuf::from(file_path);
    let ext_ok = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| allowed_exts.iter().any(|a| ext.eq_ignore_ascii_case(a)))
        .unwrap_or(false);
    if !ext_ok {
        log::warn!(
            "Security audit: rejected export with disallowed extension: {}",
            sanitize_path_for_log(file_path)
        );
        return Err(format!(
            "Export only allows {} files: {}",
            allowed_exts.join("/."),
            file_path
        ));
    }
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty());
    if let Some(parent) = parent {
        if !parent.exists() {
            return Err(format!(
                "Export directory does not exist: {}",
                parent.display()
            ));
        }
        let canonical_parent = std::fs::canonicalize(parent)
            .map_err(|e| format!("Failed to resolve export directory: {}", e))?;
        let canonical_app_data =
            std::fs::canonicalize(app_data_dir).unwrap_or_else(|_| app_data_dir.to_path_buf());
        if canonical_parent.starts_with(&canonical_app_data) {
            log::warn!(
                "Security audit: rejected export into app data directory: {}",
                sanitize_path_for_log(file_path)
            );
            return Err("Export into the application data directory is not allowed".to_string());
        }
    }
    Ok(())
}

/// 把前端生成的打印 PDF 落盘到 AppData 的 print/ 目录，并用平台指定阅读器
/// 打开（macOS Preview / Windows Edge）。刻意不走系统默认 PDF 关联：若用户
/// 已把本应用设为默认 PDF 阅读器，默认打开会回环成本应用的新 tab，而本应用
/// 自身没有打印能力。原始字节经 IPC 请求体传入（前端 invoke(cmd, bytes)）。
#[tauri::command]
fn open_print_file(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        tauri::ipc::InvokeBody::Json(_) => {
            return Err("open_print_file expects raw PDF bytes".to_string());
        }
    };
    if bytes.is_empty() {
        return Err("open_print_file received empty PDF bytes".to_string());
    }
    let dir = paths::app_data_dir(&app)?.join("print");
    let path = write_print_temp_file(&dir, &bytes)?;
    open_with_platform_viewer(&path)
}

/// 打印临时文件清理的宽限期：只有 mtime 早于该时间的旧 pdf 才会被删除。
/// `open_with_platform_viewer` 是异步 spawn，系统阅读器可能还没读完文件；
/// 宽限期保护刚交出去（以及近期打印）的文件不被下一次打印删掉。
const PRINT_TEMP_GRACE: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// 打印临时文件名的唯一序号，配合纳秒时间戳避免同毫秒连续打印互相覆盖。
static PRINT_FILE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 写入 print 临时文件并清理过期旧文件。改「先写后删 + 宽限期」：新文件
/// 落盘后才清理，且只删 mtime 早于 PRINT_TEMP_GRACE 的旧 pdf——旧实现
/// 「先全删再写」会在快速连续打印时删掉刚 spawn 给阅读器还没读完的文件。
fn write_print_temp_file(dir: &Path, bytes: &[u8]) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("Failed to create print directory: {}", e))?;
    let nanos = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = PRINT_FILE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let path = dir.join(format!("SpecReader-print-{}-{}.pdf", nanos, seq));
    std::fs::write(&path, bytes).map_err(|e| format!("Failed to write print file: {}", e))?;
    // 清理过期旧文件：除新文件外、mtime 早于宽限期的 pdf。mtime 读取失败
    // 的条目保守保留。
    let cutoff = SystemTime::now().checked_sub(PRINT_TEMP_GRACE);
    if let (Ok(entries), Some(cutoff)) = (std::fs::read_dir(dir), cutoff) {
        for entry in entries.flatten() {
            let old = entry.path();
            if old == path || old.extension().is_none_or(|ext| ext != "pdf") {
                continue;
            }
            let too_old = entry
                .metadata()
                .and_then(|m| m.modified())
                .map(|m| m < cutoff)
                .unwrap_or(false);
            if too_old {
                let _ = std::fs::remove_file(&old);
            }
        }
    }
    Ok(path)
}

/// 构建 Windows 下调起 Edge 打印的命令行（程序 + 参数）。
///
/// 用 `rundll32 url.dll,FileProtocolHandler` 调起协议处理程序，而不是
/// `cmd /c start`：cmd 会对整条命令行做 %var% 变量扩展，打印临时文件
/// 落在 %APPDATA% 下（路径含用户名），中文用户名经 URL 百分号编码后
/// （%E5%BC%A0…）会被 cmd 当作变量名吃掉，Edge 收到乱码 URL 去打开
/// 不存在的文件。rundll32 不做 % 扩展，URL 原样传递。
#[cfg(any(target_os = "windows", test))]
fn windows_edge_command(path: &Path) -> Result<(&'static str, [String; 2]), String> {
    let url = tauri::Url::from_file_path(path)
        .map_err(|_| format!("Failed to build file URL for {}", path.display()))?;
    let edge_url = format!("microsoft-edge:{}", url);
    Ok((
        "rundll32.exe",
        ["url.dll,FileProtocolHandler".to_string(), edge_url],
    ))
}

fn open_with_platform_viewer(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-a", "Preview"])
            .arg(path)
            .spawn()
            .map_err(|e| format!("Failed to open Preview: {}", e))?;
        Ok(())
    }
    #[cfg(target_os = "windows")]
    {
        // Edge 在 Win10/11 必装且自带打印支持；经 microsoft-edge: 协议调起，
        // 与系统默认 PDF 关联解耦。
        let (program, args) = windows_edge_command(path)?;
        std::process::Command::new(program)
            .args(args)
            .spawn()
            .map_err(|e| format!("Failed to open Edge: {}", e))?;
        Ok(())
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        // Linux 没有必定存在的 PDF 阅读器，退回默认关联（若默认阅读器是本
        // 应用自身会回环；当前发布目标不含 Linux，接受该限制）。
        open::that(path).map_err(|e| format!("Failed to open PDF: {}", e))
    }
}

#[cfg(test)]
fn read_pdf_bytes_core(state: &AppState, file_path: &str) -> Result<Vec<u8>, String> {
    validate_pdf_access(state, file_path)?;
    std::fs::read(file_path).map_err(|e| format!("Failed to read PDF file: {}", e))
}

/// 文件元数据快照（mtime + size），作为 hash 缓存的一致性键。
#[derive(Clone, Copy)]
struct FileSnapshot {
    modified: SystemTime,
    size: u64,
}

/// stat 文件并取 mtime + size。`metadata()` 或 `modified()` 任一失败都返回
/// None：拿不到可靠快照就无法构造可信的缓存键（去掉旧的 UNIX_EPOCH 回退，
/// 那会让 mtime 不可用的文件永久信任缓存）。
fn snapshot_file_metadata(file_path: &str) -> Option<FileSnapshot> {
    let metadata = std::fs::metadata(file_path).ok()?;
    let modified = metadata.modified().ok()?;
    Some(FileSnapshot {
        modified,
        size: metadata.len(),
    })
}

fn compute_pdf_hash_cached(
    cache: &Arc<Mutex<HashMap<PathBuf, CachedHash>>>,
    file_path: &str,
) -> Result<String, String> {
    let path = PathBuf::from(file_path);
    // 取不到可靠快照时判脏不命中、直接全量计算且不写缓存。
    let Some(pre) = snapshot_file_metadata(file_path) else {
        return compute_pdf_hash(file_path);
    };

    {
        let cached = cache.lock().unwrap();
        if let Some(entry) = cached.get(&path) {
            // size changes always invalidate; modified is a best-effort check.
            // FAT32 and similar low-precision filesystems are covered by size.
            if entry.modified == pre.modified && entry.size == pre.size {
                return Ok(entry.hash.clone());
            }
        }
    }

    let hash = compute_pdf_hash(file_path)?;
    // 计算期间文件可能被替换（TOCTOU）：复核快照一致才写缓存，
    // 否则缓存会变成「新 metadata + 旧字节 hash」的错误映射。
    let consistent = snapshot_file_metadata(file_path)
        .is_some_and(|post| post.modified == pre.modified && post.size == pre.size);
    if consistent {
        cache.lock().unwrap().insert(
            path,
            CachedHash {
                hash: hash.clone(),
                modified: pre.modified,
                size: pre.size,
            },
        );
    }
    Ok(hash)
}

/// Hash bytes already in memory and warm the shared hash cache with the
/// file's current metadata, so a subsequent `get_pdf_hash` on the same path
/// only stats the file. Network-drive files then need a single transfer for
/// the whole open chain (bytes + hash) instead of two full reads.
///
/// `pre_read` 必须是读字节**之前**取得的快照；读后复核不一致则放弃预热——
/// 读期间文件被替换时，预热会缓存「新 metadata + 旧字节 hash」的错误映射。
fn warm_pdf_hash_cache(
    cache: &Arc<Mutex<HashMap<PathBuf, CachedHash>>>,
    file_path: &str,
    bytes: &[u8],
    pre_read: FileSnapshot,
) {
    use sha2::{Digest, Sha256};

    // 读后复核：mtime/size 任一变化都说明读到的字节可能已过期。
    let consistent = snapshot_file_metadata(file_path)
        .is_some_and(|post| post.modified == pre_read.modified && post.size == pre_read.size);
    if !consistent {
        return;
    }
    let hash = hex::encode(Sha256::digest(bytes));
    cache.lock().unwrap().insert(
        PathBuf::from(file_path),
        CachedHash {
            hash,
            modified: pre_read.modified,
            size: pre_read.size,
        },
    );
}

#[tauri::command]
async fn read_pdf_bytes(
    state: tauri::State<'_, AppState>,
    file_path: String,
) -> Result<tauri::ipc::Response, String> {
    // Path authorization uses tauri::State which is not Send, so keep it on
    // the async runtime thread before moving file I/O to spawn_blocking.
    validate_pdf_access(&state, &file_path)?;
    let cache = state.pdf_hash_cache.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // 读前先 stat 取快照，读完后由 warm_pdf_hash_cache 复核；
        // 快照取不到（stat/mtime 失败）则不预热，行为退化为两遍读取。
        let pre_read = snapshot_file_metadata(&file_path);
        let bytes =
            std::fs::read(&file_path).map_err(|e| format!("Failed to read PDF file: {}", e))?;
        if let Some(pre_read) = pre_read {
            warm_pdf_hash_cache(&cache, &file_path, &bytes, pre_read);
        }
        Ok::<_, String>(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn get_pdf_hash(
    state: tauri::State<'_, AppState>,
    file_path: String,
) -> Result<String, String> {
    validate_pdf_access(&state, &file_path)?;
    let cache = state.pdf_hash_cache.clone();
    tauri::async_runtime::spawn_blocking(move || compute_pdf_hash_cached(&cache, &file_path))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

/// Returns the file size in bytes without reading file contents. Used by the
/// frontend memory budget to account for a tab before its bytes are loaded.
#[tauri::command]
async fn get_pdf_file_size(
    state: tauri::State<'_, AppState>,
    file_path: String,
) -> Result<u64, String> {
    validate_pdf_access(&state, &file_path)?;
    tauri::async_runtime::spawn_blocking(move || pdf_file_size(&file_path))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

fn pdf_file_size(file_path: &str) -> Result<u64, String> {
    std::fs::metadata(file_path)
        .map(|m| m.len())
        .map_err(|e| format!("Failed to stat PDF file: {}", e))
}

fn compute_pdf_hash(file_path: &str) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;

    const CHUNK_SIZE: usize = 64 * 1024; // 64 KB

    let mut file =
        std::fs::File::open(file_path).map_err(|e| format!("Failed to open PDF file: {}", e))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; CHUNK_SIZE];

    loop {
        let n = file
            .read(&mut buffer)
            .map_err(|e| format!("Failed to read PDF file: {}", e))?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
    }

    Ok(hex::encode(hasher.finalize()))
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct AnnotationPosition {
    page: u32,
    x: f64,
    y: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    width: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    height: Option<f64>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Annotation {
    id: String,
    #[serde(rename = "type")]
    annotation_type: String,
    text: String,
    position: AnnotationPosition,
    content: String,
    #[serde(default)]
    is_streaming: bool,
    #[serde(default)]
    hidden: bool,
    #[serde(default)]
    created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stash_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    interpreted_group_size: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    interpreted_index: Option<u32>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
struct PdfAnnotationsFile {
    annotations: Vec<Annotation>,
    #[serde(default)]
    session_ids: Vec<String>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct StashSource {
    tab_id: String,
    file_name: String,
    file_path: String,
    file_hash: String,
    page: u32,
    pdf_x: f64,
    pdf_y: f64,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct StashItem {
    id: String,
    source: StashSource,
    text: String,
    #[serde(default)]
    created_at: u64,
}

/// 会话图片引用：图片字节落盘在 sessions/{session_id}/ 目录，消息只存文件名。
/// page 仅截图工具填写（来源页码），用户上传图片无页码概念不填。
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct SessionImageRef {
    file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    page: Option<u32>,
    /// 归一化裁剪区域（截图工具 region 参数），结构由前端定义，后端不透明透传。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    region: Option<serde_json::Value>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct SourceEvidence {
    id: String,
    file_hash: String,
    file_name: String,
    page: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    clause: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    quote: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pdf_y: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tool_call_id: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct CitationRef {
    evidence_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    label: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct InterpretationMessage {
    id: String,
    role: String,
    content: String,
    created_at: u64,
    /// Reasoning/thinking content (for ThinkingIndicator). Stored as opaque JSON.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning_content: Option<String>,
    /// Structured error if the message failed. Stored as opaque JSON.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<serde_json::Value>,
    /// Token usage for this message. Stored as opaque JSON.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    usage: Option<serde_json::Value>,
    /// Tool call ID when role == "tool".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tool_call_id: Option<String>,
    /// Tool name when role == "tool" (for display/audit only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    /// Tool calls initiated by an assistant message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tool_calls: Option<Vec<serde_json::Value>>,
    /// UI-facing summary of tool calls executed for this assistant message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tool_events: Option<Vec<serde_json::Value>>,
    /// 图片引用：tool 消息的截图工具结果、user 消息的用户上传图片。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    images: Option<Vec<SessionImageRef>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    evidence: Option<Vec<SourceEvidence>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    citations: Option<Vec<CitationRef>>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct InterpretationSession {
    id: String,
    sources: Vec<StashItem>,
    messages: Vec<InterpretationMessage>,
    #[serde(default)]
    is_streaming: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    streaming_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    action: Option<String>,
    created_at: u64,
    updated_at: u64,
    /// Last prompt_tokens from the most recent LLM call (for ContextWidget).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_prompt_tokens: Option<u32>,
    /// Whether this session is frozen due to context overflow.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    frozen: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    frozen_reason: Option<String>,
    /// LLM-generated one-line summary shown in the session list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    summary: Option<String>,
    /// 无选区自由提问会话的归属锚点（创建时 focused tab 的 fileHash 快照）。
    /// 空 sources 会话靠它参与可见性过滤与 sessionIds 持久化。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    anchor_file_hash: Option<String>,
    /// 锚点文档的文件名快照，供「全部文档」范围下文件未打开时显示来源行。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    anchor_file_name: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct SystemPrompts {
    translate: String,
    explain: String,
}

impl Default for SystemPrompts {
    fn default() -> Self {
        Self {
            translate: "你是一位检测认证行业标准文档翻译助手，擅长把英文标准条款准确翻译成{targetLanguage}。请保持专业术语准确，首次出现关键术语时保留原文，不要编造片段中未提及的条款或页码。".to_string(),
            explain: "你是一位检测认证行业标准文档阅读助手，擅长把复杂的英文标准条款解释得清晰易懂。请基于用户提供的文档片段用{targetLanguage}回答，不要编造片段中未提及的条款或页码。".to_string(),
        }
    }
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct LlmConfig {
    base_url: String,
    api_key: String,
    model: String,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct AppSettings {
    llm: LlmConfig,
    /// Platform preset ID (deepseek/kimi/bailian/glm/volcengine/openrouter/openai/custom)
    #[serde(default = "default_platform_id")]
    platform_id: String,
    /// Thinking mode: "enabled" | "disabled" | "auto"
    #[serde(default = "default_thinking")]
    thinking: String,
    /// Max tool call rounds (UI range 5–200; legacy 0 uses frontend runtime fallback)
    #[serde(default = "default_max_tool_rounds")]
    max_tool_rounds: u32,
    /// Whether the agent can use PDF tools during interpretation.
    #[serde(default = "default_agent_tools_enabled")]
    agent_tools_enabled: bool,
    /// 联网搜索开关：agent loop 额外下发 web_search / web_fetch 工具，
    /// 由后端经 DeepSeek Search/Fetch API 执行（使用 deepseek 平台的钥匙串 Key）。
    #[serde(default)]
    web_search_enabled: bool,
    #[serde(default = "default_target_language")]
    target_language: String,
    #[serde(default)]
    system_prompts: SystemPrompts,
    #[serde(default)]
    hover_translate: bool,
    /// 条款链接悬停预览（画中画）开关
    #[serde(default)]
    link_preview_enabled: bool,
    #[serde(default = "default_log_level")]
    log_level: String,
    /// Whether the right-side AI chat panel is visible.
    #[serde(default = "default_right_panel_visible")]
    right_panel_visible: bool,
    /// Persisted width of the right-side panel in pixels. A value of 0 means
    /// "not set, use default fraction".
    #[serde(default = "default_right_panel_width")]
    right_panel_width: u32,
    /// 解读记录列表排序方式："recentActivity" | "createdAt" | "page"
    #[serde(default = "default_session_sort_mode")]
    session_sort_mode: String,
    /// 界面主题："system" | "light" | "dark"
    #[serde(default = "default_theme")]
    theme: String,
    /// 上次已展示过「本次更新内容」的版本号；空串表示首次安装（不弹更新日志）。
    #[serde(default)]
    last_seen_version: String,
}

fn default_platform_id() -> String {
    "deepseek".to_string()
}

fn default_thinking() -> String {
    "auto".to_string()
}

fn default_max_tool_rounds() -> u32 {
    20
}

fn default_agent_tools_enabled() -> bool {
    false
}

fn default_target_language() -> String {
    "中文".to_string()
}

fn default_log_level() -> String {
    "warn".to_string()
}

fn default_right_panel_visible() -> bool {
    true
}

fn default_right_panel_width() -> u32 {
    0
}

fn default_session_sort_mode() -> String {
    "recentActivity".to_string()
}

fn default_theme() -> String {
    "system".to_string()
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            llm: LlmConfig {
                base_url: "https://api.deepseek.com/v1".to_string(),
                api_key: "".to_string(),
                model: "deepseek-flash".to_string(),
            },
            platform_id: default_platform_id(),
            thinking: default_thinking(),
            max_tool_rounds: default_max_tool_rounds(),
            agent_tools_enabled: default_agent_tools_enabled(),
            web_search_enabled: false,
            target_language: default_target_language(),
            system_prompts: SystemPrompts::default(),
            hover_translate: false,
            link_preview_enabled: false,
            log_level: default_log_level(),
            right_panel_visible: default_right_panel_visible(),
            right_panel_width: default_right_panel_width(),
            session_sort_mode: default_session_sort_mode(),
            theme: default_theme(),
            last_seen_version: String::new(),
        }
    }
}

fn same_url_origin(left: &reqwest::Url, right: &reqwest::Url) -> bool {
    left.scheme() == right.scheme()
        && left.host_str() == right.host_str()
        && left.port_or_known_default() == right.port_or_known_default()
}

/// 已保存的 Key 只能发往平台官方端点，或当前配置已经信任的同源自定义网关。
/// 否则被污染的 webview 可以先改 Base URL，再借后端代理把 Key 发到任意主机。
fn stored_key_base_url_allowed(platform_id: &str, base_url: &str, current: &AppSettings) -> bool {
    let Ok(candidate) = reqwest::Url::parse(base_url) else {
        return false;
    };
    if candidate.host_str().is_none() {
        return false;
    }
    let official_endpoint = candidate.scheme() == "https"
        && matches!(
            (platform_id, candidate.host_str().unwrap_or_default()),
            ("deepseek", "api.deepseek.com")
                | ("kimi", "api.moonshot.cn")
                | ("xiaomimimo", "api.xiaomimimo.com")
                | ("bailian", "dashscope.aliyuncs.com")
                | ("glm", "open.bigmodel.cn")
                | ("volcengine", "ark.cn-beijing.volces.com")
                | ("openrouter", "openrouter.ai")
                | ("openai", "api.openai.com")
        );
    if official_endpoint {
        return true;
    }
    if current.platform_id != platform_id {
        return false;
    }
    reqwest::Url::parse(&current.llm.base_url)
        .is_ok_and(|current_url| same_url_origin(&candidate, &current_url))
}

fn parse_log_level(level: &str) -> Option<log::LevelFilter> {
    match level.to_lowercase().as_str() {
        "trace" => Some(log::LevelFilter::Trace),
        "debug" => Some(log::LevelFilter::Debug),
        "info" => Some(log::LevelFilter::Info),
        "warn" => Some(log::LevelFilter::Warn),
        "error" => Some(log::LevelFilter::Error),
        _ => None,
    }
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct RecentFile {
    path: String,
    file_name: String,
    #[serde(default)]
    opened_at: u64,
    // 固定条目不参与时间淘汰，展示在面板顶部；旧数据没有该字段，默认为 false。
    #[serde(default)]
    pinned: bool,
    // 关闭 tab 时回写的阅读页码，用于「读到第 N 页」与恢复；旧数据无此字段。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_page: Option<u32>,
}

/// Report which of the given paths still exist on disk. Pure helper kept
/// separate from the Tauri command so it can be unit tested without an
/// async runtime.
fn paths_exist(paths: &[String]) -> Vec<bool> {
    paths
        .iter()
        .map(|p| std::path::Path::new(p).is_file())
        .collect()
}

fn annotations_dir(base_dir: &std::path::Path) -> std::path::PathBuf {
    let dir = base_dir.join("annotations");
    if !dir.exists() {
        if let Err(e) = std::fs::create_dir_all(&dir) {
            log::warn!("Failed to create annotations directory: {}", e);
        }
    }
    dir
}

fn sessions_dir(base_dir: &std::path::Path) -> std::path::PathBuf {
    let dir = annotations_dir(base_dir).join("sessions");
    if !dir.exists() {
        if let Err(e) = std::fs::create_dir_all(&dir) {
            log::warn!("Failed to create sessions directory: {}", e);
        }
    }
    dir
}

fn annotations_path(
    cache: &Arc<Mutex<HashMap<PathBuf, CachedHash>>>,
    base_dir: &Path,
    file_path: &str,
) -> Result<PathBuf, String> {
    let hash = compute_pdf_hash_cached(cache, file_path)?;
    let file_name = format!("{}.json", hash);
    let dir = annotations_dir(base_dir);
    Ok(dir.join(file_name))
}

fn session_path(base_dir: &Path, session_id: &str) -> Result<PathBuf, String> {
    validate_session_id(session_id)?;
    let dir = sessions_dir(base_dir);
    Ok(dir.join(format!("{}.json", session_id)))
}

fn validate_session_id(session_id: &str) -> Result<(), String> {
    if session_id.is_empty() {
        return Err("Invalid session id: empty".to_string());
    }
    if !session_id
        .chars()
        .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
    {
        return Err(format!("Invalid session id: {}", session_id));
    }
    Ok(())
}

fn settings_path(base_dir: &Path) -> PathBuf {
    base_dir.join("settings.json")
}

fn recent_files_path(base_dir: &Path) -> PathBuf {
    base_dir.join("recent_files.json")
}

/// Registry of per-file write locks. Atomic writes to the same destination
/// file are serialized; writes to different files can proceed concurrently.
///
/// Each entry is an `Arc<Mutex<()>>` so a single lock can be held for the
/// duration of the write while the registry itself is only held briefly.
static ATOMIC_WRITE_LOCKS: std::sync::OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> =
    std::sync::OnceLock::new();

fn file_write_lock(path: &Path) -> Result<Arc<Mutex<()>>, String> {
    let locks = ATOMIC_WRITE_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut locks = locks
        .lock()
        .map_err(|e| format!("Failed to acquire write lock registry: {}", e))?;
    Ok(locks
        .entry(path.to_path_buf())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone())
}

/// 全局自增序号，配合 pid 保证同进程内 atomic_write 临时文件名唯一。
static ATOMIC_WRITE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Atomically write `content` to `path` by first writing to a temporary file
/// in the same directory and then renaming it into place. This ensures that
/// `path` is never in a partially-written state if the process crashes.
///
/// Concurrent writes to the same destination are serialized; different files
/// can be written concurrently.
///
/// 临时文件名保留完整原文件名（含扩展名）并追加 `{pid}-{自增序号}`：
/// 旧实现用 `path.with_extension("tmp")`，同目录同 stem 不同扩展名的两个
/// 导出（如 `报告.md` / `报告.pdf`）会共享同一 tmp 文件、两把不同的锁并发
/// 写导致内容串位。写盘后经 `sync_all` fsync 再 rename，掉电不留半成品。
fn atomic_write(path: &Path, content: &[u8]) -> Result<(), String> {
    use std::io::Write;

    let file_lock = file_write_lock(path)?;

    let _guard = file_lock
        .lock()
        .map_err(|e| format!("Failed to acquire file write lock: {}", e))?;
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "atomic".to_string());
    let seq = ATOMIC_WRITE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp_path = path.with_file_name(format!("{}.tmp-{}-{}", file_name, std::process::id(), seq));
    {
        let mut tmp = std::fs::File::create(&tmp_path)
            .map_err(|e| format!("Failed to create temporary file: {}", e))?;
        tmp.write_all(content)
            .map_err(|e| format!("Failed to write temporary file: {}", e))?;
        tmp.sync_all()
            .map_err(|e| format!("Failed to sync temporary file: {}", e))?;
    }
    std::fs::rename(&tmp_path, path)
        .map_err(|e| format!("Failed to rename temporary file: {}", e))?;
    Ok(())
}

fn load_pdf_data_from_disk(
    cache: &Arc<Mutex<HashMap<PathBuf, CachedHash>>>,
    base_dir: &Path,
    file_path: &str,
) -> Result<PdfAnnotationsFile, String> {
    let path = annotations_path(cache, base_dir, file_path)?;
    if !path.exists() {
        return Ok(PdfAnnotationsFile::default());
    }
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read annotations file: {}", e))?;

    // Try new format first
    if let Ok(data) = serde_json::from_str::<PdfAnnotationsFile>(&raw) {
        return Ok(data);
    }

    // Backward compatibility: old format was a plain array of annotations
    if let Ok(annotations) = serde_json::from_str::<Vec<Annotation>>(&raw) {
        return Ok(PdfAnnotationsFile {
            annotations,
            session_ids: Vec::new(),
        });
    }

    // 文件存在但新旧格式都解析失败：JSON 已损坏。
    // 不能返回空数据（前端随后的防抖保存会覆盖原文件，永久丢失批注），
    // 先把原文件重命名备份，再返回错误让前端感知损坏。
    let timestamp = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let backup_path = path.with_file_name(format!(
        "{}.corrupt-{}",
        path.file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "annotations.json".to_string()),
        timestamp
    ));
    std::fs::rename(&path, &backup_path)
        .map_err(|e| format!("Failed to back up corrupt annotations file: {}", e))?;
    Err(format!(
        "Annotations file is corrupt and has been backed up to: {}",
        backup_path.display()
    ))
}

fn save_pdf_data_to_disk(
    cache: &Arc<Mutex<HashMap<PathBuf, CachedHash>>>,
    base_dir: &Path,
    file_path: &str,
    data: PdfAnnotationsFile,
) -> Result<(), String> {
    let path = annotations_path(cache, base_dir, file_path)?;
    let raw = serde_json::to_string_pretty(&data)
        .map_err(|e| format!("Failed to serialize annotations: {}", e))?;
    atomic_write(&path, raw.as_bytes())
        .map_err(|e| format!("Failed to write annotations file: {}", e))?;
    Ok(())
}

fn load_session_from_disk(
    base_dir: &std::path::Path,
    session_id: &str,
) -> Result<InterpretationSession, String> {
    let path = session_path(base_dir, session_id)?;
    if !path.exists() {
        return Err(format!("Session file not found: {}", session_id));
    }
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read session file: {}", e))?;
    let session: InterpretationSession =
        serde_json::from_str(&raw).map_err(|e| format!("Failed to parse session: {}", e))?;
    Ok(session)
}

fn save_session_to_disk(
    base_dir: &std::path::Path,
    session: InterpretationSession,
) -> Result<(), String> {
    let path = session_path(base_dir, &session.id)?;
    let raw = serde_json::to_string_pretty(&session)
        .map_err(|e| format!("Failed to serialize session: {}", e))?;
    atomic_write(&path, raw.as_bytes())
        .map_err(|e| format!("Failed to write session file: {}", e))?;
    Ok(())
}

fn delete_session_from_disk(base_dir: &std::path::Path, session_id: &str) -> Result<(), String> {
    let path = session_path(base_dir, session_id)?;
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| format!("Failed to delete session file: {}", e))?;
    }
    // 连带清理会话图片目录（screenshot_pdf_page 工具产生的截图）。
    // 目录不存在不算错误。
    let images_dir = session_images_dir(base_dir, session_id)?;
    if images_dir.exists() {
        std::fs::remove_dir_all(&images_dir)
            .map_err(|e| format!("Failed to delete session images directory: {}", e))?;
    }
    Ok(())
}

/// 会话图片目录：annotations/sessions/{session_id}/。
/// session_id 复用 validate_session_id 的路径穿越防护。
fn session_images_dir(base_dir: &Path, session_id: &str) -> Result<PathBuf, String> {
    validate_session_id(session_id)?;
    Ok(sessions_dir(base_dir).join(session_id))
}

/// 生成唯一图片文件名。没有 uuid/rand 依赖，用时间戳纳秒 + 进程内
/// 原子计数器保证唯一（同一会话的图片量小，冲突概率可忽略）。
fn unique_image_file_name() -> String {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("{}-{}.jpg", nanos, seq)
}

fn save_session_image_to_disk(
    base_dir: &std::path::Path,
    session_id: &str,
    data: &[u8],
) -> Result<String, String> {
    let dir = session_images_dir(base_dir, session_id)?;
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create session images directory: {}", e))?;
    let file_name = unique_image_file_name();
    atomic_write(&dir.join(&file_name), data)
        .map_err(|e| format!("Failed to write session image: {}", e))?;
    Ok(file_name)
}

/// 图片文件名必须是纯文件名：拒绝路径分隔符与 ".."，防止目录穿越。
fn validate_image_file_name(file: &str) -> Result<(), String> {
    if file.is_empty() || file.contains('/') || file.contains('\\') || file.contains("..") {
        return Err(format!("Invalid session image file name: {}", file));
    }
    Ok(())
}

fn read_session_image_from_disk(
    base_dir: &std::path::Path,
    session_id: &str,
    file: &str,
) -> Result<Vec<u8>, String> {
    let dir = session_images_dir(base_dir, session_id)?;
    validate_image_file_name(file)?;
    std::fs::read(dir.join(file)).map_err(|e| format!("Failed to read session image: {}", e))
}

pub(crate) fn load_settings_from_disk(base_dir: &std::path::Path) -> Result<AppSettings, String> {
    let path = settings_path(base_dir);
    if !path.exists() {
        return Ok(AppSettings::default());
    }
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read settings file: {}", e))?;
    let settings: AppSettings =
        serde_json::from_str(&raw).map_err(|e| format!("Failed to parse settings: {}", e))?;
    Ok(settings)
}

fn save_settings_to_disk(base_dir: &std::path::Path, settings: AppSettings) -> Result<(), String> {
    let path = settings_path(base_dir);
    let raw = serde_json::to_string_pretty(&settings)
        .map_err(|e| format!("Failed to serialize settings: {}", e))?;
    atomic_write(&path, raw.as_bytes())
        .map_err(|e| format!("Failed to write settings file: {}", e))?;
    Ok(())
}

/// Load settings from disk and migrate any plaintext API key into secure
/// storage. The returned `AppSettings` intentionally leaves `llm.api_key`
/// empty so the actual key is never exposed to the webview.
fn load_settings_with_storage(
    base_dir: &std::path::Path,
    storage: &dyn secure_storage::ApiKeyStorage,
) -> Result<AppSettings, String> {
    let mut settings = load_settings_from_disk(base_dir)?;
    match storage.retrieve(&settings.platform_id)? {
        Some(_) => {}
        None => {
            // Migrate a plaintext API key from older versions into the keyring.
            if !settings.llm.api_key.is_empty() {
                storage.store(&settings.platform_id, &settings.llm.api_key)?;
                // Clear the plaintext key from disk so it is no longer exposed.
                let mut cleared = settings.clone();
                cleared.llm.api_key = String::new();
                save_settings_to_disk(base_dir, cleared)?;
            }
        }
    }
    // Never return the real API key to the frontend.
    settings.llm.api_key = String::new();
    Ok(settings)
}

/// Persist settings. Non-sensitive fields are written to disk with an empty
/// apiKey field. If the incoming `llm.api_key` is non-empty it is stored in
/// secure storage; if it is empty the existing secure-storage entry is left
/// untouched (so the frontend never needs to hold the plaintext key). Reusing
/// that key with a new, non-official URL origin is rejected. If secure storage
/// fails, the entire save is rejected so the key is never silently written to disk.
fn save_settings_with_storage(
    base_dir: &std::path::Path,
    mut settings: AppSettings,
    storage: &dyn secure_storage::ApiKeyStorage,
) -> Result<(), String> {
    if !settings.llm.api_key.is_empty() {
        storage.store(&settings.platform_id, &settings.llm.api_key)?;
    } else {
        let current = load_settings_from_disk(base_dir)?;
        if !stored_key_base_url_allowed(&settings.platform_id, &settings.llm.base_url, &current)
            && storage.retrieve(&settings.platform_id)?.is_some()
        {
            return Err("更换 Base URL 后需要重新输入 API Key".to_string());
        }
    }
    settings.llm.api_key = String::new();
    save_settings_to_disk(base_dir, settings)
}

fn load_recent_files_from_disk(base_dir: &std::path::Path) -> Result<Vec<RecentFile>, String> {
    let path = recent_files_path(base_dir);
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read recent files file: {}", e))?;
    let files: Vec<RecentFile> =
        serde_json::from_str(&raw).map_err(|e| format!("Failed to parse recent files: {}", e))?;
    Ok(files)
}

fn save_recent_files_to_disk(
    base_dir: &std::path::Path,
    files: Vec<RecentFile>,
) -> Result<(), String> {
    let path = recent_files_path(base_dir);
    let raw = serde_json::to_string_pretty(&files)
        .map_err(|e| format!("Failed to serialize recent files: {}", e))?;
    atomic_write(&path, raw.as_bytes())
        .map_err(|e| format!("Failed to write recent files file: {}", e))?;
    Ok(())
}

#[tauri::command]
async fn load_pdf_data(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    file_path: String,
) -> Result<PdfAnnotationsFile, String> {
    // The hash lookup below opens and reads the file, so enforce the same
    // whitelist check as read_pdf_bytes / get_pdf_hash before any disk I/O.
    validate_pdf_access(&state, &file_path)?;
    let cache = state.pdf_hash_cache.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let base_dir = paths::app_data_dir(&app)?;
        load_pdf_data_from_disk(&cache, &base_dir, &file_path)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn save_pdf_data(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    file_path: String,
    data: PdfAnnotationsFile,
) -> Result<(), String> {
    // Same whitelist enforcement as load_pdf_data: annotations_path computes
    // the SHA-256 of file_path, which reads the file from disk.
    validate_pdf_access(&state, &file_path)?;
    let cache = state.pdf_hash_cache.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let base_dir = paths::app_data_dir(&app)?;
        save_pdf_data_to_disk(&cache, &base_dir, &file_path, data)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn load_session(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<InterpretationSession, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base_dir = paths::app_data_dir(&app)?;
        load_session_from_disk(&base_dir, &session_id)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn save_session(app: tauri::AppHandle, session: InterpretationSession) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base_dir = paths::app_data_dir(&app)?;
        save_session_to_disk(&base_dir, session)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn delete_session(app: tauri::AppHandle, session_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base_dir = paths::app_data_dir(&app)?;
        delete_session_from_disk(&base_dir, &session_id)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// 保存会话图片（screenshot_pdf_page 截图）到 AppData，session JSON 只存
/// 返回的文件名引用。data 经 serde_json 数组传输（前端 Array.from(bytes)）。
/// 返回文件名（不含目录）。
#[tauri::command]
async fn save_session_image(
    app: tauri::AppHandle,
    session_id: String,
    data: Vec<u8>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base_dir = paths::app_data_dir(&app)?;
        save_session_image_to_disk(&base_dir, &session_id, &data)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// 读取会话图片字节（前端转 base64 回填 data URL 用）。
#[tauri::command]
async fn read_session_image(
    app: tauri::AppHandle,
    session_id: String,
    file: String,
) -> Result<Vec<u8>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base_dir = paths::app_data_dir(&app)?;
        read_session_image_from_disk(&base_dir, &session_id, &file)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// 用户图片原始字节上限 20MB（metadata 先查，超限不读内容）。
const MAX_USER_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
/// 允许读取的图片扩展名（小写比对）。
const USER_IMAGE_EXTENSIONS: [&str; 6] = ["png", "jpg", "jpeg", "webp", "gif", "bmp"];

/// 读取用户经系统对话框选择的图片字节。不走 PDF 授权白名单：文件由用户
/// 显式选定，信任级别同 export_text_file 的用户选定路径；以扩展名白名单 +
/// 大小上限约束读取面。
fn read_user_image_from_disk(file_path: &str) -> Result<Vec<u8>, String> {
    let path = std::path::Path::new(file_path);
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase())
        .unwrap_or_default();
    if !USER_IMAGE_EXTENSIONS.contains(&ext.as_str()) {
        return Err(format!("Unsupported image extension: {}", ext));
    }
    let meta = std::fs::metadata(path).map_err(|e| format!("Failed to stat image: {}", e))?;
    if !meta.is_file() {
        return Err("Not a regular file".to_string());
    }
    if meta.len() > MAX_USER_IMAGE_BYTES {
        return Err(format!(
            "Image too large: {} bytes (limit {})",
            meta.len(),
            MAX_USER_IMAGE_BYTES
        ));
    }
    std::fs::read(path).map_err(|e| format!("Failed to read image: {}", e))
}

#[tauri::command]
async fn read_user_image(file_path: String) -> Result<Vec<u8>, String> {
    tauri::async_runtime::spawn_blocking(move || read_user_image_from_disk(&file_path))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn load_settings(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<AppSettings, String> {
    let storage = state.api_key_storage.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let base_dir = paths::app_data_dir(&app)?;
        load_settings_with_storage(&base_dir, storage.as_ref())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn save_settings(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    settings: AppSettings,
) -> Result<(), String> {
    let storage = state.api_key_storage.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let base_dir = paths::app_data_dir(&app)?;
        save_settings_with_storage(&base_dir, settings, storage.as_ref())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Check whether an API key is configured for a specific platform.
/// Returns a boolean instead of the plaintext key so the key never leaves
/// the backend.
#[tauri::command]
async fn check_api_key(
    state: tauri::State<'_, AppState>,
    platform_id: String,
) -> Result<bool, String> {
    let storage = state.api_key_storage.clone();
    tauri::async_runtime::spawn_blocking(move || {
        storage.retrieve(&platform_id).map(|key| key.is_some())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Delete the stored API key for a specific platform.
#[tauri::command]
async fn delete_api_key(
    state: tauri::State<'_, AppState>,
    platform_id: String,
) -> Result<(), String> {
    let storage = state.api_key_storage.clone();
    tauri::async_runtime::spawn_blocking(move || storage.delete(&platform_id))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn load_recent_files(app: tauri::AppHandle) -> Result<Vec<RecentFile>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base_dir = paths::app_data_dir(&app)?;
        load_recent_files_from_disk(&base_dir)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn save_recent_files(app: tauri::AppHandle, files: Vec<RecentFile>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base_dir = paths::app_data_dir(&app)?;
        save_recent_files_to_disk(&base_dir, files)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn check_files_exist(paths: Vec<String>) -> Result<Vec<bool>, String> {
    tauri::async_runtime::spawn_blocking(move || Ok(paths_exist(&paths)))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn check_dictionary(app: tauri::AppHandle) -> Result<dictionary::DictionaryStatus, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<dictionary::DictionaryStatus, String> {
        dictionary::check_dictionary(&app)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn download_dictionary(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let result = dictionary::download_dictionary(app).await;
    if result.is_ok() {
        if let Ok(mut conn) = state.dict_connection.lock() {
            *conn = None;
        }
    }
    result
}

#[tauri::command]
async fn lookup_word(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    word: String,
) -> Result<Option<dictionary::DictEntry>, String> {
    let dict_connection = state.dict_connection.clone();
    tauri::async_runtime::spawn_blocking(
        move || -> Result<Option<dictionary::DictEntry>, String> {
            dictionary::lookup_word(&dict_connection, &app, word)
        },
    )
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_open_paths_take_returns_and_clears() {
        // 冷启动时 open-pdf 事件可能在前端监听注册前发出，
        // 路径需入队保存，前端 mount 后 take 一次取走并清空。
        let state = AppState::new();
        state.record_pending_open_path("/tmp/a.pdf");
        assert_eq!(state.take_pending_open_paths(), vec!["/tmp/a.pdf"]);
        assert!(state.take_pending_open_paths().is_empty());
    }

    #[test]
    fn pending_open_paths_preserve_insertion_order() {
        let state = AppState::new();
        state.record_pending_open_path("/tmp/a.pdf");
        state.record_pending_open_path("/tmp/b.pdf");
        state.record_pending_open_path("/tmp/c.pdf");
        assert_eq!(
            state.take_pending_open_paths(),
            vec!["/tmp/a.pdf", "/tmp/b.pdf", "/tmp/c.pdf"]
        );
    }

    #[test]
    fn pending_open_paths_take_on_empty_returns_empty() {
        let state = AppState::new();
        assert!(state.take_pending_open_paths().is_empty());
    }

    #[test]
    fn pending_open_paths_can_enqueue_after_take() {
        // take 清空后，新的打开请求应能再次入队。
        let state = AppState::new();
        state.record_pending_open_path("/tmp/a.pdf");
        let _ = state.take_pending_open_paths();
        state.record_pending_open_path("/tmp/b.pdf");
        assert_eq!(state.take_pending_open_paths(), vec!["/tmp/b.pdf"]);
    }

    fn sample_annotation(id: &str) -> Annotation {
        Annotation {
            id: id.to_string(),
            annotation_type: "explain".to_string(),
            text: "hello".to_string(),
            position: AnnotationPosition {
                page: 1,
                x: 10.0,
                y: 20.0,
                width: None,
                height: None,
            },
            content: "content".to_string(),
            is_streaming: false,
            hidden: false,
            created_at: 123456,
            session_id: None,
            stash_id: None,
            interpreted_group_size: None,
            interpreted_index: None,
        }
    }

    fn sample_session(id: &str) -> InterpretationSession {
        InterpretationSession {
            id: id.to_string(),
            sources: vec![StashItem {
                id: "stash-1".to_string(),
                source: StashSource {
                    tab_id: "tab-1".to_string(),
                    file_name: "test.pdf".to_string(),
                    file_path: "/tmp/test.pdf".to_string(),
                    file_hash: "hash".to_string(),
                    page: 1,
                    pdf_x: 10.0,
                    pdf_y: 20.0,
                },
                text: "stash text".to_string(),
                created_at: 1000,
            }],
            messages: vec![InterpretationMessage {
                id: "msg-1".to_string(),
                role: "user".to_string(),
                content: "prompt".to_string(),
                created_at: 1,
                reasoning_content: None,
                error: None,
                usage: None,
                tool_call_id: None,
                name: None,
                tool_calls: None,
                tool_events: None,
                images: None,
                evidence: None,
                citations: None,
            }],
            is_streaming: false,
            streaming_message_id: None,
            action: Some("explain".to_string()),
            created_at: 1,
            updated_at: 2,
            last_prompt_tokens: None,
            frozen: None,
            frozen_reason: None,
            summary: None,
            anchor_file_hash: None,
            anchor_file_name: None,
        }
    }

    fn sample_settings() -> AppSettings {
        AppSettings {
            llm: LlmConfig {
                base_url: "https://api.example.com/v1".to_string(),
                api_key: "sk-test".to_string(),
                model: "deepseek-flash".to_string(),
            },
            platform_id: "deepseek".to_string(),
            thinking: "auto".to_string(),
            max_tool_rounds: 20,
            agent_tools_enabled: true,
            web_search_enabled: false,
            target_language: "中文".to_string(),
            system_prompts: SystemPrompts::default(),
            hover_translate: false,
            link_preview_enabled: false,
            log_level: "warn".to_string(),
            right_panel_visible: true,
            right_panel_width: 0,
            session_sort_mode: "recentActivity".to_string(),
            theme: "system".to_string(),
            last_seen_version: String::new(),
        }
    }

    fn sample_recent_files() -> Vec<RecentFile> {
        vec![
            RecentFile {
                path: "/tmp/a.pdf".to_string(),
                file_name: "a.pdf".to_string(),
                opened_at: 1,
                pinned: false,
                last_page: None,
            },
            RecentFile {
                path: "/tmp/b.pdf".to_string(),
                file_name: "b.pdf".to_string(),
                opened_at: 2,
                pinned: false,
                last_page: None,
            },
        ]
    }

    #[test]
    fn session_old_format_without_anchor_fields_deserializes() {
        // 旧版本会话 JSON 没有 anchorFileHash / anchorFileName（无选区自由提问的
        // 归属锚点），反序列化应回退为 None，且缺失时不序列化。
        let raw = r#"{"id":"s1","sources":[],"messages":[],"isStreaming":false,"createdAt":1,"updatedAt":2}"#;
        let session: InterpretationSession = serde_json::from_str(raw).unwrap();
        assert_eq!(session.anchor_file_hash, None);
        assert_eq!(session.anchor_file_name, None);
        let serialized = serde_json::to_string(&session).unwrap();
        assert!(!serialized.contains("anchorFileHash"));
        assert!(!serialized.contains("anchorFileName"));
    }

    #[test]
    fn session_message_images_roundtrip() {
        // 带 images 引用的消息（tool 截图结果 / user 上传图片）经 save/load
        // 往返后引用不丢失；page 缺省时回退 None 且不序列化。
        let base = tempfile::tempdir().unwrap();
        let mut session = sample_session("session-img");
        session.messages[0].images = Some(vec![
            SessionImageRef {
                file: "a.jpg".to_string(),
                page: Some(2),
                region: Some(serde_json::json!({"x": 0.1, "y": 0.2, "width": 0.3, "height": 0.4})),
            },
            SessionImageRef {
                file: "b.jpg".to_string(),
                page: None,
                region: None,
            },
        ]);
        save_session_to_disk(base.path(), session.clone()).unwrap();
        let loaded = load_session_from_disk(base.path(), "session-img").unwrap();
        assert_eq!(loaded, session);
        let raw =
            std::fs::read_to_string(session_path(base.path(), "session-img").unwrap()).unwrap();
        assert!(raw.contains("\"images\""));
        assert!(!raw.contains("\"page\":null"));
    }

    #[test]
    fn session_citations_roundtrip() {
        let base = tempfile::tempdir().unwrap();
        let mut session = sample_session("session-citations");
        session.messages[0].evidence = Some(vec![SourceEvidence {
            id: "src-1".to_string(),
            file_hash: "hash".to_string(),
            file_name: "test.pdf".to_string(),
            page: 1,
            clause: Some("5.2.3".to_string()),
            quote: Some("stash text".to_string()),
            pdf_y: Some(20.0),
            tool_call_id: Some("call-1".to_string()),
        }]);
        session.messages[0].citations = Some(vec![CitationRef {
            evidence_id: "src-1".to_string(),
            label: None,
        }]);
        save_session_to_disk(base.path(), session.clone()).unwrap();
        assert_eq!(
            load_session_from_disk(base.path(), "session-citations").unwrap(),
            session
        );
    }

    #[test]
    fn session_old_format_message_without_images_deserializes() {
        // 旧版本消息没有 images 字段，反序列化回退 None 且不再序列化。
        let raw = r#"{"id":"m1","role":"user","content":"hi","createdAt":1}"#;
        let message: InterpretationMessage = serde_json::from_str(raw).unwrap();
        assert_eq!(message.images, None);
        let serialized = serde_json::to_string(&message).unwrap();
        assert!(!serialized.contains("images"));
    }

    #[test]
    fn session_legacy_review_field_is_ignored() {
        let raw = r#"{"id":"m1","role":"assistant","content":"hi","createdAt":1,"review":{"status":"confirmed","updatedAt":2}}"#;
        let message: InterpretationMessage = serde_json::from_str(raw).unwrap();
        let serialized = serde_json::to_string(&message).unwrap();
        assert!(!serialized.contains("review"));
    }

    #[test]
    fn recent_files_old_format_without_pin_fields_deserializes() {
        // 旧版本 recent_files.json 没有 pinned / lastPage 字段，反序列化应回退默认值。
        let raw = r#"[{"path":"/tmp/a.pdf","fileName":"a.pdf","openedAt":1}]"#;
        let files: Vec<RecentFile> = serde_json::from_str(raw).unwrap();
        assert_eq!(files.len(), 1);
        assert!(!files[0].pinned);
        assert_eq!(files[0].last_page, None);
    }

    #[test]
    fn recent_files_pin_fields_roundtrip() {
        let base = tempfile::tempdir().unwrap();
        let files = vec![RecentFile {
            path: "/tmp/a.pdf".to_string(),
            file_name: "a.pdf".to_string(),
            opened_at: 1,
            pinned: true,
            last_page: Some(47),
        }];
        save_recent_files_to_disk(base.path(), files.clone()).unwrap();
        let loaded = load_recent_files_from_disk(base.path()).unwrap();
        assert_eq!(loaded, files);
        // lastPage 为 None 时不写入 JSON，保持文件干净
        let raw = std::fs::read_to_string(recent_files_path(base.path())).unwrap();
        assert!(!raw.contains("lastPage") || raw.contains("47"));
    }

    #[test]
    fn paths_exist_reports_existing_files_only() {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("exists.pdf");
        std::fs::write(&existing, b"pdf").unwrap();
        let missing = dir.path().join("missing.pdf");
        let paths = vec![
            existing.to_str().unwrap().to_string(),
            missing.to_str().unwrap().to_string(),
        ];
        assert_eq!(paths_exist(&paths), vec![true, false]);
        assert_eq!(paths_exist(&[]), Vec::<bool>::new());
    }

    #[test]
    fn compute_pdf_hash_matches_expected() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.pdf");
        std::fs::write(&path, b"pdf content").unwrap();

        let hash = compute_pdf_hash(path.to_str().unwrap()).unwrap();
        assert_eq!(hash.len(), 64);
    }

    fn test_hash_cache() -> Arc<Mutex<HashMap<PathBuf, CachedHash>>> {
        Arc::new(Mutex::new(HashMap::new()))
    }

    #[test]
    fn pdf_file_size_reports_metadata_len() {
        let pdf_dir = tempfile::tempdir().unwrap();
        let pdf_path = pdf_dir.path().join("test.pdf");
        let content = b"pdf content with some bytes";
        std::fs::write(&pdf_path, content).unwrap();

        let size = pdf_file_size(pdf_path.to_str().unwrap()).unwrap();
        assert_eq!(size, content.len() as u64);

        let missing = pdf_dir.path().join("missing.pdf");
        assert!(pdf_file_size(missing.to_str().unwrap()).is_err());
    }

    #[test]
    fn annotations_path_is_deterministic() {
        let base = tempfile::tempdir().unwrap();
        let pdf_dir = tempfile::tempdir().unwrap();
        let pdf_path = pdf_dir.path().join("test.pdf");
        std::fs::write(&pdf_path, b"pdf content").unwrap();

        let cache = test_hash_cache();
        let p1 = annotations_path(&cache, base.path(), pdf_path.to_str().unwrap()).unwrap();
        let p2 = annotations_path(&cache, base.path(), pdf_path.to_str().unwrap()).unwrap();
        assert_eq!(p1, p2);
        assert!(p1.to_string_lossy().contains("annotations"));
        assert_eq!(p1.extension().unwrap(), "json");
    }

    #[test]
    fn save_and_load_pdf_data_roundtrip() {
        let base = tempfile::tempdir().unwrap();
        let pdf_dir = tempfile::tempdir().unwrap();
        let pdf_path = pdf_dir.path().join("test.pdf");
        std::fs::write(&pdf_path, b"pdf content").unwrap();

        let data = PdfAnnotationsFile {
            annotations: vec![sample_annotation("1"), sample_annotation("2")],
            session_ids: vec!["session-a".to_string()],
        };
        let cache = test_hash_cache();
        save_pdf_data_to_disk(
            &cache,
            base.path(),
            pdf_path.to_str().unwrap(),
            data.clone(),
        )
        .unwrap();

        let loaded =
            load_pdf_data_from_disk(&cache, base.path(), pdf_path.to_str().unwrap()).unwrap();
        assert_eq!(loaded, data);
    }

    #[test]
    fn load_pdf_data_deserializes_camel_case_json() {
        let base = tempfile::tempdir().unwrap();
        let pdf_dir = tempfile::tempdir().unwrap();
        let pdf_path = pdf_dir.path().join("test.pdf");
        std::fs::write(&pdf_path, b"pdf content").unwrap();

        let raw = r#"{
            "annotations": [
                {
                    "id": "a1",
                    "type": "explain",
                    "text": "hello",
                    "position": { "page": 1, "x": 10.0, "y": 20.0 },
                    "content": "content",
                    "isStreaming": true,
                    "hidden": false,
                    "createdAt": 123456,
                    "sessionId": "s1",
                    "stashId": null,
                    "interpretedGroupSize": 2,
                    "interpretedIndex": 1
                }
            ],
            "sessionIds": ["s1", "s2"]
        }"#;
        let cache = test_hash_cache();
        let path = annotations_path(&cache, base.path(), pdf_path.to_str().unwrap()).unwrap();
        std::fs::write(&path, raw).unwrap();

        let loaded =
            load_pdf_data_from_disk(&cache, base.path(), pdf_path.to_str().unwrap()).unwrap();
        assert_eq!(loaded.annotations.len(), 1);
        let annotation = &loaded.annotations[0];
        assert_eq!(annotation.id, "a1");
        assert_eq!(annotation.annotation_type, "explain");
        assert!(annotation.is_streaming);
        assert_eq!(annotation.created_at, 123456);
        assert_eq!(annotation.session_id.as_deref(), Some("s1"));
        assert_eq!(annotation.stash_id, None);
        assert_eq!(annotation.interpreted_group_size, Some(2));
        assert_eq!(annotation.interpreted_index, Some(1));
        assert_eq!(loaded.session_ids, vec!["s1".to_string(), "s2".to_string()]);
    }

    #[test]
    fn save_pdf_data_serializes_camel_case_json() {
        let base = tempfile::tempdir().unwrap();
        let pdf_dir = tempfile::tempdir().unwrap();
        let pdf_path = pdf_dir.path().join("test.pdf");
        std::fs::write(&pdf_path, b"pdf content").unwrap();

        let mut annotation = sample_annotation("1");
        annotation.is_streaming = true;
        annotation.created_at = 123456;
        annotation.session_id = Some("s1".to_string());
        annotation.interpreted_group_size = Some(2);
        annotation.interpreted_index = Some(1);

        let data = PdfAnnotationsFile {
            annotations: vec![annotation],
            session_ids: vec!["s1".to_string()],
        };
        let cache = test_hash_cache();
        save_pdf_data_to_disk(&cache, base.path(), pdf_path.to_str().unwrap(), data).unwrap();

        let path = annotations_path(&cache, base.path(), pdf_path.to_str().unwrap()).unwrap();
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(
            raw.contains("\"sessionId\":"),
            "serialized annotation should use camelCase sessionId"
        );
        assert!(
            raw.contains("\"sessionIds\":"),
            "serialized file should use camelCase sessionIds"
        );
        assert!(
            raw.contains("\"interpretedGroupSize\":"),
            "serialized annotation should use camelCase interpretedGroupSize"
        );
        assert!(
            raw.contains("\"createdAt\":"),
            "serialized annotation should use camelCase createdAt"
        );
        assert!(
            !raw.contains("\"session_id\":"),
            "serialized annotation should not use snake_case session_id"
        );
    }

    #[test]
    fn load_pdf_data_returns_empty_when_missing() {
        let base = tempfile::tempdir().unwrap();
        let pdf_dir = tempfile::tempdir().unwrap();
        let pdf_path = pdf_dir.path().join("test.pdf");
        std::fs::write(&pdf_path, b"pdf content").unwrap();

        let cache = test_hash_cache();
        let loaded =
            load_pdf_data_from_disk(&cache, base.path(), pdf_path.to_str().unwrap()).unwrap();
        assert!(loaded.annotations.is_empty());
        assert!(loaded.session_ids.is_empty());
    }

    #[test]
    fn load_pdf_data_backward_compatible_with_plain_array() {
        let base = tempfile::tempdir().unwrap();
        let pdf_dir = tempfile::tempdir().unwrap();
        let pdf_path = pdf_dir.path().join("test.pdf");
        std::fs::write(&pdf_path, b"pdf content").unwrap();

        let annotations = vec![sample_annotation("1")];
        let cache = test_hash_cache();
        let path = annotations_path(&cache, base.path(), pdf_path.to_str().unwrap()).unwrap();
        let raw = serde_json::to_string_pretty(&annotations).unwrap();
        std::fs::write(&path, raw).unwrap();

        let loaded =
            load_pdf_data_from_disk(&cache, base.path(), pdf_path.to_str().unwrap()).unwrap();
        assert_eq!(loaded.annotations, annotations);
        assert!(loaded.session_ids.is_empty());
    }

    #[test]
    fn load_pdf_data_corrupt_json_backs_up_and_errors() {
        // 损坏的 JSON 必须报错并备份原文件，绝不能返回空数据导致被覆盖。
        let base = tempfile::tempdir().unwrap();
        let pdf_dir = tempfile::tempdir().unwrap();
        let pdf_path = pdf_dir.path().join("test.pdf");
        std::fs::write(&pdf_path, b"pdf content").unwrap();

        let corrupt_raw = r#"{"annotations": [broken json"#;
        let cache = test_hash_cache();
        let path = annotations_path(&cache, base.path(), pdf_path.to_str().unwrap()).unwrap();
        std::fs::write(&path, corrupt_raw).unwrap();

        let err = load_pdf_data_from_disk(&cache, base.path(), pdf_path.to_str().unwrap())
            .expect_err("corrupt file should fail");
        assert!(
            err.contains("corrupt"),
            "error should mention corruption: {}",
            err
        );
        assert!(
            err.contains("backed up"),
            "error should mention backup: {}",
            err
        );

        // 原文件已被重命名为 {hash}.json.corrupt-{ts}，内容保持一致
        assert!(!path.exists());
        let backups: Vec<PathBuf> = std::fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| {
                p.file_name()
                    .map(|n| n.to_string_lossy().contains(".json.corrupt-"))
                    .unwrap_or(false)
            })
            .collect();
        assert_eq!(backups.len(), 1, "exactly one .corrupt-* backup expected");
        let backup_raw = std::fs::read_to_string(&backups[0]).unwrap();
        assert_eq!(backup_raw, corrupt_raw);
        assert!(err.contains(&backups[0].display().to_string()));
    }

    #[test]
    fn save_and_load_session_roundtrip() {
        let base = tempfile::tempdir().unwrap();
        let session = sample_session("session-1");
        save_session_to_disk(base.path(), session.clone()).unwrap();

        let loaded = load_session_from_disk(base.path(), "session-1").unwrap();
        assert_eq!(loaded, session);
    }

    #[test]
    fn delete_session_removes_file() {
        let base = tempfile::tempdir().unwrap();
        let session = sample_session("session-1");
        save_session_to_disk(base.path(), session).unwrap();

        delete_session_from_disk(base.path(), "session-1").unwrap();

        let path = session_path(base.path(), "session-1").unwrap();
        assert!(!path.exists());
    }

    #[test]
    fn save_session_rejects_path_traversal_id() {
        let base = tempfile::tempdir().unwrap();
        let mut session = sample_session("session-1");
        session.id = "../settings".to_string();

        let result = save_session_to_disk(base.path(), session);
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Invalid session id"));
    }

    #[test]
    fn load_session_rejects_path_traversal_id() {
        let base = tempfile::tempdir().unwrap();

        let result = load_session_from_disk(base.path(), "../settings");
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Invalid session id"));
    }

    #[test]
    fn delete_session_rejects_path_traversal_id() {
        let base = tempfile::tempdir().unwrap();

        let result = delete_session_from_disk(base.path(), "../settings");
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Invalid session id"));
    }

    #[test]
    fn save_and_read_session_image_roundtrip() {
        let base = tempfile::tempdir().unwrap();
        let bytes = b"\xff\xd8\xff\xe0fake-jpeg-bytes";

        let file_name = save_session_image_to_disk(base.path(), "session-1", bytes).unwrap();
        assert!(file_name.ends_with(".jpg"));
        // 返回的是纯文件名，不含目录
        assert!(!file_name.contains('/'));
        assert!(!file_name.contains('\\'));

        let loaded = read_session_image_from_disk(base.path(), "session-1", &file_name).unwrap();
        assert_eq!(loaded, bytes);

        // 同一 session 保存第二张图，文件名不能冲突
        let second = save_session_image_to_disk(base.path(), "session-1", b"second").unwrap();
        assert_ne!(file_name, second);
    }

    #[test]
    fn save_session_image_rejects_path_traversal_id() {
        let base = tempfile::tempdir().unwrap();

        let result = save_session_image_to_disk(base.path(), "../settings", b"bytes");
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Invalid session id"));
    }

    #[test]
    fn read_session_image_rejects_path_traversal_file_name() {
        let base = tempfile::tempdir().unwrap();
        save_session_image_to_disk(base.path(), "session-1", b"bytes").unwrap();

        // ../ 穿越
        let result = read_session_image_from_disk(base.path(), "session-1", "../secret");
        assert!(result.is_err());
        assert!(result
            .unwrap_err()
            .contains("Invalid session image file name"));
        // 绝对路径
        let result = read_session_image_from_disk(base.path(), "session-1", "/etc/passwd");
        assert!(result.is_err());
        // Windows 分隔符
        let result = read_session_image_from_disk(base.path(), "session-1", "..\\secret");
        assert!(result.is_err());
        // 空文件名
        let result = read_session_image_from_disk(base.path(), "session-1", "");
        assert!(result.is_err());
    }

    #[test]
    fn read_session_image_rejects_path_traversal_session_id() {
        let base = tempfile::tempdir().unwrap();

        let result = read_session_image_from_disk(base.path(), "../settings", "a.jpg");
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Invalid session id"));
    }

    #[test]
    fn read_session_image_missing_file_errors() {
        let base = tempfile::tempdir().unwrap();

        let result = read_session_image_from_disk(base.path(), "session-1", "missing.jpg");
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Failed to read session image"));
    }

    #[test]
    fn read_user_image_roundtrip() {
        let base = tempfile::tempdir().unwrap();
        let path = base.path().join("photo.PNG");
        std::fs::write(&path, b"fake-png-bytes").unwrap();

        let loaded = read_user_image_from_disk(path.to_str().unwrap()).unwrap();
        assert_eq!(loaded, b"fake-png-bytes");
    }

    #[test]
    fn read_user_image_rejects_unsupported_extension() {
        let base = tempfile::tempdir().unwrap();
        let path = base.path().join("notes.txt");
        std::fs::write(&path, b"hello").unwrap();

        let result = read_user_image_from_disk(path.to_str().unwrap());
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Unsupported image extension"));
        // 无扩展名同样拒绝
        let no_ext = base.path().join("noext");
        std::fs::write(&no_ext, b"hello").unwrap();
        assert!(read_user_image_from_disk(no_ext.to_str().unwrap()).is_err());
    }

    #[test]
    fn read_user_image_rejects_non_regular_file() {
        let base = tempfile::tempdir().unwrap();
        let dir = base.path().join("dir.png");
        std::fs::create_dir(&dir).unwrap();

        let result = read_user_image_from_disk(dir.to_str().unwrap());
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Not a regular file"));
    }

    #[test]
    fn read_user_image_rejects_oversized_file() {
        let base = tempfile::tempdir().unwrap();
        let path = base.path().join("big.jpg");
        // 稀疏写：seek 到上限之外写一个字节即可，无需真正分配 20MB。
        let file = std::fs::File::create(&path).unwrap();
        use std::io::{Seek, SeekFrom, Write};
        let mut file = std::io::BufWriter::new(file);
        file.seek(SeekFrom::Start(MAX_USER_IMAGE_BYTES)).unwrap();
        file.write_all(b"x").unwrap();
        file.flush().unwrap();

        let result = read_user_image_from_disk(path.to_str().unwrap());
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Image too large"));
    }

    #[test]
    fn read_user_image_missing_file_errors() {
        let base = tempfile::tempdir().unwrap();
        let path = base.path().join("missing.jpg");

        let result = read_user_image_from_disk(path.to_str().unwrap());
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Failed to stat image"));
    }

    #[test]
    fn delete_session_removes_images_directory() {
        let base = tempfile::tempdir().unwrap();
        let session = sample_session("session-1");
        save_session_to_disk(base.path(), session).unwrap();
        save_session_image_to_disk(base.path(), "session-1", b"img1").unwrap();
        save_session_image_to_disk(base.path(), "session-1", b"img2").unwrap();
        let images_dir = session_images_dir(base.path(), "session-1").unwrap();
        assert!(images_dir.exists());

        delete_session_from_disk(base.path(), "session-1").unwrap();

        assert!(!session_path(base.path(), "session-1").unwrap().exists());
        assert!(!images_dir.exists());
    }

    #[test]
    fn delete_session_without_images_directory_is_ok() {
        // 会话从未保存过图片时，目录不存在不算错误。
        let base = tempfile::tempdir().unwrap();
        let session = sample_session("session-1");
        save_session_to_disk(base.path(), session).unwrap();

        delete_session_from_disk(base.path(), "session-1").unwrap();

        assert!(!session_path(base.path(), "session-1").unwrap().exists());
    }

    // H-1: path validation for PDF commands.
    #[test]
    fn validate_pdf_access_rejects_unauthorized_path() {
        let state = AppState::new();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.pdf");
        std::fs::write(&path, b"pdf bytes").unwrap();

        let result = validate_pdf_access(&state, path.to_str().unwrap());
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("not authorized"));
    }

    #[test]
    fn validate_pdf_access_rejects_non_pdf_extension() {
        let state = AppState::new();
        state.authorize_path(std::path::Path::new("/tmp/secret.txt"));

        let result = validate_pdf_access(&state, "/tmp/secret.txt");
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Not a PDF file"));
    }

    #[test]
    fn authorize_pdf_path_rejects_nonexistent_file() {
        let state = AppState::new();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("missing.pdf");

        let result = authorize_pdf_path_core(&state, path.to_str().unwrap());
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("does not exist"));
        assert!(!state.is_path_allowed(&path));
    }

    #[test]
    fn authorize_pdf_path_accepts_real_pdf_and_validates() {
        let state = AppState::new();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("real.pdf");
        std::fs::write(&path, b"pdf bytes").unwrap();

        authorize_pdf_path_core(&state, path.to_str().unwrap()).unwrap();
        // 授权后 validate_pdf_access 用同一路径字符串应放行（canonicalize 对齐）。
        assert!(validate_pdf_access(&state, path.to_str().unwrap()).is_ok());
    }

    #[test]
    fn validate_pdf_access_accepts_authorized_pdf() {
        let state = AppState::new();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.pdf");
        std::fs::write(&path, b"pdf bytes").unwrap();

        // 白名单存 canonicalize 后路径（与 authorize_pdf_path 命令一致）。
        state.authorize_path(&std::fs::canonicalize(&path).unwrap());
        let result = validate_pdf_access(&state, path.to_str().unwrap());
        assert!(result.is_ok());
    }

    #[test]
    fn validate_open_url_accepts_http_and_https() {
        assert!(validate_open_url("https://example.com").is_ok());
        assert!(validate_open_url("http://localhost:1420").is_ok());
    }

    #[test]
    fn validate_open_url_rejects_file_and_local_paths() {
        assert!(validate_open_url("file:///etc/passwd").is_err());
        assert!(validate_open_url("/path/to/file.pdf").is_err());
        assert!(validate_open_url("../settings.json").is_err());
    }

    #[test]
    fn export_text_file_writes_content_to_user_selected_path() {
        let dir = tempfile::tempdir().unwrap();
        let app_data = tempfile::tempdir().unwrap();
        let path = dir.path().join("分享 解读.md");

        export_text_file_core(path.to_str().unwrap(), "# 标题\n\n正文", app_data.path()).unwrap();

        assert_eq!(std::fs::read_to_string(&path).unwrap(), "# 标题\n\n正文");
        assert!(!path.with_extension("tmp").exists());
    }

    #[test]
    fn export_text_file_writes_svg_to_user_selected_path() {
        let dir = tempfile::tempdir().unwrap();
        let app_data = tempfile::tempdir().unwrap();
        let path = dir.path().join("diagram.svg");
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg"><circle r="4" /></svg>"#;

        export_text_file_core(path.to_str().unwrap(), svg, app_data.path()).unwrap();

        assert_eq!(std::fs::read_to_string(&path).unwrap(), svg);
    }

    #[test]
    fn export_text_file_rejects_missing_directory() {
        let dir = tempfile::tempdir().unwrap();
        let app_data = tempfile::tempdir().unwrap();
        let path = dir.path().join("no-such-dir").join("out.md");

        let result = export_text_file_core(path.to_str().unwrap(), "content", app_data.path());
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("does not exist"));
    }

    #[test]
    fn export_text_file_rejects_disallowed_extension() {
        let dir = tempfile::tempdir().unwrap();
        let app_data = tempfile::tempdir().unwrap();
        let path = dir.path().join("evil.exe");

        let result = export_text_file_core(path.to_str().unwrap(), "content", app_data.path());
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("only allows"));
        assert!(!path.exists());
    }

    #[test]
    fn export_text_file_rejects_app_data_directory() {
        let app_data = tempfile::tempdir().unwrap();
        let path = app_data.path().join("settings.md");

        let result = export_text_file_core(path.to_str().unwrap(), "content", app_data.path());
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("application data directory"));
        assert!(!path.exists());
    }

    #[test]
    fn export_binary_file_writes_bytes_to_user_selected_path() {
        let dir = tempfile::tempdir().unwrap();
        let app_data = tempfile::tempdir().unwrap();
        let path = dir.path().join("print.pdf");

        export_binary_file_core(path.to_str().unwrap(), b"%PDF-1.7 bytes", app_data.path())
            .unwrap();

        assert_eq!(std::fs::read(&path).unwrap(), b"%PDF-1.7 bytes");
    }

    #[test]
    fn export_binary_file_rejects_missing_directory() {
        let dir = tempfile::tempdir().unwrap();
        let app_data = tempfile::tempdir().unwrap();
        let path = dir.path().join("no-such-dir").join("print.pdf");

        let result = export_binary_file_core(path.to_str().unwrap(), b"bytes", app_data.path());
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("does not exist"));
    }

    #[test]
    fn export_binary_file_rejects_non_pdf_extension() {
        let dir = tempfile::tempdir().unwrap();
        let app_data = tempfile::tempdir().unwrap();
        let path = dir.path().join("payload.dll");

        let result = export_binary_file_core(path.to_str().unwrap(), b"bytes", app_data.path());
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("only allows"));
        assert!(!path.exists());
    }

    #[test]
    fn write_print_temp_file_writes_pdf_and_cleans_stale_files() {
        let dir = tempfile::tempdir().unwrap();
        let print_dir = dir.path().join("print");
        std::fs::create_dir_all(&print_dir).unwrap();
        // 过期旧文件：mtime 改到 1 小时前（早于 10 分钟宽限期），应被清理。
        let stale = print_dir.join("SpecReader-print-stale.pdf");
        std::fs::write(&stale, b"old").unwrap();
        let stale_mtime = SystemTime::now() - std::time::Duration::from_secs(3600);
        std::fs::File::options()
            .write(true)
            .open(&stale)
            .unwrap()
            .set_modified(stale_mtime)
            .unwrap();
        // 近期文件（可能正被系统阅读器读取）：宽限期内必须保留。
        let recent = print_dir.join("SpecReader-print-recent.pdf");
        std::fs::write(&recent, b"recent").unwrap();
        let keep = print_dir.join("unrelated.txt");
        std::fs::write(&keep, b"keep").unwrap();

        let path = write_print_temp_file(&print_dir, b"%PDF-new").unwrap();

        // 新文件保留且内容完整；过期旧文件删除；近期文件与非 pdf 保留。
        assert_eq!(std::fs::read(&path).unwrap(), b"%PDF-new");
        assert!(path.extension().is_some_and(|ext| ext == "pdf"));
        assert!(!stale.exists());
        assert!(recent.exists());
        assert!(keep.exists());
    }

    /// 回归（M-B8）：同毫秒连续打印也生成不同文件名，不再互相覆盖。
    #[test]
    fn write_print_temp_file_names_are_unique() {
        let dir = tempfile::tempdir().unwrap();
        let print_dir = dir.path().join("print");

        let first = write_print_temp_file(&print_dir, b"%PDF-1").unwrap();
        let second = write_print_temp_file(&print_dir, b"%PDF-2").unwrap();

        assert_ne!(first, second);
        // 两份都在宽限期内，均保留。
        assert_eq!(std::fs::read(&first).unwrap(), b"%PDF-1");
        assert_eq!(std::fs::read(&second).unwrap(), b"%PDF-2");
    }

    #[test]
    fn write_print_temp_file_creates_missing_directory() {
        let dir = tempfile::tempdir().unwrap();
        let print_dir = dir.path().join("print");

        let path = write_print_temp_file(&print_dir, b"%PDF-new").unwrap();

        assert!(path.exists());
    }

    // H-2: atomic file writes.
    #[test]
    fn atomic_write_creates_target_file_with_full_content() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");

        atomic_write(&path, b"complete content").unwrap();

        let content = std::fs::read_to_string(&path).unwrap();
        assert_eq!(content, "complete content");
    }

    #[test]
    fn atomic_write_leaves_no_temp_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");

        atomic_write(&path, b"content").unwrap();

        // tmp 命名已唯一化（`{文件名}.tmp-{pid}-{序号}`），断言目录内无任何
        // `.tmp-` 残留或目标以外的文件。
        let leftovers: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name != "data.json")
            .collect();
        assert!(leftovers.is_empty(), "tmp 残留: {:?}", leftovers);
    }

    /// 回归（M-B2）：同 stem 不同扩展名的两个目标（`报告.md` / `报告.pdf`）
    /// 各持有不同的写锁并发写，旧实现共享同一 `报告.tmp` 会内容串位；
    /// tmp 名唯一化后并发写互不干扰。
    #[test]
    fn atomic_write_same_stem_different_extensions_do_not_collide() {
        let dir = tempfile::tempdir().unwrap();
        let md = dir.path().join("报告.md");
        let pdf = dir.path().join("报告.pdf");

        let md_clone = md.clone();
        let t = std::thread::spawn(move || {
            for _ in 0..50 {
                atomic_write(&md_clone, b"markdown content").unwrap();
            }
        });
        for _ in 0..50 {
            atomic_write(&pdf, b"%PDF-binary-content").unwrap();
        }
        t.join().unwrap();

        assert_eq!(std::fs::read(&md).unwrap(), b"markdown content");
        assert_eq!(
            std::fs::read(dir.path().join("报告.pdf")).unwrap(),
            b"%PDF-binary-content"
        );
    }

    #[test]
    fn atomic_write_replaces_existing_file_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        std::fs::write(&path, b"old content").unwrap();

        atomic_write(&path, b"new content").unwrap();

        let content = std::fs::read_to_string(&path).unwrap();
        assert_eq!(content, "new content");
    }

    #[test]
    fn read_pdf_bytes_reads_file() {
        let state = AppState::new();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.pdf");
        std::fs::write(&path, b"pdf bytes").unwrap();

        // Authorize the path so validation passes, then verify the core logic
        // returns the exact bytes.
        let path_str = path.to_string_lossy().to_string();
        state.authorize_path(&std::fs::canonicalize(&path).unwrap());
        let bytes = read_pdf_bytes_core(&state, &path_str).unwrap();
        assert_eq!(bytes, b"pdf bytes");
    }

    #[test]
    fn read_pdf_bytes_rejects_unauthorized_path() {
        let state = AppState::new();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.pdf");
        std::fs::write(&path, b"pdf bytes").unwrap();

        let result = read_pdf_bytes_core(&state, &path.to_string_lossy());
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("not authorized"));
    }

    #[test]
    fn warm_pdf_hash_cache_matches_independent_hash() {
        let state = AppState::new();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.pdf");
        std::fs::write(&path, b"pdf bytes").unwrap();

        let path_str = path.to_string_lossy().to_string();
        let pre_read = snapshot_file_metadata(&path_str).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        warm_pdf_hash_cache(&state.pdf_hash_cache, &path_str, &bytes, pre_read);

        // 预热后 compute_pdf_hash_cached 命中缓存（仅 metadata 校验），
        // 返回值与独立全量计算一致。
        let warmed = compute_pdf_hash_cached(&state.pdf_hash_cache, &path_str).unwrap();
        assert_eq!(warmed, compute_pdf_hash(&path_str).unwrap());
    }

    /// 回归（M-B3）：读字节期间文件被替换（读后复核快照不一致）时不得
    /// 预热缓存——否则缓存会持有「新 metadata + 旧字节 hash」的错误映射。
    #[test]
    fn warm_pdf_hash_cache_skips_when_file_changed_during_read() {
        let state = AppState::new();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.pdf");
        std::fs::write(&path, b"pdf bytes").unwrap();

        let path_str = path.to_string_lossy().to_string();
        // 模拟 read_pdf_bytes 的顺序：读前 stat → 读 → 文件被替换（size 变）
        // → warm 复核。
        let pre_read = snapshot_file_metadata(&path_str).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        std::fs::write(&path, b"pdf bytes replaced during read").unwrap();
        warm_pdf_hash_cache(&state.pdf_hash_cache, &path_str, &bytes, pre_read);

        // 未预热：缓存里没有该路径的条目。
        assert!(!state.pdf_hash_cache.lock().unwrap().contains_key(&path));
        // 随后的 compute_pdf_hash_cached 全量计算当前文件的真实 hash，
        // 而不是读到一半的旧字节 hash。
        use sha2::{Digest, Sha256};
        let stale = hex::encode(Sha256::digest(b"pdf bytes"));
        let current = compute_pdf_hash_cached(&state.pdf_hash_cache, &path_str).unwrap();
        assert_eq!(current, compute_pdf_hash(&path_str).unwrap());
        assert_ne!(current, stale);
    }

    #[test]
    fn load_settings_returns_default_when_missing() {
        let base = tempfile::tempdir().unwrap();
        let loaded = load_settings_from_disk(base.path()).unwrap();
        assert_eq!(loaded, AppSettings::default());
        assert_eq!(loaded.target_language, "中文");
        assert_eq!(loaded.llm.model, "deepseek-flash");
        assert!(!loaded.system_prompts.translate.is_empty());
        assert!(!loaded.system_prompts.explain.is_empty());
    }

    #[test]
    fn save_and_load_settings_roundtrip() {
        let base = tempfile::tempdir().unwrap();
        let settings = sample_settings();
        save_settings_to_disk(base.path(), settings.clone()).unwrap();

        let loaded = load_settings_from_disk(base.path()).unwrap();
        assert_eq!(loaded, settings);
    }

    #[test]
    fn save_settings_serializes_camel_case_json() {
        let base = tempfile::tempdir().unwrap();
        let settings = sample_settings();
        save_settings_to_disk(base.path(), settings).unwrap();

        let raw = std::fs::read_to_string(settings_path(base.path())).unwrap();
        assert!(
            raw.contains("\"targetLanguage\":"),
            "serialized settings should use camelCase targetLanguage"
        );
        assert!(
            raw.contains("\"baseUrl\":"),
            "serialized llm config should use camelCase baseUrl"
        );
        assert!(
            raw.contains("\"apiKey\":"),
            "serialized llm config should use camelCase apiKey"
        );
        assert!(
            raw.contains("\"systemPrompts\":"),
            "serialized settings should use camelCase systemPrompts"
        );
    }

    #[test]
    fn settings_without_last_seen_version_defaults_to_empty() {
        // 旧版 settings.json 没有 lastSeenVersion 字段，反序列化应回退为空串
        //（空串语义 = 首次安装，不弹「本次更新内容」）。
        let raw = r#"{
            "llm": {"baseUrl": "https://api.example.com/v1", "apiKey": "", "model": "deepseek-flash"},
            "platformId": "deepseek",
            "targetLanguage": "中文"
        }"#;
        let settings: AppSettings = serde_json::from_str(raw).unwrap();
        assert_eq!(settings.last_seen_version, "");
    }

    // H-10: API key must be stored in secure storage, never in the JSON file.
    struct FailingStorage;

    impl secure_storage::ApiKeyStorage for FailingStorage {
        fn store(&self, _platform_id: &str, _api_key: &str) -> Result<(), String> {
            Err("keyring unavailable".to_string())
        }

        fn retrieve(&self, _platform_id: &str) -> Result<Option<String>, String> {
            Err("keyring unavailable".to_string())
        }

        fn delete(&self, _platform_id: &str) -> Result<(), String> {
            Err("keyring unavailable".to_string())
        }
    }

    #[test]
    fn save_settings_with_storage_stores_key_in_keyring_and_clears_disk_field() {
        let base = tempfile::tempdir().unwrap();
        let storage: Arc<dyn secure_storage::ApiKeyStorage> =
            Arc::new(secure_storage::MemoryStorage::new());
        let settings = sample_settings();

        save_settings_with_storage(base.path(), settings.clone(), storage.as_ref()).unwrap();

        assert_eq!(
            storage.retrieve("deepseek").unwrap(),
            Some("sk-test".to_string())
        );
        let raw = std::fs::read_to_string(settings_path(base.path())).unwrap();
        assert!(
            raw.contains("\"apiKey\": \"\"") || raw.contains("\"apiKey\":\"\""),
            "apiKey field on disk should be empty, got: {}",
            raw
        );
        assert!(
            !raw.contains("sk-test"),
            "API key must not appear in settings JSON"
        );

        let loaded = load_settings_with_storage(base.path(), storage.as_ref()).unwrap();
        // The actual API key must never be returned to callers (and therefore the webview).
        assert_eq!(loaded.llm.api_key, "");
    }

    #[test]
    fn save_settings_with_storage_refuses_when_keyring_fails() {
        let base = tempfile::tempdir().unwrap();
        let storage: Arc<dyn secure_storage::ApiKeyStorage> = Arc::new(FailingStorage);
        let settings = sample_settings();

        let result = save_settings_with_storage(base.path(), settings, storage.as_ref());
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("keyring unavailable"));
    }

    #[test]
    fn load_settings_with_storage_propagates_keyring_error() {
        let base = tempfile::tempdir().unwrap();
        let storage: Arc<dyn secure_storage::ApiKeyStorage> = Arc::new(FailingStorage);

        let result = load_settings_with_storage(base.path(), storage.as_ref());
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("keyring unavailable"));
    }

    #[test]
    fn load_settings_migrates_plaintext_api_key_to_secure_storage() {
        let base = tempfile::tempdir().unwrap();
        let storage: Arc<dyn secure_storage::ApiKeyStorage> =
            Arc::new(secure_storage::MemoryStorage::new());
        let mut settings = sample_settings();
        settings.llm.api_key = "sk-from-plaintext".to_string();
        save_settings_to_disk(base.path(), settings).unwrap();

        // After migration the returned settings must still mask the key.
        let loaded = load_settings_with_storage(base.path(), storage.as_ref()).unwrap();
        assert_eq!(loaded.llm.api_key, "");
        assert_eq!(
            storage.retrieve("deepseek").unwrap(),
            Some("sk-from-plaintext".to_string())
        );

        // The plaintext key should have been removed from disk.
        let from_disk = load_settings_from_disk(base.path()).unwrap();
        assert_eq!(from_disk.llm.api_key, "");

        // A subsequent load should still not expose the key to the frontend.
        let loaded_again = load_settings_with_storage(base.path(), storage.as_ref()).unwrap();
        assert_eq!(loaded_again.llm.api_key, "");
    }

    #[test]
    fn load_settings_returns_empty_api_key_when_keyring_has_no_entry() {
        let base = tempfile::tempdir().unwrap();
        let storage: Arc<dyn secure_storage::ApiKeyStorage> =
            Arc::new(secure_storage::MemoryStorage::new());
        let mut settings = sample_settings();
        settings.llm.api_key = String::new();
        save_settings_to_disk(base.path(), settings).unwrap();

        let loaded = load_settings_with_storage(base.path(), storage.as_ref()).unwrap();
        assert_eq!(loaded.llm.api_key, "");
    }

    #[test]
    fn save_settings_preserves_existing_key_when_api_key_field_is_empty() {
        let base = tempfile::tempdir().unwrap();
        let storage: Arc<dyn secure_storage::ApiKeyStorage> =
            Arc::new(secure_storage::MemoryStorage::new());

        // First save stores the real key.
        let mut settings = sample_settings();
        settings.llm.api_key = "sk-existing".to_string();
        save_settings_with_storage(base.path(), settings, storage.as_ref()).unwrap();

        // A subsequent save from the frontend has an empty apiKey because the
        // frontend never receives the real key. The existing key must be preserved.
        let mut settings = sample_settings();
        settings.llm.api_key = String::new();
        save_settings_with_storage(base.path(), settings, storage.as_ref()).unwrap();

        assert_eq!(
            storage.retrieve("deepseek").unwrap(),
            Some("sk-existing".to_string())
        );
        let from_disk = load_settings_from_disk(base.path()).unwrap();
        assert_eq!(from_disk.llm.api_key, "");
    }

    #[test]
    fn save_settings_rejects_retargeting_existing_key_to_untrusted_origin() {
        let base = tempfile::tempdir().unwrap();
        let storage: Arc<dyn secure_storage::ApiKeyStorage> =
            Arc::new(secure_storage::MemoryStorage::new());
        save_settings_with_storage(base.path(), sample_settings(), storage.as_ref()).unwrap();

        let mut attempted = sample_settings();
        attempted.llm.api_key = String::new();
        attempted.llm.base_url = "https://api.deepseek.com.attacker.example/v1".to_string();
        let result = save_settings_with_storage(base.path(), attempted, storage.as_ref());

        assert!(result.is_err());
        assert!(result.unwrap_err().contains("重新输入 API Key"));
        let unchanged = load_settings_from_disk(base.path()).unwrap();
        assert_eq!(unchanged.llm.base_url, "https://api.example.com/v1");
        assert_eq!(
            storage.retrieve("deepseek").unwrap(),
            Some("sk-test".to_string())
        );
    }

    #[test]
    fn save_settings_allows_official_platform_switch_with_existing_key() {
        let base = tempfile::tempdir().unwrap();
        let storage: Arc<dyn secure_storage::ApiKeyStorage> =
            Arc::new(secure_storage::MemoryStorage::new());
        save_settings_with_storage(base.path(), sample_settings(), storage.as_ref()).unwrap();
        storage.store("kimi", "sk-kimi").unwrap();

        let mut switched = sample_settings();
        switched.platform_id = "kimi".to_string();
        switched.llm.base_url = "https://api.moonshot.cn/v1".to_string();
        switched.llm.api_key = String::new();
        save_settings_with_storage(base.path(), switched, storage.as_ref()).unwrap();

        let saved = load_settings_from_disk(base.path()).unwrap();
        assert_eq!(saved.platform_id, "kimi");
        assert_eq!(saved.llm.base_url, "https://api.moonshot.cn/v1");
        assert_eq!(
            storage.retrieve("kimi").unwrap(),
            Some("sk-kimi".to_string())
        );
    }

    #[test]
    fn check_api_key_reflects_secure_storage_state() {
        let storage: Arc<dyn secure_storage::ApiKeyStorage> =
            Arc::new(secure_storage::MemoryStorage::new());
        assert!(storage.retrieve("deepseek").unwrap().is_none());

        storage.store("deepseek", "sk-test").unwrap();
        assert!(storage.retrieve("deepseek").unwrap().is_some());

        storage.delete("deepseek").unwrap();
        assert!(storage.retrieve("deepseek").unwrap().is_none());
    }

    #[test]
    fn delete_api_key_removes_secure_storage_entry() {
        let storage: Arc<dyn secure_storage::ApiKeyStorage> =
            Arc::new(secure_storage::MemoryStorage::new());
        storage.store("deepseek", "sk-test").unwrap();
        assert!(storage.retrieve("deepseek").unwrap().is_some());

        storage.delete("deepseek").unwrap();
        assert_eq!(storage.retrieve("deepseek").unwrap(), None);
    }

    #[test]
    fn load_recent_files_returns_empty_when_missing() {
        let base = tempfile::tempdir().unwrap();
        let loaded = load_recent_files_from_disk(base.path()).unwrap();
        assert!(loaded.is_empty());
    }

    #[test]
    fn save_and_load_recent_files_roundtrip() {
        let base = tempfile::tempdir().unwrap();
        let files = sample_recent_files();
        save_recent_files_to_disk(base.path(), files.clone()).unwrap();

        let loaded = load_recent_files_from_disk(base.path()).unwrap();
        assert_eq!(loaded, files);
    }

    #[test]
    fn app_data_dir_does_not_contain_extra_photonee() {
        // This test verifies the path helper logic without a real Tauri app handle.
        // The function itself requires an AppHandle; here we test the join behavior
        // by checking that our on-disk helpers put files directly under SpecReader.
        let base = tempfile::tempdir().unwrap();
        let app_data = base.path().join("SpecReader");
        std::fs::create_dir_all(&app_data).unwrap();

        let settings = sample_settings();
        save_settings_to_disk(&app_data, settings).unwrap();

        let path = settings_path(&app_data);
        let path_str = path.to_string_lossy();
        assert!(path_str.contains("SpecReader"));
        assert!(!path_str.contains("SpecReader/Photonee"));
    }

    /// 回归（W1）：Windows 打印调起 Edge 不得经过 cmd——cmd 的 %var%
    /// 变量扩展会吃掉 URL 中非 ASCII 用户名的百分号编码，导致 Edge
    /// 收到乱码 URL。断言用 rundll32 且 URL 原样传递。
    #[test]
    fn windows_edge_command_uses_rundll32_and_passes_url_verbatim() {
        let dir = tempfile::tempdir().unwrap();
        // 模拟中文用户名路径 + 文件名空格。
        let path = dir.path().join("张三 打印.pdf");
        let (program, args) = windows_edge_command(&path).unwrap();
        assert_eq!(program, "rundll32.exe");
        assert_ne!(program, "cmd");
        assert_eq!(args[0], "url.dll,FileProtocolHandler");
        assert!(args[1].starts_with("microsoft-edge:file:///"));
        // 百分号编码原样保留（「张」= E5 BC A0，空格 = %20）。
        assert!(args[1].contains("%E5%BC%A0"));
        assert!(args[1].contains("%20"));
    }
}
