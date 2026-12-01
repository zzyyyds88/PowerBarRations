package middleware

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/zzyyyds88/PowerBarRations/constant"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
)

// 非模型面请求体上限：超过上限必须 413，上限内必须放行且体可读。
func TestAnonymousRequestBodyLimitRejectsOversizedBody(t *testing.T) {
	gin.SetMode(gin.TestMode)
	original := constant.AnonymousRequestBodyLimitKB
	constant.AnonymousRequestBodyLimitKB = 1 // 1KB，便于测试
	t.Cleanup(func() { constant.AnonymousRequestBodyLimitKB = original })

	engine := gin.New()
	engine.Use(AnonymousRequestBodyLimit())
	engine.POST("/api/setup", func(c *gin.Context) {
		body, err := c.GetRawData()
		if err != nil || len(body) != 1024 {
			c.AbortWithStatus(http.StatusInternalServerError)
			return
		}
		c.Status(http.StatusOK)
	})

	small := httptest.NewRecorder()
	engine.ServeHTTP(small, httptest.NewRequest(http.MethodPost, "/api/setup",
		strings.NewReader(strings.Repeat("a", 1024))))
	require.Equal(t, http.StatusOK, small.Code, "limit 以内的请求必须放行")

	large := httptest.NewRecorder()
	engine.ServeHTTP(large, httptest.NewRequest(http.MethodPost, "/api/setup",
		strings.NewReader(strings.Repeat("a", 4096))))
	require.Equal(t, http.StatusRequestEntityTooLarge, large.Code, "超过上限必须 413")
	// M4：413 必须带稳定错误体 payload_too_large，而不是空响应。
	require.Contains(t, large.Body.String(), `"code":"payload_too_large"`, large.Body.String())
	require.Contains(t, large.Body.String(), `"type":"pbr_error"`)
}

// 导入端点单独放宽到 64MB：通用 2MB 上限内的断言不适用，但导入上限必须独立可测。
func TestImportRouteUsesDedicatedBodyLimit(t *testing.T) {
	gin.SetMode(gin.TestMode)
	originalKB := constant.AnonymousRequestBodyLimitKB
	constant.AnonymousRequestBodyLimitKB = 1 // 通用上限 1KB
	originalImport := importRequestBodyLimitBytes
	importRequestBodyLimitBytes = 8 << 10 // 测试用 8KB
	t.Cleanup(func() {
		constant.AnonymousRequestBodyLimitKB = originalKB
		importRequestBodyLimitBytes = originalImport
	})

	engine := gin.New()
	engine.Use(AnonymousRequestBodyLimit())
	engine.POST("/api/import", func(c *gin.Context) { c.Status(http.StatusOK) })
	engine.POST("/api/setup", func(c *gin.Context) { c.Status(http.StatusOK) })

	// 4KB：超过通用 1KB 上限，但在导入 8KB 上限内 → 放行。
	ok := httptest.NewRecorder()
	engine.ServeHTTP(ok, httptest.NewRequest(http.MethodPost, "/api/import",
		strings.NewReader(strings.Repeat("a", 4096))))
	require.Equal(t, http.StatusOK, ok.Code, "导入端点必须使用放宽后的上限")

	// 同体积打到 /api/setup → 仍受通用上限约束。
	rejected := httptest.NewRecorder()
	engine.ServeHTTP(rejected, httptest.NewRequest(http.MethodPost, "/api/setup",
		strings.NewReader(strings.Repeat("a", 4096))))
	require.Equal(t, http.StatusRequestEntityTooLarge, rejected.Code)

	// 超过导入上限 → 413 + payload_too_large。
	tooLarge := httptest.NewRecorder()
	engine.ServeHTTP(tooLarge, httptest.NewRequest(http.MethodPost, "/api/import",
		strings.NewReader(strings.Repeat("a", 9<<10))))
	require.Equal(t, http.StatusRequestEntityTooLarge, tooLarge.Code)
	require.Contains(t, tooLarge.Body.String(), `"code":"payload_too_large"`)
}
