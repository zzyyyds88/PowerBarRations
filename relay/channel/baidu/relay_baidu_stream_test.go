package baidu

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

func newBaiduStreamContext(t *testing.T, body string) (*gin.Context, *httptest.ResponseRecorder, *http.Response, *relaycommon.RelayInfo) {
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
		ChannelMeta: &relaycommon.ChannelMeta{UpstreamModelName: "ernie-test"},
		RelayFormat: types.RelayFormatOpenAI,
		IsStream:    true,
		DisablePing: true,
	}
	return c, recorder, resp, info
}

// 上游建流后零内容帧：必须返回非 nil 错误（ADR 0016 D3）。
func TestBaiduStreamHandlerEmptyStreamReturnsError(t *testing.T) {
	c, _, resp, info := newBaiduStreamContext(t, "data: [DONE]\n\n")

	err, usage := baiduStreamHandler(c, info, resp)

	require.NotNil(t, err)
	assert.Equal(t, types.ErrorCodeEmptyResponse, err.GetErrorCode())
	assert.NotNil(t, usage)
}

// 提交后的流内错误帧仍必须返回错误（ADR 0016 D3、routing-spec §4.4）。
func TestBaiduStreamHandlerCommittedErrorFrameReturnsError(t *testing.T) {
	body := strings.Join([]string{
		`data: {"id":"1","result":"hello"}`,
		`data: {"id":"1","error_code":336003,"error_msg":"upstream exploded"}`,
		``,
	}, "\n")
	c, recorder, resp, info := newBaiduStreamContext(t, body)

	err, usage := baiduStreamHandler(c, info, resp)

	require.NotNil(t, err, "提交后的流内错误帧不能吞成成功")
	assert.Equal(t, types.ErrorCodeBadResponseBody, err.GetErrorCode())
	require.NotNil(t, usage)
	require.True(t, helper.StreamCommitted(c))
	assert.Contains(t, recorder.Body.String(), `"content":"hello"`)
}
