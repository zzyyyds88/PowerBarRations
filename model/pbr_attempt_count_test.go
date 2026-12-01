package model

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

// total_attempts 只数真正发往上游的 success/failed，跳过留痕不算
// （routing-spec §9；输出速度样本依赖该口径）。
func TestCountUpstreamAttempts(t *testing.T) {
	attempts := []PBRAttempt{
		{Status: "disabled"},
		{Status: "cooldown"},
		{Status: "circuit_break"},
		{Status: "skipped"},
		{Status: "throttled"},
		{Status: "failed"},
		{Status: "success"},
	}
	assert.Equal(t, 2, CountUpstreamAttempts(attempts))
	assert.Equal(t, 0, CountUpstreamAttempts(nil))
	assert.Equal(t, 1, CountUpstreamAttempts([]PBRAttempt{{Status: "success"}}))
}