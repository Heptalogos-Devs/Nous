# 开发检查

从仓库根目录安装 Themelios 和 Nexus 发行包，再运行类型检查和相关测试。依赖安装方式见[从源码打包](../../README.md#从源码打包)。

```sh
bun run check
bun test tests/integration
bun run lint:agent src
```

Windows 可用 `pwsh -File ./scripts/check/run.ps1 -All` 执行类型检查和测试。Linux/macOS 使用 `sh scripts/check/run.sh --all`。调用真实模型的检查使用临时实例中的显式模型绑定。
