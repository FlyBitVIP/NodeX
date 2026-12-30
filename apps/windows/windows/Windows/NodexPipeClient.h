#pragma once
#include <windows.h>
#include <string>

// WaitNamedPipe 不会预订实例。竞争者可能先打开刚刚就绪的管道，所以仅在取到句柄前重试。
// 此处未写入任何 IPC 数据，后续请求及其副作用仍只执行一次。
inline HANDLE NodexOpenCorePipe(std::wstring const& name, DWORD waitMs) {
  auto deadline = GetTickCount64() + waitMs;
  for (;;) {
    auto pipe = CreateFileW(name.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr,
                            OPEN_EXISTING, FILE_FLAG_OVERLAPPED, nullptr);
    if (pipe != INVALID_HANDLE_VALUE || GetLastError() != ERROR_PIPE_BUSY) return pipe;
    auto now = GetTickCount64();
    if (now >= deadline || !WaitNamedPipeW(name.c_str(), static_cast<DWORD>(deadline - now))) return INVALID_HANDLE_VALUE;
  }
}
