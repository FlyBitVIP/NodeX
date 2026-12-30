package mactun

import (
	"strings"
	"testing"
)

func TestReadRequest(t *testing.T) {
	if _, err := ReadRequest(strings.NewReader(`{"Exclude":["10.0.0.0/8","::/127"]}`)); err != nil {
		t.Fatal(err)
	}
	if req, err := ReadRequest(strings.NewReader(`{"ProxyPort":7890}`)); err != nil || req.ProxyPort != 7890 {
		t.Fatalf("系统代理请求无效：%+v %v", req, err)
	}
	for _, invalid := range []string{`{}`, `{"Exclude":["0.0.0.0/0"]}`, `{"Exclude":["10.1.0.0/8"]}`,
		`{"ProxyPort":0}`, `{"ProxyPort":-1}`, `{"ProxyPort":65536}`, `{"ProxyPort":7890,"Host":"remote"}`,
		`{"ProxyPort":7890,"Exclude":["10.0.0.0/8"]}`,
		`{"Exclude":["::/0"]}`, `{"Exclude":["bad"]}`, `{"Exclude":["127.0.0.0/8"],"command":"anything"}`,
		`{"Exclude":[` + strings.Repeat(`"10.0.0.0/8",`, 512) + `"10.0.0.0/8"]}`} {
		if _, err := ReadRequest(strings.NewReader(invalid)); err == nil {
			t.Fatal("不应接受无效控制请求")
		}
	}
}
