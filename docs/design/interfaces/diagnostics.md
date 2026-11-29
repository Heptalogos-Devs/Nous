# 运行检查与诊断

`nous runtime check` 打开选定实例或查询持有它的宿主。不发起模型请求。结果包括当前配置的待重启字段、数据库提交位置、资源目录、已登记的时间域、模型绑定和任务、FFmpeg 入口、命名空间与当前索引范围、执行状态及保留的近期问题。用 `--details` 展开最近的问题事件，用 `--json` 获取全部结构化字段。

```sh
nous runtime check
nous runtime check --details --json
nous runtime operations list
nous runtime logs --operation "<操作 ID 或跟踪 ID>"
```

失败响应包含可用于查询的 `traceId`。也可用 `runtime operations list` 中的操作 ID 查询。命令接受完整标识或唯一前缀，前缀匹配多项时返回候选。日志来自实例的 `logs/runtime.jsonl` 和保留的轮转文件，显示根操作结局、模型尝试以及相关阶段。

一次写入的正式修订成功、请求的维护失败时，保存的修订仍可直接读回。操作记录显示 `partial`，包含已完成引用和维护问题。CLI 输出结果后以状态 3 退出。

配置 `logging.level`、`logging.file`、`logging.rotateBytes` 和 `logging.maxFiles` 管理保留范围。输入或模型响应内容按 `logging.captureModelContent` 单独选择和保留。用 `config validate` 检查磁盘上的设置，用 `config reload` 将有效变更交给当前宿主。
