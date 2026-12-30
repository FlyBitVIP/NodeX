//go:build darwin && !ios

package main

/*
#cgo LDFLAGS: -framework Security -framework CoreFoundation
#include <Security/Security.h>
#include <launch.h>
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

// 不重新绑定路径。即使助手退出，监听端也由系统一直持有。
static int nodex_activate(int *out) {
	int *fds = NULL;
	size_t n = 0;
	int err = launch_activate_socket("Control", &fds, &n);
	if (err) return err;
	if (n == 1) *out = fds[0];
	else for (size_t i=0; i<n; ++i) close(fds[i]);
	free(fds);
	return n == 1 ? 0 : EINVAL;
}

// 仅依赖内核提供的连接方审计令牌，不能信任对端自报的 PID、路径或 Bundle ID。
// 按内置发布证书和包标识验证运行中的调用方，同时校验磁盘上的完整资源封印。
static int nodex_validate(int fd, const char *requirementText) {
	audit_token_t token;
	socklen_t len = sizeof(token);
	if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &len) != 0 || len != sizeof(token)) return 0;
	CFDataRef audit = CFDataCreate(NULL, (const UInt8 *)&token, sizeof(token));
	if (!audit) return 0;
	const void *keys[] = {kSecGuestAttributeAudit}, *values[] = {audit};
	CFDictionaryRef attrs = CFDictionaryCreate(NULL, keys, values, 1,
		&kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	CFRelease(audit);
	if (!attrs) return 0;
	SecCodeRef client = NULL;
	OSStatus status = SecCodeCopyGuestWithAttributes(NULL, attrs, kSecCSDefaultFlags, &client);
	CFRelease(attrs);
	if (status != errSecSuccess) return 0;
	CFStringRef rule = CFStringCreateWithCString(NULL, requirementText, kCFStringEncodingUTF8);
	SecRequirementRef requirement = NULL;
	if (rule && SecRequirementCreateWithString(rule, kSecCSDefaultFlags, &requirement) == errSecSuccess) {
		status = SecCodeCheckValidity(client, kSecCSStrictValidate, requirement);
		if (status == errSecSuccess) {
			SecStaticCodeRef disk = NULL;
			status = SecCodeCopyStaticCode(client, kSecCSDefaultFlags, &disk);
			if (status == errSecSuccess) {
				status = SecStaticCodeCheckValidity(disk, kSecCSStrictValidate | kSecCSCheckNestedCode, requirement);
				CFRelease(disk);
			}
		}
		CFRelease(requirement);
	} else status = errSecParam;
	if (rule) CFRelease(rule);
	CFRelease(client);
	return status == errSecSuccess;
}

// 只验证已写入 root 私有临时文件的候选助手，调用方不能指定文件或签名条件。
static int nodex_verify_helper(const char *path, const char *rule) {
	CFURLRef url = CFURLCreateFromFileSystemRepresentation(NULL, (const UInt8 *)path, strlen(path), false);
	if (!url) return 0;
	SecStaticCodeRef code = NULL;
	OSStatus status = SecStaticCodeCreateWithPath(url, kSecCSDefaultFlags, &code);
	CFRelease(url);
	if (status != errSecSuccess) return 0;
	CFStringRef text = CFStringCreateWithCString(NULL, rule, kCFStringEncodingUTF8);
	SecRequirementRef req = NULL;
	if (text && SecRequirementCreateWithString(text, kSecCSDefaultFlags, &req) == errSecSuccess) {
		status = SecStaticCodeCheckValidity(code, kSecCSStrictValidate | kSecCSCheckAllArchitectures, req);
		CFRelease(req);
	} else status = errSecParam;
	if (text) CFRelease(text);
	CFRelease(code);
	return status == errSecSuccess;
}
*/
import "C"

import (
	"errors"
	"net"
	"os"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
	"nodex/core-adapter/internal/mactun"
)

func systemListener() (*net.UnixListener, error) {
	var fd C.int
	if code := C.nodex_activate(&fd); code != 0 {
		return nil, syscall.Errno(code)
	}
	file := os.NewFile(uintptr(fd), "Control")
	defer file.Close()
	listener, err := net.FileListener(file)
	if err != nil {
		return nil, err
	}
	socket, ok := listener.(*net.UnixListener)
	if !ok {
		listener.Close()
		return nil, errors.New("系统未提供本地控制套接字")
	}
	socket.SetUnlinkOnClose(false)
	return socket, nil
}

func authorizedPeer(conn *net.UnixConn, uid uint32) bool {
	raw, err := conn.SyscallConn()
	if err != nil {
		return false
	}
	allowed := false
	err = raw.Control(func(fd uintptr) {
		cred, err := unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
		if err != nil || cred.Uid != uid {
			return
		}
		expected := C.CString(mactun.HostRequirement())
		defer C.free(unsafe.Pointer(expected))
		allowed = C.nodex_validate(C.int(fd), expected) != 0
	})
	return err == nil && allowed
}

func verifyHelper(path string, version uint32) bool {
	file := C.CString(path)
	requirement := C.CString(mactun.HelperRequirement(version))
	defer C.free(unsafe.Pointer(file))
	defer C.free(unsafe.Pointer(requirement))
	return C.nodex_verify_helper(file, requirement) != 0
}
