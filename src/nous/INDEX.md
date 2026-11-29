# Nous 源码导航

[应用装配](../app.ts) 按实例建立服务。CLI、SDK、HTTP、MCP 和 gRPC 共用[操作目录](../operations.ts)。请在所属模块中修改业务行为，再将入口接到同一个操作。

| 要改的行为 | 从这里开始 |
| --- | --- |
| 命名空间、文稿、精确修订和引用、草稿采纳 | [manuscripts/index.ts](../manuscripts/index.ts) |
| 外部编辑与原修订续交 | [editor/recovery.ts](../editor/recovery.ts) |
| 模型写作、可编辑提示词与从成果恢复草稿 | [writing/index.ts](../writing/index.ts)、[提示词](../../resources/prompts/) |
| 模型发现与调用、输入准备和可复用向量 | [model-tools/index.ts](../model-tools/index.ts)、[向量操作](../model-tools/embeddings.ts) |
| 原件探测、媒体选区、转写与分析 | [media-tools/index.ts](../media-tools/index.ts) |
| 概念含义、提案和标注的采用 | [concepts/index.ts](../concepts/index.ts) |
| 词法索引、向量与拓扑检索、精确证据 | [lexical/search.ts](../lexical/search.ts)、[wave/index.ts](../wave/index.ts) |
| 外部集合、候选、固定快照与程序 | [wave/collections](../wave/collections/) |
| Work、证据使用、反馈和阅读稿 | [work/work.ts](../work/work.ts)、[feedback/feedback.ts](../feedback/feedback.ts)、[steward/steward.ts](../steward/steward.ts) |
| 宿主、实例设置、离线维护和命令行 | [host.ts](../host.ts)、[settings.ts](../settings.ts)、[maintenance.ts](../maintenance.ts)、[cli/main.ts](../cli/main.ts) |
| 业务时间、时区解析和运行诊断 | [runtime/operations.ts](../runtime/operations.ts) |

安装和运行命令见 [README](../../README.md)，跨仓库职责见[应用架构](../../docs/ARCHITECTURE.md)。在仓库根运行 `bun run check` 和 `bun run test`。
