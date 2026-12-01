package middleware

import (
	"bytes"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/zzyyyds88/PowerBarRations/common"
	"github.com/zzyyyds88/PowerBarRations/internal/apierr"
)

// importRequestBodyLimitBytes 是 POST /api/import 的独立上限（M4 T4.4）。
// 完整配置导出体远大于通用 2MB 管理面上限，导入需要一次读全再做 diff/事务。
// 变量形式仅为测试可替换；生产不修改。
var importRequestBodyLimitBytes int64 = 64 << 20

// AnonymousRequestBodyLimit 限制非模型面请求体大小（管理面 /api 与 PBR 管理 API）。
//
// 模型面（/v1/**）有自己的 128MB 上限（common.GetRequestBody / DecompressRequestMiddleware），
// 不走这里；本中间件只服务管理面，防止免鉴权的 setup/login 被超大 JSON 撑爆内存。
// 导入端点单独放宽（见 importRequestBodyLimitBytes）；超限返回 413 + payload_too_large，
// 不再写空响应体（M4）。
func AnonymousRequestBodyLimit() gin.HandlerFunc {
	return func(c *gin.Context) {
		maxBytes := requestBodyLimitBytes(c.FullPath())
		if maxBytes <= 0 || c.Request.Body == nil {
			c.Next()
			return
		}

		originalBody := c.Request.Body
		limitedBody, err := readAnonymousRequestBody(originalBody, maxBytes)
		_ = originalBody.Close()
		if err != nil {
			if common.IsRequestBodyTooLargeError(err) {
				apierr.WriteEarlyAbort(c, http.StatusRequestEntityTooLarge, apierr.CodePayloadTooLarge,
					"request body exceeds the limit for this endpoint")
				return
			}
			c.AbortWithStatus(http.StatusBadRequest)
			return
		}

		c.Request.Body = io.NopCloser(bytes.NewReader(limitedBody))
		c.Request.ContentLength = int64(len(limitedBody))
		c.Next()
	}
}

// requestBodyLimitBytes 按路由选择上限：导入端点使用 64MB，其余用通用管理面上限。
// c.FullPath() 在进入组中间件时已由 gin 路由树确定。
func requestBodyLimitBytes(fullPath string) int64 {
	switch fullPath {
	case "/api/import", "/api/v1/import":
		if importRequestBodyLimitBytes > 0 {
			return importRequestBodyLimitBytes
		}
	}
	return common.GetAnonymousRequestBodyLimitBytes()
}

func readAnonymousRequestBody(body io.Reader, maxBytes int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(body, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, common.ErrRequestBodyTooLarge
	}
	return data, nil
}
