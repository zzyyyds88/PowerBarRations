package palm

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/zzyyyds88/PowerBarRations/relaykit/types"
)

// streamRecorder 补上 gin.Context.Stream 依赖的 CloseNotify/Flush。
type streamRecorder struct {
	*httptest.ResponseRecorder
	closeNotify chan bool
}

func newStreamRecorder() *streamRecorder {
	return &streamRecorder{ResponseRecorder: httptest.NewRecorder(), closeNotify: make(chan bool)}
}

func (r *streamRecorder) CloseNotify() <-chan bool { return r.closeNotify }
func (r *streamRecorder) Flush()                   {}

type failingPalmReader struct{}

func (r failingPalmReader) Read([]byte) (int, error) {
	return 0, errors.New("read tcp: connection reset by peer")
}
func (r failingPalmReader) Close() error { return nil }

// 上游读流失败：必须返回非 nil，且不得补写 [DONE] 伪装成功（ADR 0016 D3）。
func TestPalmStreamHandlerReadErrorReturnsError(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := newStreamRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	resp := &http.Response{StatusCode: http.StatusOK, Body: failingPalmReader{}}

	err, _ := palmStreamHandler(c, resp)

	require.NotNil(t, err)
	assert.Equal(t, types.ErrorCodeBadResponseBody, err.GetErrorCode())
	assert.NotContains(t, recorder.Body.String(), "[DONE]")
}

// 上游响应体非法 JSON：同样必须返回非 nil（ADR 0016 D3）。
func TestPalmStreamHandlerBadJSONReturnsError(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := newStreamRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	resp := &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(&badJSONReader{})}

	err, _ := palmStreamHandler(c, resp)

	require.NotNil(t, err)
	assert.Equal(t, types.ErrorCodeBadResponseBody, err.GetErrorCode())
	assert.NotContains(t, recorder.Body.String(), "[DONE]")
}

type badJSONReader struct{ sent bool }

func (r *badJSONReader) Read(p []byte) (int, error) {
	if r.sent {
		return 0, io.EOF
	}
	r.sent = true
	return copy(p, "not-json"), nil
}

func (r *badJSONReader) Close() error { return nil }
