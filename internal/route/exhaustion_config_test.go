package route

import (
	"errors"
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/zzyyyds88/PowerBarRations/relaykit/types"
)

func apiErrorWithMessage(status int, message string) *types.NewAPIError {
	return types.NewError(errors.New(message), types.ErrorCode(""),
		types.ErrOptionWithStatusCode(status))
}

// routing-spec §4.1.4：模型不在上游套餐/清单里是 config_invalid，而不是
// 请求级 upstream_reject；403 的该标记必须优先于 hard_auth。
func TestClassifyConfigInvalid(t *testing.T) {
	cases := []struct {
		name   string
		status int
		msg    string
		want   ErrorKind
	}{
		{"套餐不含模型", http.StatusBadRequest, "Model hy4-flash-free isn't included in OpenCode Go.", KindConfigInvalid},
		{"model not found", http.StatusNotFound, "model not found: foo", KindConfigInvalid},
		{"403 模型不存在优先", http.StatusForbidden, "model foo is not included in your plan", KindConfigInvalid},
		{"中文不支持", http.StatusBadRequest, "该渠道不支持该模型", KindConfigInvalid},
		{"普通参数错误仍是拒绝", http.StatusBadRequest, "invalid_parameter: temperature", KindUpstreamReject},
		{"普通 403 仍是鉴权", http.StatusForbidden, "invalid api key", KindHardAuth},
		{"500 带 model not found 不算配置错误", http.StatusInternalServerError, "model not found", KindSoftTransient},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, Classify(apiErrorWithMessage(tc.status, tc.msg)))
		})
	}
}

// 中文欠费/额度文案必须归 hard_quota（关键词优先于 429 状态码），
// 否则会继续按 3s 节奏撞同一个已欠费账号。
func TestClassifyChineseQuotaMessage(t *testing.T) {
	err := apiErrorWithMessage(http.StatusTooManyRequests,
		"您的额度已用完，启用API消费或升级订阅可获得更高使用额度！")
	assert.Equal(t, KindHardQuota, Classify(err))
}

// config_invalid 写 reject_cooldown_seconds 冷却并记录原因，不计熔断分。
func TestRecordConfigInvalidCooldownAndReason(t *testing.T) {
	withFakeClock(t)
	resolved := testRoute(t, "lane-config-invalid", 1, 1)
	state := NewState(resolved)
	key := memberKeyOf(&resolved.Members[0])
	settings := DefaultCircuitSettings()

	state.Runtime.withLock(func() {
		state.Runtime.recordConfigInvalid(key, true, settings)
	})

	state.Runtime.withLock(func() {
		assert.Greater(t, state.Runtime.Cooldowns[key], nowMs(), "必须写冷却")
		assert.Equal(t, KindConfigInvalid, state.Runtime.CooldownReasons[key])
		circuit := state.Runtime.Circuits[key]
		require.NotNil(t, circuit)
		assert.Zero(t, circuit.Score, "配置错误不计熔断分")
		assert.Zero(t, circuit.ConsecutiveFailures)
		assert.Zero(t, circuit.RejectStreak)
	})

	health := state.Runtime.Health(resolved, settings)
	require.Len(t, health.Members, 1)
	require.NotNil(t, health.Members[0].CooldownUntil)
	require.NotNil(t, health.Members[0].CooldownReason)
	assert.Equal(t, KindConfigInvalid, *health.Members[0].CooldownReason)
}

// panic 只能覆写瞬态冷却：请求拒绝/配置错误/凭据失效造成的冷却不得被压着上。
func TestPanicSkipsNonTransientCooldownReason(t *testing.T) {
	withFakeClock(t)
	resolved := testRoute(t, "lane-panic-reason", 2, 1)
	state := NewState(resolved)
	keyA := memberKeyOf(&resolved.Members[0])
	keyB := memberKeyOf(&resolved.Members[1])

	state.Runtime.withLock(func() {
		state.Runtime.Cooldowns[keyA] = nowMs() + 30_000
		state.Runtime.CooldownReasons[keyA] = KindConfigInvalid
		state.Runtime.Cooldowns[keyB] = nowMs() + 60_000
		state.Runtime.CooldownReasons[keyB] = KindSoftTransient
	})
	member, _, ok := state.Next(nil)
	require.True(t, ok, "瞬态冷却成员应被 panic 选中")
	assert.Equal(t, "channel-b", member.Channel)

	// 另一个成员也变成非瞬态后，panic 不得再选人。
	state2 := NewState(testRoute(t, "lane-panic-reason-2", 2, 1))
	keyC := memberKeyOf(&state2.Route.Members[0])
	keyD := memberKeyOf(&state2.Route.Members[1])
	state2.Runtime.withLock(func() {
		state2.Runtime.Cooldowns[keyC] = nowMs() + 30_000
		state2.Runtime.CooldownReasons[keyC] = KindUpstreamReject
		state2.Runtime.Cooldowns[keyD] = nowMs() + 60_000
		state2.Runtime.CooldownReasons[keyD] = KindConfigInvalid
	})
	_, _, ok = state2.Next(nil)
	assert.False(t, ok, "全部是非瞬态冷却时 panic 不得选人")
}

// routing-spec §4.2 的耗尽证据：只有全部真实尝试都是 upstream_reject 且
// 没有运行态跳过，才允许透传最后一次 400。
func TestExhaustionEvidence(t *testing.T) {
	withFakeClock(t)

	t.Run("单成员全部拒绝", func(t *testing.T) {
		resolved := testRoute(t, "lane-exhaust-reject", 1, 1)
		state := NewState(resolved)
		_, _, ok := state.Next(nil)
		require.True(t, ok)
		reject := apiError(http.StatusBadRequest, types.ErrorCodeUpstreamReject, false)
		_, _, ok = state.Next(reject)
		require.False(t, ok)
		ex := state.Exhaustion()
		assert.True(t, ex.Attempted)
		assert.True(t, ex.RejectOnly)
		assert.False(t, ex.TransientSkipped)
	})

	t.Run("拒绝前有超时", func(t *testing.T) {
		resolved := testRoute(t, "lane-exhaust-timeout", 2, 1)
		state := NewState(resolved)
		_, _, ok := state.Next(nil)
		require.True(t, ok)
		timeout := apiError(http.StatusGatewayTimeout, types.ErrorCodeChannelResponseTimeExceeded, false)
		_, _, ok = state.Next(timeout)
		require.True(t, ok)
		reject := apiError(http.StatusBadRequest, types.ErrorCodeUpstreamReject, false)
		_, _, ok = state.Next(reject)
		require.False(t, ok)
		ex := state.Exhaustion()
		assert.True(t, ex.Attempted)
		assert.False(t, ex.RejectOnly, "出现 timeout 后不得透传最后一次 400")
	})

	t.Run("有成员因冷却被跳过", func(t *testing.T) {
		resolved := testRoute(t, "lane-exhaust-skip", 2, 1)
		state := NewState(resolved)
		skipped := memberKeyOf(&resolved.Members[0])
		state.Runtime.withLock(func() {
			state.Runtime.Cooldowns[skipped] = nowMs() + 60_000
			state.Runtime.CooldownReasons[skipped] = KindSoftTransient
		})
		member, _, ok := state.Next(nil)
		require.True(t, ok)
		assert.Equal(t, "channel-b", member.Channel)
		reject := apiError(http.StatusBadRequest, types.ErrorCodeUpstreamReject, false)
		_, _, ok = state.Next(reject)
		require.True(t, ok, "panic 会压着瞬态冷却再试被跳过的成员")
		_, _, ok = state.Next(reject)
		require.False(t, ok)
		ex := state.Exhaustion()
		assert.True(t, ex.Attempted)
		assert.True(t, ex.RejectOnly)
		assert.True(t, ex.TransientSkipped, "冷却跳过意味着这条腿没被试过")
	})
}

// routing-spec §8：请求级预算到期后不再启动新尝试，返回 504 request_timeout。
func TestRequestBudgetAbortsWith504(t *testing.T) {
	withFakeClock(t)
	resolved := testRoute(t, "lane-request-budget", 1, 5)
	state := NewState(resolved)
	_, _, ok := state.Next(nil)
	require.True(t, ok)

	state.mu.Lock()
	state.budgetDeadlineMs = nowMs() - 1
	state.mu.Unlock()

	soft := apiError(http.StatusInternalServerError, types.ErrorCodeDoRequestFailed, false)
	_, _, ok = state.Next(soft)
	require.False(t, ok)
	abort := state.AbortError()
	require.NotNil(t, abort)
	assert.Equal(t, http.StatusGatewayTimeout, abort.StatusCode)
	assert.Equal(t, types.ErrorCode(CodeRequestTimeout), abort.GetErrorCode())
	assert.Equal(t, KindRequestTimeout, Classify(abort))
	assert.True(t, state.Exhaustion().BudgetExhausted)
}

// 已提交后的失败不会再进 Next：收尾必须补记本次尝试，且不能与 Next 重复。
func TestRecordFinalFailureIsIdempotent(t *testing.T) {
	withFakeClock(t)
	resolved := testRoute(t, "lane-final-failure", 1, 2)
	state := NewState(resolved)
	_, _, ok := state.Next(nil)
	require.True(t, ok)

	timeout := apiError(http.StatusGatewayTimeout, types.ErrorCodeChannelResponseTimeExceeded, false)
	state.RecordFinalFailure(timeout)
	state.RecordFinalFailure(timeout)
	history := state.History()
	require.Len(t, history, 1, "收尾补记必须幂等")
	assert.Equal(t, "failed", history[0].Status)
	assert.Equal(t, KindTimeout, history[0].ErrorKind)

	// Next 已经记过的失败，收尾不得再补一条。
	state2 := NewState(testRoute(t, "lane-final-failure-2", 1, 2))
	_, _, ok = state2.Next(nil)
	require.True(t, ok)
	_, _, ok = state2.Next(timeout)
	require.False(t, ok)
	state2.RecordFinalFailure(timeout)
	require.Len(t, state2.History(), 1, "Next 已记录时不得重复")
}

// client_error 必须原样交回客户端，不能退化成 503（routing-spec §4.1）。
func TestClientErrorAbortsWithOriginalError(t *testing.T) {
	withFakeClock(t)
	resolved := testRoute(t, "lane-client-error-abort", 2, 1)
	state := NewState(resolved)
	_, _, ok := state.Next(nil)
	require.True(t, ok)
	clientErr := apiError(http.StatusBadRequest, types.ErrorCode(""), true)
	_, _, ok = state.Next(clientErr)
	require.False(t, ok)
	assert.Same(t, clientErr, state.AbortError())
}
