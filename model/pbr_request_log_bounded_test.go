package model

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// 分位样本有硬上限：窗口内样本远超 channelLatencySampleCap 时，只读最近
// Cap 条，不把整窗口 Pluck 进内存（M5 查询边界）。
func TestChannelLatencyStatsSampleIsBounded(t *testing.T) {
	truncateTables(t)
	require.NoError(t, DB.Exec("DELETE FROM pbr_request_logs").Error)

	const channel = "ch-bounded"
	// 先写入一批"很慢"的旧样本（Cap 之外），再写 Cap 条"很快"的新样本。
	// 若查询无界，旧样本会把 p50 拉到慢值；有界时 p50 只由新样本决定。
	baseTs := int64(1_700_000_000)
	total := channelLatencySampleCap + 200
	for i := 0; i < total; i++ {
		totalMs := int64(10)
		if i < 200 {
			totalMs = 60_000 // 旧样本：1 分钟
		}
		require.NoError(t, DB.Create(&PBRRequestLog{
			Ts:                baseTs + int64(i),
			MemberChannelName: channel,
			Success:           true,
			TotalMs:           totalMs,
		}).Error)
	}

	p50, p95, _, err := ChannelLatencyStats(channel, 0, 0)
	require.NoError(t, err)
	assert.EqualValues(t, 10, p50, "只应统计最近 Cap 条快速样本，旧慢样本必须被排除")
	assert.EqualValues(t, 10, p95)
}

// 成功样本 <5 时分位按契约返回 0。
func TestChannelLatencyStatsNeedsFiveSamples(t *testing.T) {
	truncateTables(t)
	require.NoError(t, DB.Exec("DELETE FROM pbr_request_logs").Error)

	for i := 0; i < 4; i++ {
		require.NoError(t, DB.Create(&PBRRequestLog{
			Ts:                int64(1_700_000_000 + i),
			MemberChannelName: "ch-few",
			Success:           true,
			TotalMs:           123,
		}).Error)
	}
	p50, p95, _, err := ChannelLatencyStats("ch-few", 0, 0)
	require.NoError(t, err)
	assert.Zero(t, p50)
	assert.Zero(t, p95)
}
