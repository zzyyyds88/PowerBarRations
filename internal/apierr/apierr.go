// Package apierr 定义管理 API 的统一错误包络（docs/api-spec-v1.md §3）。
//
//	{ "error": { "code": "<稳定字符串>", "message": "<人读>", "hint": "<可选>", "details": <可选> } }
//
// code 是调用方 AI 的分支依据，不得随文案变化；message 只做人读，不参与判定。
// 失败**必须带真实 HTTP 状态码**——不存在"HTTP 200 承载业务失败"的管理端点。
package apierr

import (
	"net/http"

	"github.com/gin-gonic/gin"
)

// 稳定错误码（api-spec §3 表）。
const (
	CodeInvalidRequest   = "invalid_request"
	CodeValidationFailed = "validation_failed"
	// CodeDryRunNotSupported：该端点声明 dry-run 为 reject，带 ?dry_run=true 时
	// 必须返回 400 且**不执行任何写操作**（api-spec §2.4）。
	CodeDryRunNotSupported   = "dry_run_not_supported"
	CodeUnauthorized         = "unauthorized"
	CodeForbiddenScope       = "forbidden_scope"
	CodeLaneNotFound         = "lane_not_found"
	CodeChannelNotFound      = "channel_not_found"
	CodeChannelNameAmbiguous = "channel_name_ambiguous"
	CodeKeyNotFound          = "key_not_found"
	CodeLogNotFound          = "log_not_found"
	CodeSessionNotFound      = "session_not_found"
	CodeModelNotFound        = "model_not_found"
	CodeTaskNotFound         = "task_not_found"
	CodePrefillGroupNotFound = "prefill_group_not_found"
	CodeConflict             = "conflict"
	CodeNotInitialized       = "not_initialized"
	CodeLaneHasNoMembers     = "lane_has_no_members"
	CodeMemberChannelMissing = "member_channel_missing"
	CodeDuplicateMember      = "duplicate_member"
	CodeInvalidMode          = "invalid_mode"
	CodeInvalidActiveMember  = "invalid_active_member"
	// 成员组（ADR 0009）：车道链引用不存在的组 / 组端点按名未找到。
	CodeUnknownMemberGroup    = "unknown_member_group"
	CodeMemberGroupNotFound   = "member_group_not_found"
	CodeUpstreamError         = "upstream_error"
	CodeNoAvailableMember     = "no_available_member"
	CodeWebhookTargetNotFound = "webhook_target_not_found"
	CodeStatsUnavailable      = "stats_unavailable"
	CodeInternalError         = "internal_error"

	// 出站地址校验（ADR 0016、M4）：按字段区分稳定码，禁止用裸字符串报错。
	CodeInvalidBaseURL    = "invalid_base_url"
	CodeInvalidProxyURL   = "invalid_proxy_url"
	CodeInvalidWebhookURL = "invalid_webhook_url"
	// CodeReservedName：对象名与静态路由段冲突（渠道/客户端密钥/成员组）。
	CodeReservedName = "reserved_name"
	// CodePayloadTooLarge：请求体超过该端点上限（导入放宽到 64MB）。
	CodePayloadTooLarge = "payload_too_large"
	// CodeRateLimited：本地准入限流 / 登录失败退避。
	CodeRateLimited = "rate_limited"
)

// earlyAbortType 是中间件提前拒绝（进入 handler 之前）错误体的固定 type，
// 对齐 ADR 0016 D1 的对外错误投影（Type 恒为 PBR 自有值）。
const earlyAbortType = "pbr_error"

type body struct {
	Code string `json:"code"`
	// Type 只在中间件级提前拒绝（413/429/500）时出现，恒为 pbr_error；
	// 普通 handler 错误保持 api-spec §3 的 {code,message,hint,details} 形状。
	Type    string `json:"type,omitempty"`
	Message string `json:"message"`
	Hint    string `json:"hint,omitempty"`
	Details any    `json:"details,omitempty"`
}

type envelope struct {
	Error body `json:"error"`
}

// Write 写出错误包络。
func Write(c *gin.Context, status int, code, message, hint string) {
	WriteDetails(c, status, code, message, hint, nil)
}

// WriteDetails 写出带结构化明细的错误包络。
func WriteDetails(c *gin.Context, status int, code, message, hint string, details any) {
	c.AbortWithStatusJSON(status, envelope{Error: body{Code: code, Message: message, Hint: hint, Details: details}})
}

// WriteEarlyAbort 供中间件在进入 handler 之前拒绝请求（请求体超限、限流、
// 限流后端故障）。形状固定为 {error:{code,type,message}}，避免客户端拿到
// 空响应体，或与 handler 错误体形成第二种形态（ADR 0016 D1）。
func WriteEarlyAbort(c *gin.Context, status int, code, message string) {
	c.AbortWithStatusJSON(status, envelope{Error: body{Code: code, Type: earlyAbortType, Message: message}})
}

// BadRequest 400 invalid_request。
func BadRequest(c *gin.Context, message string) {
	Write(c, http.StatusBadRequest, CodeInvalidRequest, message, "")
}

// Validation 400 validation_failed。
func Validation(c *gin.Context, message string) {
	Write(c, http.StatusBadRequest, CodeValidationFailed, message, "")
}

// NotFound 404。
func NotFound(c *gin.Context, code, message, hint string) {
	Write(c, http.StatusNotFound, code, message, hint)
}

// Conflict 409。
func Conflict(c *gin.Context, code, message, hint string) {
	Write(c, http.StatusConflict, code, message, hint)
}

// ConflictDetails 409，携带结构化明细（如车道引用守卫的 blocked 映射）。
func ConflictDetails(c *gin.Context, code, message, hint string, details any) {
	WriteDetails(c, http.StatusConflict, code, message, hint, details)
}

// Unprocessable 422。
func Unprocessable(c *gin.Context, code, message string) {
	Write(c, http.StatusUnprocessableEntity, code, message, "")
}

// Internal 500 internal_error。
func Internal(c *gin.Context, message string) {
	Write(c, http.StatusInternalServerError, CodeInternalError, message, "")
}

// UpstreamError 502 upstream_error（上游返回错误）。
func UpstreamError(c *gin.Context, message string) {
	Write(c, http.StatusBadGateway, CodeUpstreamError, message, "")
}

// NotFoundChannel 404 channel_not_found。
func NotFoundChannel(c *gin.Context, name string) {
	NotFound(c, CodeChannelNotFound, "channel '"+name+"' not found", "GET /api/channels")
}

// NotFoundModel 404 model_not_found。
func NotFoundModel(c *gin.Context, name string) {
	NotFound(c, CodeModelNotFound, "model '"+name+"' not found", "GET /api/model-metadata")
}

// NotFoundTask 404 task_not_found。
func NotFoundTask(c *gin.Context, id string) {
	NotFound(c, CodeTaskNotFound, "task '"+id+"' not found", "GET /api/system-tasks")
}

// NotFoundPrefillGroup 404 prefill_group_not_found。
func NotFoundPrefillGroup(c *gin.Context, id string) {
	NotFound(c, CodePrefillGroupNotFound, "prefill group '"+id+"' not found", "GET /api/prefill-groups")
}
