package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/zzyyyds88/PowerBarRations/internal/apierr"
)

// 模型状态与渠道速度共用 groupedMetricRows：数据库故障必须返回 503
// stats_unavailable，不能渲染成 200 + 全 0（ADR 0016 D4）。
func TestStatsEndpointsFailClosedOnDBError(t *testing.T) {
	db := setupAPITestDB(t)
	gin.SetMode(gin.TestMode)

	sqlDB, err := db.DB()
	require.NoError(t, err)
	require.NoError(t, sqlDB.Close())

	for _, tc := range []struct {
		name    string
		path    string
		handler gin.HandlerFunc
	}{
		{"model-status", "/api/model-status", GetModelStatus},
		{"channel-speed", "/api/channel-speed", GetChannelSpeed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Request = httptest.NewRequest(http.MethodGet, tc.path, nil)
			tc.handler(c)

			require.Equal(t, http.StatusServiceUnavailable, rec.Code, rec.Body.String())
			var body struct {
				Error struct {
					Code string `json:"code"`
				} `json:"error"`
			}
			require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
			assert.Equal(t, apierr.CodeStatsUnavailable, body.Error.Code)
		})
	}
}
