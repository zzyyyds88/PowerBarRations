package service

import (
	"context"
	"testing"
	"time"

	"github.com/zzyyyds88/PowerBarRations/model"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// 每日 log_cleanup 必须把 webhook 投递流水一并按保留期清掉（design-v1 §16.10），
// 否则告警噪声会无界增长。这里直接跑 handler，验证投递行被删、保留期内不动。
func TestLogCleanupTaskPrunesWebhookDeliveries(t *testing.T) {
	truncate(t)
	require.NoError(t, model.DB.Exec("DELETE FROM pbr_request_logs").Error)
	require.NoError(t, model.DB.Exec("DELETE FROM pbr_request_contexts").Error)
	require.NoError(t, model.DB.Exec("DELETE FROM webhook_deliveries").Error)

	old := time.Now().Add(-48 * time.Hour).Unix()
	fresh := time.Now().Add(-time.Hour).Unix()
	for i := 0; i < 3; i++ {
		require.NoError(t, model.DB.Create(&model.WebhookDelivery{
			Ts: old, Target: "t", EventType: "circuit_open", Status: "success",
		}).Error)
	}
	require.NoError(t, model.DB.Create(&model.WebhookDelivery{
		Ts: fresh, Target: "t", EventType: "circuit_open", Status: "success",
	}).Error)

	before := time.Now().Add(-24 * time.Hour).Unix()
	task, err := model.CreateSystemTask(model.SystemTaskTypeLogCleanup, LogCleanupPayload{
		TargetTimestamp: before,
		BatchSize:       logCleanupBatchSize,
	}, nil)
	require.NoError(t, err)
	claimed, ok, err := model.ClaimSystemTask(task.ID, model.SystemTaskTypeLogCleanup, "runner-test", time.Now().Add(time.Minute).Unix())
	require.NoError(t, err)
	require.True(t, ok)
	require.NotNil(t, claimed)

	runLogCleanupTask(context.Background(), claimed, "runner-test")

	finished, err := model.GetSystemTaskByTaskID(task.TaskID)
	require.NoError(t, err)
	require.NotNil(t, finished)
	assert.Equal(t, model.SystemTaskStatusSucceeded, finished.Status, "清理任务必须成功收尾")

	var remaining int64
	require.NoError(t, model.DB.Model(&model.WebhookDelivery{}).Count(&remaining).Error)
	assert.EqualValues(t, 1, remaining, "只删除超期投递流水，保留期内必须留下")
}
