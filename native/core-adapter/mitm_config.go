package coreadapter

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/rogpeppe/go-internal/renameio"
)

const mitmMaxHosts = 64

type mitmSettings struct {
	Hosts        []string `json:"hosts"`
	Certificate  []byte   `json:"certificate,omitempty"`
	ProtectedKey []byte   `json:"protectedKey,omitempty"`
}

type mitmCertificate struct {
	Fingerprint string `json:"fingerprint"`
	NotAfter    string `json:"notAfter"`
	PEM         string `json:"pem,omitempty"`
	Path        string `json:"path,omitempty"`
}

type mitmStatus struct {
	Supported     bool             `json:"supported"`
	Enabled       bool             `json:"enabled"`
	Hosts         []string         `json:"hosts"`
	ProxyAddress  string           `json:"proxyAddress,omitempty"`
	ProxyUser     string           `json:"proxyUser,omitempty"`
	ProxyPassword string           `json:"proxyPassword,omitempty"`
	Certificate   *mitmCertificate `json:"certificate,omitempty"`
}

type mitmTarget struct {
	host string
	port string
}

func (target mitmTarget) authority() string { return net.JoinHostPort(target.host, target.port) }

func (target mitmTarget) display() string {
	if target.port == "443" {
		return target.host
	}
	return target.authority()
}

// 仅接受精确的 ASCII 主机名及可选端口。通配符、IP、URL 和用户信息都不应成为签发范围。
func parseMitmTarget(value string) (mitmTarget, bool) {
	host, port := strings.ToLower(strings.TrimSpace(value)), "443"
	if strings.Contains(host, ":") {
		var err error
		host, port, err = net.SplitHostPort(host)
		if err != nil {
			return mitmTarget{}, false
		}
	}
	number, err := strconv.Atoi(port)
	if err != nil || number < 1 || number > 65535 {
		return mitmTarget{}, false
	}
	host = strings.TrimSuffix(host, ".")
	if len(host) == 0 || len(host) > 253 || net.ParseIP(host) != nil || (host != "localhost" && !strings.Contains(host, ".")) {
		return mitmTarget{}, false
	}
	for _, label := range strings.Split(host, ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return mitmTarget{}, false
		}
		for _, runeValue := range label {
			if !(runeValue >= 'a' && runeValue <= 'z' || runeValue >= '0' && runeValue <= '9' || runeValue == '-') {
				return mitmTarget{}, false
			}
		}
	}
	return mitmTarget{host, strconv.Itoa(number)}, true
}

func mitmHosts(hosts []string) ([]string, error) {
	if len(hosts) > mitmMaxHosts {
		return nil, failure("MITM_HOSTS_LIMIT", "HTTPS 调试最多配置 64 个主机名", false)
	}
	result := make([]string, 0, len(hosts))
	seen := make(map[string]bool, len(hosts))
	for _, host := range hosts {
		target, valid := parseMitmTarget(host)
		if !valid {
			return nil, failure("MITM_INVALID_HOST", "请输入精确域名和可选端口，例如 example.com、localhost:8443", false)
		}
		value := target.display()
		if !seen[value] {
			result = append(result, value)
			seen[value] = true
		}
	}
	return result, nil
}

func mitmSettingsPath(directory string) string { return filepath.Join(directory, "https-debug.json") }

func loadMitmSettings(directory string) (mitmSettings, error) {
	settings := mitmSettings{Hosts: []string{}}
	raw, err := readMitmSettingsFile(directory)
	defer clear(raw)
	if errors.Is(err, os.ErrNotExist) {
		return settings, nil
	}
	if err != nil || len(raw) > 64<<10 || json.Unmarshal(raw, &settings) != nil {
		return mitmSettings{}, failure("MITM_STORAGE", "无法读取 HTTPS 调试设置", true)
	}
	settings.Hosts, err = mitmHosts(settings.Hosts)
	if err != nil {
		return mitmSettings{}, err
	}
	return settings, nil
}

func saveMitmSettings(directory string, settings mitmSettings) error {
	err := checkMitmSettingsDir(directory)
	if err == nil {
		var data []byte
		data, err = json.Marshal(settings)
		if err == nil {
			defer clear(data)
			err = renameio.WriteFile(mitmSettingsPath(directory), data)
		}
	}
	if err != nil {
		return failure("MITM_STORAGE", "无法保存 HTTPS 调试设置", true)
	}
	return nil
}

func (settings mitmSettings) certificateInfo() (*mitmCertificate, error) {
	if len(settings.Certificate) == 0 {
		return nil, nil
	}
	certificate, err := x509.ParseCertificate(settings.Certificate)
	if err != nil || !certificate.IsCA {
		return nil, failure("MITM_CERTIFICATE", "HTTPS 调试证书无效，请重新生成", false)
	}
	fingerprint := sha256.Sum256(settings.Certificate)
	return &mitmCertificate{Fingerprint: strings.ToUpper(hex.EncodeToString(fingerprint[:])), NotAfter: certificate.NotAfter.UTC().Format(time.RFC3339)}, nil
}

func generateMitmCA(now time.Time) ([]byte, *ecdsa.PrivateKey, error) {
	privateKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	name := pkix.Name{CommonName: "Nodex 本机 HTTPS 调试 CA"}
	template := &x509.Certificate{
		Subject: name, NotBefore: now.Add(-5 * time.Minute), NotAfter: now.AddDate(1, 0, 0),
		BasicConstraintsValid: true, IsCA: true, MaxPathLen: 0, MaxPathLenZero: true,
		KeyUsage: x509.KeyUsageCertSign, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	certificate, err := x509.CreateCertificate(rand.Reader, template, template, &privateKey.PublicKey, privateKey)
	return certificate, privateKey, err
}

func (settings *mitmSettings) createCertificate(now time.Time, storageKey *mitmKeyState) error {
	certificate, key, err := generateMitmCA(now)
	if err != nil {
		return err
	}
	plainKey, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return err
	}
	defer clear(plainKey)
	protected, err := protectMitmKey(plainKey, storageKey)
	if err != nil {
		return err
	}
	clear(settings.ProtectedKey)
	settings.Certificate, settings.ProtectedKey = certificate, protected
	return nil
}

func (settings mitmSettings) openCA(now time.Time, storageKey *mitmKeyState) (*x509.Certificate, *ecdsa.PrivateKey, error) {
	public, err := x509.ParseCertificate(settings.Certificate)
	if err != nil || !public.IsCA || now.Before(public.NotBefore) || !now.Before(public.NotAfter) {
		return nil, nil, errors.New("证书缺失或过期")
	}
	plain, err := unprotectMitmKey(settings.ProtectedKey, storageKey)
	if err != nil {
		return nil, nil, err
	}
	defer clear(plain)
	parsed, err := x509.ParsePKCS8PrivateKey(plain)
	signer, ok := parsed.(*ecdsa.PrivateKey)
	if err != nil || !ok || !signer.PublicKey.Equal(public.PublicKey) {
		return nil, nil, errors.New("证书和私钥不匹配")
	}
	return public, signer, nil
}

func exportMitmCertificate(directory string, settings mitmSettings) (mitmCertificate, error) {
	info, err := settings.certificateInfo()
	if err != nil {
		return mitmCertificate{}, err
	}
	if info == nil {
		return mitmCertificate{}, failure("MITM_CERTIFICATE", "请先生成 HTTPS 调试证书", false)
	}
	info.PEM = string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: settings.Certificate}))
	info.Path = filepath.Join(directory, "Nodex-HTTPS-Debug-CA.crt")
	if err := renameio.WriteFile(info.Path, []byte(info.PEM)); err != nil {
		return mitmCertificate{}, failure("MITM_STORAGE", "无法导出 HTTPS 调试证书", true)
	}
	return *info, nil
}

func issueMitmLeaf(ca *x509.Certificate, signer *ecdsa.PrivateKey, hostname string) (tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	now := time.Now()
	start, end := now.Add(-time.Minute), now.Add(24*time.Hour)
	if ca.NotAfter.Before(end) {
		end = ca.NotAfter
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return tls.Certificate{}, err
	}
	template := &x509.Certificate{
		SerialNumber: serial, DNSNames: []string{hostname}, NotBefore: start, NotAfter: end,
		BasicConstraintsValid: true, KeyUsage: x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	leaf, err := x509.CreateCertificate(rand.Reader, template, ca, &key.PublicKey, signer)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.Certificate{Certificate: [][]byte{leaf}, PrivateKey: key}, nil
}
