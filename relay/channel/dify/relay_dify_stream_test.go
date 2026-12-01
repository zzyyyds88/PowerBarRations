package dify

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/zzyyyds88/PowerBarRations/constant"
	relaycommon "github.com/zzyyyds88/PowerBarRations/relay/common"
	"github.com/zzyyyds88/PowerBarRations/relay/helper"
	"github.com/zzyyyds88/PowerBarRations/relaykit/types"
)

func newDifyStreamContext(t *testing.T, body string) (*gin.Context, *httptest.ResponseRecorder, *http.Response, *relaycommon.RelayInfo) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	oldTimeout := constant.StreamingTimeout
	constant.StreamingTimeout = 30
	t.Cleanup(func() { constant.StreamingTimeout = oldTimeout })

	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	resp := &http.Response{
		StatusCode: http.StatusOK,
		Body:       io.NopCloser(strings.NewReader(body)),
		Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
	}
	info := &relaycommon.RelayInfo{
		ChannelMeta: &relaycommon.ChannelMeta{UpstreamModelName: "dify-test"},
		RelayFormat: types.RelayFormatOpenAI,
		IsStream:    true,
		DisablePing: true,
	}
	return c, recorder, resp, info
}

// 上游建流后零内容帧：必须返回非 nil 错误，不能记成功（ADR 0016 D3）。
func TestDifyStreamHandlerEmptyStreamReturnsError(t *testing.T) {
	c, _, resp, info := newDifyStreamContext(t, "data: [DONE]\n\n")

	usage, err := difyStreamHandler(c, info, resp)

	require.NotNil(t, err)
	assert.Equal(t, types.ErrorCodeEmptyResponse, err.GetErrorCode())
	assert.Nil(t, usage)
}

// 提交后收到 dify `event=error`：内容已交付，仍必须返回错误如实记
// failed_after_commit（ADR 0016 D3）。
func TestDifyStreamHandlerCommittedErrorEventReturnsError(t *testing.T) {
	body := strings.Join([]string{
		`data: {"event":"message","answer":"hello"}`,
		`data: {"event":"error","message":"upstream exploded"}`,
		``,
	}, "\n")
	c, recorder, resp, info := newDifyStreamContext(t, body)

	usage, err := difyStreamHandler(c, info, resp)

	require.NotNil(t, err, "提交后的 error 事件不能吞成成功")
	assert.Equal(t, types.ErrorCodeBadResponseBody, err.GetErrorCode())
	assert.Nil(t, usage)
	require.True(t, helper.StreamCommitted(c))
	assert.Contains(t, recorder.Body.String(), `"content":"hello"`)
}
