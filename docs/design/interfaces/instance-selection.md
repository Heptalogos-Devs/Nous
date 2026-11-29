# 安装根、实例与宿主

`--installation <目录>` 选择数据根。省略时使用 `NOUS_HOME`，再省略时使用当前用户的平台数据目录。Windows 为 `%LOCALAPPDATA%/Nous`，macOS 为 `~/Library/Application Support/Nous`，Linux 为 `$XDG_DATA_HOME/nous` 或 `~/.local/share/nous`。每个数据根可有多个实例，`--instance <名称>` 缺省为 `default`。

```sh
nous --installation ./data --instance research instance init
nous --installation ./data --instance research instance info
```

安装设置位于数据根的 `config/installation.toml`，实例设置位于 `instances/<名称>/config/instance.toml`。`nous config list` 显示可用字段，`config show <路径>` 显示实际生效值及来源。由 `config set` 保存的值进入实例的 managed 层。

## 保存实例选择

为常用实例注册 profile 后可按名称选择。外部实例可以放在数据根之外。

```sh
nous --installation ./data --instance-path ./portable instance init
nous --installation ./data instance register paper --external ./portable
nous --installation ./data instance use paper
nous --installation ./data instance list
nous --installation ./data --profile paper storage verify
```

`instance register <profile> --installed <名称>` 登记数据根内的实例。`instance read <profile>` 查看目标，`instance remove <profile>` 移除登记。显式 `--profile`、`--instance` 或 `--instance-path` 选择本次操作；省略时使用已选 profile。`instance info` 显示实际实例。存储维护和普通文稿命令使用同一选择。

## 运行宿主

`nous runtime run` 打开选定实例，本机的普通 CLI 命令可以继续使用它。可同时启动显式配置的远程监听器。下例在实例配置中开启本地 HTTP、MCP HTTP 和 gRPC，操作请求使用环境变量 `NOUS_API_TOKEN` 中的令牌。

```toml
[transports.http.listen]
port = 38190

[transports.grpc.listen]
port = 38191

[transports.mcp]
http = true

[transports.authTokens.research]
secret = "env:NOUS_API_TOKEN"
permissions = ["read", "write"]
```

HTTP 操作接收 Bearer token。MCP HTTP 位于 `/mcp`。gRPC 使用 Themelios 的 `Operations` 服务，按相同操作 ID 调用。端点绑定完成后，宿主在 stderr 输出实际地址。监听端口为 `0` 时由系统分配。

本机工具可以启动 `nous mcp`，由 MCP 客户端持有 stdin 与 stdout。需要限制操作时，配置 `transports.operations` 与相应权限。`nous tools list` 可查看本版本的操作 ID。

同一实例由持有其锁的运行时打开。本机命令自动通过已启动的宿主执行。独立 SDK 会话直接取得实例锁。使用 SDK 嵌入宿主时，`serveNous(session, {signal})` 持有监听器，应用在服务退出后关闭 session。

## 离线维护

退出实例宿主后，用 `nous storage verify` 检查材料与业务引用。用 `nous storage backup <目录>` 建立备份，用 `nous --instance <新实例名> storage restore <备份目录>` 恢复到新位置。用 `nous storage collect` 回收已经释放的材料。
