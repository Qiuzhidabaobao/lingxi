# 灵析管理 MCP 连接

从 1.6.0 开始，灵析管理内置一个**本机只读 MCP（Model Context Protocol）服务**。启用后，支持 Streamable HTTP 的 AI 客户端可以通过本机 HTTP 地址查询项目、文件、版本、报价和对账信息。

## 1. 启用

1. 打开 设置 → 通用 → **MCP 连接（本机只读）**。
2. 打开「启用本机 MCP 服务」。
3. 默认端口为 `38765`。如果端口已被占用，请改用其他可用端口并保存。
4. 状态变为「运行中」后，复制 **MCP 地址** 和 **访问令牌**。令牌默认遮挡，点击旁边的复制按钮即可获取。重新生成令牌后，旧令牌立即失效。

服务仅绑定 `127.0.0.1`，不会监听局域网或公网地址。

## 2. 客户端配置

以下为通用 Streamable HTTP 配置示例；不同客户端的字段名可能不同（例如 `type` 可能是 `http`、`streamable-http` 或在客户端界面中单独选择「HTTP / Streamable HTTP」）。

```json
{
  "mcpServers": {
    "lingxi": {
      "type": "http",
      "url": "http://127.0.0.1:38765/mcp",
      "headers": {
        "Authorization": "Bearer <在设置中复制的访问令牌>"
      }
    }
  }
}
```

如果客户端只支持 stdio，可以使用兼容的 MCP 远程代理（例如 `mcp-remote`），把同一个地址和 Authorization 请求头转换为 stdio；灵析本身不启动外部 Node 进程。

## 3. 只读工具

| 工具 | 用途 |
| --- | --- |
| `list_projects` | 列出项目、行业、根目录、文件/定稿/版本/报价数量 |
| `search_files` | 按文件名、路径、负责人、标注、扩展名、定稿状态搜索 |
| `get_file` | 读取文件索引详情、版本、定稿快照、色彩模式、摄影选片状态 |
| `get_project` | 读取项目资料、统计、分类和汇总文件夹 |
| `list_quotations` | 列出报价摘要；可选返回报价行（最多 200 行） |
| `get_accounting_summary` | 按项目/客户汇总已确认订单的金额、已收和未收 |

所有工具都是**只读查询**，不会修改项目文件、数据库或触发扫描。搜索结果默认 20 条、最多 100 条；报价和对账明细也有上限，避免一次向 AI 返回过大内容。

## 4. 安全说明

- 默认关闭；必须在设置中手动启用。
- 只监听 `127.0.0.1`，并校验 Host 与 Origin，降低 DNS rebinding / 网页跨域调用风险。
- 每个 `/mcp` 请求必须携带 `Authorization: Bearer <token>`；未携带或错误返回 `401`。
- 令牌保存在灵析的设置数据里；不要截图、日志或发给不可信的人。
- 端口不要转发到公网或局域网；本服务没有 TLS，设计目标是同一台电脑上的本机 AI 客户端。
- 启用 MCP 后，客户端可以读取灵析索引中的项目名、文件路径、报价金额、客户/对账摘要；请只连接可信的 AI 客户端。

## 5. 本机验证

```powershell
# 使用 PowerShell 7，在提示时粘贴令牌
$token = Read-Host '访问令牌' -MaskInput
$body = @{
  jsonrpc = "2.0"
  id = 1
  method = "tools/list"
} | ConvertTo-Json

Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:38765/mcp" `
  -Headers @{ Authorization = "Bearer $token"; Accept = "application/json, text/event-stream" } `
  -ContentType "application/json" `
  -Body $body
Remove-Variable token
```

第一次连接会由 MCP 客户端完成 `initialize` 握手。旧版 MCP 客户端（2025 协议）由兼容的 stateless Streamable HTTP 处理；当前版本 SDK 支持 2025-11-25 以及更新的协议版本。
