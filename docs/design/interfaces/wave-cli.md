# Wave 集合

用 `nous tools wave` 检索独立资料集。清单可以引用本地文件、内联文字或实例中已经保存的 Artifact。构建会保存快照及其原文引用，无需先创建 Note 或 Journal。文稿集合使用 [Nous 查询命令](cognition-cli.md)。

## 构建与读取

在已初始化的安装中，使用同一安装根执行以下命令。

```sh
nous --installation ./data tools wave build --manifest ./docs/examples/wave/collection.json --json
nous --installation ./data tools wave query resource-and-evidence "资源所有权 事务" --mode lexical --grouping document --json
nous --installation ./data tools wave read resource-and-evidence summary --sources --json
nous --installation ./data tools wave inspect resource-and-evidence --concept resource-ownership --json
nous --installation ./data tools wave status --json
```

清单的 `documents[].input.file` 相对清单所在目录解析。每份原文有独立 key，`derived_from` 记录派生上游，`evidence_group` 可标明多个原件属于同一独立来源。清单也可提供候选选区、完整块布局、词义及别名、按原文排列的概念路径、证据组和正负关联。

`resource-and-evidence` 是集合名称，每次都解析到当前快照。使用构建返回的 `snapshot.identifier` 可打开指定快照。重复构建同样的输入复用原快照。读取 `candidate` 返回完整候选及真实选区，`--sources` 展开独立来源。构建 PDF 时使用实例已经启用的文本准备能力，结果保留原 PDF 页的引用。

选区使用 Themelios 的 `kind` 范围，清单也可直接写 `{"start_line":3,"end_line":7}`、`{"start_byte":0,"end_byte":128}` 或 `{"pages":[2,4]}`。字节选区是半开 UTF-8 范围，行与页从 1 开始。

`cleanup` 释放旧快照所持的引用。当前快照和正在读取的快照会保留，`--keep-recent` 指定每个集合额外保留的最近旧快照数，`--retain` 可指定多个准确快照。由其他结果持有的原文继续由 Content 的引用关系保留。

## 向量、拓扑和查询范围

配置支持 query 与 document 的余弦嵌入绑定后，用 `--model` 将该绑定用于构建。也可用 `--space` 指定绑定或唯一匹配的嵌入空间。向量快照固定模型配置指纹，模型配置变化后重新构建当前集合。向量和拓扑模式使用适用于当前平台的 Nexus 原生包。

```sh
nous --installation ./data tools wave build --manifest ./docs/examples/wave/collection.json --model recall --json
nous --installation ./data tools wave query resource-and-evidence "取消等待之后如何释放资源" --mode hybrid --explain --json
nous --installation ./data tools wave query resource-and-evidence "取消等候 资源所有权与事务" --mode rivermemo --core cancellation --core resource-ownership --thinking-stages ./docs/examples/wave/stages.json --explain --json
nous --installation ./data tools wave segment resource-and-evidence ./docs/examples/wave/context.json --json
nous --installation ./data tools wave cleanup --keep-recent 2 --retain "<snapshot.identifier>" --json
```

六种模式为 `lexical`、`dense`、`tagmemo`、`rivermemo`、`hybrid` 和 `dtsc`。结果包含分数通道、候选 key 和真实原文选区。按文稿分组可用 `--grouping document --passages-per-group 3`。Thinking 可返回阶段、路径、原文选区与真实传播边。用户提供的负关联可用 `--counterevidence` 随结果读取。

`--context` 读取按 `sequence` 排列的文字或原文片段，`--core` 指定概念 key，`--cue` 提供线索。`--filter` 接收确切候选 key 或按时间轴声明的范围。时间匹配复用实例的时间域及精确比较。

`--vector-ref` 接收嵌入工具生成的 query 向量引用。引用包含 `artifact`、`index`、`purpose`、`space`、`dimensions` 和 `fingerprint`。`--candidate-set` 读入 `{snapshot,entries:[{candidate,lanes:{lane:{score,rank}}}]}`，固定本次读出的候选，在查询时仍应用所需过滤。

## 表达式和程序

`--expression` 接收 JSON 查询树。叶节点 `{"kind":"term","text":"词项"}` 可带候选过滤和数量上限，`all` 和 `any` 节点对实际候选 key 求交或并。也可以用可重复的 `--aspect` 增加检索分支，用 `--prefer`、`--avoid` 或 `--sort occurred,asc` 指定组合后的次序。

`--program` 可以选择内置程序或 `wave.programs` 中定义的程序。每个节点声明 `id`、`operator`、按类型连接的 `inputs` 和 `parameters`，输入引用形如 `{ node = "query", port = "lexical" }`。程序输出必须连接 `evidence` 端口。Wave 在调用模型前检查端口和环。

`rank.fuse` 可配置 `k` 与各输入的 `weights`。多个连接引用同一个排名端口时只采用第一次引用。接入 `passages.evaluate` 可以把原文段落交给配置的重排或评价模型。选择 `method = "evaluate"` 时通过 `scale` 指定数值区间或标签，实际评价写入 `assessment`。

`--budget` 可与 `--budget-unit bytes`、`characters` 或 `tokens` 一起使用。token 预算使用实例 `wave.tokenizerPath` 指定的 tokenizer，可选 `wave.tokenizerConfigPath` 指定附加配置。
