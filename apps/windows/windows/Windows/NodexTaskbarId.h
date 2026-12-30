#ifndef NODEX_TASKBAR_APP_ID
#define NODEX_TASKBAR_APP_ID "Nodex.Desktop"

#ifdef __cplusplus
#include <windows.h>
#include <appmodel.h>
#include <shobjidl_core.h>

// 启动器、界面进程与 Inno 创建的快捷方式共用同一个标识，升级时也沿用。
// MSIX 有自己的清单标识，只有普通 Win32 安装才需要显式设置。
inline HRESULT NodexSetProcessTaskbarId() noexcept {
  UINT32 length{};
  if (GetCurrentPackageFullName(&length, nullptr) != APPMODEL_ERROR_NO_PACKAGE) return S_FALSE;
  return SetCurrentProcessExplicitAppUserModelID(L"" NODEX_TASKBAR_APP_ID);
}
#endif
#endif
