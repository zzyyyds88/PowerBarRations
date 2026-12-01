// Package contract 定义 PBR 的对外错误契约。
//
// 本包只承载类型与稳定标识，不依赖 gin、GORM、relay 或选路层；
// 投影逻辑在 internal/gateway，写出适配在 controller。
package contract

// Code 是对外稳定的错误码。调用方按 Code 分支，不得解析 Message。
type Code string

const (
	CodeInvalidRequest      Code = "invalid_request"
	CodeUnauthorized        Code = "unauthorized"
	CodeForbidden           Code = "forbidden"
	CodeRateLimited         Code = "rate_limited"
	CodeUpstreamRateLimited Code = "upstream_rate_limited"
	CodeUpstreamRejected    Code = "upstream_rejected"
	CodeUpstreamTimeout     Code = "upstream_timeout"
	CodeUpstreamUnavailable Code = "upstream_unavailable"
	CodeBadGateway          Code = "bad_gateway"
	CodeNoAvailableMember   Code = "no_available_member"
	CodeRequestTimeout      Code = "request_timeout"
	CodeClientCanceled      Code = "client_canceled"
	CodeInternal            Code = "internal_error"
	// CodeFailedAfterCommit 只出现在日志与审计中，不写入 HTTP 响应。
	CodeFailedAfterCommit Code = "failed_after_commit"
)

// TypePBR 是对外错误对象的固定 type，不再透传上游 type。
const TypePBR = "pbr_error"

// ClientError 是唯一允许写给客户端的错误投影。
// Status == 0 表示客户端已断开、不应写任何响应。
type ClientError struct {
	Status            int
	Code              Code
	Type              string
	Message           string
	RetryAfterSeconds int
}

// IsWriteable 表示本次投影是否应该写出响应。客户端取消为 false。
func (e ClientError) IsWriteable() bool {
	return e.Status > 0
}

// CommittedFailure 表示响应已经写出（内容帧或协议失败终态），
// 但本次请求在语义上失败。控制器据此记失败、不重试、不二次写。
type CommittedFailure struct {
	Err    error
	Detail string
}

func (e *CommittedFailure) Error() string {
	if e == nil {
		return ""
	}
	if e.Detail != "" {
		return e.Detail
	}
	if e.Err != nil {
		return e.Err.Error()
	}
	return string(CodeFailedAfterCommit)
}

func (e *CommittedFailure) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Err
}

// NewCommittedFailure 构造已写出失败的终态。
func NewCommittedFailure(err error, detail string) *CommittedFailure {
	return &CommittedFailure{Err: err, Detail: detail}
}

// AsCommittedFailure 判断错误是否为已写出失败终态。
func AsCommittedFailure(err error) (*CommittedFailure, bool) {
	if err == nil {
		return nil, false
	}
	type unwrapper interface{ Unwrap() error }
	for err != nil {
		if cf, ok := err.(*CommittedFailure); ok {
			return cf, true
		}
		u, ok := err.(unwrapper)
		if !ok {
			break
		}
		next := u.Unwrap()
		if next == err {
			break
		}
		err = next
	}
	return nil, false
}
