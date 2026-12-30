#pragma once
#include <string>
#include <string_view>
#include <cstdint>
#include <optional>

// 托盘外观由窗口线程接收，wParam 表示暗色，lParam 表示内核已连接。
inline constexpr UINT NodexTrayStateMessage = WM_APP + 74;
inline constexpr UINT NodexTrayCommandsMessage = WM_APP + 75;
inline constexpr UINT NodexTrayFinishedMessage = WM_APP + 76;

struct NodexStartupPlacement {
  RECT bounds;
  bool maximize;
};

NodexStartupPlacement NodexStartupWindowPlacement(RECT monitor, RECT workArea) noexcept;
std::optional<NodexStartupPlacement> NodexStartupWindowPlacement(HWND window) noexcept;
void NodexSetMainWindowIcons(HWND window) noexcept;

// 由 UI 线程注册窗口；原生桥通过消息请求窗口操作，不从工作线程改写窗口状态。
void NodexRegisterWindow(HWND window);
void NodexRegisterDialogWindow(HWND dialog, std::wstring_view title, int headerHeight, int controlsWidth) noexcept;
HWND NodexMainWindow() noexcept;
// 授权只恢复原本位于前台的窗口。序号用于识别等待期间用户主动最小化或关闭的情况。
struct NodexElevationWindow {
  HWND owner{};
  UINT_PTR intent{};
  bool foreground{};
};
NodexElevationWindow NodexBeforeElevation() noexcept;
void NodexAfterElevation(NodexElevationWindow const& before) noexcept;
std::string NodexWindowCommand(std::string const& method);
#ifdef NODEX_NATIVE_TESTS
struct NodexWindowTestMetrics {uint64_t minimizedSizesSkipped{}, normalSizesForwarded{};};
NodexWindowTestMetrics NodexWindowMetrics();
#endif
