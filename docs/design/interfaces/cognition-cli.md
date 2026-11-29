# 认知命令

任一命令可用 `--installation <目录>`、`--instance <名称>`、`--json`、`--locale <语言>` 和 `--timeout-ms <毫秒>`。`--namespace` 选择命名空间。可用 `namespace create`、`namespace list`、`namespace rename` 和 `namespace use` 管理实例内的命名空间。

## 文稿与来源

`note add`、`journal create`、`replace`、`patch`、`read`、`history`、`diff`、`archive`、`restore`、`recall` 使用相同的文稿和修订标识。逻辑文稿引用读取当前修订，包含 `@N` 的引用读取精确修订。修改时使用精确引用，或同时指定文稿目标和 `--expected`。并发修改返回当前修订和调用者的基准。

正文使用 `--text`、`--file` 或 `--stdin`。文件和标准输入以 UTF-8 读取。`read --bytes <起点:终点>` 使用原文 UTF-8 半开区间，`read --sources` 展开精确引用。

`--source`、`--current-basis` 和 `--inspiration` 依次分配 `S1`、`S2` 等引用键。正文用 `[可读名称](source:S1)` 表达引用。修订沿用既有绑定，`--clear-sources` 清除原绑定后验证新正文。

`--sources-file` 读取 JSON 来源选择数组。其元素的 `target` 可以是文稿引用，也可以是材料选区或带修订身份的多个不连续选区。下例选择已用 `tools add` 导入的 PDF 的第 2 页。选页终点恰好在选页之后。

```json
[
  {
    "key": "S1",
    "target": {
      "ref": "art_00000000-0000-4000-8000-000000000000",
      "range": { "kind": "pages", "start": 2, "end": 3 }
    }
  }
]
```

`patch <exact-ref> --changes <file>` 接收同一个原文基准上的编辑数组。每项使用 `replace_selection`、`replace_quote`、`insert_before` 或 `insert_after`。JSON 包含对应的 `selection` 或 `scope`、原始文字或锚及替换文本。原文选择来自 `read --json` 的材料引用和实际 UTF-8 范围。

`note edit` 和 `journal edit` 使用实例的工作副本。保存错误给出文件路径和会话路径。用 `--resume <会话.json>` 继续针对原基准保存。若提交已完成而终端输出中断，恢复仍返回该次保存的精确修订。

## 草稿、模型任务与维护

`journal draft create` 创建手工草稿，编辑已有 Journal 时用 `--base <精确修订> --intent edit`。用 `read` 查看、`revise` 保存新草稿、`adopt` 采纳。采纳完成后读回的草稿含正式修订。

`journal draft generate <请求.json>` 接收带 `intent` 的请求。可选意图为 `new`、`edit`、`rewrite`、`reflection`。例如根据一份 Note 形成新稿。

```json
{
  "intent": "new",
  "topic": "资源释放",
  "sources": [{ "target": "<note-revision>" }],
  "model": "writer"
}
```

局部编辑提交精确 `base`、UTF-8 `targets` 和 `instruction`。全文重写提交精确 `base` 和 `instruction`。反思提交精确 `journals` 与 `topic`。`adoption: "save"` 明确要求采用，缺省返回草稿。用 `journal draft from-result <成果>` 从已保存模型成果重新形成草稿。

可用 `concept` 管理概念意义版本，用 `annotation` 提出和采用指定文稿修订的精确标注。在保存时显式加入 `--annotate` 或 `--refresh` 可运行附加维护，已保存修订可先独立读取。用 `journal maintain <精确修订>` 重新运行所需阶段。

## 证据、工作和反馈

`query <问题>` 查询当前召回集合。词法使用本地索引，`--mode semantic` 或 `--mode hybrid` 需要显式嵌入模型绑定和 Nexus。拓扑检索使用当前采用的概念标注与 Nexus 读出。用 `--work <工作引用>` 将一次精确 Work 修订中选定的内容提供给查询。

`query --save` 保存交付证据，结果有 `ref` 与 `view.snapshot`。用 `evidence read <ref>` 读取交付结果，`evidence follow <ref> <rank>` 按从 1 开始的排名精确读取。用 `query --snapshot <ref>` 查询保存的捕获视图。

```sh
nous work create "资源关闭研究" "核对取消与释放的责任"
nous work revise "<精确工作修订>" ./state.json --body ./work.md
nous work record-use "<精确工作修订>" "用于决定关闭顺序" --evidence "<证据>" --ranks 1
nous work uses "<工作>"
nous steward arrange "<证据>" --purpose "整理资源释放的条件与结论" --ranks 1
nous steward read "<阅读稿>"
```

Work 状态文件含 `title`、`objective`、可选 `focus`，以及带稳定 `key` 的 `decisions` 和 `questions`。决定的 `basis`、问题的 `references` 和当前材料 `active` 使用精确材料选区。

可用 `feedback record <精确文稿修订>` 或 `feedback record --evidence <证据> [--rank <排名>]` 记录反馈。类别为 `usefulness`、`agreement`、`accuracy` 或 `retrieval`。值为 `positive`、`negative` 或 `neutral`。用 `feedback read` 和 `feedback list` 查阅。落实更正时，使用 `replace --correction --feedback <反馈>`，在同一提交中写入精确修订和处理结果。
