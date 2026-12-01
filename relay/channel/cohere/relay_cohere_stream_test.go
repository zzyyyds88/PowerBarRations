package cohere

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

// streamRecorder 补上 gin.Context.Stream 依赖的 CloseNotify/Flush，
// httptest.ResponseRecorder 本身不实现 http.CloseNotifier。
type streamRecorder struct {
	*httptest.ResponseRecorder
	closeNotify chan bool
}

func newStreamRecorder() *streamRecorder {
	return &streamRecorder{ResponseRecorder: httptest.NewRecorder(), closeNotify: make(chan bool)}
}

func (r *streamRecorder) CloseNotify() <-chan bool { return r.closeNotify }
func (r *streamRecorder) Flush()                   {}

type cohereChunkThenErrReader struct {
	chunk []byte
	sent  bool
}

func (r *cohereChunkThenErrReader) Read(p []byte) (int, error) {
	if !r.sent {
		r.sent = true
		return copy(p, r.chunk), nil
	}
	return 0, errors.New("read tcp: connection reset by peer")
}

func (r *cohereChunkThenErrReader) Close() error { return nil }

func newCohereStreamContext(t *testing.T, body io.ReadCloser) (*gin.Context, *streamRecorder, *http.Response, *relaycommon.RelayInfo) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	oldTimeout := constant.StreamingTimeout
	constant.StreamingTimeout = 30
	t.Cleanup(func() { constant.StreamingTimeout = oldTimeout })

	recorder := newStreamRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	resp := &http.Response{
		StatusCode: http.StatusOK,
		Body:       body,
		Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
	}
	info := &relaycommon.RelayInfo{
		ChannelMeta: &relaycommon.ChannelMeta{UpstreamModelName: "cohere-test"},
		RelayFormat: types.RelayFormatOpenAI,
		IsStream:    true,
		DisablePing: true,
	}
	return c, recorder, resp, info
}

// 上游零帧 EOF：必须返回非 nil（ADR 0016 D3）。
func TestCohereStreamHandlerEmptyStreamReturnsError(t *testing.T) {
	c, _, resp, info := newCohereStreamContext(t, io.NopCloser(&emptyCohereReader{}))

	usage, err := cohereStreamHandler(c, info, resp)

	require.NotNil(t, err)
	assert.Equal(t, types.ErrorCodeEmptyResponse, err.GetErrorCode())
	assert.Nil(t, usage)
}

// 写出内容帧后读流失败：已提交失败仍必须返回错误（ADR 0016 D3）。
func TestCohereStreamHandlerCommittedReadErrorReturnsError(t *testing.T) {
	body := &cohereChunkThenErrReader{chunk: []byte("{\"text\":\"hello\",\"is_finished\":false}\n")}
	c, recorder, resp, info := newCohereStreamContext(t, body)

	usage, err := cohereStreamHandler(c, info, resp)

	require.NotNil(t, err, "读流失败不能吞成成功")
	assert.Equal(t, types.ErrorCodeBadResponseBody, err.GetErrorCode())
	assert.Nil(t, usage)
	require.True(t, helper.StreamCommitted(c))
	assert.Contains(t, recorder.Body.String(), `"content":"hello"`)
}

type emptyCohereReader struct{}

func (r *emptyCohereReader) Read([]byte) (int, error) { return 0, io.EOF }
func (r *emptyCohereReader) Close() error             { return nil }
