use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const ACTIVATION_ENDPOINT: &str = "https://wetesting.cn/api/public/specreader/activations";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
static REPORT_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

#[derive(serde::Serialize, serde::Deserialize)]
struct ActivationState {
    reported: bool,
}

fn activation_state_path(base_dir: &Path) -> PathBuf {
    base_dir.join("activation.json")
}

fn has_reported(base_dir: &Path) -> Result<bool, String> {
    let path = activation_state_path(base_dir);
    if !path.exists() {
        return Ok(false);
    }
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read activation state: {}", e))?;
    let state: ActivationState = serde_json::from_str(&raw)
        .map_err(|e| format!("Failed to parse activation state: {}", e))?;
    Ok(state.reported)
}

fn mark_reported(base_dir: &Path) -> Result<(), String> {
    let raw = serde_json::to_vec_pretty(&ActivationState { reported: true })
        .map_err(|e| format!("Failed to serialize activation state: {}", e))?;
    crate::atomic_write(&activation_state_path(base_dir), &raw)
        .map_err(|e| format!("Failed to save activation state: {}", e))
}

fn validate_endpoint(endpoint: &str) -> Result<(), String> {
    let url = reqwest::Url::parse(endpoint)
        .map_err(|_| "Invalid anonymous activation endpoint".to_string())?;
    let local_http =
        url.scheme() == "http" && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "::1"));
    if url.scheme() != "https" && !local_http {
        return Err("Anonymous activation endpoint must use HTTPS".to_string());
    }
    if url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() {
        return Err("Invalid anonymous activation endpoint".to_string());
    }
    Ok(())
}

async fn post_activation(endpoint: &str) -> Result<(), String> {
    validate_endpoint(endpoint)?;
    let client = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("Failed to create activation HTTP client: {}", e))?;
    let response = client
        .post(endpoint)
        .json(&serde_json::json!({
            "event": "ai_activated",
            "schema": 1,
        }))
        .send()
        .await
        .map_err(|e| format!("Anonymous activation request failed: {}", e))?;
    if !response.status().is_success() {
        return Err(format!(
            "Anonymous activation endpoint returned HTTP {}",
            response.status().as_u16()
        ));
    }
    Ok(())
}

async fn report_activation_with_endpoint(base_dir: &Path, endpoint: &str) -> Result<(), String> {
    if has_reported(base_dir)? {
        return Ok(());
    }
    post_activation(endpoint).await?;
    mark_reported(base_dir)
}

/// 首次 AI 面板请求成功收尾后由前端触发。已上报状态在后端复核，
/// 前端不能通过该命令自定义 URL 或请求内容。
#[tauri::command]
pub async fn report_activation(app: tauri::AppHandle) -> Result<(), String> {
    let base_dir = crate::paths::app_data_dir(&app)?;

    if REPORT_IN_FLIGHT
        .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
        .is_err()
    {
        return Ok(());
    }
    let result = report_activation_with_endpoint(&base_dir, ACTIVATION_ENDPOINT).await;
    REPORT_IN_FLIGHT.store(false, Ordering::Release);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::sync::mpsc;

    fn block_on<F: std::future::Future>(fut: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(fut)
    }

    fn serve_once(status_line: &'static str) -> (String, mpsc::Receiver<Vec<u8>>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut expected_len = None;
            loop {
                let mut chunk = [0_u8; 4096];
                let count = stream.read(&mut chunk).unwrap();
                if count == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..count]);
                if expected_len.is_none() {
                    if let Some(header_end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                        let body_start = header_end + 4;
                        let headers = String::from_utf8_lossy(&request[..header_end]);
                        let content_len = headers
                            .lines()
                            .find_map(|line| {
                                let (name, value) = line.split_once(':')?;
                                name.eq_ignore_ascii_case("content-length")
                                    .then(|| value.trim().parse::<usize>().unwrap())
                            })
                            .unwrap_or(0);
                        expected_len = Some(body_start + content_len);
                    }
                }
                if expected_len.is_some_and(|len| request.len() >= len) {
                    break;
                }
            }
            tx.send(request).unwrap();
            write!(
                stream,
                "HTTP/1.1 {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                status_line
            )
            .unwrap();
        });
        (format!("http://{}/v1/activations", address), rx)
    }

    #[test]
    fn success_sends_minimal_payload_and_persists_state() {
        block_on(async {
            let base = tempfile::tempdir().unwrap();
            let (endpoint, request) = serve_once("204 No Content");

            report_activation_with_endpoint(base.path(), &endpoint)
                .await
                .unwrap();

            let request = request.recv().unwrap();
            let header_end = request.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
            let headers = String::from_utf8_lossy(&request[..header_end]);
            assert!(headers.starts_with("POST /v1/activations HTTP/1.1\r\n"));
            let body: serde_json::Value =
                serde_json::from_slice(&request[header_end + 4..]).unwrap();
            assert_eq!(
                body,
                serde_json::json!({"event": "ai_activated", "schema": 1})
            );
            assert!(has_reported(base.path()).unwrap());

            // 已成功时不再发起网络请求，即使原测试服务器已经关闭也直接成功。
            report_activation_with_endpoint(base.path(), &endpoint)
                .await
                .unwrap();
        });
    }

    #[test]
    fn non_success_response_does_not_mark_reported() {
        block_on(async {
            let base = tempfile::tempdir().unwrap();
            let (endpoint, _request) = serve_once("500 Internal Server Error");

            let result = report_activation_with_endpoint(base.path(), &endpoint).await;

            assert!(result.is_err());
            assert!(!has_reported(base.path()).unwrap());
        });
    }

    #[test]
    fn rejects_plain_http_remote_endpoint() {
        assert!(validate_endpoint("http://example.com/v1/activations").is_err());
        assert!(validate_endpoint("https://example.com/v1/activations").is_ok());
    }
}
