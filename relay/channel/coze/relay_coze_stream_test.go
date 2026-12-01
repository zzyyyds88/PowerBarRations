package coze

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

func newCozeStreamContext(t *testing.T, body string) (*gin.Context, *httptest.ResponseRecorder, *http.Response, *relaycommon.RelayInfo) {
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
		ChannelMeta: &relaycommon.ChannelMeta{UpstreamModelName: "coze-test"},
		RelayFormat: types.RelayFormatOpenAI,
		IsStream:    true,
		DisablePing: true,
	}
	return c, recorder, resp, info
}

// 上游零帧 EOF：必须返回非 nil（ADR 0016 D3）。
func TestCozeStreamHandlerEmptyStreamReturnsError(t *testing.T) {
	c, _, resp, info := newCozeStreamContext(t, "")

	usage, err := cozeChatStreamHandler(c, info, resp)

	require.NotNil(t, err)
	assert.Equal(t, types.ErrorCodeEmptyResponse, err.GetErrorCode())
	assert.Nil(t, usage)
}

// 提交后的 `event: error` 仍必须返回错误（ADR 0016 D3、routing-spec §4.4）。
func TestCozeStreamHandlerCommittedErrorEventReturnsError(t *testing.T) {
	body := strings.Join([]string{
		`event: conversation.message.delta`,
		`data: {"content":"\"hello\""}`,
		``,
		`event: error`,
		`data: {"code":5000,"message":"upstream exploded"}`,
		``,
	}, "\n")
	c, recorder, resp, info := newCozeStreamContext(t, body)

	usage, err := cozeChatStreamHandler(c, info, resp)

	require.NotNil(t, err, "提交后的 error 事件不能吞成成功")
	assert.Equal(t, types.ErrorCodeBadResponseBody, err.GetErrorCode())
	assert.Nil(t, usage)
	require.True(t, helper.StreamCommitted(c))
	assert.Contains(t, recorder.Body.String(), `hello`)
}
