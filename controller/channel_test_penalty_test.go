package controller

import (
	"errors"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/zzyyyds88/PowerBarRations/internal/route"
	"github.com/zzyyyds88/PowerBarRations/model"
)

// 手动渠道测试成功必须与规范端点同语义：清除该渠道×上游模型在所有车道的
// 冷却/熔断（routing-spec §5.4）。生产上渠道页的“测试”按钮走本入口，若不清，
// 测试成功与实时路由的 open 状态会打架。
func TestClearChannelTestPenaltyOnSuccess(t *testing.T) {
	lane := "controller-channel-test-penalty"
	route.Default.Remove(lane)
	t.Cleanup(func() { route.Default.Remove(lane) })

	cfg := model.DefaultLaneRelayConfig()
	resolved := &model.ResolvedRoute{
		Model:  lane,
		Source: model.RouteSourceExplicit,
		Mode:   model.LaneModeFailover,
		Config: cfg,
		Members: []model.RouteMember{{
			ChannelId:      31,
			Channel:        "一枝春",
			ChannelEnabled: true,
			Model:          "deepseek-v4.1-flash",
			UpstreamModel:  "deepseek-v4.1-flash",
			Priority:       100,
			MemberId:       213,
		}},
	}
	require.NotNil(t, route.NewState(resolved))
	channel := &model.Channel{Id: 31, Name: "一枝春"}
	key := route.MemberKeyOf(&resolved.Members[0])
	now := time.Now().UnixMilli()

	seed := func() {
		runtime := route.Default.For(lane)
		runtime.Cooldowns[key] = now + 60_000
		runtime.Circuits[key] = &route.Circuit{
			State:               route.CircuitOpen,
			OpenUntil:           now + 30_000,
			ConsecutiveFailures: 4,
		}
	}
	health := func() route.MemberHealth {
		snapshot := route.Default.For(lane).Health(resolved, route.CurrentCircuitSettings())
		require.Len(t, snapshot.Members, 1)
		return snapshot.Members[0]
	}

	seed()
	generations := route.Default.GenerationSnapshot()
	cleared := clearChannelTestPenaltyOnSuccess(channel, testResult{upstreamModel: "deepseek-v4.1-flash"}, generations)
	assert.Equal(t, 1, cleared.Members, "成功测试必须清除该成员在所有车道的惩罚态")
	assert.Contains(t, cleared.Lanes, lane)
	after := health()
	assert.Equal(t, route.CircuitClosed, after.Circuit, "熔断必须回到 closed")
	assert.Nil(t, after.CooldownUntil, "冷却必须被清除")

	// 失败测试不得洗掉真实故障状态。
	seed()
	cleared = clearChannelTestPenaltyOnSuccess(channel, testResult{
		localErr:      errors.New("upstream failed"),
		upstreamModel: "deepseek-v4.1-flash",
	}, route.Default.GenerationSnapshot())
	assert.Zero(t, cleared.Members)
	assert.Equal(t, route.CircuitOpen, health().Circuit)
	assert.NotNil(t, health().CooldownUntil)

	// 测试期间发生 Reset/迁移（generation 不匹配）时必须放弃清理。
	seed()
	cleared = clearChannelTestPenaltyOnSuccess(channel, testResult{upstreamModel: "deepseek-v4.1-flash"}, map[string]uint64{})
	assert.Zero(t, cleared.Members, "generation 不匹配时不得写入旧测试结论")
	assert.Equal(t, route.CircuitOpen, health().Circuit)

	// 映射后的上游模型为空时没有任何可清理的键，不得 panic 或误清其他模型。
	seed()
	cleared = clearChannelTestPenaltyOnSuccess(channel, testResult{}, route.Default.GenerationSnapshot())
	assert.Zero(t, cleared.Members)
	assert.Equal(t, route.CircuitOpen, health().Circuit)
}
