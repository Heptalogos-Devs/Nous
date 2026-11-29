# Nous 设计与开发文档

- [安装和使用 Nous](../README.md)提供发行、实例、文稿与编辑命令。
- [当前能力](CURRENT.md)记录已接通的产品操作和后续范围。
- [应用架构](ARCHITECTURE.md)说明 Nous、Themelios 和 Nexus 的职责，以及修订、引用和证据怎样流转。
- [源码导航](../src/nous/INDEX.md)按产品行为定位负责模块和共用入口。
- [Wave 集合与快照](design/interfaces/wave-cli.md)说明清单构建、查询、精确读取和集合维护。
- [领域词汇](../GLOSSARY.md)定义长期认知中的材料、正式修订和检索用语。
- [算法与使用研究](research/)保存数值和语料实验。
- [原始设计讨论](sources/)保存产品和平台的设计来源。

应用入口和注册见[应用装配](../src/app.ts)及[操作目录](../src/operations.ts)。文稿操作的输入、返回值和精确引用见[文稿模块](../src/manuscripts/index.ts)。模型任务沿用[模型与提示词指导](agents/llm-use.md)。
