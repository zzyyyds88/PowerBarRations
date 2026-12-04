# PowerBarRations 路由与故障转移规格 v1

> 规范性文件，从属于 [`design-v1.md`](design-v1.md) §7。
> 语义基准：线上路由层 `bestruirui/octopus@e7a1455` 的 `internal/relay/route.go` + `handler.go`（已逐行读过）。
> 本文用占位符（`lane-alpha` / `channel-a` / `model-x`）示意，**不含部署私有数据**。

---

## 1. 对象与运行态

### 1.1 路由键 = 模型名（核心语义）

请求体里的 `model` **就是路由键**。渠道只负责"声明自己能提供哪些模型 + 上游真名映射"；**模型必须有一条同名显式车道**才能被调用：

```
渠道A  ——  模型1 → 上游真名 a-model-1
渠道B  ——  模型1 → 上游真名 b/model-1

车道 模型1：成员 = [渠道A(a-model-1), 渠道B(b/model-1)]

下游请求 模型1 → 先打 渠道A 的 a-model-1 → 失败则打 渠道B 的 b/model-1
```

- **车道是唯一入口**：不存在"隐式车道"。渠道声明了某个模型但没有对应车道时，该模型**不可调用**（503），必须先在模型管理里把它的成员链固化成车道。
- 渠道只声明自己提供的模型清单（`Channel.Models []string`）与上游真名映射；**渠道没有 `priority`/`weight`**（已物理删除）：路由顺序完全由车道的成员顺序决定，不在渠道上排序。
- **渠道模型映射**（`Channel.ModelMapping`，JSON dict：模型名 → 上游真名）：上游命名不一致时在渠道管理里配置一次，参与该渠道所有车道成员的上游名解析。
- **成员上游名解析（单处规则，只有一条）**：`上游真名 = Channel.ModelMapping[成员所选模型] ?? 成员所选模型`。
  - **成员不存上游真名，只存"所选模型"**（[ADR 0008](adr/0008-member-stores-selected-model.md)）：成员级上游名覆盖能力已整体移除，写端点不接受成员级真名；读端点的 `upstream_model` 是**只读派生值**，供展示与排障，**不可写回**。
  - **查表键恒为"成员所选模型"**，与路由键无关。此前"加入时以成员模型为键、运行期以路由键为键"的两套口径已废除（池化车道下必然查错，见 ADR 0008 背景第 3 条）。
  - 上游改名因此**只在渠道配置一次、对所有成员立即生效**——这正是 ADR 0005 决策 2 的原始承诺；此前"加入成员时把映射物化写入成员字段"的做法会让后续映射改动失效，已随本次一并废除。
- **渠道名是全局唯一键**：成员、管理面路径参数与批量运维端点都用渠道名寻址，所以渠道名必须唯一（api-spec §4.1）。历史数据出现重名时，按名解析必须返回 `409 channel_name_ambiguous`，不得静默取第一条；否则成员保存会绑定到另一条同名渠道。
- **成员唯一键 = `(渠道, 所选模型)`**：同一渠道的同一模型在一条车道内只能出现一次，重复提交 `422 duplicate_member`；同一渠道的**不同**模型仍可多次出现。
- 车道成员 `priority` 是**车道内顺序**（数字大者优先），由界面上的"上移/下移"维护；成员数组顺序即写库顺序。

**解析顺序**（对请求的 `model`）：

1. 存在同名**启用车道** → 用它的成员链（模式默认 `failover`）；
2. 否则按成员别名点名（`PublicAlias`）匹配；
3. 都没有 → 与"全部成员耗尽"**同形**返回 `503 No available channel for model <X>`（对"没建车道"与"上游全挂"不做区分，下游无需分支）。

**配置入口**（[ADR 0006](adr/0006-lane-free-member-composition.md)）：
- 路由页以**卡片网格**列出全部车道，新建/编辑进入**两栏编排器**：左栏「渠道 → 模型」选择器（数据源 = `GET /api/channels` 各渠道的 `models`，带搜索），右栏已选成员有序列表（排序 / 启停 / 删除 / 清空）。
- **成员候选 = 任意启用渠道的任意已声明模型**：可跨渠道、跨模型组链，不要求成员声明了该路由键，**同一渠道可出现多次**（成员唯一键 = `(渠道, 所选模型)`）；路由键可任意命名，无需任何渠道声明过它。**不提供「自动添加」**，成员全部人工挑选。左栏对**已加入的 `(渠道, 模型)` 直接禁用**，从源头杜绝重复成员。
- `GET /api/routes/{model}` 的 `candidates` 语义**降级为推荐项**（声明或 `model_mapping` 映射了该键、且不在成员链里的渠道），只供界面高亮/排序，**不是可选范围限制**。
- **渠道声明 `models` 的增删绝不自动建车道**（重申 ADR 0005）：新增模型后仍需人工显式建车道，未建一律 503。
- 车道作为可选的高级层仍完整保留：两种模式（`failover` / `manual`，后者用 `active_member` 指定）、六键、别名、成员级启停（§1.2）。

> 第 3 条是刻意的：让"模型名写错"与"上游全挂"对下游呈现同一错误形态，下游无需分支。

### 1.2 持久配置

```go
type Channel struct {
    Name         string
    Models       []string          // 本渠道提供的路由键；可经 sync-models 从上游拉取或手工维护（探测是手动按钮动作，不自动拉取）
    ModelMapping map[string]string // 模型名 → 上游真名（上游命名不一致时配置一次）
    // base_url/key/type/param_override/enabled/proxy 见 design-v1 §3.4
}

type Lane struct { // 车道：唯一路由入口（不再有隐式覆盖层）
    Name    string
    Mode    string   // failover(默认) | manual
    Config  LaneRelayConfig
    Members []LaneMember
}

type LaneMember struct {
    Channel     string
    Model       string // 该成员所选、由该渠道声明的模型名（上游真名由它推导，见下）
    PublicAlias string
    Priority    int    // 车道内顺序：数字大者优先
    Disabled    bool   // 人工停用（可逆）：true = 不参与选路，但成员仍留在链里
    Overrides   map[string]int // 成员级六键覆盖
}
```

- **成员不存上游真名**（[ADR 0008](adr/0008-member-stores-selected-model.md)）：只存**所选模型** `Model`。上游真名一律由 `Channel.ModelMapping[Model] ?? Model` 推导（§1.1），成员级改名能力已整体移除。这样上游改名回到"渠道配置一次、处处生效"，且池化车道的查表键正确。

- **成员人工停用的存储口径（单处规范）**：字段是 `Disabled bool`（**语义取反**，零值 = 启用），不是 `Enabled bool`。GORM 更新时忽略零值，给布尔开关加 `default` 会让"显式关闭"被默认值吃掉；而直接用 `Enabled bool` 会让存量行迁移后全为 `false`，等于**所有成员被静默停用、全站 503**。因此：**禁止给它加 gorm `default`，禁止用 `*bool` 落库**；列由 `AutoMigrate` 自动添加，**不需要迁移脚本**，存量行天然解读为"启用"。（同一约束已写在 `Lane.Enabled` 的字段注释上——这里不是新规矩，是复用。）
- **解析态沿用反向字段**：`RouteMember.Disabled` 与 `LaneMember.Disabled` 同向（零值 = 参与选路），由车道解析入口（`resolveExactRoute`）与控制台展示解析（`displayMembersForLane`）填充；**选路一律读反向 `Disabled`，不得在下游取反成正向**。
  - **为什么解析态也不取反**：`RouteMember` 由多处字面量构造（生产 4 处 + 测试夹具），若改成正向 `Enabled`，其零值 `false` 会让任何忘记置真的构造点静默变成"已停用"，表现为该模型必 503；反向命名下零值 = 参与选路，与新增该字段之前的行为逐位一致。
  - **取反只发生在对外输出处一次**：管理面 JSON 一律正向 `enabled`（api-spec §4.2 命名规则），`RouteMember` 从不被直接 JSON 序列化（handler 全手工拼 `gin.H`），所以 `enabled = !Disabled` 只在 handler 输出时算一次。
- **停用 ≠ 删除**：被关闭的成员**仍留在成员链里**，顺序、别名、成员级六键覆盖一律不动——需求是"可逆的临时停用"。停用**不写冷却、不改变熔断器的三态与计数**（§5、§6），重新打开即立即恢复参与选路。开关只约束**选路**这一件事：管理面的逐成员探活仍覆盖被关闭成员（它不经选路、不写运行态，api-spec §6.4），控制台与导出同样照实呈现。
- **车道成员上游名解析**：`Channel.ModelMapping[成员所选模型] ?? 成员所选模型`（§1.1 单处规则；无成员级覆盖、查表键与路由键无关）。
- **六键数值默认值（单处规范）**：`member_max_attempts=3`、`member_retry_interval_seconds=3`、`member_non_stream_response_timeout_seconds=120`、`member_stream_first_event_timeout_seconds=120`、`member_cooldown_seconds=60`、`member_affinity_seconds=0`（取 upstream `DefaultGroupRelayConfig`，其中首事件超时由 30s 提高到 120s：30s 短于推理型上游真实 TTFT，生产实测首帧 p90 超过 50s；`affinity` 默认 0 相对上游 300 的理由见 design-v1 §7.3）。全局默认可经 `GET/PUT /api/system/options` 的 `lane_defaults` 调整，只影响新建车道与未显式配置六键的车道。写入口是**键级补丁**：`config` 中缺席的键保持原值，未知键、负值、超上限一律拒绝（api-spec §4.2/§5.2）。写入口校验数值上界：`member_max_attempts ≤ 10`（429 在 Retry-After 封顶内会原地重试同一成员，不设上界会把单请求放大成数十分钟串行重试）；其余时长/间隔只拒绝负数且上限 604800 秒（7 天，防 `int` 秒乘 `time.Second` 溢出）。
- **解析结果是权威值，只能应用一次**：选路阶段算出的上游真名经 `ContextKeyPBRUpstreamModel` 注入转发管道；管道内的模型重定向逻辑（基座 `ModelMappedHelper`）**不得再按渠道映射覆盖它**，否则会出现"映射被应用两次"的优先级倒挂。非 PBR 链路（渠道测试直连指定渠道）不受此约束。
- 成员的 `priority` 数字大者优先，成员数组顺序即写库顺序。成员唯一键为 `(渠道, 所选模型)`，同一渠道的不同模型可在一条车道内多次出现（同一模型不可重复，见 §1.1）。
- 车道在 `failover` 下按成员顺序降序遍历；`manual` 只走点名成员。**没有 weighted / round_robin，也没有成员 `weight`。** 被人工停用（`Disabled`）的成员在**两种模式下都不被选中**（§2.1、§2.2）。

### 1.3 进程内运行态（每车道一份，全部请求共享）

运行态键与请求资源所有权按 [ADR 0014](adr/0014-request-resource-leases-and-route-snapshots.md) 收敛：

```go
type MemberKey struct { // 类型化成员运行态键；车道身份由 Registry 的 lane key 承载
    ChannelID    int
    UpstreamModel string
    MemberID     int
}

type AdmissionKey struct { // 类型化出站准入键；作用域为渠道 × 成员所选模型
    ChannelID int
    Model     string
}

type ProbeLease struct {
    Owner      string // 本次请求/尝试的唯一 owner
    Generation uint64 // 获取时的车道运行态代次
    ExpiresAt  int64  // 租约上界（Unix ms）；到期只失效，不自动转移所有权
}

type LaneRuntime struct {
    LaneID          int
    Generation      uint64              // Reset 时递增；旧代次 lease 全部失效
    CurrentMemberID int                 // 当前承载成员；0=未建立
    ProbeLease      *ProbeLease         // 当前恢复探测租约；nil=无租约
    AffinityUntil   int64               // 亲和截止（Unix ms）；0=无亲和
    AffinityArmed   bool                // 故障切换后，下一次成功才启动亲和
    Cooldowns       map[MemberKey]int64 // 成员键 -> 冷却截止（Unix ms）
    Circuits        map[MemberKey]*Circuit // 成员键 -> 熔断器状态（§5）
}
```

- **进程内、重启清空**，与线上一致；README 必须写明。
- 成员被删除或渠道被删除时，清理其残留状态（参考线上 `groupRouteLocked` 的清理逻辑）；清理不得转移 live `ProbeLease`。
- **成员停用态不在运行态里**：人工关闭不写 `Cooldowns`、不写 `Circuits`，只是配置态并随不可变路由快照走（§1.2 `RouteMember.Disabled`）。
- 状态经 SSE 推送给控制台（§7）；SSE 与 health GET 都是只读投影，不触发租约回收或运行态修复。
- `ProbeLease` 是探测所有权的唯一凭证。获取、释放、到期回收都必须匹配 `owner + generation`；旧 owner 的迟到收口不得释放新租约。`ExpiresAt` 是安全上界，不是 goroutine 自行改写运行态的许可。
- `Runtime.recordSuccess` / `Runtime.recordFailure` 只记账，**不隐式释放 probe**；只有租约 owner 通过请求 State 的统一 `finish/close` 收口，或 State 按 generation 执行到期回收，才能释放。
- 请求 State 的 `finish/close` 必须幂等；重复 defer、取消回调与 panic 收口只能产生一次有效资源释放。
- **配置快照 fail-closed**：车道六键或成员覆盖出现非法 JSON、负值时，管理写入必须拒绝；存量坏配置在请求入口返回 503，成员级坏覆盖按 `member_config_error` 跳过，不得静默 `Normalize` 成默认值后转发。`ResolveRoute` 在单个读事务内解析车道、成员组与渠道，避免混版本快照。
- **快照重建契约（约束，非风险提示）**：解析快照的内容签名**必须显式包含每一个影响选路的成员字段**，新增字段（含本规格里成员的人工停用态）一律**显式入签名**，并应有单测断言"只改该字段就会让签名变化"。
  - 为什么要单列这条：签名里**已经**含车道版本（`Lane.UpdatedAt`，Unix **秒级**）与成员主键，而保存成员是"删光整条链再整体重插、主键重新自增"（§1.2、design §7.7），所以每次保存成员链时这两项必然变化——新字段即使漏入签名，通常也会被这层副作用带着重建快照，**不会**表现为"改了没反应"。
  - 但签名的契约是"只含影响选路的字段"，靠主键 churn 与秒级时间戳驱动快照重建属于**隐式耦合**：同一秒内的两次保存即失效，且渠道级改动、运行态重置等路径根本不经过成员重插。因此按契约规定，不按事故风险规定。
  - **成员组引入后的签名范围（ADR 0009）**：组引用元素（组名、车道级引用开关、链上位置）与**所引组的版本**（`MemberGroup.UpdatedAt`，秒级）都影响选路，一律显式入签名——只改组的成员/组开关/组内顺序不经过车道保存，车道版本不会变化，靠车道 `UpdatedAt` 无法覆盖。

### 1.4 成员组（可复用的有序成员子链，ADR 0009）

车道链元素**两态**：散成员（§1.2 既有形态）与**组引用**。成员组是独立实体，
包含一段有序成员子链；组引用在车道链上占一个位置，**解析时展开为连续成员区段**。

- **展开的形态**：车道链 `[M1, G, M2]`（G 为组引用）解析为 `[M1, g1, g2, M2]`——
  组内成员按组定义顺序连续展开，区段整体占据组引用的链上位置。
  组内成员的上游真名解析与散成员同一条规则（§1.1 单处规则：`Channel.ModelMapping[所选模型] ?? 所选模型`）。
- **空组合法**：组可以没有成员（占位配置）。空组引用在展开时贡献 **0 个成员**，不改变链上其他成员；
  若整条车道展开后 0 个成员，按既有"无可用"语义返回 `503`，**不是写入错误**（与"成员全部人工停用"同形）。
  组间展示顺序（`MemberGroup.priority`）只影响管理面列表与选料器，**不参与选路**；选路只认组引用在车道链上的位置与组内成员顺序。
- **两层开关 + 成员级停用，三处闭合**：组内某成员在某车道参与选路 =
  组全局 `enabled` **且** 该车道引用 `enabled` **且** 该成员未被组内单独停用 **且** 渠道启用。
  任一不满足 = **既有「人工停用」口径**（§1.2）：跳过、留痕 `disabled`（§9）、
  不写冷却、不动熔断、不占探测槽；两层开关切换同样不产生任何运行态写入。
- **组内顺序由组定义，全车道共享**：引用它的车道共享同一份组内顺序；
  车道只决定组引用**在链上的位置**。改组内顺序 = 所有引用它的车道同步变化（这正是组的存在意义）。
- **判重（组不排他，2026-10-25 修订）**：唯一性只保留**散成员之间**与**组内成员之间**
  各自 `(渠道, 所选模型)` 唯一（重复提交 `422 duplicate_member`）；**组与散成员、组与组
  允许重叠**——同一 `(渠道, 所选模型)` 既在组区段里、又以散成员身份出现在同一条车道
  是合法配置（两个独立成员条目、各自独立运行态，按链顺序各参与一次选路），
  同一组也可在同一条车道引用多次。组的定位是"复用一段链的快捷方式"，不占位。
- **manual 模式**：`active_member` 点名组内成员的标签照旧（`channel/所选模型` 或别名）；
  组任一层被关时点到该成员 = "无可用、不换人"（§2.1），停用判定先于冷却/熔断的顺序不变。
- **熔断/冷却/亲和/探测的键不变**：仍按展开后的成员（`laneID:memberID`）；
  同一组服务多条车道时，各车道的运行态**各自独立**（与今天"同一成员出现在多条车道"一致）。
- **删除组**：级联移除所有车道上的该组引用；因此链为空的车道整条删除（对齐 cleanup-members）。
  不提供组嵌套；组级没有 `weighted`/轮询（§2.3 已删模式不复活）。
- **渠道/模型删除的引用口径**：组内成员与散成员**同等保护**。删除渠道、收窄渠道 `models`、
  上游同步移除模型、模型目录删除都必须同时查 `lane_members` 与 `member_group_items`，
  不得只查 `lane_members`（否则组内引用会被静默删除，见 api-spec §5.3/§5.7）。清理悬空成员
  时两类成员一并处理：组内孤儿先删 item；组因此变空时**保留空组**（空组合法），引用它的车道
  保留组引用、不整条删除；`channel_id=0` 的组引用行**不是**悬空渠道成员，禁止按 channel_id 误删。
  渠道退役是例外编排：组本身保留，但"因组变空而失去全部有效成员"的车道整条删除（api-spec §5.3）。

---

## 2. 选择算法（按模式）

### 2.1 manual

- 使用人工指定的 `active_member`：成员的 `public_alias`，或 **`channel/所选模型`** 标签（成员身份是 `(渠道, 所选模型)`，标签随之稳定，不随渠道映射改动漂移）。
- 若该成员的**渠道被停用或已不存在**，**直接返回无可用**（不静默换人）——manual 的语义是"就要这一个"。
- 若 `active_member` 指向的成员被**人工停用**（§1.2 `Disabled`），同样**返回"无可用"、不静默换人**，按 §4.2 快抛 503；该情形留痕为 `disabled`（§9）。
- 不参与冷却/亲和（但仍过熔断：熔断打开时返回无可用，§5）。加开关时**不要把冷却逻辑一并并进 manual**——manual 不参与冷却是既有语义（§5.3 的"可选"合取在 manual 下不取冷却项）。
- 停用判定**先于**冷却/熔断判定：人工关闭是配置态结论，不需要、也不允许靠运行态推断得出（§9）。

### 2.2 failover（默认）

按线上算法照搬：

1. 亲和期未到且 `CurrentMemberID != 0` → **沿用当前成员**（不提前探测已恢复的更靠前成员）。**前置条件额外要求该成员未被人工关闭**（§1.2）：当前成员被关闭即**立即失效**，按顺序重选（不是"等亲和到期"）。
2. 否则按成员顺序（`priority` 降序）遍历成员：
   - 该成员被人工关闭（§1.2 `Disabled`）→ **跳过并留痕 `disabled`（§9）**。此判定排在后续冷却/熔断判定**之前**，且**绝不占用探测租约**——探测只服务"运行态暂时不可选、可能自己恢复"的成员，人工关闭不在此列，否则一个关着的成员会把每轮唯一的探测机会吃掉；
   - 该成员处于冷却且未到期 → 跳过；
   - 该成员冷却**已到期** → 若已有未过期且 generation 匹配的 `ProbeLease` 则跳过；否则原子取得带 `owner/generation/expires_at` 的租约并返回该成员（**只放行一个探测请求**，避免全部请求同时涌向尚未恢复的成员）；
   - 探测租约**按请求归属**：只有真正取得该租约的请求 State 能在失败换人、不换人收尾或整个请求收尾时释放它；未持租约的并发请求、旧 generation 的迟到回调与重复 `finish/close` 都禁止释放，否则"单探测"在并发下失效；
   - 正常可用 → 设为 `CurrentMemberID` 并返回。
3. 遍历中遇到 `CurrentMemberID` 即停止（说明比它更靠前的成员都不可选），沿用当前成员。
4. 一个都选不出且无当前成员 → 无可用。

### 2.3 已删除的模式：weighted / round_robin

- `weighted`（按成员 `weight` 加权随机）与 `round_robin`（环形轮询）**已删除**，成员 `weight` 字段一并删除（删除理由见 design-v1 §7.2；与线上的差异总表见 §10）。
- 兼容：`PUT /api/lanes/{name}` 遇到 `mode` 不在 `failover|manual` 时返回既有 `422 invalid_mode`；导入旧配置里的 `weighted`/`round_robin` 与成员 `weight` 会被忽略（不报错）。

> 两种现存模式**共用**冷却、熔断、日志、超时基础设施，仅"选谁"这一步不同；两者也共用同一条**停用判定**（§1.2、§2.1、§2.2）——切换开关本身不产生冷却记录、不改变熔断器的三态与计数。

---

## 3. 请求尝试循环

单个请求的完整流程（对线上 `handler.go` 的移植 + 明确化）：

1. 读取客户端请求体一次；解析 `model`（车道名或成员别名）与 `stream`。
2. 校验该请求所用客户端密钥对该车道/别名是否有权限（令牌规格见 token-spec）；无权 → `403 forbidden_scope`。
3. 车道不存在 → **`503` 快速失败**（与"成员全部耗尽"同形错误体，见 §1.1 与 §4.2；模型面没有"车道 404"语义，下游无需分支）。
4. `PBRServe` 在入口只调用一次 `ResolveRoute`，建立请求级不可变快照；客户端密钥 policy、成员、渠道配置、模型映射、六键与准入配置均取自该快照。进入尝试循环后只消费快照，不逐轮重读可变配置（ADR 0014）：
   1. 选择成员（§2）。无可用 → **直接快抛 503**（见 §4.2，与线上"轮询等待"不同）。
   2. 取成员携带的渠道快照；渠道被禁用或不存在 → 按既有口径记为该成员的一次失败并继续循环。渠道配置解析失败 → 该成员不可用、不发上游，请求路径 fail-closed；非法配置不得被 getter 静默清成"未配置"。
   3. 改写上游请求体：`model` = `member.upstream_model`；OpenAI chat 流式补 `stream_options.include_usage=true`。
   4. 建立本轮独立可取消上下文，设置成员级超时：非流式=整响应超时，流式=首事件超时；准入排队 deadline 不延伸到已取得准入的上游尝试。
   5. 发送并等待：流式等首个有效事件，非流式等完整响应。
   6. 本轮结束（成功取得可提交响应 / 失败 / 超时 / 客户端取消）。
5. 成功且**尚未提交** → 记成功、按 §5/§6 更新运行态、复制上游响应头、写响应。
6. **提交点**：流式=向客户端写出第一个**内容帧**；非流式=写出完整响应体。提交后**不再允许故障转移**：此后任何错误原样传给客户端（§4.3）。
   - 提交判定用**数据帧口径**：只有真正写给客户端的 `data:` 帧才算提交；SSE 注释/心跳帧（`: PING`）不算——它不携带内容、客户端可忽略，不能因此关掉故障转移。流式路径在提交前识别"流内错误帧"（§4.4），那类帧不得计入提交。
   - **提交判定进一步收敛到内容帧口径（2026-11-21 立）**：角色帧、空增量、`message_start` / `content_block_start` 等**不带载荷的开场帧**先在网关内存中有界暂存（不写下游、不计提交），直到第一个**携带载荷的帧**（文本增量 / 工具调用增量 / 推理增量等，§4.6）到达时按原顺序 flush 后随内容帧一并提交。内容帧到达前出现流内错误帧或 EOF ⇒ **未提交**：按成员失败处理（进冷却 + 故障转移），客户端不收到垃圾 200。暂存有上界（超限立即提交兜底，design §16.6）；健康流的首字节延迟不受影响（开场帧与内容帧通常同批到达）。TTFT 口径随之变为**首个内容帧**（api-spec §4.4）。

### 3.1 失败计数与重试

- 以"**同一成员在本请求内的连续失败次数**"计数；成员改变则从 1 重新计数（对齐线上）。
- 未达该成员的 `max_attempts`（默认取车道六键，可用成员级覆盖）→ 等待 `retry_interval` 后**重试同一成员**。
- 达到 → 该成员进入冷却，立即重新选路（下一轮会选下一个成员）。
- **`upstream_reject` 不走上面两条**：它不原地重试（同一份请求体再打仍是拒绝），而是**一次性耗尽该成员在本请求内的尝试预算**（下一轮选路直接跳过它、且不写冷却），立即换下一成员——这是"拒绝要逃逸、但不能把成员打冷"的实现口径。
- **连续拒绝的短期回避（防热循环）**：`upstream_reject` 本身不计熔断分；但同一成员**连续**被上游拒绝达到 `reject_streak_threshold`（默认 5 次）时，进入 `reject_cooldown_seconds`（默认 300 秒）的短期冷却并在事件里标注 `reason=consecutive_rejects`。理由：持续返回 400（例如上游要求某个网关未转发的会话头）与"这份请求被拒绝"不同，反复把它排在第一优先级只会让每个请求都白付一次上游往返。**连续语义按"连续 `upstream_reject`"计算：任意一次成功、其他失败分类或 429 减速都会中断序列并清零计数**（计数以 `reject_streak` 随健康快照暴露，见 §7；控制台只据此陈述"上游连续拒绝 N 次"，不推断配置过错——内容审查/参数不支持同样以 400 到达）。manual 车道不写该冷却（与 §2.1 一致）。
- **服务商硬性请求头由网关自动补齐**（`relay/channel/provider_quirks.go`）：4 种上游协议描述不了"这家服务商还额外要什么"。已知的、与账号无关的硬性要求按目标 host（必要时叠加路径前缀）在组装上游请求时补齐，例如 OpenCode Zen/Go 的 `x-opencode-session`：客户端带了就原样转发，没带则写兜底值。渠道显式 `header_override` 后应用、优先于兜底值；用户不需要为某个服务商手写 `param_override`。收录标准是"上游文档或实测确认 + 与账号无关 + 值安全"，不猜。
- 客户端取消/断开 → 不计失败、不冷却，按 `canceled` 收尾并释放本请求持有的资源；不得与"我方 deadline 到期"混用。
- 我方成员级 deadline 到期或准入排队 deadline 到期 → 按 `timeout`（已取得准入并发出上游尝试）或本地准入超时（尚未发出上游尝试）收尾；两者都不是客户端取消。本地成员计时器必须携带 `LocalAttemptTimeout` marker；裸 `context.DeadlineExceeded` 来自客户端 context，按 `canceled` 处理，不得写冷却/熔断。
- 每次尝试结束只做运行态记账，probe、准入槽位、waiter、客户端密钥 lease 与流式监督由请求 State 在幂等 `finish/close` 中统一释放；`recordSuccess` / `recordFailure` 不得隐式释放 probe。
- 人工中止本轮（不适用 PBR 的 HTTP 场景）→ 不计失败，重试。

### 3.2 出站准入控制（在飞上限 + RPM + 有界 FIFO 排队，ADR 0012）

**目的**：厂商按"同一时刻的请求数"或"每分钟请求数"限流时，PBR 在发往上游之前先做准入判定；
不满足的请求在 PBR 内部排队，而不是全部打过去、再靠 429 冷却补救。

**作用域与键**

- 配置挂在渠道上，按渠道声明的模型名寻址（与 `prices` 同口径，api-spec §4.1）。
- 运行态以类型化 `AdmissionKey{ChannelID, Model}` **全局**共享（跨车道、跨成员组），不再由调用方拼接字符串键；
  进程内保存，重启清空（与冷却/熔断一致）。`RouteMember` 必须携带请求级不可变快照中的渠道与准入配置，
  同一次请求的重试不得重新读取另一版本配置。

**参数**（每条 `rate_limits` 条目，两个固定上限均为 `0` = 不限制，**默认不限制**）

| 字段 | 含义 |
|---|---|
| `model` | 渠道声明的模型名（非空、同渠道内唯一） |
| `max_concurrency` | 同时在上游的请求上限（在飞口径）；`-1` = 自适应（AIMD，见下） |
| `max_rpm` | 任意滑动 60 秒窗口内的上游尝试次数上限 |
| `queue_limit` | 每个成员的排队上限；`0` = 默认 32 |
| `queue_wait_seconds` | 单请求最长排队秒数；`0` = 不排队（不就绪即视为不可选）；它只能缩短请求入口建立的绝对 deadline，不能延长该 deadline |

**为什么默认不限制**（2026-11-23 实测，6000 条线上日志回放）：

- 全站在飞数峰值仅 9，单成员 p95 并发为 4 —— 默认闸门对现有流量**没有收益**；
- 反而有明确代价：并发压到 2 时两个高并发成员分别有 44%、61% 的请求排队，
  平均等待 127s / 511s（请求本身 p50 就有 18s，串行化会放大延迟）；
- 真正需要限流的是 RPM 轴：单个成员峰值 16 RPM > 上游 12 RPM 上限，这是它 429 的全部来源；
- 某推理模型的 20% 失败在并发 1 时依然存在（同秒内既有成功又有失败），
  **是上游随机故障，限流无法改善**，正确处置是加兜底成员。

**就绪判定**：成员"就绪" = 有空槽（`inflight < 当前上限` 或未设上限）
**且** 窗口未满（最近 60 秒计数 `< max_rpm` 或未设上限）。

**自适应模式（`max_concurrency = -1`，AIMD + 延迟辅助）**

用户不填数字，上限由运行态自己学：

| 事件 | 动作 |
|---|---|
| 成功且当时已打满当前 `limit` | `limit += 1/limit`（加性增长，越大涨得越慢） |
| 429 / 明确的并发限流报文 | `limit = max(1, floor(limit × 0.5))`，该成员暂停 1 秒 |
| TTFT > 2× 基线且已打满 | `limit = max(1, floor(limit × 0.9))` |
| `timeout` | `limit = max(1, floor(limit × 0.9))`，不暂停 |
| 5xx / 普通 4xx | 不动 `limit`（不是拥塞信号） |
| 成功 | 更新 TTFT 基线（p50 EWMA，α=0.2） |
| 连续 5 分钟无请求 | `limit` 向初始值衰减（每次减半） |

边界：初始 `max(2, ceiling/8)`、下限 `1`（绝不降到 0，否则无法恢复）、上限
`adaptive_ceiling`（默认 32）。**自适应接管时 429 不写冷却**：只降并发 + 暂停 1 秒，
因为"网关自己超发"不该把整条车道打成 503；`hard_quota` 仍走长冷却（账号状态，与并发无关）。

**准入顺序**（对齐参考实现 "a full one gives way first"）

1. 候选成员 = 通过既有可用性判定（未停用、不在冷却、熔断未打开、渠道配置快照有效）的成员，按优先级降序。
2. 第一轮：取第一个**现在就绪**的成员（低优先级但就绪的成员可以直接顶上）。
3. 第二轮：都不就绪时，取**预计最早就绪**的成员进入其 FIFO 队列，等待上限
   `queue_wait_seconds`。预计就绪时刻 = `max(槽位最早空出估计, 窗口最老一次滑出估计)`；
   并列时取排队人数少者，再并列取优先级高者。
4. 等待超界或该成员队列已满（`queue_limit`）→ 换下一个候选，重复第 2/3 轮。
5. 全部候选都失败 → 返回**本地 429**（§4.2 例外），`Retry-After` 取最早就绪估计（至少 1 秒）。

**请求级 deadline 与 AdmissionOutcome**

- 每个请求在入口建立一个**准入绝对 deadline**，只约束排队与 waiter 唤醒；成员级 `queue_wait_seconds`
  只能缩短、不能延长该 deadline。取得准入后，上游尝试仍按 §8 的成员级非流式超时或流式首事件超时执行，
  提交后不设总超时。
- 准入结果统一为 `AdmissionOutcome`：
  - `success`：取得准入并完成一次上游尝试，释放槽位并应用成功反馈；
  - `failure`：取得准入并完成一次可归因的上游失败，释放槽位并应用失败反馈；
  - `neutral`：未形成上游尝试结论，包括排队期间请求 deadline 到期、waiter 被配置代次变更驱逐、
    取得准入但发送前即失败；只释放资源，不写成员失败；
  - `canceled`：仅由客户端取消/断开触发；释放资源，不计失败、不冷却、不计熔断。
- 准入 deadline 到期不是客户端取消：按本地准入超时（`local_throttle`）收尾，不得记成 `canceled`。
- 每个 waiter 绑定请求上下文、`AdmissionKey`、路由快照 generation 与一次性结果通道；取消、deadline、
  队列驱逐或 generation 变化都必须关闭 waiter。迟到回调只能观察到"已关闭"，不得重新入队或二次释放槽位。

**槽位与计数生命周期**

- 在"即将发往上游"时取槽并记 1 次 RPM 计数（上游即将收到，失败不回滚）。
- 槽位持有到本次尝试结束（非流式：响应体读完；流式：流结束或断开；失败/超时：错误返回）。
- 同成员重试的 `retry_interval` 期间不占槽、不占 RPM；重试时重新取槽并重新计数。
- 客户端取消：排队中的 waiter 立即关闭并出队；已持槽的请求释放槽位，按 `canceled` 收尾。
- 所有释放都经请求 State 的幂等 `finish/close`；迟到回调、重复收口与旧 generation 的 waiter 不得再次释放。

**与既有语义的关系**

- 排队/节流**不是**成员失败：不写冷却、不计熔断分、不改成员 `last_error_kind`。
- 冷却/熔断/人工停用仍优先于准入（这些成员根本不进入候选）。
- 探活（`POST /api/lanes/{n}/probe`）与渠道测试（`POST /api/channels/{n}/test`）不排队、
  不计 RPM：人工低频，且必须反映上游真实状态。
- 参数热更新：每轮尝试重新读取渠道配置，改完下一轮生效。

**可观测**

- 成功放行但有等待：attempt 的 `wait_ms` 记录实际排队时长（`0` = 没排队）。
- 准入失败（排队超界/队列满）：attempt 状态 `throttled`；最终请求记
  `http_status=429`、`error_kind=local_throttle`，`error_summary` 说明原因与等待时长。
- 健康快照（§7）成员级给出 `throttle`（配置）与 `inflight` / `rpm_used` / `queued`
  （运行态）；自适应模式下另给 `adaptive_limit`（当前学到的上限）与 `ttft_baseline_ms`。
- 事件 `member_throttled`（`detail` 含 `reason=queue_full|queue_wait` 与 `wait_ms`），
  同一成员 60 秒窗口内去重；自适应降档时另发 `adaptive_limit_changed`
  （`detail` 含 `from` / `to` / `reason=rate_limited|latency|timeout|success|idle_decay`），
  同一成员 60 秒窗口内去重。

**明确不做**：TPM/按 token 限速、跨节点共享、状态持久化、按车道覆盖。

---

## 4. 错误分类（**相对线上新增**）

线上对**任何**错误一律累计失败并最终冷却，不区分 429 与 401。PBR 必须分类，否则限流会误伤健康成员。

### 4.1 分类表

| 类别 | 判据 | 是否原地重试 | 是否触发冷却/熔断 | 是否换下一成员 |
|---|---|---|---|---|
| `soft_rate_limit` | HTTP 429 / 明确的限流体（**未命中欠费/额度关键词**） | 是（预算内） | **否**（2026-11-23 立，见下）——只减速，不冷却、不计熔断分 | 是 |
| `timeout` | **我方成员级 deadline 到期**（2026-11-21 立，拆出自 `soft_transient`）：流式首个有效事件超时、非流式响应超时、响应头等待超时——**请求已送达上游**，但窗口内未产生首个有效事件/响应 | **否**——已送达但无响应的上游，同成员重试大概率重复失败（参考 magpie `replayable` 的实践：只有"请求根本没送达"才值得原地重发）。生产 2026-11-21 实证：高峰期一次请求在同一成员上白等 30s×2，整条链四个成员各串行两轮才成功，总耗时 200s。**该成员在本请求内的预算一次性耗尽，本请求不再重选它**（短冷却到期也不行） | 是；与 `soft_transient` **完全同档**（§4.5 分级递减、`circuit_allowed_fails` 默认 4、熔断权重同软档） | 是，立即 |
| `soft_transient` | 408、5xx、**"未送达"类传输瞬断**（dial 失败、connection reset、EOF——请求根本没到上游，原地重试换一条连接即可） | 是（预算内） | 是；成员冷却**分级**：连续第 n 次 → n=1 `base/8`、n=2 `base/4`、n=3 `base/2`、n≥4 `base`（下限 5s，成功清零）。见 §4.5 | 是 |
| `hard_auth` | 401 / 403（非欠费类）、key 失效 | 否，立即 | 是，冷却取较长档（§6） | 是 |
| `hard_quota` | 命中欠费/额度关键词（如 `arrearage` 等，条目属部署数据）；**内置判定（2026-11-21 立，2026-12-01 补中文）**：报文含 `free-limit` / `free usage limit` / `usage limit` / `quota exceeded` / `insufficient quota` 之一，或中文 `额度已用完` / `额度不足` / `余额不足` / `账户欠费` / `欠费` / `配额已用尽` / `配额不足` 即归本类（上游免费档/配额耗尽，秒级不会自愈，不得反复撞墙） | 否，立即 | 是，冷却取较长档（§6） | 是 |
| `config_invalid` | **成员映射与上游套餐/模型清单不匹配（2026-12-01 立）**：HTTP 400/403/404，且报文命中明确标记——`isn't included in` / `is not included in` / `model not found` / `no such model` / `model_not_found` / `does not have access to model` / `unsupported model` / `not supported by` / `模型不存在` / `不支持该模型` / `未开通该模型`（大小写不敏感）。判定顺序：`client_error`（skipRetry）→ 欠费/额度关键词 → 本类标记 → 状态码（因此 403 带模型不存在标记时归本类，而不是 `hard_auth`） | 否（配置不匹配是确定性的，同一成员再打仍失败） | **是，冷却** `reject_cooldown_seconds`（默认 300s），冷却原因记 `config_invalid`；**不计熔断分、不计入 `reject_streak`** | **是** |
| `upstream_reject` | **上游对"该成员"的拒绝**：400/422（未命中欠费关键词、非我方校验错误）、**413**（请求体超过该成员上游的体积上限，如上游网关的 `server.max_body_mb`；上限因成员而异，换一条腿可能就过）、**424**（上游明确拒绝重放，如 `Automatic replay is not allowed`）、**451**（因法律原因不可用），或**流内 error 帧**（§4.4，提交前；按帧内上游状态码分类：429→`soft_rate_limit`、408/5xx→`soft_transient`，其余归本类）；200 + 上游错误对象（OpenAI/Claude/Gemini 任一格式）同样归本类 | 否（同一份请求体再打一次仍是拒绝） | **否**——成员无过错；请求级 400/413（内容审查/参数不支持/上下文超限/体积超限等）也不累计 `reject_streak`（§4.1.3） | **是** |
| `client_error` | **仅限我方可判定的"请求本身不合法"**：我方校验类错误（skipRetry，含网关入口中间件自己产生的 413/请求体解析失败） | 否 | **否** | **否**，原样返回客户端 |
| `bad_response` | 200 但响应体不合法/无法解析；**含流式上游建流后零有效帧**（读超时、立即 EOF、只有 `[DONE]`） | 是（预算内） | 是 | 是 |
| `canceled` | 客户端断开 / 上下文取消；**499**（客户端关闭请求） | 否 | 否 | 否，静默结束 |

> 本地出站准入（§3.2）产生的 `local_throttle` **不是**上游错误分类：它只出现在请求日志，
> 表示"本地并发槽位/排队超界"，不计成员失败、不写冷却、不计熔断分，成员的
> `last_error_kind` 不会出现该值。

#### 4.1.2 错误链与展示码（2026-11-24 立）

分类必须读**原始上游错误**，不得被展示层改写影响：

- **错误链不可被展示逻辑销毁**：`HideErrMsg` / `SetMessage` / `WithOpenAIError` 只能设置
  展示文案，`errors.Is(err, context.DeadlineExceeded|Canceled)` 必须保持可用。否则"我方 deadline
  到期"会被降级成 `soft_transient`（原地重试）或 `bad_response`，客户端取消会被记成成员故障。
- **对外状态码由网关统一投影**（[ADR 0016](adr/0016-outbound-error-contract-and-truth-layer.md)）：分类只看原始
  上游错误；渠道级 `status_code_mapping` 已删除，配置不得改变对外状态码。上游故障为 502/504，
  成员耗尽为带 `code` 的 503，客户端取消不写响应。
- **`skipRetry` 优先于错误码与状态码**：我方构造的"请求本身不合法"错误（即使带
  `BadResponse`/`DoRequestFailed` 错误码）必须先归 `client_error`，不得重试或冷却。
  `ErrorCodeNoAvailableChannel` 例外：它表示"成员耗尽"，归 `soft_transient`。
- **内置额度词**包含 `usage limit`（不限于 `usage limit reached`），命中即 `hard_quota`；
  关键词优先于状态码。

#### 4.1.3 请求级拒绝与连续拒绝冷却（2026-11-26 立）

- `424` 是上游明确拒绝重放（如 `Automatic replay is not allowed`），归 `upstream_reject`：换成员、
  不原地重试、不冷却。
- **上游 413 同样是请求级拒绝（2026-12-03 立）**：体积上限来自各成员自己的上游配置（例如
  上游网关的 `server.max_body_mb`），同一份请求换一条腿可能就能过，因此归 `upstream_reject`
  换成员；成员处理正常大小的请求没有问题，不写冷却，也不累计 `reject_streak`。只有网关入口
  中间件自己产生的 413（skipRetry）才是 `client_error`。
- **流内错误帧的上游状态码优先于 `upstream_reject`（2026-12-03 立，ADR 0017）**：提交前的
  流内 error 帧可能携带上游真实状态码。429 归 `soft_rate_limit`（只减速），408/5xx 归
  `soft_transient`（正常冷却与熔断计分），两者都**不进入 `reject_streak`**；只有真正的
  请求级 4xx 拒绝（400/422/413/424/451 且命中请求级标记）与无状态码的不可识别帧才按
  `upstream_reject` 处理。状态码提取顺序：帧内 `status`/`status_code`/`code` → 报文前缀
  `NNN:`；只认 100–599，业务码（如 5 位数字）不认。
- `upstream_reject` 仍不写冷却；但同一成员**连续**被上游拒绝达到 `reject_streak_threshold`
  （默认 5）时，写 `reject_cooldown_seconds`（默认 300s）的短期冷却（§6）。该机制只针对
  **配置可疑**的持续拒绝（例如上游要求网关未转发的头），不是对单次内容审查的惩罚。
- **请求级 400 不累计 `reject_streak`**：上游错误 code/type 属于 `data_inspection_failed`、
  `content_filter`、`invalid_parameter`、`invalid_request_error`、`context_length_exceeded`、
  `unsupported_*` 等明确针对本次请求的拒绝时，只换成员、不冷却、不计数，并清零既有连续计数；
  无法识别的 code 按配置可疑计数（保守）。**上游用自然语言而非标准 code 报告同一类请求级
  拒绝时同样不计数**：实现按错误报文（大小写不敏感）识别 `prompt is too long` /
  `exceeds the context limit` / `range of input length` / `reasoning_content` / `超过模型上限`
  等标记（2026-11-30 超长输入误判实证）。
- `reject_streak_threshold` / `reject_cooldown_seconds` 经 `system/options` 可配，写入口校验上界；
  成功、其他失败分类、429 减速都会清零连续计数。

#### 4.1.4 成员配置不匹配（2026-12-01 立）

`config_invalid` 回答的是"**这条腿的渠道/套餐里根本没有这个模型**"，而不是"这份请求被拒绝"：

- **触发**：HTTP 400/403/404 且报文命中 §4.1 的配置标记（`isn't included in`、`model not found`、
  `不支持该模型` 等）。标记判定优先于 403 的 `hard_auth`——它不是 key 失效，换 key 也没用。
- **运行态**：写 `reject_cooldown_seconds`（默认 300s）的冷却，冷却原因 = `config_invalid`；
  **不计熔断分、不计入 `reject_streak`**（连续拒绝统计只服务"配置可疑的请求拒绝"，配置不匹配是
  更强的确定性结论，直接冷却）。
- **选路**：换下一成员；同一成员在本请求内不重试；**panic 不覆写**该冷却（§4.5），
  避免"冷却刚写下、panic 立刻又打一次"。
- **收尾**：`config_invalid` 不是请求结论，**永不作为 §4.2 的透传错误**；全部成员都不可用时按 503 收尾。
- **不做渠道级自动禁用**（M7）：任何分类都不得写渠道 `status`，`hard_auth`/`hard_quota` 只决定该成员的长冷却档位。
- **运维可见性**：健康快照的 `last_error_kind` 可出现 `config_invalid`，`cooldown_reason` 同值；
  车道日志里能直接检索到是哪条腿的哪个模型不匹配，不再把它混进"请求非法"的 400。

#### 4.1.1 限流 = 减速，不是故障（2026-11-23 立）

`429` 的语义是"**你发得太快**"，不是"**我坏了**"。此前把它与 401/5xx 一同当作成员故障、
写满档冷却并计熔断分，后果是**网关自己超发 → 整条车道被冻结 → 单成员车道直接 503**，
责任归错了对象。因此：

| | 冷却（cooldown） | 减速（pace） |
|---|---|---|
| 触发分类 | `hard_auth` / `hard_quota` / `soft_transient` / `timeout` / `bad_response` | **只有 `soft_rate_limit`** |
| 语义 | 成员故障 | 上游要求放慢 |
| 时长 | `member_cooldown_seconds` 起（硬故障 ×2，软故障分级） | `Retry-After` 优先，否则取内置 `rateLimitPaceSeconds = 3s` |
| 计熔断分 | 是 | **否** |
| 是否进 `Cooldowns` 表 | 是 | **否**（单独记 `PacedUntil`） |
| 健康页字段 | `cooldown_until` | `paced_until`（新字段，与冷却可区分） |
| 车道可用性 | 可能 `degraded` / 503 | **仍可用**，只是该成员本轮排到后面 |

细则：

- **429 不再写 `Cooldowns`、不再计入 `FailsByKind[soft_rate_limit]`、不再发 `cooldown` 事件**；
  改为写 `PacedUntil = now + pace` 并发 `member_paced` 事件（`detail` 含 `until` / `retry_after`）。
- 同成员重试的等待取 `max(member_retry_interval_seconds, 剩余 pace)`，避免立刻撞回同一堵墙。
- `Retry-After` 超过 `rateLimitMaxPaceSeconds`（内置 60s）时**不等待**：
  直接把该 429 原样返回客户端（语义如实，客户端自行退避），不做无谓挂起。
  实现口径：`State.Next` 直接中止本轮并把该 429 交回 controller，原样写出上游错误体与
  `Retry-After` 响应头，不换成员、不等待、不合成 503。
- `ShouldSwitchMember` 仍为 `true`：有别的成员时优先去别的成员，不浪费往返。
- **关键词优先**（不变）：429 报文命中欠费/额度关键词时归 `hard_quota`，走长冷却——
  那是账号状态，与"发太快"不同（§4.1 分类表的判定顺序）。
- 自适应模式（§3.2，`max_concurrency = -1`）下，429 额外触发 `limit × 0.5`。
- 减速时长与上限是**内置常量**（3s / 60s），不进车道六键：六键是"成员回避"的参数，
  减速属于错误分类语义，调它等于改语义。确需调整时改常量并同步本节。

**上游 `Retry-After`**：错误响应带标准 `Retry-After`（秒数或 HTTP-date）时，冷却类错误（上表"冷却"列）
的成员冷却至少延长到该值（上限 1 小时）；`soft_rate_limit` 则据此确定减速时长（受
`rateLimitMaxPaceSeconds` 约束）。冷却/减速只会因此变长、不会变短——上游明确要求等待时
继续按本地短间隔重试只会再撞限流。未提供/非法/已过期时回落到本地分类配置。

### 4.5 分级冷却与恐慌模式（2026-10-23 立）

这两条一起解决同一类事故：**一次上游抖动被放大成整条车道不可用**。
实案：一条双成员车道里，一个成员偶发 500 → 按原契约锁满 `member_cooldown_seconds`
（60~72 秒，含抖动上偏）→ 全部流量压到兜底成员 → 触发其 1M tokens/min 限流 → 兜底成员也锁 →
全成员不可选 → PBR 瞬时 `503 No available channel` → 客户端判定模型降级。

**① 分级冷却**（`internal/route/runtime.go::recordFailure`）
`soft_transient`（5xx / EOF）与 `timeout`（§4.1 拆出的成员级超时）的成员冷却按**连续**失败次数 n 递减，两档语义完全一致；上游空响应不在此列——建流后零有效帧按 `bad_response` 处理（§4.1）：

| n | 冷却 | 60s 车道的实际值 |
|---|---|---|
| 1 | `base/8` | 7.5s（下限 5s） |
| 2 | `base/4` | 15s |
| 3 | `base/2` | 30s |
| ≥4 | `base` | 60s（此时 `allowed_fails[soft_transient]=4` 也到期，熔断接管，改走 `open_seconds × 2^k` 指数退避） |

任意一次成功即清零（`recordSuccess` 清 `FailsByKind`）。下限 5s，且**不会把配置本身就比 5s
短的成员级冷却反过来加长**。其余类型维持满档：`hard_auth` / `hard_quota`（凭据/欠费，秒级不会自愈）、
`bad_response`（成员自身故障）。**`soft_rate_limit` 不进这套分级**：它不写冷却，只写
`PacedUntil` 减速（§4.1.1）。

**连续按同类型计算**：记录某一 `kind` 时清空其他类型的连续计数；`timeout` 与 `soft_transient`
都按当前类型的连续次数取档。`timeout` 还一次性耗尽该成员的本请求预算（本请求不再重选），
避免短冷却到期后在同一请求内二次白等；`bad_response` 仍按满档冷却。

**② 恐慌模式**（`internal/route/route.go::chooseFailoverLocked`，参 Envoy `panic threshold`）
常规选路把「冷却中」一律跳过。当**冷却**是唯一阻止选路的原因时（成员没被人工停用、也没熔断
打开，只是刚打了个喷嚏在休息），不要对外返回 503，而是**压着冷却强行上一个**：挑冷却最早到期
的那个（最可能已经好了的那个），并留痕事件 `panic_pick`。

- 用一次「可能再失败」的上游往返，换掉一次「整条通道不可用」的判定；
- **人工停用**与**熔断打开**仍然跳过：前者是人工决策，后者是连续失败到阈值后的指数退避，
  都属确定不可用，压进去只会白付一次必然失败的往返；
- 只在「冷却未到期」这一种不可选上生效，`availProbeReady`（冷却到期但探测槽被占）**不放行**，
  以保住半开成员的单探测槽语义（§5.2）；`manual` 车道不走本分支（它本来就不参与冷却，§2.1）。
- **本请求已发起过上游尝试的成员、`ConfigError`/`OverrideError` 成员同样跳过**：panic 只做一次
  "可能失败的新往返"，不得把同一成员在同一请求内二次记账（`attempts[idx] > 0`）。
  仅被**跳过**（`cooldown`/`skipped`，没有真正发出上游请求）的成员不算"已尝试"：
  panic 选中它后形成 `cooldown → failed/success` 是预期留痕，不是二次记账。
- **panic 只能覆写瞬态原因的冷却**：`soft_transient` / `timeout` / `bad_response` 造成的冷却可以压着上；
  冷却原因（`cooldown_reason`）是 `upstream_reject` / `config_invalid` / `hard_auth` / `hard_quota`
  的成员**不得**被 panic 选中——那不是"打个喷嚏"，而是"请求被拒/配置错误/凭据或余额失效"，
  强行重试只会白付一次必然失败的往返，并把成员级 400 污染成请求结论。
  2026-12-01 实证：兜底成员的 `config_invalid` 冷却刚写下，panic 在同一请求内立刻又选中它，
  最终把"网关无路可走"变成客户端不可重试的 400。

- **关键词优先于状态码**：欠费类上游以 400 到达且不在默认重试码集内，关键词是唯一捕获路径（design-v1 §7.6）。
- `client_error` 不得触发冷却，也不得换成员——否则一个错误请求会把健康成员打冷。
- **`upstream_reject` 与 `client_error` 的分野**（这条此前混在一起，是"内容审查/参数不支持把请求推下 fallback"的根因）：
  - 400/422 **默认属于 `upstream_reject`**（成员级）——上游的 400 绝大多数是它自己的判断：内容审查、参数不支持（如某渠道不认某个 `reasoning_effort` 档）、上下文超限、模型已下线等。这些判定**因厂商而异**，同一份请求体换一条腿常常就能过；且**成员本身没有故障**（下一份请求它可能完全正常），所以既不冷却、也不计熔断分。
  - **上游 413 同理属于 `upstream_reject`**：体积上限是成员上游自己的配置（如 `server.max_body_mb`），换一条腿可能就过。把上游 413 当 `client_error` 会直接中断整条链路，等于让一条腿的配置替所有成员做结论（2026-12-03 生产实证）。
  - 只有**我方能证明"请求本身不合法"**的错误才是 `client_error`：我方校验路径以 skipRetry 标记的内部错误、网关入口中间件自己的 413/请求体解析失败等。它们的共同点是"再打任何成员都一样失败"。
  - `upstream_reject` **必须换成员**：这是本规格要的"车道内部消化上游拒绝"——下游（harness）不该因为某一条腿的内容审查而整体降级。
  - 同一成员在本请求内**不再重试**：确定性拒绝，重试只是浪费。（选路据此一次性吃掉该成员在本请求内的尝试预算，见 §3.1、§9。）

### 4.1.1 内容帧判定（提交点口径的判定规则，规范单处）

**判定采用结构帧黑名单而非内容白名单**：只列出确定"不带载荷"的开场/收尾帧，其余一律视为内容帧。两种清单的失败模式不对称——白名单漏列一个未知载荷事件会把健康流误判为失败（换人重试 = 工具重复调用），黑名单漏列的后果只是"提交得早一点"（旧行为）。**判定收敛到共享实现**（`relay/helper`），各格式流式写出路径一律经它提交，禁止各自另立口径：

- **OpenAI chat SSE**（按 payload 计算，不枚举事件名）：所有 `choices[].delta` 均无载荷（`content` / `tool_calls` / `reasoning_content` / `reasoning` 全空）⇒ 结构帧（开场增量、`finish_reason` 尾帧、`usage` 尾帧）；任一 delta 带载荷 ⇒ 内容帧。
- **OpenAI Responses SSE**（结构帧黑名单）：`response.created` / `response.queued` / `response.in_progress` / `response.output_item.added|done` / `response.content_part.added|done` / `response.reasoning_summary_part.added|done` / `response.completed|failed|incomplete|canceled|cancelled|done` / `response.output_text.done` / `response.function_call_arguments.done` / `response.refusal.done` / `response.reasoning_summary_text.done` 之外的帧（全部 `*.delta`、`image_generation_call.partial_image` 等）⇒ 内容帧。
- **Anthropic SSE**（结构帧黑名单）：`message_start` / `content_block_start` / `message_delta` / `message_stop` / `ping` 之外（`content_block_delta` 及未知类型）⇒ 内容帧。
- **Gemini**（按 payload 计算）：`candidates[].content.parts[]` 全空 ⇒ 结构帧；任一 part 带 `text` / `functionCall` / `inlineData` ⇒ 内容帧。

- **有界暂存**：非内容帧按到达顺序暂存，总量上界 64 KiB（超出即 flush + 提交，兜底防止无界缓冲）；EOF/错误到达时暂存帧**丢弃**（不转发）。
- **flush 保序**：内容帧到达时先按原顺序 flush 暂存帧再写内容帧，客户端收到的字节序与健康流完全一致。

### 4.2 全部成员耗尽

- 尝试预算用尽或无可选成员 → **立即返回 503**，body 形态固定为：

  ```json
  { "error": { "message": "No available channel for model lane-alpha" } }
  ```

- **这是对线上的明确偏离**：线上在无可选成员时是"等待并轮询重试"，会造成请求悬挂至客户端超时。PBR 采用快抛，因为下游 harness 的 fallback 分类依赖这个 503 体，且悬挂会让上游故障表现为本地卡死。
- 快抛前必须已把本次所有尝试写入日志（含 `cooldown` / `circuit_break` 状态），便于事后定位。
- **唯一例外（`upstream_reject` 收尾，2026-12-01 收紧）**：只有同时满足下面三条，才把**最后一次上游错误原样返回客户端**（保留上游状态码与报文，如 400 + 内容审查报文），**不合成 503**，**也不登记 `lane_unavailable`**：
  1. 本次请求至少真正发起过一次上游尝试；
  2. **所有真正发起过的尝试**都分类为 `upstream_reject`（出现 `timeout` / `soft_transient` /
     `bad_response` / `soft_rate_limit` / `hard_auth` / `hard_quota` / `config_invalid` 中任何一类都
     不满足）；
  3. 请求中没有成员因**运行态回避**（冷却 / 熔断 / 限流减速 / 探活租约 / 准入）被跳过——
     被跳过的成员没有被试过，不能声称"每条腿都拒绝了这份请求"。

  只被**配置态**跳过的成员（人工停用、渠道停用、`ConfigError`/`OverrideError`）不影响本例外：
  它们本来就不可用，不构成"还有腿没试"。

  2026-12-01 实证：深链车道的真实成员全部超时/冷却/跳过后，最后一条兜底成员返回
  "Model hy4-flash-free isn't included in OpenCode Go" 的 400，旧规则把它当成本请求的结论，
  客户端按 `400 invalid_request, retryable=false` 直接放弃；实际网关应先返回 503 让客户端重试。
  只要不满足上述条件，一律按 503 收尾，并在 `error_summary`/`attempts` 里保留最后一类真实失败。
- **新增例外（请求级预算，§8）**：选路阶段总预算（内置 240s）到期时返回 **504**：

  ```json
  { "error": { "message": "Request budget exceeded for model lane-alpha", "type": "gateway_timeout", "code": "request_timeout" } }
  ```

  它不是"车道不可用"，**不登记 `lane_unavailable`**；日志记 `error_kind=request_timeout`
  （只出现在请求日志，不写成员运行态）。用户已提交的流（首个内容帧之后）不受该预算约束。
- **新增例外（本地准入，§3.2 / ADR 0012）**：全部候选的并发槽位都满、且排队超界或队列满时，返回
  **429** + `Retry-After`，**不合成 503**：

  ```json
  { "error": { "message": "Too many concurrent requests for model lane-alpha", "type": "rate_limit_error", "code": "local_throttle" } }
  ```

  这是"本地配额忙"，不是"车道不可用"：成员本身健康，`Retry-After` 给出建议的再试秒数
  （取候选成员中最早可能空出槽位的估计值，至少 1 秒）。503 仍只用于冷却/熔断/人工停用导致的
  "无可选成员"。

### 4.3 已提交后的错误

- 一旦提交（**首个内容帧**已写出，§3 第 6 步），错误**原样转发**给客户端并结束请求；不换成员、不重试。仅角色/开场帧已写出而内容未到的，仍属未提交（§4.4）。
- 流式响应在上游发出结束事件后，即使连接未立即关闭，也要按聚合结果正常收尾（不能把"已完整交付"误判为取消）。
- **提交后出现的流内 error 帧同样原样转发**（此时内容已交付，无法也不应故障转移）；但日志必须如实记录：`error_kind=upstream_reject` + 上游报文摘要（§4.4），使"客户端拿到了 200 流、流内却被上游判拒"这种此前**在 PBR 侧完全不可见**的失败可被检索与统计。

### 4.4 流内错误帧（HTTP 200 之后的拒绝）

某些上游（内容审查类尤为典型）先以 `200 + text/event-stream` 建流，再把拒绝**写进流里**——例如输出侧审查在生成过程中判定违规，向流内注入一个 error 帧后收流。这类失败此前对 PBR 完全不可见（传输层 200、记 success），故障转移无从谈起；下游 harness 收到流内 error 帧后被推下备用模型，而网关日志里看不到任何失败。

- **判定（收敛到共享实现，仅识别这两种形态，避免误判）**：`data:` 帧为合法 JSON，且满足其一——
  1. 含**非空** `error` 对象（`{"error":{...}}`；`"error": null` 不算）；
  2. `type` 字段为 `error` 或 `upstream_error`。
- **提交前**（本请求尚无任何 `data:` 帧写给客户端）：该帧**不得转发给客户端**；按帧内上游状态码分类（ADR 0017）：429 归 `soft_rate_limit`、408/5xx 归 `soft_transient`，其余（含无状态码）归 `upstream_reject`；`msg` = 从帧内提取的上游报文，立即换下一成员。心跳/注释帧不计入提交判定（§3 第 6 步）。**提交判定为内容帧口径（§3 第 6 步）**：此前仅收到角色/开场帧的不算已提交——此时出现的流内错误帧按本条换成员，已暂存的开场帧一并丢弃。
- **提交后**：按 §4.3 原样透传并如实记日志。
- 适用范围（**全部入站格式，共享同一个探测器**）：
  - OpenAI chat 等 SSE：`data:` 帧 JSON 满足上述两条；
  - Anthropic `/v1/messages` SSE：`event: error`，或 `data` JSON 的 `type=error`（含非空 `error` 对象）；
  - OpenAI `/v1/responses` SSE：`type` 为 `error` / `upstream_error`，或 `type=response.failed` 且 `response.error` 非空；
  - Gemini 流式 JSON 帧：帧内出现非空 `error` 对象。
  共享实现只对"合法 JSON + 明确错误对象/类型"判错，不做字符串匹配；心跳、注释、`error:null` 一律不算。新增入站格式必须复用该探测器，不得各自实现。

### 4.5 异步对象（Files / Batch）不参与选路

- 请求体没有 `model`，不按车道成员选路：客户端用 `X-PBR-Lane` 显式指定车道（design §4.2）。
- **Anthropic Files 是唯一不需要车道头的形态**（ADR 0011）：`anthropic-beta` 含 `files-api-` 时，
  上传由网关自己暂存、不产生模型调用、不参与任何选路；归属按客户端密钥判定。
  后续 `/v1/messages` 引用 `file_id` 时由网关展开为内联 base64，该条 messages 请求**照常按
  `model` → 车道选路**，因此冷却/熔断/故障转移语义完全不变。
- 创建请求**只打一个成员**：上传体不可重放，重试可能产生重复对象，因此创建阶段不 failover、不重试；失败直接返回，由客户端决定是否重发。
- 创建成功后固定到该渠道（`pbr_async_objects`），后续 retrieve / content / cancel 只回记录的渠道，不换人。
- 本节的冷却/熔断/故障转移语义只决定"创建时选哪个可用成员"；已有异步对象不受成员冷却或车道变更影响。

---

## 5. 熔断器（新增）

### 5.1 键与状态

- 键 = 类型化 `MemberKey{ChannelID, UpstreamModel, MemberID}`（成员粒度；车道身份由 Registry 的 lane key 承载，`MemberID` 是车道成员条目的 id，组内成员用 `member_group_items` 的 id）。
  **同车道重复 `(渠道, 模型)` 的两条成员条目各自独立**（ADR 0009/ADR 0013），不共享冷却/熔断/预算；
  对外事件与日志的 `member` 标签仍是 `channel/model`。
  **车道编辑后的迁移**：成员写入是整链替换，`MemberID` 必然变化；`PruneStaleState` 在清理旧键前做一次
  **唯一映射**迁移（同一 `(channelId, upstreamModel)` 旧键与新键各只有一条时，把冷却/减速/熔断/当前成员
  迁到新键）。重复成员无法判定归属，宁可不猜——各自独立运行态优先（否则"打开编辑再保存"会清空冷却）。
  **live `ProbeLease` 不参与迁移**：旧 owner/generation 的租约随旧状态失效，不得转移到新键；在飞请求仍按原快照结束，但其迟到收口不能修改新状态。
- 三态：`closed / open / half_open`。

### 5.2 转换

- `closed`：累计失败。达阈值 `circuit_failure_threshold` 打开。**硬故障计数权重高；软故障（5xx/超时）权重中；429 不计分**。
- **滚动窗口失败率证据**（design-v1 §7.5）：窗口内样本数 ≥ `circuit_rolling_min_samples`（默认 8）且失败率 ≥ `circuit_rolling_failure_rate`（默认 0.8）时同样打开；与累计阈值**取或**。**429 不进入滚动窗口**（不 `recordOutcome(false)`），避免"持续限流把熔断拉响"。
- **按错误类型的连续失败次数（`circuit_allowed_fails`）**：每一类错误可单独配置"连续失败几次即打开"，默认 `hard_auth=2`、`hard_quota=2`、`soft_transient=4`、`timeout=4`、`bad_response=3`；与累计阈值、滚动失败率**取或**。**记录某一类失败时清空其他类的连续计数**（严格“连续”），成功一次即清零该类计数。默认值刻意让硬故障更快开断。**`soft_rate_limit` 不在本机制内**：429 不计熔断分、不计入 `FailsByKind`（§4.1.1），因此 `circuit_allowed_fails` 里的 `soft_rate_limit` 键仅为兼容既有配置而保留，**不生效**（写入被接受但无行为）。
- `open`：持续 `circuit_open_seconds`（默认取该成员冷却时长）。期间该成员等价于"冷却中"，被选择算法跳过。
  - **回避上限默认 120 秒（2 分钟，2026-12-02 裁决，原 1800）**：重复打开时按
    `open_seconds × 2^k` 退避，封顶到 `circuit_max_open_seconds`（默认 120）。自用单节点网关里，
    30 分钟拉黑只会在上游已恢复时继续吃 503；2 分钟意味着坏渠道每 2 分钟被半开探测一次，
    代价是持续损坏的渠道会被更频繁地试探（每次仅一个探测请求）。需要更保守时经
    `PUT /api/system/options` 调大该键，上界仍是 604800 秒。
- **到期未探测的投影（2026-12-01 修）**：`OpenUntil` 到期后，下一次选路才会把该成员按 `half_open` 放行探测；如果期间没有请求选中它，存储条目仍是 `State=open`。**Health/SSE 必须按时间投影为 `half_open`**（`available=true`、`circuit_open_until=null`），不得继续显示 `open`，也不得为了展示改写存储状态。`circuit` 字段表达"当前有效的熔断结论"，不是历史状态——否则高优先级成员持续成功时，低优先级成员的过期 `open` 会永久挂在控制台上，被误读成"仍在熔断"。
- `half_open`：到期后放开**一个**探测请求（取得 `ProbeLease`，与冷却探测共用机制）。
  - **连续成功 `circuit_half_open_successes` 次（默认 2）才回到 `closed`**；单次成功只解除本次冷却，仍保持半开继续探测。这样上游抖动时不会在一次成功后就恢复全量流量、下一分钟又熔断。
  - 成功达到次数 → `closed`，写一条恢复事件日志，并解除冷却；
  - **失败 → 立即回到 `open`**（不依赖累计阈值再次达标），`HalfOpenSuccesses` 清零，
    退避时长按次数指数增长（`open_seconds × 2^k`，设上限）。半开阶段的失败就是"探测没过"，
    不能再让成员以半开态继续接流量。
- **可选性合取**：`可选 = 不在冷却 && 熔断 != open`。限流减速不改变“可选”，只影响排序（§5.3）。`half_open` 也必须先过
  冷却判定——冷却未到期时不得占用探测槽。
- 阈值与时长经 `system/options` 配置：`circuit_failure_threshold`、`circuit_open_seconds`、`circuit_max_open_seconds`、`circuit_rolling_min_samples`、`circuit_rolling_failure_rate`、`circuit_half_open_successes`、`circuit_allowed_fails`；可用 `POST /api/lanes/{n}/circuits/reset` 手动清除（返回结构化计数）。写入口与读取侧共同钳制：`circuit_open_seconds ≤ 604800`、`circuit_max_open_seconds ∈ [1, 604800]`、`circuit_rolling_min_samples ≤ 20`（防指数退避整数溢出与滚动窗口无限增长）。

### 5.3 与冷却的关系

- **冷却**（六键 `member_cooldown_seconds`）= 成员尝试预算耗尽后的短期回避；
- **限流减速**（`PacedUntil`）= 上游 429 要求的放慢，不是故障、不进可选性判定；
- **熔断** = 基于历史失败率的长期回避。
- 三者作用于同一份"该成员当前是否可选"的判断：`可选 = 不在冷却 && 熔断 != open`。
  **限流减速不改变"可选"**：减速中的成员仍可选、仍 `available=true`，只是本轮排到后面；
  选路在同优先级内优先非减速成员，全部减速时选最早到期者，不因减速把成员判为不可用；
  `就绪 = 可选 && 未减速 && 有空槽 && RPM 未满`（§3.2）。
  实现上可统一为一个 `MemberAvailability` 查询，避免多套逻辑打架。
- **成员人工停用（§1.2）是第四个回避来源，但不同层**：它是配置态，不在这份"可选"判断里，也不得被并进去——该判断只能看见冷却/减速/熔断三份运行态表，把配置态开关塞进去会让运行态函数反向依赖车道配置，并把"我关的"误报成"故障"。停用判定放选路调用方、排在可用性查询之前（§2.1、§2.2、§9）。渠道停用同理，属配置态跳过（`channel_disabled`），不写冷却、不计熔断。

### 5.4 探活成功清除惩罚态（2026-11-23 立）

探活（渠道测试 `POST /api/channels/{n}/test`、管理面渠道页的测试动作、车道逐成员探活
`POST /api/lanes/{n}/probe`）**成功**时，视为一次真实的成功上游往返，对**该成员**执行与 `recordSuccess` 等价的清理：

- 删除该成员的冷却（`Cooldowns[memberKey]`）与减速（`PacedUntil[memberKey]`）；
- 熔断条目回到 `closed`（`State`/`Score`/`ConsecutiveFailures`/`FailsByKind`/`RecentOutcomes`/`OpenUntil`/
  `HalfOpenSuccesses`/`OpenCount`/`RejectStreak` 全部复位），`LastTransitionAt` 更新；
- 发一条 `member_recovered`（`detail=from=manual_probe`），与先前的 `cooldown` 事件配对；
  若此前处于 `open`，另发 `circuit_closed`（配对语义与 §5.2 一致）。
- **普通在飞成功不能关闭 open**：只有携带有效 `ProbeLease` 的探测成功才能推进
  `half_open → closed`；在熔断打开前已发出、随后成功的普通请求只记滚动窗口并清 `PacedUntil`，
  不关闭熔断、不清 `OpenCount`。`member_recovered` 在冷却被删除的第一次成功立即发出
  （即使半开还需要更多成功），`circuit_closed` 仍只在真正回到 `closed` 时发出。

**作用域是成员，不是车道**：清理键 = `channelId:model:memberId`，遍历注册表里**所有**含该成员的
车道（同一渠道×模型常被多条车道通过成员组共享）。清理结果（车道名列表）写进探活响应的
`penalty_cleared` 字段并进审计。

**与半开探测在途的冲突**：若该成员当前持有未过期且 generation 匹配的 `ProbeLease`，
人工探活**不清理**该成员，返回空的 `penalty_cleared` 并给出原因——保持"单探测"不变量；
运维可在探测结束后重试。人工探活与渠道测试不排队、不计 RPM，也不接管业务请求的 live lease；
清理前必须重新校验 generation，避免清理期间 Reset 或迁移造成旧结论写入新状态。
**单次探活上游等待必须有界**（2026-12-01：渠道探活 60s，见 api-spec §6.4）：超时是
`timeout` 结论，不等于成员故障，也不清惩罚态；禁止无界等待（design-v1 §16.6）。

**Health 只读**：`GET /api/lanes/{name}/health` 与 SSE 快照只投影当前状态，不释放租约、不回收过期状态、
不重置 generation、不触发上游请求。过期租约只能由 State 的维护路径或下一次合法写操作按 generation 回收。

**失败不动运行态**：探活失败不写冷却、不累计熔断分（探活是人工诊断动作，不是业务流量），
也不清除既有惩罚——避免"点一下测试就把真实故障状态洗掉"。

**与人工停用的关系**：探活不改变成员级 `enabled`（配置态，§1.2）。探活成功不清人工停用。

---

## 6. 冷却与亲和（线上语义，照搬）

- 成员尝试预算耗尽 → `Cooldowns[memberID] = now + member_cooldown_seconds`。**时长按分类取值**（单处公式，实现为 `cooldownSecondsFor`）：`hard_auth` / `hard_quota` = **2 × `member_cooldown_seconds`**（硬故障倍率，凭据失效不会秒级自愈）；`soft_transient` / `timeout` 分级递减（§4.5）；**`upstream_reject` 与 `soft_rate_limit` 不写冷却**（§4.1：前者成员无过错，后者是"发太快"而非故障，只写 `PacedUntil` 减速）；**`config_invalid` 写 `reject_cooldown_seconds`（§4.1.4）**。
- **冷却原因**：写入冷却时同时记录原因（`cooldown_reason` = 触发分类），供 panic 判定（§4.5）、
  健康快照（§7）与排障使用。原因只允许上述分类值；冷却延长时原因跟随最后一次写入。
  人工探活/成功清理冷却时一并清除原因。
- **Retry-After 的施加顺序（2026-11-24 立）**：先对**本地 base** 做分类/分级计算，再与
  `Retry-After` 取**较大值**，最后才做 1 小时封顶与抖动。禁止先取 `Retry-After` 再做
  `base/8、base/4、base/2` 的分级除法——那会把上游要求的 90s 缩成 11s，提前回去再撞。
- **冷却/减速单调合并**：同一成员并发失败时，`Cooldowns`/`PacedUntil` 只允许延长
  （`until` 取较大值）；后到的短失败不得覆盖先前的长冷却/减速，事件只在真正延长时发。
- **`upstream_reject` 的连续拒绝冷却**同样走上面的统一写法（抖动 + 1 小时封顶），
  不得直接 `now + 300s` 绕过抖动；阈值/时长经 `system/options` 可配（§4.1.3）。
- **冷却抖动**：写入冷却时叠加 0–20% 的上偏抖动（按成员键与时间确定性散列）。只上偏，保证不会提前于 `Retry-After` 或本地配置恢复；目的只是错开同批成员的恢复时刻，避免同一秒一起回场再次同时打上游。
- 冷却到期 → 只放行一个探测请求（取得 `ProbeLease`）；探测成功即解除冷却。
- 探测租约是**车道级单租约**，但释放必须匹配 owner 与 generation（见 §2.2、§1.3）；请求 State 幂等收口，
  `recordSuccess` / `recordFailure` 不隐式释放。`Prune` 不清 live lease，Reset 递增 generation 使旧租约失效。
- **亲和**：故障切换后的**首次成功**才启动（`AffinityArmed`），持续 `member_affinity_seconds`；期间整个车道沿用当前成员，不提前切回高优先级成员。亲和期内当前成员失败 → 立即结束亲和。
- **车道配置变更优先**：成员顺序、优先级或成员级路由配置发生变化并被运行态重新读取时，立即清除既有亲和窗口；下一请求按新配置从最高优先级可用成员开始，不能因旧亲和期继续粘住原成员。
- 车道内所有请求共享 `CurrentMemberID`（这是线上设计：车道级粘滞，不是每请求独立）。

---

## 7. 运行态对外的暴露

- `GET /api/lanes/{name}/health` → 快照：每成员 `circuit` / `cooldown_until` / **`cooldown_reason`（当前冷却的原因分类；无冷却为 `null`，取值同 `last_error_kind`）** / **`paced_until`（限流减速截止，§4.1.1；与冷却分开）** / `circuit_open_until` / `consecutive_failures` / `rolling_success_rate` / **`rolling_samples`（滚动窗口样本数；用于区分"冷启动无样本"与"最近全失败"）** / `last_error_kind` / **`last_error_at`（最近一次失败的时间；`last_error_kind` 是历史留痕，不是"当前有故障"）** / **`last_attempt_at`（最近一次被选路选中并开始转发的时间；不代表成功，也不代表仍在途——在途看 `inflight`；仅用于控制台短脉冲，不参与选路）** / **`reject_streak`（连续配置可疑的 `upstream_reject` 次数；请求级 400 不计数，任何非 `upstream_reject` 结果清零，达到 §4.1.3 阈值后写短期冷却并清零）** / **`fails_by_kind`（按错误类型的连续失败计数；用于解释 `circuit_allowed_fails`，`soft_rate_limit` 不在内）** / **`override_error`（成员覆盖配置的结构化错误；无错误为 `null`，有错误时该成员不可选）** / **`enabled`（布尔，恒回；§1.2 的人工停用态，被停用为 `false`。API 面一律正向命名，取反只存在于 Go 存储字段，见 api-spec §4.2）** / **`probe_since`（当前 ProbeLease 的取得时间；无租约为 `null`）** / **`probe_lease_until`（当前租约上界；无租约为 `null`）** / **`config_error`（该成员渠道配置的结构化错误；无错误为 `null`，只含稳定 code/message/path，不含敏感值）** / **`inflight` / `queued` / `rpm_used`（出站准入运行态，§3.2；无准入配置时均为 0）** / **`adaptive_limit`（自适应模式学到的当前上限；非自适应时为 `null`）** / **`ttft_baseline_ms`（自适应 TTFT 基线，无样本省略）**，以及 `current_member` / `probe_member` / `affinity`（对象，见 api-spec §6.5）。时间字段为 RFC3339 UTC 字符串，无冷却/无减速/无退避/无亲和为 `null`。`last_error_kind` 取值域 = §4.1 的实际运行态分类（`soft_rate_limit` / `soft_transient` / `timeout` / `hard_auth` / `hard_quota` / `config_invalid` / `upstream_reject` / `bad_response`；`client_error` / `canceled` / `request_timeout` 不写运行态、不出现）；**`soft_rate_limit` 只影响 `paced_until`，不影响 `cooldown_until`、`circuit`、`consecutive_failures` 与 `rolling_success_rate`**。
- **`available` 的精确口径** = `!member.Disabled` **且** 渠道存在且启用 **且**
  `member.ConfigError == nil` **且** `member.OverrideError == nil` **且** 不在冷却
  **且** 熔断 != open **且** 若处于"到期待探测"则不存在未过期且 generation 匹配的 `ProbeLease`。
  这里的 `open` 是**有效状态**：`open` 的退避已到期时按 `half_open` 处理（见 §5.2），
  对外 `circuit` 投影同样是 `half_open`、`circuit_open_until=null`；Health 只读，不把投影写回运行态。
  manual 模式同样必须满足 `ConfigError/OverrideError == nil`、渠道启用且 live `ProbeLease` 未被占用。
  **限流减速不影响 `available`**（减速中的成员仍可选，只是本轮排到后面）；
  持有有效 `ProbeLease` 的成员 `available=false`（实际选路会跳过），但运行态字段照常如实给出。
  `available` 是"运行态可选"，`available_member_count` 是"配置态可用"（渠道启用且未人工停用），
  两者**不是同一个东西**，API 必须分别命名（api-spec §6.5/§6.13）。
- **亲和投影只含未过期窗口**：`AffinityUntil` 已过期时 Health/SSE 返回 `affinity: null`；
  只读投影不得为了展示去修改运行态。`member_recovered` 在冷却被删除的第一次成功立即发出
  （即使半开还需要更多成功才 `circuit_closed`）。
- **运行态事件（`events[]` 与 webhook 同一份事件流）**：成员级 `cooldown` / **`member_paced`（限流减速开始，§4.1.1；与 `cooldown` 互斥）** / `circuit_open` / `circuit_half_open` / `circuit_closed` / **`member_recovered`（成员自失败态恢复：在冷却/失败留痕之后**第一次成功服务**时发出，与 `cooldown` 成对）**；车道级 `reset` / **`lane_unavailable`（选路判定全部成员不可选、请求按 §4.2 收尾时发出一次，同一停摆期不重复）** / **`lane_recovered`（停摆期后第一次成功服务时发出）**；渠道级与上游健康事件见 api-spec §5.8。成对语义是硬要求：**每个"开始"事件都有配对的"结束"事件**（`cooldown`↔`member_recovered`、`circuit_open`↔`circuit_closed`、`lane_unavailable`↔`lane_recovered`）；`member_paced` **不配对**——它是"放慢"而非"停摆"，减速到期自动消失，不发恢复事件。
- **人工关闭的成员 `available=false`**（它当前确实不可选），但其 `circuit` / `cooldown_until` / `consecutive_failures` 等运行态字段**照常如实给出，不因人工关闭而归零或省略**——排障时要能同时看到"我把它关了"和"关之前它是什么状态"。`enabled` 与 `available` 是两件事：`available=false` 不蕴含任何故障结论，`enabled=false` 才说明是人工关的。
- **`GET /api/models` 的聚合可辨识性**：`degraded` 的判定**保持既有定义不变**——成员总数 > 0 且**当前可选成员数 == 0**（可选 = 运行态可选，即上面 `available` 的口径）。配置态另有四个**互斥**计数回答"为什么不可选"：`available_member_count`（渠道存在且启用、成员未停用）、`disabled_member_count`（成员被人工停用）、`channel_disabled_member_count`（渠道存在但被停用）、`orphan_member_count`（渠道已不存在），四者之和 = `member_count`。"全部成员被人工关闭/渠道停用"与"上游全挂"都会 `degraded=true`，靠这三个停用计数区分；限流减速不改变 `available`，不会单独造成 `degraded`。
- 车道全部成员被关闭时：模型**仍在 `/api/models` 清单里列出**（不隐藏、不删除），模型面调用按 §4.2 返回 503——与"上游全挂"**同形**，**不新增第三种错误语义**（§1.1 第 3 条的取向不变）。
- `GET /api/route-events`（SSE）→ 建连即推全量快照，之后每 ~1s 推一帧（形状对齐线上 `RouteState`，成员形状与上面的 health 快照**同一个结构体**，故 `enabled` 随成员一并给出，不需要第二套口径），供控制台的"成员状态"实时显示；断线由客户端指数退避重连（1s 起翻倍、封顶 30s、带抖动），重连即收到全量快照。
- 控制台另有 30s 轮询兜底（`GET /api/lanes/{name}/health`，对齐线上 `refetchInterval`）：SSE 快照新鲜（10s 窗口）时 SSE 主导渲染、轮询结果只对账补齐 SSE 缺失的车道；SSE 断开或过期时轮询主导。SSE 仅作加速，不作为唯一数据源。

---

## 8. 超时

- 流式：`member_stream_first_event_timeout_seconds`（等首事件）；提交后不再设成员级总超时，交由客户端断开。
- 非流式：`member_non_stream_response_timeout_seconds`（等完整响应）。
- 每个请求在入口建立一个**准入绝对 deadline**，只约束排队与 waiter 唤醒；重试排队不能重新获得完整准入预算。
  已取得准入后的上游尝试按 §8 的成员级超时执行：非流式等完整响应，流式等首事件；提交后不设成员级总超时。
- **取消与超时严格区分**：
  - 客户端断开/主动取消 → `canceled`，不计失败、不冷却、不计熔断；
  - 我方成员级 deadline 到期，且已发出上游尝试 → `timeout`，按真实成员失败处理；
  - 准入排队期间请求 deadline 到期、尚未发出上游尝试 → 本地准入超时（`local_throttle`），
    对应 `AdmissionOutcome.neutral`，不得记成 `canceled` 或成员 `timeout`。
- 必须在响应体读取与等待响应头两个位置都保留错误链，确保 `errors.Is(context.DeadlineExceeded)` 与
  `errors.Is(context.Canceled)` 可判定；展示层不得销毁 cause。
- 车道级默认 + 成员级覆盖；成员级未设则继承。
- **`timeout` 不得升级成渠道级状态写回**：只有 `hard_auth` / `hard_quota` 影响成员冷却档位，且必须先于
  `channel:` 前缀判定（design-v1 §7.11）；流式首事件超时只走冷却/熔断，不关渠道。

- **请求级选路预算（2026-12-01 立）**：每个模型面请求从入口起有内置 `requestRoutingBudgetSeconds = 240s`
  的**选路阶段**总预算（覆盖成员等待、成员级超时、重试间隔；不覆盖提交后的流式传输）。
  每次选择下一成员前检查：到期则停止选路，按 §4.2 返回 504 `request_timeout`，不再启动新的上游尝试。
  已开始的一次上游尝试允许按成员级超时自然结束（因此最坏再叠加一次成员级超时，见算术）；
  该预算**不是**车道的第七个键——它和 429 减速上限一样属于错误/收尾语义，调它等于改语义。
  预算到期不写成员冷却、不计熔断、不登记 `lane_unavailable`。
- **提交即豁免**：首个内容帧提交后（§3 第 6 步），预算不再约束已交付的流；客户端断开仍按 `canceled` 处理。

**算术**：单次上游尝试的最坏判定耗时 = 成员级超时 + 重试间隔；流式提交后不设总超时。
选路阶段另受 240s 总预算约束，最坏端到端等待 ≈ 240s + 一次在飞成员超时（≤120s）= 360s。
准入排队另受请求入口的绝对 deadline 限制；端到端客户端重试仍按客户端次数相乘。

---

## 9. 每尝试日志

每次尝试落一条 `attempts` 元素：

```json
{ "attempt_num": 1, "member": "channel-a/model-x", "status": "failed",
  "error_kind": "soft_rate_limit", "duration_ms": 800, "msg": "429 too many requests" }
```

`status ∈ success | failed | cooldown | circuit_break | skipped | disabled | throttled`；`skipped` 用于被选择算法跳过的成员（便于解释"为什么没用 P1"）；`throttled` 只用于**准入等待失败/未使用**的成员（§3.2），排队成功后实际执行的尝试记 `success`/`failed` 并带 `wait_ms`。

- **`total_attempts` 只数真正发往上游的 `success` / `failed`**，不含 `disabled` / `skipped` /
  `cooldown` / `circuit_break` / `throttled` 留痕（2026-12-01 立）。否则"1 次成功 + 1 个停用成员"
  会显示成 2 次尝试，并让输出速度样本（要求 `total_attempts≤1`）几乎全部失效；完整链仍保留在
  `attempts` 数组里供排障。

- **`upstream_reject` 的留痕**：被拒绝成员照常落一条 `failed`，`error_kind=upstream_reject`、`msg` 为上游报文（流内错误帧则从帧内提取），后续选路跳过它**不**再补 `skipped` 记录（该成员的"为什么没继续用"已由这条失败解释，§ markAttempted 去重口径）。

- `disabled` = 该成员被**人工停用**（§1.2；含"所在成员组被关"——组全局开关、车道引用开关或组内成员停用，三种来源同枚举，§1.4）而跳过，与 `cooldown` / `circuit_break` / `skipped` **并列且必须可区分**：排障时要能一眼分清"是运维关的"还是"上游出故障了"，**禁止**用 `skipped` 或 `cooldown` 顶替。"具体是哪一层关的"不在 attempts 里展开，由管理面的组状态与健康快照回答。
- **`disabled` 是配置态结论，因此原因必须由选路调用方显式给出**：运行态的"该成员为什么被跳过"推断只能看见熔断表与冷却表两张表，拿不到车道配置（§1.3、§5.3）。所以谁判定出"被人工关闭"，谁就负责把原因连同跳过动作一起交出；**禁止**把配置态开关并入运行态的可用性/原因推断逻辑——那会让运行态函数反向依赖车道配置，并把"人工关的"误报成一种故障。
- 与运行态留痕同一条"同一成员在同一请求内只记一次"的去重口径，避免多轮重试把链撑成噪声。

`canceled`（客户端断开/上下文取消）按 §4.1 **不换人、不冷却**，但该次尝试仍会在 attempts 链留一条 `failed(canceled)` 记录（`error_kind="canceled"`），用于解释"请求为什么在这里结束"。

---

## 10. 与线上的差异清单（实现时不可回退）

| 项 | 线上 | PBR |
|---|---|---|
| 错误分类 | 无，一律计失败 | 按 §4.1 分类，429 不误伤 |
| 全部成员耗尽 | 轮询等待 | **快抛 503**（下游契约） |
| 熔断器 | 无 | 三态 + 半开 + 指数退避 |
| 模式 | manual / failover | failover / manual（`weighted`/`round_robin` 已删） |
| 成员改名 | 不支持（无别名列） | **也不支持成员级改名**：上游真名一律由渠道映射推导（ADR 0008）；成员有 `public_alias` 别名 |
| 成员停用 | 无（启停只在渠道级） | **成员级人工停用**（`Disabled`，§1.2）：配置态、不写冷却、不动熔断、不占探测槽，留痕 `disabled`（§9） |
| 成员组 | 无 | **成员组**（ADR 0009、§1.4）：可复用有序成员子链，两层开关（组全局 + 车道引用），解析层展开为连续区段，运行态零改动 |
| 成员候选范围 | 任选任意渠道模型（`ChannelModel`） | **同样任选任意渠道的任意模型**（ADR 0006）；`candidates` 仅作推荐 |
| 运行态粒度 | 分组 | 车道（同） | 
| 客户端身份校验 | `supported_models` 白名单（默认拒） | 令牌默认放行 + 显式拒绝（token-spec） |
| 路由键 | 分组名（必须先建分组，否则"模型找不到"） | **模型名**：必须有同名启用车道才可调用；没建车道 → 503（ADR 0005、§1.1） |
| 隐式车道 | 无此概念 | **不存在**：渠道声明只是成员目录，**绝不自动建车道**，必须人工固化成车道（`PUT /lanes/{model}`）才可调用（ADR 0005、ADR 0006） |
