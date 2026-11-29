# 内容、模型与媒体工具

`nous tools` 使用所选实例的材料、任务、模型绑定和成果。用 `nous tools list` 查看应用操作，用 `nous tools call <操作> <输入.json>` 传入完整请求。实例与配置见[实例选择](instance-selection.md)，合集检索见 [Wave CLI](wave-cli.md)。

## 模型与提示词

```sh
nous tools model list
nous tools model discover gateway
nous tools model probe vision --input ./photo.png
nous tools model run --task summarize --model writer --input ./notes.md --show-request
nous tools model run --task custom-reading --model writer --schema ./response.json --input ./a.md --input ./b.md
nous tools prompt preview summarize --model writer --input ./notes.md
nous tools prompt describe summarize
nous tools prompt show summarize --origin package
nous tools prompt edit summarize --from-dir ./prompts
nous tools prompt diff summarize
nous tools prompt validate summarize
nous tools prompt restore summarize
```

`model list` 列出实例已配置的绑定，`discover` 查询指定连接的提供方目录，`probe` 请求真实模型处理一份输入。运行任务时，重复的 `--input` 依次提供文件或材料引用，`--text` 在其后追加。默认综合处理，使用 `--per-batch` 时分别生成和保存。`custom-reading` 的 `--schema` 使用对象形式的 JSON Schema。

`prompt preview` 默认渲染所选模板和来源目录，无需配置模型。指定 `--task` 或 `--model` 时预览对应路线的媒体准备。文件内容只用于本次预览。`--show-request` 在 stderr 显示实际发送前的消息、输入范围和模型绑定。`--stream` 逐步显示文本，配合 `--json` 输出 NDJSON，结束时返回已保存成果。`--details` 展开输入、请求和成果引用。

`prompt show` 的 `--origin` 选择 `selected`、`package` 或 `instance`。`prompt import <任务> <目录>` 与 `prompt edit --from-dir` 读取该目录的 `system.md.liquid` 和 `user.md.liquid`。直接 `prompt edit` 使用 `$VISUAL` 或 `$EDITOR`，工作目录提供模板及输入输出合同。`validate` 检查当前模板，`restore` 恢复包内模板。

## 媒体与成果

```sh
nous tools content add ./clip.mp4
nous tools content read <材料引用>
nous tools content export <材料引用> --output ./copy.mp4
nous tools media inspect ./clip.mp4
nous tools media analyze ./clip.mp4 --strategy description_only --model vision --from 2 --to 6 --without-audio
nous tools media analyze ./slides.pdf --strategy direct_structured --model writer --document-mode text --pages 2-4,6
nous tools media analyze <材料引用> --strategy describe_then_structure --description-model vision --model writer
nous tools media transcribe ./voice.mp3 --model speech --timestamps segment
nous tools result read <成果引用> --details
```

页码以 1 为起点，`--from` 和 `--to` 使用秒，`--crop` 使用 `left,top,right,bottom` 像素坐标。可以重复 `--range 0:10 --range 30:40` 分段运行，也可以使用 `--range pages:2-4,6`。`--document-mode text` 提取可读 PDF 文本，`visual` 交付页面图像。视频视觉路线在原时间轴上采样并保存实际帧时间。`--without-audio` 排除视频音轨。转写保留模型返回的文本和实际提供的时间戳。

`describe_then_structure` 先保存描述，再保存结构化结果。传入 `--description-result <引用>` 可继续处理同一选区、问题和指令。描述阶段失败后，再次处理相同原件、选区和转写配置会复用已经完成的转写。需要单独选择描述任务时用 `--description-task`。直接结构化使用 `extract-information`，提供自定义 `--schema` 时使用 `custom-reading`。`result read` 展开原始来源与交付，`--no-sources` 只读成果。

FFmpeg 和 ffprobe 可从 PATH 找到，也可设置 `/preparation/media/ffmpeg` 和 `/preparation/media/ffprobe`。根据模型绑定声明的能力选择可发送的表示。采纳后的成果保存原件、请求选区和实际交付信息。

## 向量

```sh
nous tools embedding probe recall --purpose query --text "种子朝光生长"
nous --json tools embedding run --model recall --space garden --purpose document --input ./notes.md
nous tools embedding ensure --space garden --purpose document --input ./notes.md
nous tools embedding inspect ./vector-ref.json
```

向量空间固定维度、距离、归一化和 `document`/`query` 用途。`run` 与 `ensure` 按输入顺序返回精确向量引用和已保存的成果。匹配的空间、用途及模型输入复用向量。将 JSON 输出 `rows` 中的一项保存为文件，即可通过 `inspect` 读回该行的值。
