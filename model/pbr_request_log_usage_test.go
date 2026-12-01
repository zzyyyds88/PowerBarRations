package model

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// 毫秒耗时以收尾实测为准；usage 的秒级换算只能在明细没有耗时时兜底，
// 不能把 3.9s 的长请求覆盖成 3.0s。
func TestWritePBRLogKeepsMillisecondTotalMs(t *testing.T) {
	gin.SetMode(gin.TestMode)
	truncateTables(t)

	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	carrier := EnsurePBRLogCarrier(c)
	carrier.Lane = "lane-ms"
	carrier.RequestModel = "model-ms"
	carrier.Success = true
	carrier.TotalMs = 3_900
	WritePBRLogWithUsage(c, &PBRTokenUsage{TotalMs: 3_000})
	var row PBRRequestLog
	require.NoError(t, DB.Where("lane_name = ?", "lane-ms").First(&row).Error)
	assert.EqualValues(t, 3_900, row.TotalMs, "收尾实测毫秒不得被 usage 秒级值覆盖")

	c2, _ := gin.CreateTestContext(httptest.NewRecorder())
	carrier2 := EnsurePBRLogCarrier(c2)
	carrier2.Lane = "lane-ms-fallback"
	carrier2.RequestModel = "model-ms"
	carrier2.Success = true
	WritePBRLogWithUsage(c2, &PBRTokenUsage{TotalMs: 2_345})
	var row2 PBRRequestLog
	require.NoError(t, DB.Where("lane_name = ?", "lane-ms-fallback").First(&row2).Error)
	assert.EqualValues(t, 2_345, row2.TotalMs, "没有收尾耗时时采用 usage 的毫秒值")
}

// TestWritePBRLogWithUsageReasoningTokens 防回归：上游 usage 的 reasoning_tokens
// （completion_tokens_details.reasoning_tokens）必须落进 request_logs.reasoning_tokens。
// 修复前 PBRTokenUsage 构造漏映射该字段，日志恒为 0，排障被误导（误判思考未开）。
func TestWritePBRLogWithUsageReasoningTokens(t *testing.T) {
	gin.SetMode(gin.TestMode)
	truncateTables(t)

	// 成功请求 + 思考 token：reasoning_tokens 必须如实落库。
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	carrier := EnsurePBRLogCarrier(c)
	carrier.Lane = "lane-rt"
	carrier.RequestModel = "rt-model"
	carrier.InboundFormat = "openai"
	carrier.Success = true
	carrier.HTTPStatus = http.StatusOK

	WritePBRLogWithUsage(c, &PBRTokenUsage{
		PromptTokens:     31,
		CompletionTokens: 177,
		ReasoningTokens:  141,
		IsStream:         true,
	})

	var row PBRRequestLog
	require.NoError(t, DB.Where("lane_name = ?", "lane-rt").First(&row).Error)
	assert.Equal(t, 141, row.ReasoningTokens, "reasoning_tokens 应映射上游思考 token")
	assert.Equal(t, 31, row.PromptTokens)
	assert.Equal(t, 177, row.CompletionTokens)
	assert.True(t, row.IsStream)
	assert.Equal(t, LogTypeConsume, row.Type, "成功请求记为消耗型")

	// 无思考请求：reasoning_tokens=0（确保不是"恒为某值"的假阳性）。
	c2, _ := gin.CreateTestContext(httptest.NewRecorder())
	carrier2 := EnsurePBRLogCarrier(c2)
	carrier2.Lane = "lane-rt"
	carrier2.RequestModel = "rt-model"
	carrier2.InboundFormat = "openai"
	carrier2.Success = true
	carrier2.HTTPStatus = http.StatusOK
	WritePBRLogWithUsage(c2, &PBRTokenUsage{PromptTokens: 7, CompletionTokens: 4})

	var row2 PBRRequestLog
	require.NoError(t, DB.Where("prompt_tokens = ?", 7).First(&row2).Error)
	assert.Equal(t, 0, row2.ReasoningTokens, "无思考时 reasoning_tokens=0")
}

// 上游用量语义（anthropic/gemini/openai）必须随请求日志落库：它决定缓存折算
// 是否从 prompt 里扣 cache_read。只在算价时用、不落库，会让以后接
// Anthropic/Gemini 上游时成本按 openai 语义算错。
func TestRecordConsumeLogStoresUsageSemantic(t *testing.T) {
	gin.SetMode(gin.TestMode)
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	carrier := EnsurePBRLogCarrier(c)
	carrier.ChannelId = 1
	carrier.MemberModel = "semantic-model"

	RecordConsumeLog(c, 0, RecordConsumeLogParams{
		ChannelId:        1,
		UsageSemantic:    "anthropic",
		PromptTokens:     10,
		CompletionTokens: 5,
		ModelName:        "semantic-model",
		UseTimeSeconds:   1,
	})

	assert.Equal(t, "anthropic", carrier.UsageSemantic)
	require.NotNil(t, carrier.Usage)
	WritePBRLogWithUsage(c, carrier.Usage)
	var row PBRRequestLog
	require.NoError(t, DB.Where("member_model = ?", "semantic-model").First(&row).Error)
	assert.Equal(t, "anthropic", row.UsageSemantic)
}

// 失败/取消请求通常没有 usage；is_stream 必须来自入站请求，不能因
// tokenUsage 缺失而默认 false（2026-12-01 修：ZCode 流式大请求被记成非流式，
// 误导“谁在用非流式”的排障结论）。
func TestWritePBRLogKeepsStreamFlagWithoutUsage(t *testing.T) {
	gin.SetMode(gin.TestMode)
	truncateTables(t)

	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	carrier := EnsurePBRLogCarrier(c)
	carrier.Lane = "lane-stream-fail"
	carrier.RequestModel = "stream-model"
	carrier.InboundFormat = "openai"
	carrier.IsStream = true
	carrier.Success = false
	carrier.HTTPStatus = http.StatusTooManyRequests
	carrier.ErrorKind = "canceled"
	WritePBRLogWithUsage(c, nil)

	var row PBRRequestLog
	require.NoError(t, DB.Where("lane_name = ?", "lane-stream-fail").First(&row).Error)
	assert.True(t, row.IsStream, "没有 usage 的失败流式请求也必须记 is_stream=true")
}
