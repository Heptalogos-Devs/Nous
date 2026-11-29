# 工作区脚本

安装 Bun 1.4.x，使用带 Node-API 包构建入口的 Nexus checkout，并按其工具链配置准备 Rust。Themelios 和 Nexus checkout 可放在本仓库旁边。

```sh
bun run prepare:workspace
bun run check
bun run test
bun run pack:release
```

`prepare:workspace` 从选定 checkout 用上游正式入口构建包，按 `scripts/development.bun.lock` 安装开发依赖，并把缓存和构建依赖放在 `temp/`。用 `--themelios-source` 和 `--nexus-source` 指定其他 checkout。

已拥有发行包时可用 `bun run deps <Themelios包目录> --nexus <Nexus包>` 安装同一套开发依赖。调整依赖或上游包的依赖合同后，用 `--update-lock` 更新开发锁。发布命令读取本次准备的包输入，生成自己的生产安装清单和锁。`bun run pack:release --lexical` 生成词法发行目录。

GitHub Actions 工作流接收实际的上游 Git ref，运行同一准备、检查和打包命令。如果上游仓库是私有仓库，可配置只读的 `UPSTREAM_READ_TOKEN`。

`bun run build` 编译 CLI 和 SDK。按需查看[开发检查](check/README.md)和[临时数据](temp/README.md)。`. ./dev.ps1 init` 或 `source ./dev.sh init` 设置可选的代码检索工具。
