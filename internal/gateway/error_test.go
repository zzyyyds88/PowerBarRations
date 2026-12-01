package gateway

import (
	"net/http"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/zzyyyds88/PowerBarRations/internal/contract"
	pbrroute "github.com/zzyyyds88/PowerBarRations/internal/route"
	"github.com/zzyyyds88/PowerBarRations/relaykit/types"
)

func TestProjectMatrix(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name        string
		kind        pbrroute.ErrorKind
		err         *types.NewAPIError
		wantStatus  int
		wantCode    contract.Code
		wantRetry   int
	}{
		{
			name:       "client canceled never writes a response",
			kind:       pbrroute.KindCanceled,
			err:        &types.NewAPIError{StatusCode: 500},
			wantStatus: 0,
			wantCode:   contract.CodeClientCanceled,
		},
		{
			name:       "upstream transport failure is 502",
			kind:       pbrroute.KindSoftTransient,
			err:        &types.NewAPIError{StatusCode: 500},
			wantStatus: http.StatusBadGateway,
			wantCode:   contract.CodeUpstreamUnavailable,
		},
		{
			name:       "member timeout is 504",
			kind:       pbrroute.KindTimeout,
			err:        &types.NewAPIError{StatusCode: 500},
			wantStatus: http.StatusGatewayTimeout,
			wantCode:   contract.CodeUpstreamTimeout,
		},
		{
			name:       "request budget is 504",
			kind:       pbrroute.KindRequestTimeout,
			err:        &types.NewAPIError{StatusCode: http.StatusGatewayTimeout},
			wantStatus: http.StatusGatewayTimeout,
			wantCode:   contract.CodeRequestTimeout,
		},
		{
			name:       "upstream 200 with error object is never returned as 200",
			kind:       pbrroute.KindUpstreamReject,
			err:        &types.NewAPIError{StatusCode: http.StatusOK},
			wantStatus: http.StatusBadGateway,
			wantCode:   contract.CodeBadGateway,
		},
		{
			name:       "upstream 400 rejection keeps 4xx class",
			kind:       pbrroute.KindUpstreamReject,
			err:        &types.NewAPIError{StatusCode: http.StatusBadRequest},
			wantStatus: http.StatusBadRequest,
			wantCode:   contract.CodeUpstreamRejected,
		},
		{
			name:       "client error is 400",
			kind:       pbrroute.KindClientError,
			err:        &types.NewAPIError{StatusCode: 500},
			wantStatus: http.StatusBadRequest,
			wantCode:   contract.CodeInvalidRequest,
		},
		{
			name:       "bad request body keeps 422",
			kind:       pbrroute.KindClientError,
			err:        &types.NewAPIError{StatusCode: http.StatusUnprocessableEntity},
			wantStatus: http.StatusUnprocessableEntity,
			wantCode:   contract.CodeInvalidRequest,
		},
		{
			name:       "auth failure is 401",
			kind:       pbrroute.KindHardAuth,
			err:        &types.NewAPIError{StatusCode: http.StatusUnauthorized},
			wantStatus: http.StatusUnauthorized,
			wantCode:   contract.CodeUnauthorized,
		},
		{
			name:       "forbidden stays 403",
			kind:       pbrroute.KindHardAuth,
			err:        &types.NewAPIError{StatusCode: http.StatusForbidden},
			wantStatus: http.StatusForbidden,
			wantCode:   contract.CodeForbidden,
		},
		{
			name:       "upstream rate limit keeps retry-after",
			kind:       pbrroute.KindSoftRateLimit,
			err:        &types.NewAPIError{StatusCode: http.StatusTooManyRequests, RetryAfterSeconds: 12},
			wantStatus: http.StatusTooManyRequests,
			wantCode:   contract.CodeUpstreamRateLimited,
			wantRetry:  12,
		},
		{
			name:       "local throttle is rate_limited",
			kind:       pbrroute.KindLocalThrottle,
			err:        &types.NewAPIError{StatusCode: http.StatusTooManyRequests, RetryAfterSeconds: 3},
			wantStatus: http.StatusTooManyRequests,
			wantCode:   contract.CodeRateLimited,
			wantRetry:  3,
		},
	}

	for _, tc := range tests {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := Project(tc.kind, tc.err)
			require.Equal(t, tc.wantStatus, got.Status)
			require.Equal(t, tc.wantCode, got.Code)
			require.Equal(t, contract.TypePBR, got.Type)
			require.Equal(t, tc.wantRetry, got.RetryAfterSeconds)
			require.Equal(t, tc.wantStatus > 0, got.IsWriteable())
		})
	}
}

func TestProjectNoAvailableMember(t *testing.T) {
	t.Parallel()

	// 成员耗尽在分类上属于 soft_transient，但对外必须是 503 + 稳定 code。
	got := Project(pbrroute.KindSoftTransient, pbrroute.NoAvailableError("lane-alpha"))
	require.Equal(t, http.StatusServiceUnavailable, got.Status)
	require.Equal(t, contract.CodeNoAvailableMember, got.Code)
	require.Contains(t, got.Message, "lane-alpha")
}

func TestAsCommittedFailure(t *testing.T) {
	t.Parallel()

	base := &contract.CommittedFailure{Detail: "response.failed already written"}
	_, ok := contract.AsCommittedFailure(base)
	require.True(t, ok)

	wrapped := contract.NewCommittedFailure(base, "wrapped")
	got, ok := contract.AsCommittedFailure(wrapped)
	require.True(t, ok)
	require.Equal(t, "wrapped", got.Detail)

	_, ok = contract.AsCommittedFailure(nil)
	require.False(t, ok)
}
