package claude

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/zzyyyds88/PowerBarRations/common"
	"github.com/zzyyyds88/PowerBarRations/constant"
	relaycommon "github.com/zzyyyds88/PowerBarRations/relay/common"
	"github.com/zzyyyds88/PowerBarRations/relaykit/types"
)

// 流内错误帧（routing-spec §4.4）：Anthropic `/v1/messages` SSE 的 `event: error`
// 与 data 内的 `type=error` 同义；提交前不转发并换成员，提交后透传并留痕。

func init() {
	gin.SetMode(gin.TestMode)
	// 测试进程没有加载运行配置：显式给流式超时，避免 NewTicker(0) panic。
	if constant.StreamingTimeout == 0 {
		constant.StreamingTimeout = 30
	}
}

func newClaudeStreamRejectContext(t *testing.T, body string, format types.RelayFormat) (*gin.Context, *httptest.ResponseRecorder, *http.Response, *relaycommon.RelayInfo) {
	t.Helper()

	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/messages", nil)

	resp := &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
		Body:       io.NopCloser(strings.NewReader(body)),
	}

	info := &relaycommon.RelayInfo{
		RelayFormat:     format,
		OriginModelName: "lane-model",
		ChannelMeta:     &relaycommon.ChannelMeta{UpstreamModelName: "claude-x"},
		DisablePing:     true,
	}
	return c, recorder, resp, info
}

const claudeMessageStartFrame = "event: message_start\n" +
	"data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"claude-x\",\"content\":[],\"usage\":{\"input_tokens\":3,\"output_tokens\":0}}}\n"

const claudeErrorMessage = "Overloaded"

const claudeErrorFrame = "event: error\n" +
	"data: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"" + claudeErrorMessage + "\"}}\n"

func TestClaudeStreamHandlerRejectsErrorEventBeforeCommit(t *testing.T) {
	c, recorder, resp, info := newClaudeStreamRejectContext(t, claudeErrorFrame, types.RelayFormatClaude)

	_, apiErr := ClaudeStreamHandler(c, resp, info)

	require.NotNil(t, apiErr, "提交前的 event: error 必须让本次尝试失败")
	assert.Equal(t, types.ErrorCodeUpstreamReject, apiErr.GetErrorCode())
	assert.Empty(t, recorder.Body.String(), "提交前不得把错误事件写给客户端")
	assert.Contains(t, apiErr.Error(), claudeErrorMessage)
	assert.Empty(t, common.GetContextKeyString(c, constant.ContextKeyPBRStreamReject))
}

func TestClaudeStreamHandlerRejectsErrorObjectBeforeCommit(t *testing.T) {
	// Anthropic 之外的兼容上游可能只给 error 对象、不给 type。
	body := "data: {\"error\":{\"type\":\"api_error\",\"message\":\"upstream exploded\"}}\n"
	c, recorder, resp, info := newClaudeStreamRejectContext(t, body, types.RelayFormatClaude)

	_, apiErr := ClaudeStreamHandler(c, resp, info)

	require.NotNil(t, apiErr)
	assert.Equal(t, types.ErrorCodeUpstreamReject, apiErr.GetErrorCode())
	assert.Empty(t, recorder.Body.String())
}

// 提交点 = 内容帧（routing-spec §3 第 6 步 / §4.1.1）：message_start 只是
// 开场帧，不计提交；必须在 content_block_delta 交付之后，错误帧才算"提交后"。
const claudeContentFrame = "event: content_block_delta\n" +
	"data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hi\"}}\n"

func TestClaudeStreamHandlerPassesThroughErrorEventAfterCommit(t *testing.T) {
	c, recorder, resp, info := newClaudeStreamRejectContext(
		t, claudeMessageStartFrame+claudeContentFrame+claudeErrorFrame, types.RelayFormatClaude)

	_, apiErr := ClaudeStreamHandler(c, resp, info)

	require.Nil(t, apiErr, "提交后不换成员、不报错")
	written := recorder.Body.String()
	assert.Contains(t, written, "event: message_start")
	assert.Contains(t, written, "event: error", "提交后的错误事件按 Anthropic SSE 原样透传")
	assert.Contains(t, written, claudeErrorMessage)
	assert.Equal(t, claudeErrorMessage, common.GetContextKeyString(c, constant.ContextKeyPBRStreamReject))
}

// message_start + error：没有任何内容帧 ⇒ 未提交，按成员级拒绝换成员，
// 暂存的开场帧一并丢弃（客户端不收到任何字节）。
func TestClaudeStreamHandlerRejectsErrorBeforeAnyContent(t *testing.T) {
	c, recorder, resp, info := newClaudeStreamRejectContext(t, claudeMessageStartFrame+claudeErrorFrame, types.RelayFormatClaude)

	_, apiErr := ClaudeStreamHandler(c, resp, info)

	require.NotNil(t, apiErr, "开场帧不算提交：内容帧之前的错误帧必须换成员")
	assert.Equal(t, types.ErrorCodeUpstreamReject, apiErr.GetErrorCode())
	// 提交前的拒绝报文随错误进入本次尝试的 attempts 记录（§4.4）；
	// StreamReject 留痕键是"提交后透传"专用，此处应为空。
	assert.Contains(t, apiErr.Error(), claudeErrorMessage)
	assert.Empty(t, recorder.Body.String(), "提交前不写任何帧给客户端")
	assert.Empty(t, common.GetContextKeyString(c, constant.ContextKeyPBRStreamReject))
}

func TestClaudeStreamHandlerIgnoresNullError(t *testing.T) {
	// "error":null 不是错误帧（§4.4 只认非空 error 对象）；带内容则照常交付。
	body := claudeMessageStartFrame + claudeContentFrame
	c, recorder, resp, info := newClaudeStreamRejectContext(t, body, types.RelayFormatClaude)

	_, apiErr := ClaudeStreamHandler(c, resp, info)

	require.Nil(t, apiErr, "error:null 不是错误帧")
	assert.Contains(t, recorder.Body.String(), "message_start")
	assert.Empty(t, common.GetContextKeyString(c, constant.ContextKeyPBRStreamReject))
}

// 只有开场帧（哪怕带 "error":null）没有任何内容帧 = 空流，按成员失败换人。
// 这正是线上实案（OpenCode 免费额度耗尽）的形态：开场帧 + 流内报错。
func TestClaudeStreamHandlerMessageStartOnlyIsEmptyStream(t *testing.T) {
	body := "event: message_start\n" +
		"data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"model\":\"claude-x\",\"content\":[],\"error\":null}}\n"
	c, recorder, resp, info := newClaudeStreamRejectContext(t, body, types.RelayFormatClaude)

	_, apiErr := ClaudeStreamHandler(c, resp, info)

	require.NotNil(t, apiErr, "只有开场帧没有内容帧 = 空流")
	assert.Equal(t, types.ErrorCodeEmptyResponse, apiErr.GetErrorCode())
	assert.Empty(t, common.GetContextKeyString(c, constant.ContextKeyPBRStreamReject),
		"error:null 不是错误帧：失败原因是空响应而非上游拒绝")
	assert.Empty(t, recorder.Body.String(), "提交前不写任何帧给客户端")
}

func TestClaudeResponsesStreamHandlerRejectsErrorEventBeforeCommit(t *testing.T) {
	c, recorder, resp, info := newClaudeStreamRejectContext(t, claudeErrorFrame, types.RelayFormatOpenAIResponses)

	_, apiErr := ClaudeResponsesStreamHandler(c, resp, info)

	require.NotNil(t, apiErr, "不能把提交前的错误帧改写成会写客户端的 response.failed")
	assert.Equal(t, types.ErrorCodeUpstreamReject, apiErr.GetErrorCode())
	assert.Empty(t, recorder.Body.String())
}

func TestClaudeResponsesStreamHandlerPassesThroughErrorEventAfterCommit(t *testing.T) {
	c, recorder, resp, info := newClaudeStreamRejectContext(
		t, claudeMessageStartFrame+claudeContentFrame+claudeErrorFrame, types.RelayFormatOpenAIResponses)

	usage, apiErr := ClaudeResponsesStreamHandler(c, resp, info)

	// 协议失败终态已交付客户端，但本次请求在语义上失败：必须交回错误，
	// 否则控制器会记 success 并清掉冷却/熔断（ADR 0013 第 8 条 / ADR 0016 D3）。
	require.NotNil(t, apiErr, "已提交的失败也必须交回控制器")
	assert.Equal(t, types.ErrorCodeBadResponse, apiErr.GetErrorCode())
	assert.NotNil(t, usage)
	assert.Contains(t, recorder.Body.String(), "response.failed", "客户端拿到协议内的失败终态")
	assert.Equal(t, claudeErrorMessage, common.GetContextKeyString(c, constant.ContextKeyPBRStreamReject))
}

// 上游建流后零有效帧必须判成成员级失败，不能记成功。
func TestClaudeStreamHandlerEmptyStreamIsFailure(t *testing.T) {
	c, recorder, resp, info := newClaudeStreamRejectContext(t, "", types.RelayFormatClaude)

	_, apiErr := ClaudeStreamHandler(c, resp, info)

	require.NotNil(t, apiErr, "零帧空流必须让本次尝试失败")
	assert.Equal(t, types.ErrorCodeEmptyResponse, apiErr.GetErrorCode())
	assert.Empty(t, recorder.Body.String(), "提交前不写任何帧给客户端")
}

// 正常 Anthropic 流不能被空流守卫误判。
func TestClaudeStreamHandlerNormalStreamStillSucceeds(t *testing.T) {
	body := claudeMessageStartFrame +
		"event: content_block_delta\n" +
		"data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hi\"}}\n" +
		"event: message_stop\n" +
		"data: {\"type\":\"message_stop\"}\n"
	c, recorder, resp, info := newClaudeStreamRejectContext(t, body, types.RelayFormatClaude)

	_, apiErr := ClaudeStreamHandler(c, resp, info)

	require.Nil(t, apiErr)
	assert.Contains(t, recorder.Body.String(), "message_start")
}

// Responses 入站的 Claude 上游空流同样要判失败，且不能先合成 response.completed。
func TestClaudeResponsesStreamHandlerEmptyStreamIsFailure(t *testing.T) {
	c, recorder, resp, info := newClaudeStreamRejectContext(t, "", types.RelayFormatOpenAIResponses)

	_, apiErr := ClaudeResponsesStreamHandler(c, resp, info)

	require.NotNil(t, apiErr)
	assert.Equal(t, types.ErrorCodeEmptyResponse, apiErr.GetErrorCode())
	assert.NotContains(t, recorder.Body.String(), "response.completed",
		"空流不得被收尾逻辑合成成看起来成功的 completed 事件")
}
