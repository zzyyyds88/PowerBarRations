// Package netguard 是管理面出站地址的唯一校验入口（ADR 0016、design-v1 §19）。
//
// 渠道 base_url / proxy、webhook 目标、批量拉取模型的 base_url 都是**由配置
// 写入**的出站目标：若允许任意地址，单用户网关也会被当作内网探针（访问
// loopback、云元数据 169.254.169.254、RFC1918 内网服务）。本包统一判定：
//   - scheme 仅 http/https；
//   - host 非空；
//   - 默认拒绝 loopback / 链路本地 / RFC1918（含 IPv6 ULA）与未指定地址；
//   - 显式系统选项 allow_private_upstream=true 时放行内网目标（家庭内网自建
//     上游、本机代理等运维场景）。
//
// 局限（刻意保留）：只按**字面 host/IP** 判定，不做 DNS 解析。原因：
//   - 写配置是管理员低频动作，解析失败会把合法配置挡在门外；
//   - 单用户自用网关不面向公网多租户，威胁模型是"误配/被诱导写配置"，
//     而不是攻击者控制 DNS。
// DNS 重绑定不在本层防御范围内，需要真正的出站代理层（不在当前设计边界内）。
package netguard

import (
	"fmt"
	"net/netip"
	"net/url"
	"strings"

	"github.com/zzyyyds88/PowerBarRations/common"
)

// OptionAllowPrivateUpstream 是放行内网出站目标的系统选项键（api-spec §5.1）。
// 值为 "true" 时放行；其余（含未设置）一律拒绝。
const OptionAllowPrivateUpstream = "PBRAllowPrivateUpstream"

// Reason 是校验失败的结构化原因；对外由调用方映射成稳定的 error.code。
type Reason string

const (
	ReasonInvalidURL     Reason = "invalid_url"
	ReasonInvalidScheme  Reason = "invalid_scheme"
	ReasonMissingHost    Reason = "missing_host"
	ReasonPrivateAddress Reason = "private_address"
)

// Error 是出站地址校验失败。调用方按 Reason 决定 message，code 由字段上下文决定
// （base_url → invalid_base_url，proxy → invalid_proxy_url，webhook → invalid_webhook_url）。
type Error struct {
	Reason Reason
	Host   string
}

func (e *Error) Error() string {
	switch e.Reason {
	case ReasonInvalidScheme:
		return fmt.Sprintf("unsupported scheme: only http/https are allowed")
	case ReasonMissingHost:
		return "host is empty"
	case ReasonPrivateAddress:
		return fmt.Sprintf("host %q is a private/loopback/link-local address", e.Host)
	default:
		return "not a valid http(s) URL"
	}
}

// AllowPrivateUpstream 读取系统选项（进程内 OptionMap，配置 PUT 即生效）。
func AllowPrivateUpstream() bool {
	common.OptionMapRWMutex.RLock()
	raw := common.OptionMap[OptionAllowPrivateUpstream]
	common.OptionMapRWMutex.RUnlock()
	return strings.EqualFold(strings.TrimSpace(raw), "true")
}

// ValidateUpstreamURL 校验一个出站目标地址；allowPrivate=false 时拒绝内网目标。
func ValidateUpstreamURL(raw string, allowPrivate bool) *Error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return &Error{Reason: ReasonMissingHost}
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return &Error{Reason: ReasonInvalidURL}
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return &Error{Reason: ReasonInvalidScheme}
	}
	host := parsed.Hostname()
	if host == "" {
		return &Error{Reason: ReasonMissingHost}
	}
	if allowPrivate {
		return nil
	}
	if IsPrivateHost(host) {
		return &Error{Reason: ReasonPrivateAddress, Host: host}
	}
	return nil
}

// IsPrivateHost 判定字面 host 是否属于内网/本机地址。
//
// 覆盖：localhost 与其子域、IPv4/IPv6 字面量中的 loopback、link-local、
// RFC1918、IPv6 ULA（fc00::/7）、未指定地址（0.0.0.0/::）。IPv4-mapped IPv6
// 先 Unmap 再判定，避免 ::ffff:127.0.0.1 绕过。
func IsPrivateHost(host string) bool {
	normalized := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if normalized == "localhost" || strings.HasSuffix(normalized, ".localhost") {
		return true
	}
	addr, err := netip.ParseAddr(normalized)
	if err != nil {
		return false
	}
	addr = addr.Unmap()
	return addr.IsLoopback() ||
		addr.IsLinkLocalUnicast() ||
		addr.IsLinkLocalMulticast() ||
		addr.IsPrivate() ||
		addr.IsUnspecified()
}