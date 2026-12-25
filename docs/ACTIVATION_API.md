# 匿名激活统计 API 设计

## 1. 目标与边界

用于统计 SpecReader AI 的大致激活数量。首次 AI 面板会话成功收到最终回答后，客户端后台发送一次事件；翻译、请求失败、用户中止不触发。

- 不发送账号、设备 ID、安装 ID、随机标识符、API Key、文档、文件路径、选区或对话内容。
- 不发送应用版本、操作系统、语言或客户端时间戳。
- 服务端只保存汇总计数，不保存逐条激活事件或完整 IP 地址日志。
- 没有标识符意味着服务端无法跨重装、清除数据或异常重试精确去重，计数应视为近似值。
- 安装协议末尾明确披露统计目的、触发时机和数据范围。

## 2. 客户端接入点

- Rust 实现：`src-tauri/src/activation.rs`
- Tauri 命令：`report_activation`，无参数、无返回值
- 前端封装：`src/services/activation.ts`
- 触发位置：`src/hooks/usePersistence.ts` 的 AI agent loop 成功收尾处
- 本地状态：`<AppData>/SpecReader/activation.json`
- 协议披露：`public/LICENSE.txt` 末尾的英文匿名激活统计条款

生产端点配置在 `activation.rs` 的 `ACTIVATION_ENDPOINT`：`https://wetesting.cn/api/public/specreader/activations`。该地址固定在 Rust 后端，前端不能传入 URL 或自定义请求体。

本地状态示例：

```json
{
  "reported": true
}
```

该文件独立于设置备份，不随完整数据备份导出或恢复。仅在收到 2xx 后写入；网络错误或非 2xx 不写成功状态，下一次 AI 会话成功时可以重试。客户端没有定时循环重试，也不会向用户弹出错误。

## 3. HTTP 接口

接口路径：

```text
POST /api/public/specreader/activations
```

完整 URL：

```text
https://wetesting.cn/api/public/specreader/activations
```

请求头：

```http
Content-Type: application/json
```

请求体：

```json
{
  "event": "ai_activated",
  "schema": 1
}
```

字段约束：

| 字段     | 类型    | 必填 | 允许值         | 说明         |
| -------- | ------- | ---- | -------------- | ------------ |
| `event`  | string  | 是   | `ai_activated` | 固定事件名   |
| `schema` | integer | 是   | `1`            | 接口格式版本 |

客户端超时：连接 3 秒，总请求 5 秒；不跟随重定向。生产端点强制 HTTPS，仅自动化测试允许 localhost HTTP。

### 成功响应

推荐：

```http
HTTP/1.1 204 No Content
```

任意 2xx 都视为成功，客户端不读取响应体。不需要返回激活总数，也不需要 Set-Cookie。

### 失败响应

- `400 Bad Request`：字段缺失或值不合法。
- `413 Content Too Large`：请求体超过限制。
- `429 Too Many Requests`：触发限流。
- `500 Internal Server Error`：计数写入失败。

错误响应体不会展示给用户，客户端也不依赖其格式。只有 2xx 会写入本地成功状态。

## 4. 服务端处理建议

1. 限制请求体最大 1 KiB，只接受 `application/json`。
2. 严格校验两个字段，拒绝未知事件和未知 schema。
3. 使用数据库原子自增或等效原子操作增加总计数；按日统计时使用服务端时间，并可额外保存每日汇总行。
4. 成功提交计数后返回 204。不要先返回成功再异步执行可能失败的计数写入。
5. 不建立逐请求日志表，不保存请求体、完整 IP、User-Agent 或可用于关联单次请求的其他数据。
6. 检查反向代理、CDN、WAF 和云平台的默认访问日志；关闭完整 IP 日志，或按实际安全需要进行脱敏并设置最短保留期。
7. 可使用短期内存限流防止滥用；不要为了实现限流额外建立长期 IP 记录。
8. 该调用来自 Rust 后端而非浏览器，不需要 CORS、Cookie 或用户鉴权。

最小数据表可以只包含一行：

```text
metric_name = "ai_activations"
count       = BIGINT
```

如按日统计：

```text
date        = DATE（由服务端生成）
count       = BIGINT
PRIMARY KEY (date)
```

## 5. 一致性与重试

客户端通过进程内 single-flight 防止并发重复请求，并通过 `activation.json` 防止后续会话再次上报。服务端收到请求并成功计数后，如果客户端在写入本地状态前退出，后续仍可能重试，因此服务端应接受少量重复计数。若未来必须精确去重，需要重新评估匿名标识符及相应隐私披露，当前接口不引入该标识符。
