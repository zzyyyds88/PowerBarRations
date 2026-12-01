package netguard

import "testing"

// SSRF 校验的单测（M4 T4.2）：scheme/host/内网判定必须精确。
func TestValidateUpstreamURL(t *testing.T) {
	cases := []struct {
		name         string
		raw          string
		allowPrivate bool
		wantReason   Reason // 空 = 通过
	}{
		{"公网 https", "https://api.example.com/v1", false, ""},
		{"公网 http 带端口", "http://api.example.com:8080/v1", false, ""},
		{"裸 host 无 scheme", "api.example.com/v1", false, ReasonInvalidScheme},
		{"ftp scheme", "ftp://api.example.com/x", false, ReasonInvalidScheme},
		{"空串", "", false, ReasonMissingHost},
		{"file scheme", "file:///etc/passwd", false, ReasonInvalidScheme},
		{"gopher scheme", "gopher://127.0.0.1:6379/_x", false, ReasonInvalidScheme},
		{"localhost", "http://localhost:8080/x", false, ReasonPrivateAddress},
		{"localhost 子域", "http://api.localhost/x", false, ReasonPrivateAddress},
		{"IPv4 loopback", "http://127.0.0.1:8000/x", false, ReasonPrivateAddress},
		{"IPv4 loopback 变体", "http://127.10.0.1/x", false, ReasonPrivateAddress},
		{"IPv4-mapped loopback", "http://[::ffff:127.0.0.1]/x", false, ReasonPrivateAddress},
		{"IPv6 loopback", "http://[::1]/x", false, ReasonPrivateAddress},
		{"RFC1918 10/8", "http://10.1.2.3/x", false, ReasonPrivateAddress},
		{"RFC1918 172.16/12", "http://172.16.0.9/x", false, ReasonPrivateAddress},
		{"RFC1918 192.168/16", "http://192.168.1.1/x", false, ReasonPrivateAddress},
		{"链路本地 IPv4（云元数据）", "http://169.254.169.254/latest/meta-data", false, ReasonPrivateAddress},
		{"链路本地 IPv6", "http://[fe80::1]/x", false, ReasonPrivateAddress},
		{"IPv6 ULA", "http://[fd00::1]/x", false, ReasonPrivateAddress},
		{"未指定地址", "http://0.0.0.0:80/x", false, ReasonPrivateAddress},
		{"公网 IP", "http://93.184.216.34/x", false, ""},
		// 显式放行内网目标（家庭内网自建上游）。
		{"放行后 loopback 通过", "http://127.0.0.1:8000/x", true, ""},
		{"放行后 RFC1918 通过", "http://192.168.3.91:8080/v1", true, ""},
		// 放行内网不等于放行非法 scheme。
		{"放行后仍拒绝 ftp", "ftp://10.0.0.1/x", true, ReasonInvalidScheme},
		{"放行后仍拒绝空 host", "http://", true, ReasonMissingHost},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateUpstreamURL(tc.raw, tc.allowPrivate)
			if tc.wantReason == "" {
				if err != nil {
					t.Fatalf("期望通过，实际拒绝：%v", err)
				}
				return
			}
			if err == nil {
				t.Fatalf("期望拒绝（%s），实际通过", tc.wantReason)
			}
			if err.Reason != tc.wantReason {
				t.Fatalf("期望 reason=%s，实际=%s", tc.wantReason, err.Reason)
			}
		})
	}
}

func TestIsPrivateHost(t *testing.T) {
	private := []string{"localhost", "LOCALHOST", "a.localhost", "127.0.0.1", "::1", "10.0.0.1", "fd12::1", "169.254.1.1"}
	for _, host := range private {
		if !IsPrivateHost(host) {
			t.Fatalf("%q 应判为内网/本机地址", host)
		}
	}
	public := []string{"api.example.com", "8.8.8.8", "93.184.216.34", "2606:4700::1111"}
	for _, host := range public {
		if IsPrivateHost(host) {
			t.Fatalf("%q 不应判为内网地址", host)
		}
	}
}