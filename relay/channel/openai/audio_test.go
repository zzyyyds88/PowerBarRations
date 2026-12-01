package openai

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/zzyyyds88/PowerBarRations/constant"
	relaycommon "github.com/zzyyyds88/PowerBarRations/relay/common"
	"github.com/zzyyyds88/PowerBarRations/relay/helper"
	"github.com/zzyyyds88/PowerBarRations/relaykit/dto"
	"github.com/zzyyyds88/PowerBarRations/relaykit/types"
)

// ttsGatedErrReader 先交付一个内容帧，等测试确认该帧已写给客户端后再返回
// 读错误。这样"已提交失败"是确定的，不受 scanner 与 data worker 调度顺序影响。
type ttsGatedErrReader struct {
	chunk  []byte
	proceed <-chan struct{}
	sent   bool
}

func (r *ttsGatedErrReader) Read(p []byte) (int, error) {
	if !r.sent {
		r.sent = true
		return copy(p, r.chunk), nil
	}
	<-r.proceed
	return 0, errors.New("read tcp: connection reset by peer")
}

func (r *ttsGatedErrReader) Close() error { return nil }

// committedRecorder 在写入目标内容后放行上游读错误。
type committedRecorder struct {
	*httptest.ResponseRecorder
	once    sync.Once
	proceed chan struct{}
}

func (r *committedRecorder) Write(p []byte) (int, error) {
	n, err := r.ResponseRecorder.Write(p)
	r.once.Do(func() { close(r.proceed) })
	return n, err
}

func (r *committedRecorder) Flush() {}

func newTTSStreamContext(t *testing.T, body io.ReadCloser, writer http.ResponseWriter) (*gin.Context, *httptest.ResponseRecorder, *http.Response, *relaycommon.RelayInfo) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	oldTimeout := constant.StreamingTimeout
	constant.StreamingTimeout = 30
	t.Cleanup(func() { constant.StreamingTimeout = oldTimeout })

	c, _ := gin.CreateTestContext(writer)
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/audio/speech", nil)
	resp := &http.Response{
		StatusCode: http.StatusOK,
		Body:       body,
		Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
	}
	info := &relaycommon.RelayInfo{
		ChannelMeta: &relaycommon.ChannelMeta{UpstreamModelName: "tts-test"},
		IsStream:    true,
		DisablePing: true,
	}
	recorder, _ := writer.(*committedRecorder)
	if recorder != nil {
		return c, recorder.ResponseRecorder, resp, info
	}
	return c, writer.(*httptest.ResponseRecorder), resp, info
}

// TTS 流零内容帧：上游空响应必须返回非 nil（ADR 0016 D3）。
func TestOpenaiTTSStreamEmptyReturnsError(t *testing.T) {
	c, _, resp, info := newTTSStreamContext(t, io.NopCloser(&emptyReader{}), httptest.NewRecorder())

	usage, err := OpenaiTTSHandler(c, resp, info)

	require.NotNil(t, err)
	assert.Equal(t, types.ErrorCodeEmptyResponse, err.GetErrorCode())
	assert.Nil(t, usage)
}

// TTS 流在写出内容帧后读流失败：已提交失败仍必须返回错误（ADR 0016 D3）。
func TestOpenaiTTSStreamCommittedReadErrorReturnsError(t *testing.T) {
	proceed := make(chan struct{})
	writer := &committedRecorder{ResponseRecorder: httptest.NewRecorder(), proceed: proceed}
	body := &ttsGatedErrReader{chunk: []byte("data: audio-bytes\n\n"), proceed: proceed}
	c, _, resp, info := newTTSStreamContext(t, body, writer)

	done := make(chan struct{})
	var (
		usage *dto.Usage
		err   *types.NewAPIError
	)
	go func() {
		defer close(done)
		usage, err = OpenaiTTSHandler(c, resp, info)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("TTS stream handler did not finish")
	}

	require.NotNil(t, err, "读流失败不能吞成成功")
	assert.Equal(t, types.ErrorCodeBadResponseBody, err.GetErrorCode())
	assert.Nil(t, usage)
	require.True(t, helper.StreamCommitted(c), "内容帧已写出，本次属于已提交失败")
}

type emptyReader struct{}

func (r *emptyReader) Read([]byte) (int, error) { return 0, io.EOF }
func (r *emptyReader) Close() error             { return nil }
