package api

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/zzyyyds88/PowerBarRations/common"
	"github.com/zzyyyds88/PowerBarRations/model"
)

// PUT /api/lanes/order：整体重排车道展示顺序（api-spec §5.7）。
// 只影响管理面排列，不参与选路；dry-run 只校验不落库。

func TestReorderLanesEndpoint(t *testing.T) {
	db := setupAPITestDB(t)
	ch := &model.Channel{Name: "ord-ch", Type: 1, Key: "sk", Status: common.ChannelStatusEnabled, Group: "default", Models: "m"}
	require.NoError(t, db.Create(ch).Error)
	for _, name := range []string{"ord-a", "ord-b", "ord-c"} {
		require.NoError(t, model.UpsertLane(&model.Lane{
			Name: name, Enabled: true, Mode: model.LaneModeFailover,
			Members: []model.LaneMember{{ChannelId: ch.Id, Priority: 1, Model: "m"}},
		}))
	}

	// dry-run：只校验，不落库。
	rec := callAPI(t, http.MethodPut, "/api/v1/lanes/order?dry_run=true",
		`{"names":["ord-c","ord-a","ord-b"]}`, ReorderLanes, nil)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"dry_run":true`)

	rec = callAPI(t, http.MethodGet, "/api/v1/lane-summaries", "", ListLaneSummaries, nil)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var payload struct {
		Items []struct {
			Name     string `json:"name"`
			Priority int    `json:"priority"`
		} `json:"items"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &payload))
	require.Len(t, payload.Items, 3)
	for _, item := range payload.Items {
		assert.Equal(t, 0, item.Priority, "dry-run 不得写 priority")
	}
	// 实跑：按数组顺序写 N..1。
	rec = callAPI(t, http.MethodPut, "/api/v1/lanes/order",
		`{"names":["ord-c","ord-a","ord-b"]}`, ReorderLanes, nil)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"changed":3`)

	rec = callAPI(t, http.MethodGet, "/api/v1/lane-summaries", "", ListLaneSummaries, nil)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &payload))
	require.Len(t, payload.Items, 3)
	assert.Equal(t, []string{"ord-c", "ord-a", "ord-b"},
		[]string{payload.Items[0].Name, payload.Items[1].Name, payload.Items[2].Name})
	assert.Equal(t, []int{3, 2, 1},
		[]int{payload.Items[0].Priority, payload.Items[1].Priority, payload.Items[2].Priority})

	// 缺名 / 重名 / 未知名 → 400 validation_failed，且不写库。
	for _, body := range []string{
		`{"names":["ord-c","ord-a"]}`,
		`{"names":["ord-c","ord-a","ord-a"]}`,
		`{"names":["ord-c","ord-a","ord-unknown"]}`,
		`{"names":[]}`,
	} {
		rec = callAPI(t, http.MethodPut, "/api/v1/lanes/order", body, ReorderLanes, nil)
		assert.Equal(t, http.StatusBadRequest, rec.Code, body)
		assert.Contains(t, rec.Body.String(), "validation_failed")
	}
}

// 车道名是寻址键：等于静态段（order）时必须 400 reserved_name，
// 否则 PUT /lanes/order 永远命中重排端点，该车道再也改不了。
func TestPutLaneRejectsReservedName(t *testing.T) {
	setupAPITestDB(t)
	SetReservedSegmentsFromRoutes([]gin.RouteInfo{
		{Method: http.MethodPut, Path: "/api/v1/lanes/order"},
		{Method: http.MethodPost, Path: "/api/v1/lanes/cleanup-members"},
		{Method: http.MethodPut, Path: "/api/v1/lanes/:name"},
	})
	t.Cleanup(func() { SetReservedSegmentsFromRoutes(nil) })

	rec := callAPI(t, http.MethodPut, "/api/v1/lanes/order",
		`{"mode":"failover","members":[]}`, PutLane, gin.Params{{Key: "name", Value: "order"}})
	assert.Equal(t, http.StatusBadRequest, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), "reserved_name")
}
