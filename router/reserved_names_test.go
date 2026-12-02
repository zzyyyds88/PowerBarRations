package router

import (
	"net/http"
	"sort"
	"testing"

	"github.com/zzyyyds88/PowerBarRations/internal/api"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// M4 T4.3 守卫：保留名黑名单必须来自**实际注册路由表**，而不是手写清单。
//
// 回归背景：渠道/密钥/成员组都按名寻址，名称等于静态段时静态路由优先命中，
// 对象无法按名访问。典型故障是渠道名 `disabled` 时 `DELETE /api/channels/disabled`
// 变成批量删除。这里断言 SetPBRRouter 之后派生结果覆盖所有静态段。
func TestReservedSegmentsDerivedFromRegisteredRoutes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	SetPBRRouter(engine)

	// 从注册路由里独立算一遍静态段（不复用生产派生函数），再与生产结果对齐。
	want := map[string]map[string]bool{
		"channels":      {},
		"keys":          {},
		"lanes":         {},
		"member-groups": {},
	}
	const prefix = "/api/v1/"
	for _, info := range engine.Routes() {
		if len(info.Path) <= len(prefix) || info.Path[:len(prefix)] != prefix {
			continue
		}
		rest := info.Path[len(prefix):]
		for resource := range want {
			remainder, ok := cutPrefix(rest, resource+"/")
			if !ok {
				continue
			}
			for _, segment := range splitPath(remainder) {
				if segment == "" || segment[0] == ':' || segment[0] == '*' {
					continue
				}
				want[resource][segment] = true
			}
			break
		}
	}

	for resource, segments := range want {
		got := api.ReservedSegmentsForTest(resource)
		expected := make([]string, 0, len(segments))
		for segment := range segments {
			expected = append(expected, segment)
		}
		sort.Strings(expected)
		assert.Equal(t, expected, got, "%s 的保留段必须与已注册静态路由一一对应", resource)
		require.NotEmpty(t, got, "%s 至少应有一个静态段（status/export 等）", resource)
	}
}

// 保留名必须包含任务点名的那些段（防止派生逻辑退化后静默放行）。
func TestReservedSegmentsIncludeKnownStaticRoutes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	SetPBRRouter(engine)

	channelReserved := api.ReservedSegmentsForTest("channels")
	for _, segment := range []string{"status", "export", "disabled", "by-tag", "batch"} {
		assert.Contains(t, channelReserved, segment, "渠道保留名必须含 %s", segment)
	}
	assert.Contains(t, api.ReservedSegmentsForTest("keys"), "export")
	assert.Contains(t, api.ReservedSegmentsForTest("keys"), "rotate")
	assert.Contains(t, api.ReservedSegmentsForTest("member-groups"), "order")
}

// 直接路由级验证：`DELETE /api/channels/disabled` 命中批量端点（静态段优先），
// 因此同名渠道必须**无法创建**——这就是把"劫持"转成写入期拒绝的契约。
func TestDeleteDisabledRouteIsNotShadowedByChannelName(t *testing.T) {
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	SetPBRRouter(engine)

	var matchedPath string
	for _, info := range engine.Routes() {
		if info.Method == http.MethodDelete && info.Path == "/api/v1/channels/disabled" {
			matchedPath = info.Path
		}
	}
	require.Equal(t, "/api/v1/channels/disabled", matchedPath,
		"批量删除端点必须注册为静态段（gin 静态优先于 :name）")

	// 该名称在写入期被保留名校验拒绝，渠道不可能以 disabled 命名，
	// 因而"按名删除 disabled 渠道"这条歧义路径不存在。
	assert.True(t, api.IsReservedResourceName("channels", "disabled"))
	assert.False(t, api.IsReservedResourceName("channels", "disabled-2"))

	// `:name` 分支仍注册（用于其他渠道），静态段与参数段共存时 gin 静态优先
	// （该语义由 router 的既有路由测试与本次 probe 验证固化）。
	var hasNameRoute bool
	for _, info := range engine.Routes() {
		if info.Method == http.MethodDelete && info.Path == "/api/v1/channels/:name" {
			hasNameRoute = true
		}
	}
	assert.True(t, hasNameRoute, "按名删除端点必须保留")
}

// 小工具：避免在测试里引入 strings（与生产派生逻辑保持独立实现）。
func cutPrefix(s, prefix string) (string, bool) {
	if len(s) < len(prefix) || s[:len(prefix)] != prefix {
		return s, false
	}
	return s[len(prefix):], true
}

func splitPath(s string) []string {
	out := []string{}
	current := ""
	for _, r := range s {
		if r == '/' {
			out = append(out, current)
			current = ""
			continue
		}
		current += string(r)
	}
	out = append(out, current)
	return out
}