package cloudflare

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/zzyyyds88/PowerBarRations/constant"
	relaycommon "github.com/zzyyyds88/PowerBarRations/relay/common"
	"github.com/zzyyyds88/PowerBarRations/relay/helper"
	"github.com/zzyyyds88/PowerBarRations/relaykit/types"
)

type cfChunkThenErrReader struct {
	chunk []byte
	sent  bool
}

func (r *cfChunkThenErrReader) Read(p []byte) (int, error) {
	if !r.sent {
		r.sent = true
		return copy(p, r.chunk), nil
	}
	return 0, errors.New("read tcp: connection reset by peer")
}

func (r *cfChunkThenErrReader) Close() error { return nil }

func newCFStreamContext(t *testing.T, body io.ReadCloser) (*gin.Context, *httptest.ResponseRecorder, *http.Response, *relaycommon.RelayInfo) {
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
		Body:       body,
		Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
	}
	info := &relaycommon.RelayInfo{
		ChannelMeta: &relaycommon.ChannelMeta{UpstreamModelName: "cf-test"},
		RelayFormat: types.RelayFormatOpenAI,
		IsStream:    true,
		DisablePing: true,
	}
	return c, recorder, resp, info
}

// 上游零帧 EOF：必须返回非 nil（ADR 0016 D3）。
func TestCFStreamHandlerEmptyStreamReturnsError(t *testing.T) {
	c, _, resp, info := newCFStreamContext(t, io.NopCloser(&emptyCFReader{}))

	err, usage := cfStreamHandler(c, info, resp)

	require.NotNil(t, err)
	assert.Equal(t, types.ErrorCodeEmptyResponse, err.GetErrorCode())
	assert.NotNil(t, usage)
}

// 写出内容帧后读流失败：已提交失败仍必须返回错误（ADR 0016 D3）。
func TestCFStreamHandlerCommittedReadErrorReturnsError(t *testing.T) {
	body := &cfChunkThenErrReader{chunk: []byte("data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hello\"}}]}\n")}
	c, recorder, resp, info := newCFStreamContext(t, body)

	err, usage := cfStreamHandler(c, info, resp)

	require.NotNil(t, err, "读流失败不能吞成成功")
	assert.Equal(t, types.ErrorCodeBadResponseBody, err.GetErrorCode())
	assert.NotNil(t, usage)
	require.True(t, helper.StreamCommitted(c))
	assert.Contains(t, recorder.Body.String(), `"content":"hello"`)
}

type emptyCFReader struct{}

func (r *emptyCFReader) Read([]byte) (int, error) { return 0, io.EOF }
func (r *emptyCFReader) Close() error             { return nil }
