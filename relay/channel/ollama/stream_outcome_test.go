package ollama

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
	"github.com/zzyyyds88/PowerBarRations/relaykit/types"
)

func newOllamaStreamContext(t *testing.T, body string) (*gin.Context, *httptest.ResponseRecorder, *http.Response, *relaycommon.RelayInfo) {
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
		Header:     http.Header{"Content-Type": []string{"application/x-ndjson"}},
	}
	info := &relaycommon.RelayInfo{
		ChannelMeta: &relaycommon.ChannelMeta{UpstreamModelName: "llama-test"},
		RelayFormat: types.RelayFormatOpenAI,
		IsStream:    true,
		DisablePing: true,
	}
	return c, recorder, resp, info
}

// 上游零帧 EOF：必须返回非 nil（ADR 0016 D3）。
func TestOllamaStreamHandlerEmptyStreamReturnsError(t *testing.T) {
	c, _, resp, info := newOllamaStreamContext(t, "")

	usage, err := ollamaStreamHandler(c, info, resp)

	require.NotNil(t, err)
	assert.Equal(t, types.ErrorCodeBadResponseBody, err.GetErrorCode())
	assert.NotNil(t, usage)
}

// 上游正常 EOF 但没有 done 帧（提前断流）：不能当成功（ADR 0016 D3）。
func TestOllamaStreamHandlerTruncatedStreamReturnsError(t *testing.T) {
	body := strings.Join([]string{
		`{"model":"llama","message":{"role":"assistant","content":"hello"},"done":false}`,
		``,
	}, "\n")
	c, recorder, resp, info := newOllamaStreamContext(t, body)

	usage, err := ollamaStreamHandler(c, info, resp)

	require.NotNil(t, err, "缺少 done 帧的提前 EOF 不能吞成成功")
	assert.Equal(t, types.ErrorCodeBadResponseBody, err.GetErrorCode())
	assert.NotNil(t, usage)
	assert.Contains(t, recorder.Body.String(), `"content":"hello"`)
}
