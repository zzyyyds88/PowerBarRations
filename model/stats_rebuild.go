package model

import (
	"errors"
	"sort"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
)

// 统计重建（api-spec §5.5 `POST /api/stats/rebuild`）：口径变更后的历史回填。
//
// 做两件事：①按**当前**渠道单价表重折算全部明细的 estimated_cost 与 price_band
// （折算键 = member_model，历史行为空时回退 upstream_model——旧明细拿不到所选模型，
// 这是最近似值；峰谷按每条日志的 ts 在价格行 timezone 下重新匹配）；②从明细全量
// 重建小时聚合表（全部维度，含新的 model/channel_model/key_model 按 upstream_model
// 的口径）。幂等：重复执行结果一致。
//
// 它重写**派生数据**（聚合表与明细的折算列），不触碰明细的用量与请求元数据本身。
//
// 提交策略（M5）：SQLite 只有一个写连接，**不能**把「删全表聚合 + 插入全部新行」
// 放在一个大事务里——那会长时间占住唯一写连接，同时在途的请求日志写入会
// busy/locked 超时并丢失。这里改成：
//   - 明细成本重折算：每读批（1000 行）一个事务提交；
//   - 聚合重写：按小时桶逐个提交，单桶内的插入再按 500 行一批提交；
//   - outbox 清理：每 500 行一个 DELETE 提交。
//
// 可续跑水位：进度写入 pbr_stats_rebuild_checkpoint（固定 id=1）。
// 崩溃/失败后再次调用会从 MaxLogID（本次重建开始时的高水位）与 Cursor 继续：
// 成本阶段从已处理的最大 id 之后开始，聚合阶段跳过已经完整写好的小时桶。
// 聚合阶段的累加结果仍在内存里重算（流式分批读明细，内存只随维度基数增长），
// 但已提交的桶不会重复删除/插入。成功收尾时删除水位行；dry-run 从不写水位。

// StatsRebuildResult rebuild 的结果形状（dry_run 与实跑同形）。
type StatsRebuildResult struct {
	DryRun           bool    `json:"dry_run"`
	AggregateRows    int64   `json:"aggregate_rows"`
	UpdatedLogs      int64   `json:"updated_logs"`
	CostSumBefore    float64 `json:"cost_sum_before"`
	CostSumAfter     float64 `json:"cost_sum_after"`
	PreservedBuckets int64   `json:"preserved_buckets"`
}

// PBRStatsRebuildCheckpoint 是 rebuild 的可续跑水位（单行，id 恒为 1）。
//
// 只存进度与累计值，不存聚合结果：聚合结果由明细流式重算，已提交的桶按
// Cursor 跳过。这样无论进程在哪个提交点被杀死，下一次调用都能幂等续跑。
type PBRStatsRebuildCheckpoint struct {
	Id       int    `json:"id" gorm:"primaryKey"`
	MaxLogID int64  `json:"max_log_id"`
	Phase    string `json:"phase"`
	// Cursor：cost 阶段是已处理的最大明细 id；aggregate 阶段是已完整写好的最大桶起点（-1 = 尚未开始）。
	Cursor        int64   `json:"cursor"`
	CostSumBefore float64 `json:"cost_sum_before"`
	CostSumAfter  float64 `json:"cost_sum_after"`
	UpdatedLogs   int64   `json:"updated_logs"`
	UpdatedAt     int64   `json:"updated_at"`
}

func (PBRStatsRebuildCheckpoint) TableName() string { return "pbr_stats_rebuild_checkpoint" }

const (
	pbrRebuildCheckpointID   = 1
	pbrRebuildPhaseCost      = "cost"
	pbrRebuildPhaseAggregate = "aggregate"
	// 明细读取批大小：一个读批对应一个成本更新事务，兼顾写锁占用时间与吞吐。
	pbrRebuildReadBatch = 1000
	// 聚合插入批：单个事务最多写 500 行，避免单桶过大时长时间持锁。
	pbrRebuildInsertBatch = 500
	// outbox 清理批：每个 DELETE 最多删 500 行。
	pbrRebuildOutboxBatch = 500
)

// priceKeyForEntry 折算键：优先成员所选模型（member_model，新明细），
// 历史行为空时回退上游真名（upstream_model）。
func priceKeyForEntry(entry *PBRRequestLog) string {
	if key := strings.TrimSpace(entry.MemberModel); key != "" {
		return key
	}
	return strings.TrimSpace(entry.UpstreamModel)
}

func loadPBRStatsRebuildCheckpoint() (*PBRStatsRebuildCheckpoint, error) {
	// 用 Find + len 判断而不是 First：没有水位是正常状态，不应每次 rebuild
	// 都在日志里刷一条 "record not found"。
	var rows []PBRStatsRebuildCheckpoint
	if err := DB.Where("id = ?", pbrRebuildCheckpointID).Limit(1).Find(&rows).Error; err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	return &rows[0], nil
}

func savePBRStatsRebuildCheckpoint(checkpoint *PBRStatsRebuildCheckpoint) error {
	checkpoint.Id = pbrRebuildCheckpointID
	checkpoint.UpdatedAt = time.Now().Unix()
	return DB.Save(checkpoint).Error
}

func clearPBRStatsRebuildCheckpoint() error {
	return DB.Where("id = ?", pbrRebuildCheckpointID).Delete(&PBRStatsRebuildCheckpoint{}).Error
}

// RebuildStatsFromLogs 从明细重建聚合表并重折算成本。
func RebuildStatsFromLogs(dryRun bool) (*StatsRebuildResult, error) {
	if DB == nil {
		return nil, errors.New("database not initialized")
	}
	result := &StatsRebuildResult{DryRun: dryRun}

	// rebuild 与 outbox worker 互斥：先暂停增量 worker，再从明细全量重建。
	// outbox 只是聚合的加速缓存；rebuild 成功后在同一水位内清空行（含死信），
	// 因此死信/积压不会阻止权威重建。
	pbrStatsOutboxMu.Lock()
	defer pbrStatsOutboxMu.Unlock()

	// 请求写入（明细+outbox）不持有 pbrStatsOutboxMu，重建期间仍会继续落库。
	// 用开始时（或上次崩溃时记录的）最大明细 id 作为水位：只重算 <= 水位的明细，
	// 最终也只清 <= 水位的 outbox；水位之后的新请求由 worker 增量补算，避免
	// “聚合漏计但 outbox 被清掉”的永久缺口。
	var checkpoint *PBRStatsRebuildCheckpoint
	if !dryRun {
		existing, err := loadPBRStatsRebuildCheckpoint()
		if err != nil {
			return nil, err
		}
		checkpoint = existing
	}

	var jobMaxLogID int64
	if checkpoint != nil && checkpoint.MaxLogID > 0 && (checkpoint.Phase == pbrRebuildPhaseCost || checkpoint.Phase == pbrRebuildPhaseAggregate) {
		jobMaxLogID = checkpoint.MaxLogID
	} else {
		var maxRow struct{ MaxID int64 }
		if err := DB.Model(&PBRRequestLog{}).
			Select("COALESCE(MAX(id), 0) AS max_id").Scan(&maxRow).Error; err != nil {
			return nil, err
		}
		jobMaxLogID = maxRow.MaxID
		if !dryRun {
			checkpoint = &PBRStatsRebuildCheckpoint{
				MaxLogID: jobMaxLogID,
				Phase:    pbrRebuildPhaseCost,
				Cursor:   0,
			}
		}
	}

	// 明细已被保留策略 prune 时，prune 边界之前的聚合没有明细来源，必须保留。
	// 边界小时桶（min(ts) 所在小时）也整体保留：prune 只删旧明细，边界桶里
	// 被删掉的请求已经计入既有聚合，重算剩余明细会把它们抹掉。
	var minRow struct{ MinTs int64 }
	if err := DB.Model(&PBRRequestLog{}).Where("id <= ?", jobMaxLogID).
		Select("COALESCE(MIN(ts), 0) AS min_ts").Scan(&minRow).Error; err != nil {
		return nil, err
	}
	preserveAll := minRow.MinTs <= 0
	preserveThrough := int64(-1)
	preservedBuckets := map[int64]bool{}
	deleteFrom := int64(0)
	if !preserveAll {
		preserveThrough = (minRow.MinTs / 3600) * 3600
		// 早于边界小时的桶已经没有明细来源，必须整桶保留。
		var earlier []int64
		if err := DB.Model(&PBRStatsHourly{}).Where("bucket_ts < ?", preserveThrough).
			Distinct("bucket_ts").Pluck("bucket_ts", &earlier).Error; err != nil {
			return nil, err
		}
		for _, bucket := range earlier {
			preservedBuckets[bucket] = true
		}
		// 边界桶可能同时含已 prune 与仍保留的明细。若既有聚合的请求数大于
		// 仍保留的明细数，说明桶里有已 prune 的行，整桶保留（重算会抹掉它们）；
		// 否则可以安全重算，价格变更也能作用到这一小时。
		hasPruned, err := boundaryBucketHasPrunedRows(preserveThrough, jobMaxLogID)
		if err != nil {
			return nil, err
		}
		if hasPruned {
			preservedBuckets[preserveThrough] = true
			deleteFrom = preserveThrough + 3600
		} else {
			deleteFrom = preserveThrough
		}
	} else {
		var buckets []int64
		if err := DB.Model(&PBRStatsHourly{}).Distinct("bucket_ts").Pluck("bucket_ts", &buckets).Error; err != nil {
			return nil, err
		}
		for _, bucket := range buckets {
			preservedBuckets[bucket] = true
		}
	}
	result.PreservedBuckets = int64(len(preservedBuckets))

	// before/after 必须同口径：都只覆盖本次重建的水位以内明细，否则大表重建
	// 期间的新请求会让 dry-run 报出"before 大于 after"的假差异。
	if checkpoint != nil && checkpoint.CostSumBefore != 0 {
		result.CostSumBefore = checkpoint.CostSumBefore
	} else {
		var before struct {
			Total float64
		}
		if err := DB.Model(&PBRRequestLog{}).Where("id <= ?", jobMaxLogID).
			Select("COALESCE(SUM(estimated_cost), 0) AS total").Scan(&before).Error; err != nil {
			return nil, err
		}
		result.CostSumBefore = before.Total
		if checkpoint != nil {
			checkpoint.CostSumBefore = before.Total
		}
	}

	// ---- 阶段一：明细成本重折算（按读批提交） ----
	if checkpoint != nil && checkpoint.Phase == pbrRebuildPhaseAggregate {
		// 上次已跑完成本阶段，直接从水位恢复累计值，避免重复重折算。
		result.CostSumAfter = checkpoint.CostSumAfter
		result.UpdatedLogs = checkpoint.UpdatedLogs
	} else {
		costStartID := int64(0)
		if checkpoint != nil && checkpoint.Cursor > 0 {
			costStartID = checkpoint.Cursor
		}
		if checkpoint != nil {
			// 先落一次水位（含 MaxLogID 与 before 口径），确保首个批次崩溃后
			// 下次调用仍能按同一范围续跑，而不是重新取一个更大的高水位。
			if err := savePBRStatsRebuildCheckpoint(checkpoint); err != nil {
				return nil, err
			}
		}
		costAfter, updatedLogs, err := rebuildRequestCosts(jobMaxLogID, costStartID, dryRun, checkpoint)
		if err != nil {
			return nil, err
		}
		if checkpoint != nil {
			// rebuildRequestCosts 已在每批后持久化累计值；这里以持久值为准。
			result.CostSumAfter = checkpoint.CostSumAfter
			result.UpdatedLogs = checkpoint.UpdatedLogs
			checkpoint.Phase = pbrRebuildPhaseAggregate
			checkpoint.Cursor = -1
			if err := savePBRStatsRebuildCheckpoint(checkpoint); err != nil {
				return nil, err
			}
		} else {
			result.CostSumAfter = costAfter
			result.UpdatedLogs = updatedLogs
		}
	}

	if dryRun {
		// dry-run 只统计将写入的聚合行数，不落库、不写水位。
		rowsByBucket, _, err := buildRebuildAggregates(jobMaxLogID, preservedBuckets, preserveAll, deleteFrom)
		if err != nil {
			return nil, err
		}
		result.AggregateRows = countRebuildRows(rowsByBucket)
		return result, nil
	}

	// ---- 阶段二：聚合按桶重写（逐桶、逐批提交） ----
	rowsByBucket, coveredBuckets, err := buildRebuildAggregates(jobMaxLogID, preservedBuckets, preserveAll, deleteFrom)
	if err != nil {
		return nil, err
	}
	result.AggregateRows = countRebuildRows(rowsByBucket)

	// 待重写的桶 = 有明细覆盖的桶。coveredBuckets 包含"有明细但所有维度都为空、
	// 重算后 0 行"的桶——它们必须被删空（旧口径下该桶的聚合已无来源），
	// 不能因为 rowsByBucket 里没有条目就跳过。
	buckets := make([]int64, 0, len(coveredBuckets))
	for bucket := range coveredBuckets {
		buckets = append(buckets, bucket)
	}
	sort.Slice(buckets, func(i, j int) bool { return buckets[i] < buckets[j] })
	for _, bucket := range buckets {
		if checkpoint.Cursor >= bucket {
			continue // 崩溃前已完整提交过这个桶
		}
		if err := rewriteStatsBucket(bucket, rowsByBucket[bucket]); err != nil {
			return nil, err
		}
		checkpoint.Cursor = bucket
		if err := savePBRStatsRebuildCheckpoint(checkpoint); err != nil {
			return nil, err
		}
	}

	// 全量重建已覆盖水位以内的所有明细；只清这部分 outbox（含历史
	// log_id=0 的旧行）。水位之后的新请求保留，由 worker 增量补算。
	if err := clearRebuildOutbox(jobMaxLogID); err != nil {
		return nil, err
	}
	// 只有全部阶段成功后才删除水位；任何一步失败都保留水位供下次续跑。
	if err := clearPBRStatsRebuildCheckpoint(); err != nil {
		return nil, err
	}
	return result, nil
}

// rebuildRequestCosts 按当前单价表重折算 [startID, maxLogID] 的明细。
//
// 每个读批的更新放在**一个**事务里提交：1000 条主键 UPDATE 是毫秒级操作，
// 不会长时间占住 SQLite 唯一写连接。dryRun 只计算不写库。
func rebuildRequestCosts(maxLogID, startID int64, dryRun bool, checkpoint *PBRStatsRebuildCheckpoint) (costAfter float64, updatedLogs int64, err error) {
	if startID < 0 {
		startID = 0
	}
	lastID := startID
	for {
		var entries []PBRRequestLog
		if err := DB.Where("id > ? AND id <= ?", lastID, maxLogID).
			Order("id asc").Limit(pbrRebuildReadBatch).Find(&entries).Error; err != nil {
			return 0, 0, err
		}
		if len(entries) == 0 {
			break
		}
		updates := make([]struct {
			id   int
			cost float64
			band int
		}, 0, len(entries))
		batchCost := 0.0
		batchUpdated := int64(0)
		for i := range entries {
			e := &entries[i]
			lastID = int64(e.Id)
			// 峰谷按**明细的 ts**（秒）在价格行 timezone 下重新匹配：rebuild 的
			// 输入只有落库时刻，这也是 api-spec §5.5 规定的口径。
			newCost, newBand := estimateRequestCost(e.MemberChannelId, priceKeyForEntry(e),
				time.Unix(e.Ts, 0),
				e.PromptTokens, e.CompletionTokens, e.CacheReadTokens, e.CacheWriteTokens,
				e.UsageSemantic)
			batchCost += newCost
			if newCost != e.EstimatedCost || newBand != e.PriceBand {
				batchUpdated++
				updates = append(updates, struct {
					id   int
					cost float64
					band int
				}{e.Id, newCost, newBand})
			}
		}
		costAfter += batchCost
		updatedLogs += batchUpdated
		if !dryRun && len(updates) > 0 {
			if err := DB.Transaction(func(tx *gorm.DB) error {
				for _, u := range updates {
					if err := tx.Model(&PBRRequestLog{}).Where("id = ?", u.id).
						Updates(map[string]any{
							"estimated_cost": u.cost,
							"price_band":     u.band,
						}).Error; err != nil {
						return err
					}
				}
				return nil
			}); err != nil {
				return 0, 0, err
			}
		}
		if checkpoint != nil {
			checkpoint.Cursor = lastID
			checkpoint.CostSumAfter += batchCost
			checkpoint.UpdatedLogs += batchUpdated
			if err := savePBRStatsRebuildCheckpoint(checkpoint); err != nil {
				return 0, 0, err
			}
		}
		if len(entries) < pbrRebuildReadBatch {
			break
		}
	}
	return costAfter, updatedLogs, nil
}

// buildRebuildAggregates 流式读明细并在内存里累加各维度的聚合桶。
//
// 返回（按 bucket_ts 分组的待写行, 有明细覆盖的桶集合）。preservedBuckets 里的
// 桶、preserveAll 以及早于 deleteFrom 的桶既不出现在行里也不出现在覆盖集合里
// （它们没有可重算的明细来源）。覆盖集合包含"有明细但所有维度都为空、重算后
// 0 行"的桶——这些桶必须被删空，不能因为行里没有条目就跳过。
// 诊断流量（route_source=test）只重算成本，不进小时聚合——与
// upsertPBRHourlyStat 同口径（api-spec §6.12）。
func buildRebuildAggregates(maxLogID int64, preservedBuckets map[int64]bool, preserveAll bool, deleteFrom int64) (map[int64][]PBRStatsHourly, map[int64]bool, error) {
	type aggCell struct {
		Requests         int64
		Successes        int64
		PromptTokens     int64
		CompletionTokens int64
		CostSum          float64
		InputTokens      int64
		CacheReadTokens  int64
		CacheWriteTokens int64
		ReasoningTokens  int64
		TTFTMsSum        int64
		TTFTSamples      int64
	}
	agg := map[string]*aggCell{}
	aggKey := func(bucket int64, kind, key string) string {
		return strconv.FormatInt(bucket, 10) + "\u0000" + kind + "\u0000" + key
	}
	touch := func(bucket int64, kind, key string, e *PBRRequestLog, successes int64, inputTokens int64, ttftSample int64) {
		if strings.TrimSpace(key) == "" {
			return
		}
		cell := agg[aggKey(bucket, kind, key)]
		if cell == nil {
			cell = &aggCell{}
			agg[aggKey(bucket, kind, key)] = cell
		}
		cell.Requests++
		cell.Successes += successes
		cell.PromptTokens += int64(e.PromptTokens)
		cell.CompletionTokens += int64(e.CompletionTokens)
		cell.CostSum += e.EstimatedCost
		cell.InputTokens += inputTokens
		cell.CacheReadTokens += int64(e.CacheReadTokens)
		cell.CacheWriteTokens += int64(e.CacheWriteTokens)
		cell.ReasoningTokens += int64(e.ReasoningTokens)
		cell.TTFTMsSum += e.TTFTMs
		cell.TTFTSamples += ttftSample
	}

	var lastID int64
	coveredBuckets := map[int64]bool{}
	for {
		var entries []PBRRequestLog
		if err := DB.Where("id > ? AND id <= ?", lastID, maxLogID).
			Order("id asc").Limit(pbrRebuildReadBatch).Find(&entries).Error; err != nil {
			return nil, nil, err
		}
		if len(entries) == 0 {
			break
		}
		for i := range entries {
			e := &entries[i]
			lastID = int64(e.Id)
			if e.RouteSource == PBRRouteSourceTest {
				continue
			}
			bucket := (e.Ts / 3600) * 3600
			if preserveAll || preservedBuckets[bucket] || bucket < deleteFrom {
				continue
			}
			// 该桶有明细覆盖：即使所有维度都为空、重算后 0 行，也必须把旧行删空
			// （旧口径下这些聚合已无来源），所以单独记录覆盖桶。
			coveredBuckets[bucket] = true
			successes := int64(0)
			if e.Success {
				successes = 1
			}
			inputTokens := normalizedInputTokens(e.PromptTokens, e.CacheReadTokens, e.CacheWriteTokens, e.UsageSemantic)
			ttftSample := int64(0)
			if e.TTFTMs > 0 {
				ttftSample = 1
			}
			touch(bucket, "lane", e.LaneName, e, successes, inputTokens, ttftSample)
			touch(bucket, "channel", e.MemberChannelName, e, successes, inputTokens, ttftSample)
			touch(bucket, "key", e.TokenName, e, successes, inputTokens, ttftSample)
			touch(bucket, "client", e.Client, e, successes, inputTokens, ttftSample)
			if strings.TrimSpace(e.UpstreamModel) != "" {
				touch(bucket, "model", e.UpstreamModel, e, successes, inputTokens, ttftSample)
				if strings.TrimSpace(e.MemberChannelName) != "" {
					touch(bucket, "channel_model", e.MemberChannelName+PBRChannelModelSeparator+e.UpstreamModel, e, successes, inputTokens, ttftSample)
				}
				if strings.TrimSpace(e.TokenName) != "" {
					touch(bucket, "key_model", e.TokenName+PBRChannelModelSeparator+e.UpstreamModel, e, successes, inputTokens, ttftSample)
				}
			}
		}
		if len(entries) < pbrRebuildReadBatch {
			break
		}
	}

	rowsByBucket := make(map[int64][]PBRStatsHourly)
	for key, cell := range agg {
		parts := strings.SplitN(key, "\u0000", 3)
		if len(parts) != 3 {
			continue
		}
		bucket, parseErr := strconv.ParseInt(parts[0], 10, 64)
		if parseErr != nil {
			continue
		}
		rowsByBucket[bucket] = append(rowsByBucket[bucket], PBRStatsHourly{
			BucketTs:         bucket,
			GroupKind:        parts[1],
			GroupKey:         parts[2],
			Requests:         cell.Requests,
			Successes:        cell.Successes,
			PromptTokens:     cell.PromptTokens,
			CompletionTokens: cell.CompletionTokens,
			CostSum:          cell.CostSum,
			InputTokens:      cell.InputTokens,
			CacheReadTokens:  cell.CacheReadTokens,
			CacheWriteTokens: cell.CacheWriteTokens,
			ReasoningTokens:  cell.ReasoningTokens,
			TTFTMsSum:        cell.TTFTMsSum,
			TTFTSamples:      cell.TTFTSamples,
		})
	}
	return rowsByBucket, coveredBuckets, nil
}

func countRebuildRows(rowsByBucket map[int64][]PBRStatsHourly) int64 {
	var total int64
	for _, rows := range rowsByBucket {
		total += int64(len(rows))
	}
	return total
}

// rewriteStatsBucket 重写一个小时的聚合桶：先删旧行，再按 500 行一批插入。
// 删除与各插入批各自提交，单次持锁时间有界；崩溃后水位不前进，下次重做该桶。
func rewriteStatsBucket(bucket int64, rows []PBRStatsHourly) error {
	if err := DB.Where("bucket_ts = ?", bucket).Delete(&PBRStatsHourly{}).Error; err != nil {
		return err
	}
	for start := 0; start < len(rows); start += pbrRebuildInsertBatch {
		end := start + pbrRebuildInsertBatch
		if end > len(rows) {
			end = len(rows)
		}
		if err := DB.CreateInBatches(rows[start:end], pbrRebuildInsertBatch).Error; err != nil {
			return err
		}
	}
	return nil
}

// clearRebuildOutbox 分批删除水位以内（含 log_id=0 历史行）的 outbox。
// 用带 LIMIT 的子查询分批，避免一次 DELETE 长时间占用唯一写连接。
func clearRebuildOutbox(maxLogID int64) error {
	for {
		res := DB.Exec(
			"DELETE FROM pbr_stats_outbox WHERE id IN ("+
				"SELECT id FROM pbr_stats_outbox WHERE log_id = 0 OR log_id <= ? LIMIT ?)",
			maxLogID, pbrRebuildOutboxBatch)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return nil
		}
	}
}

// boundaryBucketHasPrunedRows 判断边界小时桶的既有聚合是否包含已 prune 的明细。
//
// 每个参与聚合的日志会在多个维度各加 1；取任一维度的请求数都不可能超过
// 仍未 prune 的明细数。若既有聚合的最大维度请求数大于剩余明细数，说明桶里
// 有已删除明细贡献的计数，重算会把它们抹掉。
func boundaryBucketHasPrunedRows(bucket, maxLogID int64) (bool, error) {
	var rows []struct {
		GroupKind string
		Requests  int64
	}
	if err := DB.Model(&PBRStatsHourly{}).
		Select("group_kind, COALESCE(SUM(requests), 0) AS requests").
		Where("bucket_ts = ?", bucket).Group("group_kind").Scan(&rows).Error; err != nil {
		return false, err
	}
	var maxRequests int64
	for _, row := range rows {
		if row.Requests > maxRequests {
			maxRequests = row.Requests
		}
	}
	var remaining int64
	if err := DB.Model(&PBRRequestLog{}).
		Where("id <= ? AND ts >= ? AND ts < ? AND COALESCE(route_source, '') <> ?",
			maxLogID, bucket, bucket+3600, PBRRouteSourceTest).
		Count(&remaining).Error; err != nil {
		return false, err
	}
	return maxRequests > remaining, nil
}
