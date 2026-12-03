# 架构决策记录（ADR）索引

本目录记录**已做出的决策**：只写「问题 / 被否方案 / 决策 / 后果 + 日期」。
「现在怎么工作」以 `docs/design-v1.md` 与各领域 spec 为准；ADR 与当前事实冲突时以设计文档为准。

| 编号 | 标题 | 状态 |
|---|---|---|
| [0001](0001-route-key-is-model-name.md) | 路由键 = 模型名 | 有效（自动成链部分已被 0005 取代） |
| [0002](0002-fast-fail-503.md) | 无可用渠道快抛 503 | 有效 |
| [0003](0003-affinity-default-zero.md) | 亲和默认 0 | 有效 |
| [0004](0004-client-key-default-allow.md) | 客户端密钥默认放行 | 有效 |
| [0005](0005-lane-required-and-channel-model-mapping.md) | 必须有车道 | 有效 |
| [0006](0006-lane-free-member-composition.md) | 成员自由组合 | 有效（成员级真名覆盖已被 0008 取代） |
| [0007](0007-routes-lists-lanes-only.md) | 路由页只列车道 | 有效 |
| [0008](0008-member-stores-selected-model.md) | 成员只存所选模型 | 有效 |
| [0009](0009-member-groups.md) | 成员组 | 有效 |
| [0010](0010-async-objects-lane-header.md) | 异步对象与车道头 | 有效 |
| [0011](0011-anthropic-files-gateway-storage.md) | Anthropic Files 网关存储 | 有效 |
| [0012](0012-outbound-admission-control.md) | 出站准入控制 | 有效 |
| [0013](0013-error-semantics-and-display-code.md) | 错误语义与展示码分离 | **部分被 0016 取代**（展示码映射与对外 499 已移除） |
| [0014](0014-request-resource-leases-and-route-snapshots.md) | 请求资源租约与路由快照 | 有效 |
| [0015](0015-channel-test-unification.md) | 渠道测试路径统一 | 待实施 |
| [0016](0016-outbound-error-contract-and-truth-layer.md) | 对外错误契约与真相层 | 有效（当前重构基线） |
| [0017](0017-stream-error-frame-classification.md) | 流内错误帧按上游状态码分类 | 待实施 |

## 使用约定

- 新决策沿用 `NNNN-<slug>.md` 命名，并在本表登记；被取代的 ADR 不改正文，只在上表标注取代关系。
- ADR 只记录「当时怎么定」；实现漂移时应更新设计文档，而不是改写历史 ADR。
