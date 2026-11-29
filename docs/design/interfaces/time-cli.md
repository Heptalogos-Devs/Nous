# 时间值与坐标

`nous time parse <值>` 接收明确的 UTC 时间、带时区偏移的时间、年/月/日、指定时区的本地时间，以及自定义域的整数坐标。结果保留输入，年、月、日返回相应的半开区间，无法明确定位的叙述返回 unknown。

```sh
nous --json time parse "1969-12-31T23:59:59.999999Z"
nous --json time parse "2026-11-01" --timezone America/New_York
nous --json time parse "2026-11-01T01:30:00" --timezone America/New_York --fold 1
nous time now
nous time domains
```

UTC 业务坐标使用自 Unix epoch 起算的有符号微秒，JSON 中以十进制字符串交付。运行日志和提交时刻保留毫秒 ISO 字符串。省略 `--timezone` 时使用实例配置的 `time.timezone`。本地时刻在时钟重叠时用 `--fold 0` 或 `--fold 1` 选取前后两个时刻。

在 `time.domains` 登记线性或不透明时间域。各域使用自身坐标，实例重新打开时登记新增的定义。用 `time domains` 查看已绑定的域。
