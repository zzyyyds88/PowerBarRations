package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/zzyyyds88/PowerBarRations/internal/apierr"
	"github.com/zzyyyds88/PowerBarRations/internal/apiresp"
	"github.com/zzyyyds88/PowerBarRations/internal/netguard"
	"github.com/zzyyyds88/PowerBarRations/model"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// M4 管理面加固的契约测试。

// /api/version 免鉴权但不得回显数据库路径（M4 T4.1）。
func TestVersionOmitsDBPath(t *testing.T) {
	gin.SetMode(gin.TestMode)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/version", nil)

	Version(c)
	require.Equal(t, http.StatusOK, rec.Code)

	var body map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.NotContains(t, body, "db_path", "版本端点不得回显数据库路径")
	for _, key := range []string{"version", "build_time", "uptime_seconds", "api"} {
		assert.Contains(t, body, key)
	}
}

// /api/status 只暴露公开白名单字段（M4 T4.1/T4.2：内部地址与模块清单不公开）。
func TestPublicStatusWhitelist(t *testing.T) {
	gin.SetMode(gin.TestMode)
	full := map[string]any{
		// 公开字段
		"version": "1.0.0", "system_name": "PBR", "logo": "/logo.png", "footer_html": "<p/>",
		"docs_link": "/doc", "HeaderNavModules": `{"home":true}`, "chats": []any{},
		"quota_per_unit": 1.0, "display_in_currency": false, "quota_display_type": "TOKENS",
		"custom_currency_symbol": "¤", "custom_currency_exchange_rate": 1.0, "usd_exchange_rate": 1.0,
		"user_agreement_enabled": true, "privacy_policy_enabled": false,
		// 敏感字段（必须被裁掉）
		"server_address": "http://10.0.0.5:3000", "SidebarModulesAdmin": `{"k":1}`,
		"start_time": 1, "theme": "default", "setup": false,
		"self_use_mode_enabled": true, "enable_batch_update": false,
		"default_collapse_sidebar": false, "price": 1.0,
	}
	base := apiresp.Base{Success: true}
	raw, err := json.Marshal(full)
	require.NoError(t, err)
	base.Data = raw

	out, ok := PublicStatusSuccess(nil, base).(gin.H)
	require.True(t, ok)
	for _, key := range publicStatusFields {
		if _, exists := full[key]; exists {
			assert.Contains(t, out, key, "公开字段 %s 必须保留", key)
		}
	}
	for _, key := range []string{"server_address", "SidebarModulesAdmin", "start_time", "theme",
		"setup", "self_use_mode_enabled", "enable_batch_update", "default_collapse_sidebar", "price"} {
		assert.NotContains(t, out, key, "敏感字段 %s 不得出现在公开面", key)
	}
}

// 保留名黑名单由路由表派生；渠道名等于静态段时返回 400 reserved_name（M4 T4.3）。
func TestChannelNameRejectsReservedSegments(t *testing.T) {
	setupAPITestDB(t)
	// 模拟 SetPBRRouter 的派生调用（真实注册集合在 router 包的守卫测试里覆盖）。
	SetReservedSegmentsFromRoutes([]gin.RouteInfo{
		{Method: http.MethodGet, Path: "/api/v1/channels/status"},
		{Method: http.MethodGet, Path: "/api/v1/channels/export"},
		{Method: http.MethodDelete, Path: "/api/v1/channels/disabled"},
		{Method: http.MethodGet, Path: "/api/v1/channels/:name"},
		{Method: http.MethodPost, Path: "/api/v1/channels/batch/fetch-models"},
		{Method: http.MethodGet, Path: "/api/v1/keys/export"},
		{Method: http.MethodPut, Path: "/api/v1/member-groups/order"},
	})
	t.Cleanup(func() { SetReservedSegmentsFromRoutes(nil) })

	for _, reserved := range []string{"status", "export", "disabled", "batch"} {
		assert.True(t, IsReservedResourceName(resourceChannels, reserved), "%s 应被判为保留名", reserved)
		assert.True(t, IsReservedResourceName(resourceChannels, strings.ToUpper(reserved)), "保留名判定应大小写不敏感")
	}
	assert.False(t, IsReservedResourceName(resourceChannels, "my-channel"))

	// 建渠道时命中保留名 → 400 reserved_name，且未落库。
	payload := &channelPayload{Type: strPtr("openai"), BaseURL: strPtr("https://up.example/v1")}
	_, apiErr := buildChannel("disabled", nil, payload, true)
	require.NotNil(t, apiErr, "渠道名 disabled 必须被拒绝")
	assert.Equal(t, apierr.CodeReservedName, apiErr.code)
	assert.Equal(t, http.StatusBadRequest, apiErr.status)

	assert.True(t, IsReservedResourceName(resourceKeys, "export"))
	assert.True(t, IsReservedResourceName(resourceMemberGroups, "order"))
}

// /api/status/test：DB 正常 → 200 ok + http_stats；DB 不可用 → 503 stats_unavailable。
func TestTestStatusContract(t *testing.T) {
	db := setupAPITestDB(t)
	gin.SetMode(gin.TestMode)

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/status/test", nil)
	TestStatus(c)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var ok map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &ok))
	assert.Equal(t, "ok", ok["status"])
	assert.Contains(t, ok, "http_stats")

	// 关闭底层连接模拟 DB 故障。
	sqlDB, err := db.DB()
	require.NoError(t, err)
	require.NoError(t, sqlDB.Close())

	rec = httptest.NewRecorder()
	c, _ = gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/status/test", nil)
	TestStatus(c)
	require.Equal(t, http.StatusServiceUnavailable, rec.Code, rec.Body.String())
	var fail struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &fail))
	assert.Equal(t, apierr.CodeStatsUnavailable, fail.Error.Code)
}

// 系统任务不存在 → 404 task_not_found（M4 T4.5）。
func TestGetSystemTaskByIDNotFound(t *testing.T) {
	db := setupAPITestDB(t)
	require.NoError(t, db.AutoMigrate(&model.SystemTask{}))
	gin.SetMode(gin.TestMode)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Params = gin.Params{{Key: "id", Value: "does-not-exist"}}
	c.Request = httptest.NewRequest(http.MethodGet, "/api/v1/system-tasks/does-not-exist", nil)

	GetSystemTaskByID(c)
	require.Equal(t, http.StatusNotFound, rec.Code, rec.Body.String())
	var body struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.Equal(t, apierr.CodeTaskNotFound, body.Error.Code)
}

// 渠道 base_url / proxy 的 SSRF 校验（M4 T4.2）：默认拒绝内网，显式选项放行。
func TestChannelOutboundAddressSSRFGuard(t *testing.T) {
	setupImportTestDB(t)
	require.NoError(t, setAllowPrivate(false))
	t.Cleanup(func() { require.NoError(t, setAllowPrivate(false)) })

	cases := []struct {
		name     string
		baseURL  string
		proxy    string
		wantCode string // 空 = 通过
	}{
		{"公网 base_url", "https://api.example.com/v1", "", ""},
		{"loopback base_url", "http://127.0.0.1:8000/v1", "", apierr.CodeInvalidBaseURL},
		{"RFC1918 base_url", "http://192.168.1.9/v1", "", apierr.CodeInvalidBaseURL},
		{"云元数据 base_url", "http://169.254.169.254/latest", "", apierr.CodeInvalidBaseURL},
		{"非 http scheme", "ftp://api.example.com/v1", "", apierr.CodeInvalidBaseURL},
		{"loopback proxy", "https://api.example.com/v1", "http://127.0.0.1:8888", apierr.CodeInvalidProxyURL},
		{"公网 proxy", "https://api.example.com/v1", "http://proxy.example.com:3128", ""},
	}
	for _, tc := range cases {
		payload := &channelPayload{Type: strPtr("openai")}
		if tc.baseURL != "" {
			payload.BaseURL = strPtr(tc.baseURL)
		}
		if tc.proxy != "" {
			payload.Proxy = strPtr(tc.proxy)
		}
		_, apiErr := buildChannel("ch-"+tc.name, nil, payload, true)
		if tc.wantCode == "" {
			assert.Nil(t, apiErr, tc.name)
			continue
		}
		require.NotNil(t, apiErr, tc.name)
		assert.Equal(t, tc.wantCode, apiErr.code, tc.name)
		assert.Equal(t, http.StatusBadRequest, apiErr.status, tc.name)
	}

	// 显式放行内网目标后，loopback 渠道可以写入。
	require.NoError(t, setAllowPrivate(true))
	payload := &channelPayload{Type: strPtr("openai"), BaseURL: strPtr("http://127.0.0.1:8000/v1")}
	_, apiErr := buildChannel("ch-local", nil, payload, true)
	assert.Nil(t, apiErr, "allow_private_upstream=true 时必须放行 loopback 上游")
}

func setAllowPrivate(allow bool) error {
	value := "false"
	if allow {
		value = "true"
	}
	return model.UpdateOption(netguard.OptionAllowPrivateUpstream, value)
}
