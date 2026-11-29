# Nous

Nous 是可独立安装的长期认知服务。你可以记录 Note、写 Journal、保存审阅中的草稿、引用精确的历史原文，并从持续工作中找回所用的资料。CLI、Bun SDK、HTTP、MCP 和 gRPC 共用同一实例。

## 安装

安装需要 Bun 1.4.x（1.4.4 起）。把完整发行目录复制到安装机器，在该目录执行以下命令。

```sh
bun install --frozen-lockfile --production
bun run nous --installation ./data instance init
```

发行目录包含 Nous、Themelios 和锁定的安装清单。词法检索发行包可以直接写作、读取和搜索。需要语义、混合或拓扑检索时，选择包含当前平台 Nexus 原生包的发行目录，并在实例中配置嵌入模型。Bun 从配置的包注册表取得公开依赖。

`--installation` 或 `NOUS_HOME` 指定数据根。一个数据根可以托管多个实例，用 `--instance <name>` 选择，缺省为 `default`。示例在发行目录运行，命令中的 `<…>` 替换为实际返回的引用。

## 写作与引用

```sh
bun run nous --installation ./data note add --text "线程会持续持有文件直到实际任务结束。" --remember
bun run nous --installation ./data journal create --text "关闭策略见[原始记录](source:S1)。" --source "<note-revision>"
bun run nous --installation ./data read "<journal-revision>" --sources
bun run nous --installation ./data replace "<journal-revision>" --file ./updated.md
bun run nous --installation ./data history "<journal>"
bun run nous --installation ./data diff "<first-revision>" "<latest-revision>"
```

普通引用用 `--source`，明确支撑当前结论的来源用 `--current-basis`，用于启发的来源用 `--inspiration`。在正文中使用 `[可读名称](source:S1)`，保存时固定来源的修订和原文选区。可用 `--sources-file` 提供 PDF 选页或多个不连续的文稿选区。正式格式见[命令说明](docs/design/interfaces/cognition-cli.md)。

创建或替换正文时，`--text`、`--file` 和 `--stdin` 选择其中一种输入。替换、局部修改、归档和恢复使用精确修订作为基准。可直接传精确修订，也可传文稿引用并指定 `--expected`。

## 草稿与编辑

```sh
bun run nous --installation ./data journal draft create --file ./proposal.md
bun run nous --installation ./data journal draft read "<draft>"
bun run nous --installation ./data journal draft revise "<draft>" --file ./reviewed.md
bun run nous --installation ./data journal draft adopt "<revised-draft>"
```

针对已有 Journal 起草时，使用 `--base "<journal-revision>" --intent edit`。重复采纳返回同一正式修订。配置模型后，可用 `journal draft generate <request.json>` 根据精确材料生成新篇、局部编辑、重写或反思。查看草稿后再采纳。

`journal edit "<journal>"` 或 `note edit "<note>"` 通过 `VISUAL` 或 `EDITOR` 打开工作副本。`--prepare` 显示工作副本和会话描述文件的路径。编辑中止或基准冲突时，终端会显示保留稿件。修改文件后可按原基准恢复。

```sh
bun run nous --installation ./data journal edit --resume "<session.json>"
```

若另一轮修改已提交，恢复会显示当前版本和原基准，并保留稿件。合并两份正文后，可以用当前精确修订执行 `replace`，文件参数指向合并稿。

## 检索与持续工作

```sh
bun run nous --installation ./data query "资源 生命周期" --mode lexical --limit 5
bun run nous --installation ./data work create "资源关闭研究" "核对实际使用者的责任"
bun run nous --installation ./data query "任务取消后何时释放文件" --work "<work-revision>" --save
bun run nous --installation ./data evidence follow "<evidence-ref>" 1
bun run nous --installation ./data work record-use "<work-revision>" "确定关闭顺序" --evidence "<evidence-ref>" --ranks 1
bun run nous --installation ./data feedback record --evidence "<evidence-ref>" --rank 1 --category retrieval --value positive
```

词法检索覆盖当前的 Journal 和标记为记忆的 Note。结果带精确修订和可读的 UTF-8 原文选区。保存的证据可在文稿更新后继续读取。指定 `--work` 时，查询使用对应修订的目标、焦点、问题、决定和选中的原文。

配置写作模型后，`steward arrange "<evidence-ref>" --purpose "解释资源释放时序"` 生成带来源的阅读稿。`steward read "<reading-ref>"` 读回结果，`--json` 返回每项引用的实际选区。

独立资料集使用 `tools wave`，可以直接构建发行包中的[示例清单](docs/examples/wave/collection.json)。模型请求、提示词、媒体处理和嵌入检查使用 `tools` 下的具名命令。参见[Wave 集合](docs/design/interfaces/wave-cli.md)与[内容、模型与媒体工具](docs/design/interfaces/tools-cli.md)。

## SDK 和宿主

```ts
import { openNousInstallation } from "nous";

const instance = openNousInstallation("./data").instance("default");
const session = await instance.open();
try {
  const saved = await session.api.manuscripts.createJournal({
    body: "# 资源释放\n\n实际任务结束后才释放文件。",
  });
  const exact = await session.api.manuscripts.read({
    target: saved.revision,
    sources: true,
  });
  console.log(exact.body);
  console.log(await session.api.wave.query({ text: "资源释放" }));
} finally {
  await session.close();
}
```

用 `nous serve` 启动已配置的 HTTP、MCP HTTP 和 gRPC 服务，或运行 `nous mcp` 使用本机 stdio。配置路径、鉴权与实例维护见[实例与宿主](docs/design/interfaces/instance-selection.md)。

## 从源码打包

安装 Bun 1.4.x，并将适用的 Themelios 与 Nexus 源码放在 Nous 旁边。在 Nous 源码目录运行：

```sh
bun run prepare:workspace
bun run check
bun run test
bun run pack:release
bun run pack:release --lexical
```

准备命令通过上游正式入口构建包，并按开发锁安装依赖。其他源码路径和直接使用包文件的方式见[工作区脚本](scripts/README.md)。

通过 `nous runtime run` 启动宿主后，另一终端可继续执行普通命令。用 `operations describe <ID>` 获取操作合同，用 `runtime check`、`runtime logs` 和 `time` 查看运行和时间信息。参见[宿主与后台操作](docs/design/interfaces/jobs-and-host.md)、[诊断](docs/design/interfaces/diagnostics.md)和[时间值](docs/design/interfaces/time-cli.md)。
