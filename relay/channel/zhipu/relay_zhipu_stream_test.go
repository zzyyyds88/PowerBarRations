package zhipu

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

type zhipuChunkThenErrReader struct {
	chunk []byte
	sent  bool
}

func (r *zhipuChunkThenErrReader) Read(p []byte) (int, error) {
	if !r.sent {
		r.sent = true
		return copy(p, r.chunk), nil
	}
	return 0, errors.New("read tcp: connection reset by peer")
}

func (r *zhipuChunkThenErrReader) Close() error { return nil }

func newZhipuStreamContext(t *testing.T, body io.ReadCloser) (*gin.Context, *streamRecorder, *http.Response, *relaycommon.RelayInfo) {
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
		ChannelMeta: &relaycommon.ChannelMeta{UpstreamModelName: "glm-test"},
		RelayFormat: types.RelayFormatOpenAI,
		IsStream:    true,
		DisablePing: true,
	}
	return c, recorder, resp, info
}

// 上游零帧 EOF：必须返回非 nil（ADR 0016 D3）。
func TestZhipuStreamHandlerEmptyStreamReturnsError(t *testing.T) {
	c, _, resp, info := newZhipuStreamContext(t, io.NopCloser(&emptyZhipuReader{}))

	usage, err := zhipuStreamHandler(c, info, resp)

	require.NotNil(t, err)
	assert.Equal(t, types.ErrorCodeEmptyResponse, err.GetErrorCode())
	assert.Nil(t, usage)
}

// 写出内容帧后读流失败：已提交失败仍必须返回错误（ADR 0016 D3）。
func TestZhipuStreamHandlerCommittedReadErrorReturnsError(t *testing.T) {
	body := &zhipuChunkThenErrReader{chunk: []byte("data: hello\n")}
	c, recorder, resp, info := newZhipuStreamContext(t, body)

	usage, err := zhipuStreamHandler(c, info, resp)

	require.NotNil(t, err, "读流失败不能吞成成功")
	assert.Equal(t, types.ErrorCodeBadResponseBody, err.GetErrorCode())
	assert.Nil(t, usage)
	require.True(t, helper.StreamCommitted(c))
	assert.Contains(t, recorder.Body.String(), `hello`)
}

type emptyZhipuReader struct{}

func (r *emptyZhipuReader) Read([]byte) (int, error) { return 0, io.EOF }
func (r *emptyZhipuReader) Close() error             { return nil }
