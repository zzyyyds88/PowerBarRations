package route

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// last_attempt_at：成员最近一次被选路选中、开始向上游发起请求的时间。
// 它只投影"选中"这一事实，不代表本次尝试的结果。

// 从未尝试时 LastAttemptAt 为 nil；被选中后给出可解析的 RFC3339 时间。
func TestHealthLastAttemptAtProjection(t *testing.T) {
	withFakeClock(t)
	resolved := testRoute(t, "lane-last-attempt", 2, 1)
	state := NewState(resolved)

	// 从未选中：所有成员都是 null，且 JSON 字段名必须是 last_attempt_at。
	snapshot := state.Runtime.Health(resolved, CurrentCircuitSettings())
	require.Len(t, snapshot.Members, 2)
	for _, item := range snapshot.Members {
		assert.Nil(t, item.LastAttemptAt, "从未尝试的成员 last_attempt_at 必须为 null")
	}
	payload, err := json.Marshal(snapshot)
	require.NoError(t, err)
	assert.Contains(t, string(payload), "\"last_attempt_at\":null")

	member, _, ok := state.Next(nil)
	require.True(t, ok)
	require.NotNil(t, member)
	attemptedKey := memberKeyOf(member)

	snapshot = state.Runtime.Health(resolved, CurrentCircuitSettings())
	found := false
	for i := range resolved.Members {
		item := snapshot.Members[i]
		if memberKeyOf(&resolved.Members[i]) != attemptedKey {
			assert.Nil(t, item.LastAttemptAt, "未被选中的成员 last_attempt_at 仍为 null")
			continue
		}
		found = true
		require.NotNil(t, item.LastAttemptAt, "被选中的成员必须给出 last_attempt_at")
		parsed, err := time.Parse(time.RFC3339, *item.LastAttemptAt)
		require.NoError(t, err, "last_attempt_at 必须是 RFC3339")
		// RFC3339 秒级精度：夹具时钟落在整秒，截断后仍应等于选中时刻。
		assert.Equal(t, nowMs()/1000*1000, parsed.UnixMilli())
		assert.Equal(t, time.UTC, parsed.Location())
	}
	require.True(t, found, "被选中的成员必须出现在健康快照里")
}

// Reset 必须清空 LastAttempt（与其他运行态同生命周期）。
func TestResetClearsLastAttempt(t *testing.T) {
	withFakeClock(t)
	resolved := testRoute(t, "lane-last-attempt-reset", 1, 1)
	state := NewState(resolved)

	_, _, ok := state.Next(nil)
	require.True(t, ok)
	state.Runtime.withLock(func() {
		require.NotEmpty(t, state.Runtime.LastAttempt)
	})

	state.Runtime.Reset()

	state.Runtime.withLock(func() {
		assert.Empty(t, state.Runtime.LastAttempt, "Reset 后 LastAttempt 必须清空")
	})
}

// PruneStaleState 必须删除已不在成员链里的 LastAttempt 条目，保留仍在链里的。
func TestPruneStaleStateDropsLastAttempt(t *testing.T) {
	withFakeClock(t)
	runtime := freshRuntime(t, "lane-last-attempt-prune")
	staleKey := testMemberKey("30:model-z#1")
	validKey := testMemberKey("30:model-z#2")

	// 首次观测只登记成员集合，不清理。
	runtime.PruneStaleState(map[MemberKey]bool{staleKey: true}, 1)
	runtime.withLock(func() {
		runtime.LastAttempt[staleKey] = nowMs()
		runtime.LastAttempt[validKey] = nowMs() - 1_000
	})

	// 成员集合真正变化（版本前进且签名不同）后执行清理。
	runtime.PruneStaleState(map[MemberKey]bool{validKey: true}, 2)

	runtime.withLock(func() {
		_, staleKept := runtime.LastAttempt[staleKey]
		assert.False(t, staleKept, "不在成员链里的 LastAttempt 必须被清理")
		_, validKept := runtime.LastAttempt[validKey]
		assert.True(t, validKept, "仍在成员链里的 LastAttempt 必须保留")
	})
}
