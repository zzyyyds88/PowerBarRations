package api

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/zzyyyds88/PowerBarRations/common"
	"github.com/zzyyyds88/PowerBarRations/model"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// laneConfigResponseBody 只取 GET/PUT 响应里的 config（解析后的完整六键）。
type laneConfigResponseBody struct {
	Config model.LaneRelayConfig `json:"config"`
}

func getLaneConfigForTest(t *testing.T, name string) model.LaneRelayConfig {
	t.Helper()
	recorder := callAPI(t, http.MethodGet, "/api/v1/lanes/"+name, "", GetLane,
		gin.Params{{Key: "name", Value: name}})
	require.Equal(t, http.StatusOK, recorder.Code, recorder.Body.String())
	var resp laneConfigResponseBody
	require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &resp))
	return resp.Config
}

// config 是键级补丁：只传一个键不得把未传的键静默改成 0/默认值。
// 2026-11-27 生产实修实证：只改首事件超时把 member_retry_interval_seconds 改成了 0。
func TestPutLanePartialConfigPreservesAbsentKeys(t *testing.T) {
	db := setupAPITestDB(t)
	ch := &model.Channel{Name: "merge-ch", Type: 1, Key: "sk", Status: common.ChannelStatusEnabled, Group: "default", Models: "a-model"}
	require.NoError(t, db.Create(ch).Error)

	body := `{"config":{
		"member_max_attempts":4,
		"member_retry_interval_seconds":7,
		"member_non_stream_response_timeout_seconds":90,
		"member_stream_first_event_timeout_seconds":15,
		"member_cooldown_seconds":45,
		"member_affinity_seconds":30
	},"members":[{"channel":"merge-ch","model":"a-model","priority":1}]}`
	callAPI(t, http.MethodPut, "/api/v1/lanes/merge-lane", body, PutLane,
		gin.Params{{Key: "name", Value: "merge-lane"}})

	// 部分更新：只改首事件超时。
	recorder := callAPI(t, http.MethodPut, "/api/v1/lanes/merge-lane",
		`{"config":{"member_stream_first_event_timeout_seconds":120}}`, PutLane,
		gin.Params{{Key: "name", Value: "merge-lane"}})
	require.Equal(t, http.StatusOK, recorder.Code, recorder.Body.String())

	cfg := getLaneConfigForTest(t, "merge-lane")
	assert.EqualValues(t, 120, cfg.MemberStreamFirstEventTimeoutSeconds)
	assert.EqualValues(t, 4, cfg.MemberMaxAttempts, "缺席键必须保持原值")
	assert.EqualValues(t, 7, cfg.MemberRetryIntervalSeconds,
		"缺席的重试间隔不得被静默改成 0（生产实修踩坑点）")
	assert.EqualValues(t, 90, cfg.MemberNonStreamResponseTimeoutSeconds)
	assert.EqualValues(t, 45, cfg.MemberCooldownSeconds)
	assert.EqualValues(t, 30, cfg.MemberAffinitySeconds)

	// 成员链也必须保留（config 更新不触碰 members）。
	saved, err := model.GetLaneByName("merge-lane")
	require.NoError(t, err)
	require.Len(t, saved.Members, 1)
}

// 显式全量替换仍然有效：给出全部六键即整体覆盖。
func TestPutLaneFullConfigReplacesValues(t *testing.T) {
	db := setupAPITestDB(t)
	ch := &model.Channel{Name: "full-ch", Type: 1, Key: "sk", Status: common.ChannelStatusEnabled, Group: "default", Models: "a-model"}
	require.NoError(t, db.Create(ch).Error)

	callAPI(t, http.MethodPut, "/api/v1/lanes/full-lane", `{"members":[{"channel":"full-ch","model":"a-model","priority":1}]}`, PutLane,
		gin.Params{{Key: "name", Value: "full-lane"}})

	// 首次给出六键（此前缺席 = 默认值）。
	recorder := callAPI(t, http.MethodPut, "/api/v1/lanes/full-lane",
		`{"config":{
			"member_max_attempts":3,
			"member_retry_interval_seconds":0,
			"member_non_stream_response_timeout_seconds":61,
			"member_stream_first_event_timeout_seconds":62,
			"member_cooldown_seconds":63,
			"member_affinity_seconds":64
		}}`, PutLane, gin.Params{{Key: "name", Value: "full-lane"}})
	require.Equal(t, http.StatusOK, recorder.Code, recorder.Body.String())

	cfg := getLaneConfigForTest(t, "full-lane")
	assert.EqualValues(t, 3, cfg.MemberMaxAttempts)
	assert.EqualValues(t, 0, cfg.MemberRetryIntervalSeconds, "显式 0 必须被尊重（无重试间隔）")
	assert.EqualValues(t, 61, cfg.MemberNonStreamResponseTimeoutSeconds)
	assert.EqualValues(t, 62, cfg.MemberStreamFirstEventTimeoutSeconds)
	assert.EqualValues(t, 63, cfg.MemberCooldownSeconds)
	assert.EqualValues(t, 64, cfg.MemberAffinitySeconds)
}

// 合并后的整体值仍要过校验：负值/超上限/未知键一律 400，且不得写库。
func TestPutLaneMergedConfigRejectsInvalidValues(t *testing.T) {
	db := setupAPITestDB(t)
	ch := &model.Channel{Name: "bad-ch", Type: 1, Key: "sk", Status: common.ChannelStatusEnabled, Group: "default", Models: "a-model"}
	require.NoError(t, db.Create(ch).Error)

	callAPI(t, http.MethodPut, "/api/v1/lanes/bad-lane", `{"config":{"member_retry_interval_seconds":9},"members":[{"channel":"bad-ch","model":"a-model","priority":1}]}`, PutLane,
		gin.Params{{Key: "name", Value: "bad-lane"}})
	before := getLaneConfigForTest(t, "bad-lane")
	require.EqualValues(t, 9, before.MemberRetryIntervalSeconds)

	cases := []struct {
		name string
		body string
		path string
	}{
		{"negative", `{"config":{"member_cooldown_seconds":-1}}`, "member_cooldown_seconds"},
		{"over-limit", `{"config":{"member_max_attempts":11}}`, "member_max_attempts"},
		{"unknown-key", `{"config":{"member_cooldowns_seconds":30}}`, "member_cooldowns_seconds"},
	}
	for _, tc := range cases {
		recorder := callAPI(t, http.MethodPut, "/api/v1/lanes/bad-lane", tc.body, PutLane,
			gin.Params{{Key: "name", Value: "bad-lane"}})
		assert.Equalf(t, http.StatusBadRequest, recorder.Code, "%s: %s", tc.name, recorder.Body.String())
		assert.Containsf(t, recorder.Body.String(), tc.path, "%s 必须指出出错字段", tc.name)
	}

	// 失败请求不得改变已存配置。
	after := getLaneConfigForTest(t, "bad-lane")
	assert.Equal(t, before, after, "校验失败不得写库")
}
