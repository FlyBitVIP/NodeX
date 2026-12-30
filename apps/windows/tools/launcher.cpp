#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include "../windows/Windows/NodexTaskbarId.h"
#include <cwchar>
#include <filesystem>
#include <string>
#include <string_view>

namespace {
bool IsManagementCommand() {
  int count{};
  auto arguments = CommandLineToArgvW(GetCommandLineW(), &count);
  if (!arguments) return false;
  bool management = false;
  for (int index = 1; index < count; ++index) {
    std::wstring_view argument(arguments[index]);
    if (argument == L"--shutdown" || argument == L"--native-test" ||
        argument == L"--verify-update-package") {
      management = true;
      break;
    }
  }
  LocalFree(arguments);
  return management;
}

void ReportStartupError(wchar_t const* description, DWORD code, bool management) {
  // 后台管理调用由调用方处理退出码，只有交互启动才显示错误。
  if (management) return;
  wchar_t hexCode[11]{};
  swprintf_s(hexCode, L"0x%08lX", code);
  std::wstring message = std::wstring(description) + L"\n\n错误代码：" + hexCode;
  wchar_t detail[512]{};
  if (FormatMessageW(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
                     nullptr, code, 0, detail, ARRAYSIZE(detail), nullptr)) {
    message += L"\n";
    message += detail;
  }
  MessageBoxW(nullptr, message.c_str(), L"Nodex", MB_OK | MB_ICONERROR);
}

struct StartupWindow {
  DWORD processId;
  bool visible{};
};
BOOL CALLBACK FindVisibleNodexWindow(HWND window, LPARAM context) {
  auto& startup = *reinterpret_cast<StartupWindow*>(context);
  DWORD owner{};
  GetWindowThreadProcessId(window, &owner);
  if (owner != startup.processId || !IsWindowVisible(window)) return TRUE;
  wchar_t title[16]{};
  GetWindowTextW(window, title, ARRAYSIZE(title));
  startup.visible = CompareStringOrdinal(title, -1, L"Nodex", -1, TRUE) == CSTR_EQUAL;
  return !startup.visible;
}

DWORD WaitForStartup(PROCESS_INFORMATION const& process) {
  // 首次启动在主窗口可见时返回，重复启动最长等待八秒以接收实例交接结果。
  auto deadline = GetTickCount64() + 10000;
  StartupWindow window{process.dwProcessId};
  do {
    DWORD status = WaitForSingleObject(process.hProcess, 100);
    if (status != WAIT_TIMEOUT) return status;
    EnumWindows(FindVisibleNodexWindow, reinterpret_cast<LPARAM>(&window));
    if (window.visible) break;
  } while (GetTickCount64() < deadline);
  return WAIT_TIMEOUT;
}
}

// 静态 CRT 入口不依赖 RN DLL。始终从自身所在目录选择同一份安装中的界面程序。
int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR tail, int show) {
  bool management = IsManagementCommand();
  if (!management) NodexSetProcessTaskbarId();
  std::wstring file(32768, L'\0');
  auto count = GetModuleFileNameW(nullptr, file.data(), static_cast<DWORD>(file.size()));
  if (!count || count >= file.size()) {
    ReportStartupError(L"无法确定 Nodex 安装目录。", count ? ERROR_INSUFFICIENT_BUFFER : GetLastError(), management);
    return 1;
  }
  file.resize(count);
  auto child = std::filesystem::path(file).parent_path() / L"app" / L"nodex.exe";
  std::wstring command = L"\"" + child.wstring() + L"\"";
  if (tail && *tail) command += L" " + std::wstring(tail);

  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  startup.dwFlags = STARTF_USESHOWWINDOW;
  startup.wShowWindow = static_cast<WORD>(show);
  PROCESS_INFORMATION process{};
  if (!CreateProcessW(child.c_str(), command.data(), nullptr, nullptr, FALSE, 0, nullptr, nullptr, &startup, &process)) {
    DWORD error = GetLastError();
    bool missing = error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND;
    ReportStartupError(missing ? L"缺少 app\\nodex.exe，请重新安装完整程序。" : L"Windows 无法启动 app\\nodex.exe。", error, management);
    return missing ? 2 : 3;
  }
  CloseHandle(process.hThread);

  // CreateProcess 成功仅代表创建了进程；系统仍可能在加载 DLL、进入主函数前终止它。
  // 短暂观察标准启动，不阻塞界面创建；管理命令则一直等待，保留原始退出码。
  DWORD result{};
  DWORD status = management ? WaitForSingleObject(process.hProcess, INFINITE) : WaitForStartup(process);
  if (status == WAIT_OBJECT_0) {
    if (!GetExitCodeProcess(process.hProcess, &result)) {
      ReportStartupError(L"无法查询 Nodex 界面程序的退出状态。", GetLastError(), management);
      result = 4;
    } else if (result != 0) {
      auto description = result == 0xC0000135u
          ? L"Windows 无法加载 Nodex 所需的 DLL。请重新安装完整程序，并在反馈时附上以下错误代码。"
          : L"Nodex 界面程序在启动时退出。请在反馈时附上以下错误代码。";
      ReportStartupError(description, result, management);
    }
  } else if (status != WAIT_TIMEOUT) {
    result = 4;
    ReportStartupError(L"无法查询 Nodex 界面程序状态。", GetLastError(), management);
  }
  CloseHandle(process.hProcess);
  return static_cast<int>(result);
}
