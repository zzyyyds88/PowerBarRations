package model

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestParseLaneRelayConfigERejectsInvalidValues(t *testing.T) {
	_, err := ParseLaneRelayConfigE(`{"member_max_attempts":-1}`)
	require.NotNil(t, err)
	assert.Equal(t, "invalid_lane_config", err.Code)
	assert.Equal(t, "member_max_attempts", err.Path)

	_, err = ParseLaneRelayConfigE(`{`)
	require.NotNil(t, err)
	assert.Equal(t, "invalid_lane_config", err.Code)
}

func TestParseLaneRelayOverridesERejectsInvalidValues(t *testing.T) {
	_, err := ParseLaneRelayOverridesE(`{"member_cooldown_seconds":-2}`)
	require.NotNil(t, err)
	assert.Equal(t, "invalid_lane_config", err.Code)
	assert.Equal(t, "member_cooldown_seconds", err.Path)

	_, err = ParseLaneRelayOverridesE(`{"member_cooldown_seconds":null}`)
	require.NotNil(t, err, "显式 null 不得被当成 0/默认值")
	assert.Equal(t, "member_cooldown_seconds", err.Path)
}

// MergeLaneRelayConfigE 是 config 键级补丁的单一实现：缺席键保留原值，
// 显式键覆盖；未知键与非法值拒绝。2026-11-27 生产实修的直接回归。
func TestMergeLaneRelayConfigE(t *testing.T) {
	base := `{"member_max_attempts":4,"member_retry_interval_seconds":7,` +
		`"member_non_stream_response_timeout_seconds":90,` +
		`"member_stream_first_event_timeout_seconds":15,` +
		`"member_cooldown_seconds":45,"member_affinity_seconds":30}`

	merged, err := MergeLaneRelayConfigE(base, `{"member_stream_first_event_timeout_seconds":120}`)
	require.Nil(t, err)
	cfg := ParseLaneRelayConfig(merged)
	assert.EqualValues(t, 120, cfg.MemberStreamFirstEventTimeoutSeconds)
	assert.EqualValues(t, 4, cfg.MemberMaxAttempts, "缺席键保留原值")
	assert.EqualValues(t, 7, cfg.MemberRetryIntervalSeconds, "缺席的重试间隔不得被改成 0")
	assert.EqualValues(t, 90, cfg.MemberNonStreamResponseTimeoutSeconds)
	assert.EqualValues(t, 45, cfg.MemberCooldownSeconds)
	assert.EqualValues(t, 30, cfg.MemberAffinitySeconds)

	// 显式 0 必须保留（retry interval / affinity 的合法值）。
	merged, err = MergeLaneRelayConfigE(base, `{"member_retry_interval_seconds":0}`)
	require.Nil(t, err)
	assert.EqualValues(t, 0, ParseLaneRelayConfig(merged).MemberRetryIntervalSeconds)

	// 空 patch / 空 base。
	merged, err = MergeLaneRelayConfigE(base, `{}`)
	require.Nil(t, err)
	assert.EqualValues(t, 7, ParseLaneRelayConfig(merged).MemberRetryIntervalSeconds)
	merged, err = MergeLaneRelayConfigE("", `{"member_cooldown_seconds":12}`)
	require.Nil(t, err)
	assert.EqualValues(t, 12, ParseLaneRelayConfig(merged).MemberCooldownSeconds)

	// 未知键必须拒绝，不能静默变成"没配"。
	_, err = MergeLaneRelayConfigE(base, `{"member_cooldown_second":12}`)
	require.NotNil(t, err)
	assert.Equal(t, "member_cooldown_second", err.Path)

	// 合并后的整体值仍需过范围校验。
	_, err = MergeLaneRelayConfigE(base, `{"member_max_attempts":11}`)
	require.NotNil(t, err)
	assert.Equal(t, "member_max_attempts", err.Path)

	// 存量坏 base 不能静默洗白。
	_, err = MergeLaneRelayConfigE(`{`, `{"member_cooldown_seconds":12}`)
	require.NotNil(t, err)
	assert.Equal(t, "invalid_lane_config", err.Code)
}

func TestEffectiveConfigEPropagatesMemberOverrideError(t *testing.T) {
	route := &ResolvedRoute{Config: DefaultLaneRelayConfig()}
	member := &RouteMember{Overrides: `{"member_retry_interval_seconds":-1}`}
	_, err := route.EffectiveConfigE(member)
	require.NotNil(t, err)
	assert.Equal(t, "member_retry_interval_seconds", err.Path)
}
