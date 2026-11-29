# HTTP、MCP 与 gRPC

三种入口使用同一操作 ID、字段合同、权限和业务状态。用 `nous operations list` 或 `nous operations describe <ID>` 在本机发现操作。添加 `--json` 可供调用者直接读取。对外传输按宿主允许的操作和当前凭据权限公开，使用方法见[实例与宿主](instance-selection.md)。

## HTTP

- `GET /operations` 列出当前凭据能使用的操作。
- `GET /operations/<ID>` 返回输入、输出、事件及实际 HTTP 路径。
- `POST /calls` 使用 `{"operation":"manuscript.read","input":{"target":"<精确修订>"}}` 调用操作。
- `POST /calls/stream` 以 SSE 交付流式操作的进度、内容、完成或错误。
- `POST /materials` 接收原始材料字节，返回材料选区。使用材料读取操作取得原件或选区。
- 发现结果中的具名 HTTP 路径可以直接调用。

远程请求带 `Authorization: Bearer <token>`。可用 `x-themelios-timeout-ms` 指定调用预算，传输取消会传到当前请求。

## MCP

`nous mcp` 启动 stdio 模式。配置 `transports.mcp.http` 后，已有 HTTP 监听器在 `/mcp` 提供 Streamable HTTP。调用者按工具目录使用结构化输入，返回的引用可用同一实例的材料、文稿、证据或成果入口继续读取。

## gRPC

Themelios Transports 包内的 `proto/operations.proto` 定义 `themelios.Operations`。其中 `Invoke` 调用一元操作，`Stream` 消费事件与内容，`Upload` 流式交付文件。操作标识与输入模式来自相同的目录，访问令牌随请求元数据提供。
