package coreadapter

import (
	"context"
	"crypto/x509"
	"errors"
	"net"

	mhttp "github.com/metacubex/http"
	mtls "github.com/metacubex/tls"
)

// IP.SB 可能拒绝 HTTP 库的默认 User-Agent。只为内置回显端点设置固定标识。
const egressIPSBUserAgent = "Nodex/egress-check"

func requestEgressThroughConn(ctx context.Context, conn net.Conn, address string) (*mhttp.Response, error) {
	if address == ipv4EgressEndpoint || address == ipv6EgressEndpoint {
		return requestThroughConnWithUserAgent(ctx, conn, address, mhttp.MethodGet, egressIPSBUserAgent)
	}
	return requestThroughConn(ctx, conn, address, mhttp.MethodGet)
}

func egressErrorMessage(err error) string {
	var hostname x509.HostnameError
	var authority x509.UnknownAuthorityError
	var invalid x509.CertificateInvalidError
	var verification *mtls.CertificateVerificationError
	switch {
	case errors.As(err, &hostname):
		return "出口检测收到与目标域名不匹配的 TLS 证书，请检查当前网络或节点后重试。"
	case errors.As(err, &authority):
		return "出口检测收到不受信任的 TLS 证书，请检查当前网络或节点后重试。"
	case errors.As(err, &invalid), errors.As(err, &verification):
		return "出口检测的 TLS 证书未通过验证，请检查系统时间和当前网络后重试。"
	default:
		return redactLog(err.Error())
	}
}
