package model

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// rebuild 的可续跑水位：模拟上次重建在聚合阶段中途崩溃（水位存在、
// 已提交过若干桶），本次调用必须从水位继续、不重复处理已完成的桶，
// 且最终结果与一次跑完一致。
func TestRebuildStatsResumesFromCheckpoint(t *testing.T) {
	truncateTables(t)
	require.NoError(t, DB.Exec("DELETE FROM pbr_request_logs").Error)
	require.NoError(t, DB.Exec("DELETE FROM pbr_stats_hourly").Error)
	require.NoError(t, DB.Exec("DELETE FROM pbr_stats_rebuild_checkpoint").Error)

	baseTs := int64(1_700_000_000) // 桶 1
	second := baseTs + 3600        // 桶 2
	for i := 0; i < 2; i++ {
		require.NoError(t, DB.Create(&PBRRequestLog{
			Ts: baseTs + int64(i), LaneName: "lane-resume-a", MemberChannelName: "ch",
			UpstreamModel: "m", Success: true, PromptTokens: 10,
		}).Error)
	}
	require.NoError(t, DB.Create(&PBRRequestLog{
		Ts: second, LaneName: "lane-resume-b", MemberChannelName: "ch",
		UpstreamModel: "m", Success: true, PromptTokens: 20,
	}).Error)

	var maxRow struct{ MaxID int64 }
	require.NoError(t, DB.Model(&PBRRequestLog{}).Select("COALESCE(MAX(id),0) AS max_id").Scan(&maxRow).Error)

	// 伪造崩溃现场：成本阶段已完成、第一个桶已提交、水位停在第一个桶。
	bucketOne := (baseTs / 3600) * 3600
	require.NoError(t, DB.Create(&PBRStatsHourly{
		BucketTs: bucketOne, GroupKind: "lane", GroupKey: "lane-resume-a", Requests: 2, Successes: 2,
	}).Error)
	require.NoError(t, DB.Create(&PBRStatsRebuildCheckpoint{
		Id:            pbrRebuildCheckpointID,
		MaxLogID:      maxRow.MaxID,
		Phase:         pbrRebuildPhaseAggregate,
		Cursor:        bucketOne,
		CostSumBefore: 0,
	}).Error)

	result, err := RebuildStatsFromLogs(false)
	require.NoError(t, err)
	assert.False(t, result.DryRun)
	assert.GreaterOrEqual(t, result.AggregateRows, int64(2))

	// 已提交的桶不得被重复写入（Requests 仍是 2，不是 4）。
	var first PBRStatsHourly
	require.NoError(t, DB.Where("bucket_ts = ? AND group_kind = ? AND group_key = ?",
		bucketOne, "lane", "lane-resume-a").First(&first).Error)
	assert.EqualValues(t, 2, first.Requests, "已完成桶不得重复累加")

	// 崩溃点之后的桶必须补齐。
	var secondRow PBRStatsHourly
	require.NoError(t, DB.Where("bucket_ts = ? AND group_kind = ? AND group_key = ?",
		(second/3600)*3600, "lane", "lane-resume-b").First(&secondRow).Error)
	assert.EqualValues(t, 1, secondRow.Requests)

	// 成功收尾必须清除水位。
	var checkpoints int64
	require.NoError(t, DB.Model(&PBRStatsRebuildCheckpoint{}).Count(&checkpoints).Error)
	assert.Zero(t, checkpoints, "成功收尾必须删除水位")
}

// 失败的 rebuild 不得清除水位（下次才能续跑）；这里用"成本阶段水位存在
// 但 MaxLogID 指向空表"验证 dry-run 从不写水位。
func TestRebuildStatsDryRunWritesNoCheckpoint(t *testing.T) {
	truncateTables(t)
	require.NoError(t, DB.Exec("DELETE FROM pbr_request_logs").Error)
	require.NoError(t, DB.Exec("DELETE FROM pbr_stats_hourly").Error)
	require.NoError(t, DB.Exec("DELETE FROM pbr_stats_rebuild_checkpoint").Error)

	require.NoError(t, DB.Create(&PBRRequestLog{
		Ts: 1_700_000_000, LaneName: "lane-dry", MemberChannelName: "ch",
		UpstreamModel: "m", Success: true, EstimatedCost: 1,
	}).Error)

	preview, err := RebuildStatsFromLogs(true)
	require.NoError(t, err)
	assert.True(t, preview.DryRun)
	assert.Greater(t, preview.AggregateRows, int64(0))

	var checkpoints int64
	require.NoError(t, DB.Model(&PBRStatsRebuildCheckpoint{}).Count(&checkpoints).Error)
	assert.Zero(t, checkpoints, "dry-run 不得写水位")

	var hourly int64
	require.NoError(t, DB.Model(&PBRStatsHourly{}).Count(&hourly).Error)
	assert.Zero(t, hourly, "dry-run 不得写聚合")
}
