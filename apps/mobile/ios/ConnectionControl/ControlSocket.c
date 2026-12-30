#include "ControlSocket.h"
#include <errno.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

// Darwin 的 sockaddr_un 默认只留 104 字节，但系统接受最多 255 字节的 sockaddr。
// 使用实际长度构造地址，兼容路径较长的模拟器 App Group。真机、探测端和持有端共用此实现。
static int openEndpoint(const char *path, int publishing) {
  const size_t offset = offsetof(struct sockaddr_un, sun_path);
  const size_t length = offset + strlen(path) + 1;
#ifdef __APPLE__
  union { struct sockaddr address; unsigned char bytes[255]; } endpoint = {0};
#else
  union { struct sockaddr address; unsigned char bytes[sizeof(struct sockaddr_un)]; } endpoint = {0};
#endif
  if (length > sizeof(endpoint.bytes)) { errno = ENAMETOOLONG; return -1; }
#ifdef __APPLE__
  endpoint.address.sa_len = (uint8_t)length;
#endif
  endpoint.address.sa_family = AF_UNIX;
  memcpy(endpoint.bytes + offset, path, strlen(path) + 1);
  const int fd = socket(AF_UNIX, SOCK_DGRAM, 0);
  if (fd < 0) return -1;
  const int rc = publishing ? bind(fd, &endpoint.address, (socklen_t)length)
                            : connect(fd, &endpoint.address, (socklen_t)length);
  if (rc == 0) return fd;
  const int saved = errno;
  close(fd);
  errno = saved;
  return -1;
}

int NodexProbeTunnel(const char *path) {
  const int fd = openEndpoint(path, 0);
  if (fd < 0) return errno == ENOENT || errno == ECONNREFUSED ? 0 : -1;
  close(fd);
  return 1;
}

int NodexPublishTunnel(const char *path) {
  // 先在临时名称 bind，再用 rename 原子发布。上一代错开停止仅会关闭自己的描述符，
  // 无权删除下一代的地址。崩溃后路径虽仍存在，探测返回 ECONNREFUSED。
  char staging[256];
  const int length = snprintf(staging, sizeof(staging), "%s.%ld", path, (long)getpid());
  if (length < 0 || (size_t)length >= sizeof(staging)) { errno = ENAMETOOLONG; return -1; }
  if (unlink(staging) != 0 && errno != ENOENT) return -1;
  const int fd = openEndpoint(staging, 1);
  if (fd < 0) return -1;
  if (rename(staging, path) == 0) return fd;
  const int saved = errno;
  close(fd);
  unlink(staging);
  errno = saved;
  return -1;
}
