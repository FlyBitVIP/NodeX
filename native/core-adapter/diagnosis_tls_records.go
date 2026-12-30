package coreadapter

import (
	"encoding/binary"

	"golang.org/x/crypto/cryptobyte"
)

const (
	diagnosticTLSRecordLimit = (16 + 2) * 1024
	diagnosticTLSHelloLimit  = 32 * 1024
)

type diagnosticTLSRecords struct {
	header     [5]byte
	headerSize int
	remaining  int
	recordEnd  int
	protected  bool
	invalid    bool
	hello      diagnosticTLSHello
	alert      [2]byte
	alertSize  int
}

// TCP 一次读写可能拆分 TLS 记录，握手消息也可能跨记录。只保留首个 Hello 的必要数据，
// 后续密文、证书记录和业务载荷不进入观察缓存。
func (r *diagnosticTLSRecords) read(data []byte, helloType byte, observeHello func([]byte), observeAlert func([]byte)) {
	for len(data) > 0 && !r.invalid {
		if r.remaining == 0 {
			n := copy(r.header[r.headerSize:], data)
			r.headerSize += n
			data = data[n:]
			if r.headerSize < len(r.header) {
				return
			}
			r.remaining = int(binary.BigEndian.Uint16(r.header[3:]))
			if r.header[1] != 3 || r.remaining <= 0 || r.remaining > diagnosticTLSRecordLimit {
				r.invalid = true
				r.hello.discard()
				return
			}
			r.recordEnd += len(r.header) + r.remaining
			r.alertSize = 0
		}
		n := min(len(data), r.remaining)
		payload := data[:n]
		r.remaining -= n
		data = data[n:]
		switch r.header[0] {
		case 22: // handshake
			if !r.protected && !r.hello.done {
				r.hello.read(payload, helloType, r.recordEnd, observeHello)
			}
		case 21: // alert，TLS 1.2 也可能使用这一类型发送密文。
			if observeAlert != nil && r.alertSize < len(r.alert) {
				if r.protected {
					r.alertSize = len(r.alert)
					observeAlert(nil)
				} else {
					r.alertSize += copy(r.alert[r.alertSize:], payload)
					if r.alertSize == len(r.alert) || r.remaining == 0 {
						observeAlert(r.alert[:r.alertSize])
					}
				}
			}
		case 20, 23: // ChangeCipherSpec 或 ApplicationData，后续内容不能当明文解释。
			r.protected = true
		}
		if r.remaining == 0 {
			r.headerSize = 0
		}
		if observeAlert == nil && r.hello.done {
			return
		}
	}
}

type diagnosticTLSHello struct {
	bytes       []byte
	size        int
	recordBytes int
	done        bool
}

func (h *diagnosticTLSHello) read(data []byte, kind byte, recordEnd int, observe func([]byte)) {
	if len(h.bytes) < 4 {
		n := min(4-len(h.bytes), len(data))
		h.bytes = append(h.bytes, data[:n]...)
		data = data[n:]
		if len(h.bytes) < 4 {
			return
		}
		h.size = 4 + (int(h.bytes[1])<<16 | int(h.bytes[2])<<8 | int(h.bytes[3]))
		if h.bytes[0] != kind || h.size <= 4 || h.size > diagnosticTLSHelloLimit {
			h.discard()
			return
		}
	}
	n := min(h.size-len(h.bytes), len(data))
	h.bytes = append(h.bytes, data[:n]...)
	if len(h.bytes) == h.size {
		h.recordBytes = recordEnd
		observe(h.bytes[4:])
		h.discard()
	}
}

func (h *diagnosticTLSHello) discard() {
	clear(h.bytes)
	h.bytes = nil
	h.done = true
}

func diagnosticClientHello(body []byte) (string, []string, bool) {
	input := cryptobyte.String(body)
	var ignored cryptobyte.String
	if !input.Skip(34) || !input.ReadUint8LengthPrefixed(&ignored) || !input.ReadUint16LengthPrefixed(&ignored) || !input.ReadUint8LengthPrefixed(&ignored) {
		return "", nil, false
	}
	exts, ok := diagnosticHelloExtensions(input)
	return exts.sni, exts.alpn, ok
}

func diagnosticServerHello(body []byte) (version, cipher uint16, alpn string, ok bool) {
	input := cryptobyte.String(body)
	var ignored cryptobyte.String
	if !input.ReadUint16(&version) || !input.Skip(32) || !input.ReadUint8LengthPrefixed(&ignored) || !input.ReadUint16(&cipher) || !input.Skip(1) {
		return 0, 0, "", false
	}
	exts, ok := diagnosticHelloExtensions(input)
	if exts.version != 0 {
		version = exts.version
	}
	if len(exts.alpn) == 1 {
		alpn = exts.alpn[0]
	}
	return version, cipher, alpn, ok
}

type diagnosticTLSExtensions struct {
	sni     string
	alpn    []string
	version uint16
}

func diagnosticHelloExtensions(input cryptobyte.String) (exts diagnosticTLSExtensions, ok bool) {
	if input.Empty() {
		return exts, true
	}
	var extensions cryptobyte.String
	if !input.ReadUint16LengthPrefixed(&extensions) || !input.Empty() {
		return exts, false
	}
	for !extensions.Empty() {
		var typ uint16
		var data cryptobyte.String
		if !extensions.ReadUint16(&typ) || !extensions.ReadUint16LengthPrefixed(&data) {
			return exts, false
		}
		switch typ {
		case 0: // server_name，服务端的 TLS 1.2 确认扩展为空。
			if data.Empty() {
				continue
			}
			var names cryptobyte.String
			if !data.ReadUint16LengthPrefixed(&names) || !data.Empty() {
				return exts, false
			}
			for !names.Empty() {
				var nameType uint8
				var host cryptobyte.String
				if !names.ReadUint8(&nameType) || !names.ReadUint16LengthPrefixed(&host) || host.Empty() {
					return exts, false
				}
				if nameType == 0 && exts.sni == "" {
					exts.sni = handshakeText(string(host))
				}
			}
		case 16: // application_layer_protocol_negotiation
			var protocols cryptobyte.String
			if !data.ReadUint16LengthPrefixed(&protocols) || !data.Empty() {
				return exts, false
			}
			for !protocols.Empty() {
				var protocol cryptobyte.String
				if !protocols.ReadUint8LengthPrefixed(&protocol) || protocol.Empty() {
					return exts, false
				}
				if len(exts.alpn) < 8 {
					exts.alpn = append(exts.alpn, handshakeText(string(protocol)))
				} else if len(exts.alpn) == 8 {
					exts.alpn = append(exts.alpn, "…")
				}
			}
		case 43: // supported_versions，ServerHello 在此记录最终选择的版本。
			if len(data) == 2 {
				_ = data.ReadUint16(&exts.version)
			}
		}
	}
	return exts, true
}
