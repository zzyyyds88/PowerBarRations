// Package gateway 负责请求生命周期的对外投影与写出。
//
// M1 只收口错误投影：把分类结果与原始错误折叠成唯一的 ClientError，
// 再由 Write 按入站协议写出。后续里程碑把结算、预算与真相层并入本包。
package gateway

import (
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"github.com/zzyyyds88/PowerBarRations/internal/contract"
	pbrroute "github.com/zzyyyds88/PowerBarRations/internal/route"
	"github.com/zzyyyds88/PowerBarRations/relaykit/types"
)

// Project 把分类结果与原始错误折叠成唯一对外错误（ADR 0016 D2）。
//
// 分类读原始错误；本函数只决定写给客户端的状态码、错误码与文案。
// Status == 0 表示客户端已断开，不写响应。
func Project(kind pbrroute.ErrorKind, err *types.NewAPIError) contract.ClientError {
	message := ""
	if err != nil {
		message = err.MaskSensitiveError()
	}
	if message == "" {
		message = "request failed"
	}

	// 成员耗尽优先于分类：NoAvailableChannel 在分类上属于 soft_transient，
	// 但对外必须是 503 + no_available_member（routing-spec §4.2）。
	if pbrroute.IsNoAvailable(err) {
		return contract.ClientError{
			Status:  http.StatusServiceUnavailable,
			Code:    contract.CodeNoAvailableMember,
			Type:    contract.TypePBR,
			Message: message,
		}
	}

	switch kind {
	case pbrroute.KindCanceled:
		// 客户端已断开：不写响应，只记日志。
		return contract.ClientError{
			Status:  0,
			Code:    contract.CodeClientCanceled,
			Type:    contract.TypePBR,
			Message: "client canceled the request",
		}
	case pbrroute.KindClientError:
		return contract.ClientError{
			Status: clientStatus(err, http.StatusBadRequest, http.StatusBadRequest, http.StatusUnprocessableEntity),
			Code:   contract.CodeInvalidRequest,
			Type:   contract.TypePBR,
			Message: message,
		}
	case pbrroute.KindHardAuth:
		status := http.StatusUnauthorized
		code := contract.CodeUnauthorized
		if err != nil && err.StatusCode == http.StatusForbidden {
			status = http.StatusForbidden
			code = contract.CodeForbidden
		}
		return contract.ClientError{Status: status, Code: code, Type: contract.TypePBR, Message: message}
	case pbrroute.KindLocalThrottle:
		return contract.ClientError{
			Status:            http.StatusTooManyRequests,
			Code:              contract.CodeRateLimited,
			Type:              contract.TypePBR,
			Message:           message,
			RetryAfterSeconds: retryAfter(err),
		}
	case pbrroute.KindSoftRateLimit:
		return contract.ClientError{
			Status:            http.StatusTooManyRequests,
			Code:              contract.CodeUpstreamRateLimited,
			Type:              contract.TypePBR,
			Message:           message,
			RetryAfterSeconds: retryAfter(err),
		}
	case pbrroute.KindRequestTimeout:
		return contract.ClientError{Status: http.StatusGatewayTimeout, Code: contract.CodeRequestTimeout, Type: contract.TypePBR, Message: message}
	case pbrroute.KindTimeout:
		return contract.ClientError{Status: http.StatusGatewayTimeout, Code: contract.CodeUpstreamTimeout, Type: contract.TypePBR, Message: message}
	case pbrroute.KindUpstreamReject:
		// 只有真实 4xx 才保留 4xx 类别；上游用 200 承载错误对象时一律 502。
		if err != nil && (err.StatusCode == http.StatusBadRequest ||
			err.StatusCode == http.StatusUnprocessableEntity ||
			err.StatusCode == http.StatusFailedDependency ||
			err.StatusCode == http.StatusUnavailableForLegalReasons) {
			return contract.ClientError{Status: err.StatusCode, Code: contract.CodeUpstreamRejected, Type: contract.TypePBR, Message: message}
		}
		return contract.ClientError{Status: http.StatusBadGateway, Code: contract.CodeBadGateway, Type: contract.TypePBR, Message: message}
	case pbrroute.KindBadResponse, pbrroute.KindConfigInvalid:
		return contract.ClientError{Status: http.StatusBadGateway, Code: contract.CodeBadGateway, Type: contract.TypePBR, Message: message}
	case pbrroute.KindSoftTransient, pbrroute.KindHardQuota:
		return contract.ClientError{Status: http.StatusBadGateway, Code: contract.CodeUpstreamUnavailable, Type: contract.TypePBR, Message: message}
	default:
		return contract.ClientError{Status: http.StatusInternalServerError, Code: contract.CodeInternal, Type: contract.TypePBR, Message: "internal error"}
	}
}

func clientStatus(err *types.NewAPIError, fallback int, allowed ...int) int {
	if err != nil {
		for _, status := range allowed {
			if err.StatusCode == status {
				return status
			}
		}
	}
	return fallback
}

func retryAfter(err *types.NewAPIError) int {
	if err == nil {
		return 0
	}
	return err.RetryAfterSeconds
}

// Write 按入站协议写出投影。Status == 0 时只中止，不写任何字节。
func Write(c *gin.Context, format types.RelayFormat, ce contract.ClientError) {
	if c == nil {
		return
	}
	if !ce.IsWriteable() {
		c.Abort()
		return
	}
	if ce.RetryAfterSeconds > 0 {
		c.Header("Retry-After", strconv.Itoa(ce.RetryAfterSeconds))
	}
	switch format {
	case types.RelayFormatClaude:
		c.AbortWithStatusJSON(ce.Status, gin.H{
			"type": "error",
			"error": gin.H{
				"type":    string(ce.Code),
				"message": ce.Message,
			},
		})
	default:
		c.AbortWithStatusJSON(ce.Status, gin.H{
			"error": gin.H{
				"message": ce.Message,
				"type":    ce.Type,
				"code":    string(ce.Code),
			},
		})
	}
}

// OpenAIError 供 WebSocket 等非 JSON 通道复用同一投影。
func OpenAIError(ce contract.ClientError) types.OpenAIError {
	return types.OpenAIError{Message: ce.Message, Type: ce.Type, Code: string(ce.Code)}
}
