#pragma once

// 隧道就绪后接管一个本机 UNIX 数据报地址，返回的描述符由隧道持有、停止时关闭。
int NodexPublishTunnel(const char *path);
// 1 = 有运行中的隧道，0 = 未运行，-1 = 无法读取（errno）。不向隧道发送数据。
int NodexProbeTunnel(const char *path);
