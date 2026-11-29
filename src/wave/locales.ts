export const waveLocales = {
  en: {
    "nous.wave_query_directionless":
      "Supply query text, a stored query vector, or context with positive weight.",
    "nous.wave_collection_invalid": "The Wave collection input or stored snapshot is invalid.",
    "content.tokenizer_unavailable": "Set a Wave tokenizer path to use a token delivery budget.",
    "content.tokenizer_invalid": "The configured tokenizer could not be loaded.",
    "nous.wave_context_changed": "A Work excerpt no longer matches its saved selection.",
    "nous.wave_context_large": "The selected Work excerpts exceed {{limit}} bytes.",
    "nous.wave_context_namespace":
      "The Work and the retrieval snapshot belong to different namespaces.",
    "nous.wave_evidence_invalid": "The selected artifact is not a saved Wave result.",
    "nous.wave_evidence_rank_missing": "The saved result has no passage at rank {{rank}}.",
    "nous.wave_identity_conflict":
      "Two distinct source identifiers map to the same retrieval identifier.",
    "nous.wave_native_unavailable":
      "Install the Nexus native package for this platform to use vector retrieval.",
    "nous.wave_snapshot_missing": "Save evidence from this capture before querying its snapshot.",
    "nous.wave_snapshot_topology_missing":
      "This snapshot was saved without adopted annotation paths.",
    "nous.wave_space_changed": "The embedding model configuration differs from the saved snapshot.",
    "nous.wave_space_invalid":
      "Choose an embedding model with a cosine space for documents and queries.",
    "nous.wave_topology_missing":
      "Adopt an annotation with an ordered concept path before using topology retrieval.",
    "nous.wave_vector_invalid": "The embedding result has an invalid dimension or invalid values.",
  },
  "zh-CN": {
    "nous.wave_query_directionless": "请输入查询、提供已有查询向量，或指定权重为正的上下文。",
    "nous.wave_collection_invalid": "Wave 集合输入或已保存快照无效。",
    "content.tokenizer_unavailable": "使用 token 交付预算前，请配置 Wave 的分词器路径。",
    "content.tokenizer_invalid": "无法加载已配置的分词器。",
    "nous.wave_context_changed": "Work 摘录与其保存的选区不一致。",
    "nous.wave_context_large": "所选 Work 摘录超过 {{limit}} 字节。",
    "nous.wave_context_namespace": "该 Work 与检索快照属于不同的命名空间。",
    "nous.wave_evidence_invalid": "该产物不属于已保存的 Wave 结果。",
    "nous.wave_evidence_rank_missing": "已保存结果中没有排名第 {{rank}} 的片段。",
    "nous.wave_identity_conflict": "两个不同来源映射到了同一个检索标识。",
    "nous.wave_native_unavailable": "使用向量检索前，请安装适用于当前平台的 Nexus 原生包。",
    "nous.wave_snapshot_missing": "请先保存这次检索的证据，再按快照查询。",
    "nous.wave_snapshot_topology_missing": "保存这个快照时没有纳入已采用的标注路径。",
    "nous.wave_space_changed": "当前向量模型配置与快照中保存的配置不一致。",
    "nous.wave_space_invalid": "请选择支持文档和查询、使用余弦距离的向量模型。",
    "nous.wave_topology_missing": "使用拓扑检索前，请先采用包含有序概念路径的标注。",
    "nous.wave_vector_invalid": "向量结果的维度或数值无效。",
  },
} as const;
