package controller

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// 落库/导出的错误摘要必须先过 secret scrubbing：上游错误体可能回显
// Authorization / api key，而 error_summary 与 attempts[].msg 会原样
// 出现在 /api/logs 与 NDJSON 导出（ADR 0016 D4）。
func TestMaskedErrorSummaryScrubsSecrets(t *testing.T) {
	t.Parallel()

	secrets := []string{
		"sk-abcdef0123456789abcdef0123456789",
		"Bearer abcdefghijklmnopqrstuvwxyz012345",
	}
	inputs := []string{
		"upstream returned 401: Authorization: " + secrets[0],
		"bad request: api_key=" + secrets[0] + " rejected",
		"proxy header Authorization: " + secrets[1],
	}
	for _, in := range inputs {
		out := maskedErrorSummary(in)
		for _, secret := range secrets {
			require.NotContains(t, out, secret, "摘要不得包含原始密钥")
		}
	}
}

func TestMaskedErrorSummaryTruncates(t *testing.T) {
	t.Parallel()

	out := maskedErrorSummary(strings.Repeat("a", 5000))
	require.LessOrEqual(t, len(out), 2048)
}