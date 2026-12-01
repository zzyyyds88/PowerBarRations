package model

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// 投递流水按批清理：单次调用最多删 limit 行，循环直到删空。
func TestPruneWebhookDeliveriesBatchBefore(t *testing.T) {
	truncateTables(t)
	require.NoError(t, DB.Exec("DELETE FROM webhook_deliveries").Error)

	base := int64(1_700_000_000)
	for i := 0; i < 12; i++ {
		require.NoError(t, DB.Create(&WebhookDelivery{
			Ts: base + int64(i), Target: "t", EventType: "circuit_open", Status: "success",
		}).Error)
	}
	// 保留期内的一行不得被删。
	require.NoError(t, DB.Create(&WebhookDelivery{
		Ts: base + 10_000, Target: "t", EventType: "circuit_open", Status: "success",
	}).Error)

	first, err := PruneWebhookDeliveriesBatchBefore(context.Background(), base+1000, 5)
	require.NoError(t, err)
	assert.EqualValues(t, 5, first, "单批不得超过 limit")

	total := first
	for {
		n, err := PruneWebhookDeliveriesBatchBefore(context.Background(), base+1000, 5)
		require.NoError(t, err)
		if n == 0 {
			break
		}
		total += n
	}
	assert.EqualValues(t, 12, total)

	var remaining int64
	require.NoError(t, DB.Model(&WebhookDelivery{}).Count(&remaining).Error)
	assert.EqualValues(t, 1, remaining, "保留期内的投递记录不得删除")
}
