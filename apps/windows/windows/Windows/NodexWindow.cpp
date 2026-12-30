#include "pch.h"
#include "NodexWindow.h"
#include "NodexBridge.h"
#include "resource.h"
#include <commctrl.h>
#include <atomic>
#include <algorithm>
#include <winrt/Microsoft.UI.Input.h>

namespace {
constexpr UINT WindowCommandMessage = WM_APP + 80;
constexpr UINT ElevationReturnMessage = WM_APP + 82;
std::atomic<UINT_PTR> windowIntent{};
constexpr LONG StartupWidth = 1920;
constexpr LONG StartupHeight = 1080;
enum class WindowCommand : WPARAM { Minimize = 1, Maximize, Close, Drag };
std::atomic<HWND> mainWindow{};
winrt::Microsoft::UI::Input::InputNonClientPointerSource captionSource{nullptr};
int captionWidth{}, captionHeight{}, captionButtons{};
bool nativeCaptionReady{};
bool windowPresented{};
constexpr UINT_PTR DialogSubclass = 81;
unsigned dialogCount{};

struct DialogCaption {
  int heightDip;
  int controlsDip;
  winrt::Microsoft::UI::Input::InputNonClientPointerSource source{nullptr};
};

// 边界与窗口坐标都使用物理屏幕像素，多显示器负坐标及非 100% 的缩放同样适用。
void ConstrainDialog(RECT& bounds) noexcept {
  auto parent = mainWindow.load();
  RECT area{};
  if (!GetClientRect(parent, &area) || IsIconic(parent)) return;
  MapWindowPoints(parent, nullptr, reinterpret_cast<POINT*>(&area), 2);
  LONG left = std::clamp(bounds.left, area.left, (std::max)(area.left, area.right - (bounds.right - bounds.left)));
  LONG top = std::clamp(bounds.top, area.top, (std::max)(area.top, area.bottom - (bounds.bottom - bounds.top)));
  OffsetRect(&bounds, left - bounds.left, top - bounds.top);
}

RECT DialogCaptionRect(HWND window, const DialogCaption& caption) noexcept {
  RECT client{};
  GetClientRect(window, &client);
  auto dpi = GetDpiForWindow(window);
  return {0, 0, (std::max)(0L, client.right - MulDiv(caption.controlsDip, dpi, 96)),
          (std::min)(client.bottom, static_cast<LONG>(MulDiv(caption.heightDip, dpi, 96)))};
}

void UpdateDialogCaption(HWND window, DialogCaption& caption) noexcept {
  try {
    using namespace winrt::Microsoft::UI::Input;
    if (!caption.source) caption.source = InputNonClientPointerSource::GetForWindowId(winrt::Microsoft::UI::GetWindowIdFromWindow(window));
    auto rect = DialogCaptionRect(window, caption);
    caption.source.SetRegionRects(NonClientRegionKind::Caption, {winrt::Windows::Graphics::RectInt32{0, 0, rect.right, rect.bottom}});
  } catch (...) { caption.source = nullptr; } // 无非客户区 API 时由 WM_NCHITTEST 处理。
}

LRESULT CALLBACK DialogProcedure(HWND window, UINT message, WPARAM wParam, LPARAM lParam, UINT_PTR id, DWORD_PTR reference) {
  auto* caption = reinterpret_cast<DialogCaption*>(reference);
  if (message == WM_NCDESTROY) {
    RemoveWindowSubclass(window, DialogProcedure, id);
    --dialogCount;
    delete caption;
  } else if (message == WM_MOVING) {
    ConstrainDialog(*reinterpret_cast<RECT*>(lParam));
    return TRUE;
  } else if (message == WM_SETCURSOR && LOWORD(lParam) == HTCAPTION) {
    // 独立原生弹窗的标题拖区也使用手形，关闭按钮沿用自己的命中区域。
    SetCursor(LoadCursorW(nullptr, IDC_HAND));
    return TRUE;
  } else if (message == WM_NCHITTEST && !caption->source) {
    POINT point{static_cast<short>(LOWORD(lParam)), static_cast<short>(HIWORD(lParam))};
    ScreenToClient(window, &point);
    auto region = DialogCaptionRect(window, *caption);
    if (PtInRect(&region, point)) return HTCAPTION;
  } else if (message == WM_SIZE || message == WM_DPICHANGED) {
    auto result = DefSubclassProc(window, message, wParam, lParam);
    // 下层窗口过程可同步关闭弹窗，导致重入 WM_NCDESTROY 并释放原来的拖区数据。
    DWORD_PTR current{};
    if (GetWindowSubclass(window, DialogProcedure, id, &current)) {
      UpdateDialogCaption(window, *reinterpret_cast<DialogCaption*>(current));
    }
    return result;
  }
  return DefSubclassProc(window, message, wParam, lParam);
}

BOOL CALLBACK ConstrainOpenDialog(HWND window, LPARAM) {
  DWORD_PTR reference{};
  RECT bounds{};
  if (GetWindowSubclass(window, DialogProcedure, DialogSubclass, &reference) && IsWindowVisible(window) && GetWindowRect(window, &bounds)) {
    auto next = bounds;
    ConstrainDialog(next);
    if (!EqualRect(&next, &bounds)) SetWindowPos(window, nullptr, next.left, next.top, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
  }
  return TRUE;
}
#ifdef NODEX_NATIVE_TESTS
std::atomic<uint64_t> minimizedSizesSkipped{}, normalSizesForwarded{};
#endif

// 标题栏为 40 DIP，右侧三个按钮各 46 DIP，与共享 UI 保持一致。
// 系统直接处理标题栏命中测试，无需向 JS 或工作线程转发鼠标移动事件。
void UpdateCaptionRegion(HWND window) noexcept {
  RECT client{};
  if (!GetClientRect(window, &client)) return;
  auto dpi = GetDpiForWindow(window);
  int width = client.right - client.left;
  int height = MulDiv(40, dpi, 96);
  int buttons = MulDiv(46 * 3, dpi, 96);
  // 移动窗口不改变标题区域几何尺寸，无需重复更新命中区域。
  if (nativeCaptionReady && width == captionWidth && height == captionHeight && buttons == captionButtons) return;
  captionWidth = width; captionHeight = height; captionButtons = buttons;
  try {
    using namespace winrt::Microsoft::UI::Input;
    using winrt::Windows::Graphics::RectInt32;
    if (!captionSource) captionSource = InputNonClientPointerSource::GetForWindowId(winrt::Microsoft::UI::GetWindowIdFromWindow(window));
    int dragWidth = (std::max)(0, width - buttons);
    captionSource.SetRegionRects(NonClientRegionKind::Caption, {RectInt32{0, 0, dragWidth, height}});
    captionSource.SetRegionRects(NonClientRegionKind::Passthrough, {RectInt32{dragWidth, 0, width - dragWidth, height}});
    nativeCaptionReady = true;
  } catch (...) {
    // 系统不支持该 API 时回退到 Win32 命中测试。
    nativeCaptionReady = false;
  }
}

void ObserveWindowPresentation(bool presented) noexcept {
  if (windowPresented == presented) return;
  windowPresented = presented;
  NodexEmitWindowRestored(presented);
}

LRESULT CALLBACK WindowProcedure(HWND window, UINT message, WPARAM wParam, LPARAM lParam, UINT_PTR, DWORD_PTR) {
  if (message == ElevationReturnMessage) {
    if (window == mainWindow.load() && wParam == windowIntent.load() && IsWindowVisible(window)) {
      // UAC 切换安全桌面可能留下最小化的所有者。尽早还原，在交接期间不持续抢焦点。
      if (IsIconic(window)) ShowWindow(window, SW_SHOWNOACTIVATE);
      auto active = GetForegroundWindow();
      if (!active || active == GetShellWindow() || active == GetDesktopWindow()) SetForegroundWindow(window);
    }
    return 0;
  }
  if (message == WM_CLOSE || (message == WM_SYSCOMMAND && (wParam & 0xfff0) == SC_MINIMIZE) ||
      (message == WindowCommandMessage && static_cast<WindowCommand>(wParam) == WindowCommand::Minimize)) {
    ++windowIntent;
  }
  if (message == WM_SHOWWINDOW && lParam == 0) {
    // 关闭到托盘不会卸载 React 页面；重新显示要根据实际窗口消息通知。
    ObserveWindowPresentation(wParam != 0 && !IsIconic(window));
  }
  if (message == WM_WINDOWPOSCHANGED && lParam) {
    const auto flags = reinterpret_cast<WINDOWPOS const*>(lParam)->flags;
    // AppWindow 与 SetWindowPos 也能改变可见性，普通移动和 Z 序变化不触发。
    if (flags & (SWP_SHOWWINDOW | SWP_HIDEWINDOW)) {
      ObserveWindowPresentation(IsWindowVisible(window) && !IsIconic(window));
    }
  }
  // 最小化时 WM_SIZE 的尺寸为 0×0。ContentIsland 维持最后一次有效布局，
  // 避免恢复时提交空白帧并触发整个界面重新排版。
  if (message == WM_SIZE && wParam == SIZE_MINIMIZED) {
    ObserveWindowPresentation(false);
#ifdef NODEX_NATIVE_TESTS
    ++minimizedSizesSkipped;
#endif
    return 0;
  }
  if (message == WM_SIZE || message == WM_DPICHANGED) {
#ifdef NODEX_NATIVE_TESTS
    if (message == WM_SIZE) ++normalSizesForwarded;
#endif
    auto result = DefSubclassProc(window, message, wParam, lParam);
    if (message == WM_SIZE) ObserveWindowPresentation(IsWindowVisible(window) && !IsIconic(window));
    UpdateCaptionRegion(window);
    if (dialogCount) EnumThreadWindows(GetCurrentThreadId(), ConstrainOpenDialog, 0);
    return result;
  }
  if (message == WM_NCHITTEST && !nativeCaptionReady) {
    auto result = DefSubclassProc(window, message, wParam, lParam);
    if (result != HTCLIENT) return result;
    POINT point{static_cast<short>(LOWORD(lParam)), static_cast<short>(HIWORD(lParam))};
    ScreenToClient(window, &point);
    if (point.y >= 0 && point.y < captionHeight && point.x >= 0 && point.x < captionWidth - captionButtons) return HTCAPTION;
    return result;
  }
  if (message == WM_GETMINMAXINFO) {
    auto result = DefSubclassProc(window, message, wParam, lParam);
    auto limits = reinterpret_cast<MINMAXINFO*>(lParam);
    auto dpi = GetDpiForWindow(window);
    // 高缩放时，窗口最小尺寸受物理分辨率和当前工作区限制。
    POINT minimum{(std::min)(static_cast<LONG>(MulDiv(840, dpi, 96)), StartupWidth),
                  (std::min)(static_cast<LONG>(MulDiv(600, dpi, 96)), StartupHeight)};
    MONITORINFO monitor{sizeof(monitor)};
    if (GetMonitorInfoW(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), &monitor) && !IsRectEmpty(&monitor.rcWork)) {
      minimum.x = (std::min)(minimum.x, monitor.rcWork.right - monitor.rcWork.left);
      minimum.y = (std::min)(minimum.y, monitor.rcWork.bottom - monitor.rcWork.top);
    }
    limits->ptMinTrackSize = minimum;
    return result;
  }
  if (message != WindowCommandMessage) return DefSubclassProc(window, message, wParam, lParam);

  switch (static_cast<WindowCommand>(wParam)) {
    case WindowCommand::Minimize: ShowWindow(window, SW_MINIMIZE); break;
    case WindowCommand::Maximize: ShowWindow(window, IsZoomed(window) ? SW_RESTORE : SW_MAXIMIZE); break;
    case WindowCommand::Close: PostMessageW(window, WM_CLOSE, 0, 0); break;
    case WindowCommand::Drag: {
      // 兼容 JS 发起的一次性拖动请求，原生标题栏由系统 Caption 区域处理。
      POINT point{};
      if (!GetCursorPos(&point)) break;
      ReleaseCapture();
      SendMessageW(window, WM_NCLBUTTONDOWN, HTCAPTION, MAKELPARAM(point.x, point.y));
      break;
    }
  }
  return IsZoomed(window) ? 1 : 0;
}

}

NodexStartupPlacement NodexStartupWindowPlacement(RECT monitor, RECT workArea) noexcept {
  const auto monitorWidth = monitor.right - monitor.left;
  const auto monitorHeight = monitor.bottom - monitor.top;
  const bool largerThan1080p = monitorWidth >= StartupWidth && monitorHeight >= StartupHeight &&
    (monitorWidth > StartupWidth || monitorHeight > StartupHeight);
  if (IsRectEmpty(&workArea)) workArea = monitor;
  const auto workWidth = workArea.right - workArea.left;
  const auto workHeight = workArea.bottom - workArea.top;
  // 最大化窗口也需要正常态矩形，便于用户还原时回到合适的大小。
  const auto width = (std::min)(largerThan1080p ? StartupWidth : 1280L, workWidth);
  const auto height = (std::min)(largerThan1080p ? StartupHeight : 860L, workHeight);
  const auto left = workArea.left + (workWidth - width) / 2;
  const auto top = workArea.top + (workHeight - height) / 2;
  return {{left, top, left + width, top + height}, !largerThan1080p};
}

std::optional<NodexStartupPlacement> NodexStartupWindowPlacement(HWND window) noexcept {
  POINT cursor{};
  const auto display = GetCursorPos(&cursor) ? MonitorFromPoint(cursor, MONITOR_DEFAULTTONEAREST)
    : MonitorFromWindow(window, MONITOR_DEFAULTTOPRIMARY);
  MONITORINFO monitor{sizeof(monitor)};
  if (!GetMonitorInfoW(display, &monitor)) return std::nullopt;
  // 窗口线程启用了 Per-Monitor V2，显示器与工作区坐标均是物理像素。
  return NodexStartupWindowPlacement(monitor.rcMonitor, monitor.rcWork);
}

#ifdef NODEX_NATIVE_TESTS
NodexWindowTestMetrics NodexWindowMetrics() {return {minimizedSizesSkipped.load(), normalSizesForwarded.load()};}
#endif

void NodexSetMainWindowIcons(HWND window) noexcept {
  // Explorer 重建任务栏按钮时也会取窗口类图标，缩略图则可直接取窗口图标。
  // 两种来源都使用主程序的彩色资源。共享句柄在窗口隐藏、恢复后依然有效。
  const auto module = GetModuleHandleW(nullptr);
  const auto dpi = GetDpiForWindow(window);
  const auto setIcon = [&](int widthMetric, int heightMetric, int classIndex, WPARAM windowIcon) {
    auto icon = LoadImageW(module, MAKEINTRESOURCEW(IDI_ICON1), IMAGE_ICON,
        GetSystemMetricsForDpi(widthMetric, dpi), GetSystemMetricsForDpi(heightMetric, dpi), LR_SHARED);
    if (icon) {
      SetClassLongPtrW(window, classIndex, reinterpret_cast<LONG_PTR>(icon));
      SendMessageW(window, WM_SETICON, windowIcon, reinterpret_cast<LPARAM>(icon));
    }
  };
  setIcon(SM_CXICON, SM_CYICON, GCLP_HICON, ICON_BIG);
  setIcon(SM_CXSMICON, SM_CYSMICON, GCLP_HICONSM, ICON_SMALL);
}

void NodexRegisterWindow(HWND window) {
  ++windowIntent;
  mainWindow = window;
  windowPresented = IsWindowVisible(window) && !IsIconic(window);
  SetWindowSubclass(window, WindowProcedure, 80, 0);
  UpdateCaptionRegion(window);
}

HWND NodexMainWindow() noexcept { return mainWindow.load(); }

NodexElevationWindow NodexBeforeElevation() noexcept {
  const auto window = NodexMainWindow();
  return {window, windowIntent.load(), window && IsWindowVisible(window) && !IsIconic(window) &&
      GetAncestor(GetForegroundWindow(), GA_ROOTOWNER) == window};
}

void NodexAfterElevation(NodexElevationWindow const& before) noexcept {
  if (before.foreground && before.owner && before.owner == NodexMainWindow()) {
    PostMessageW(before.owner, ElevationReturnMessage, before.intent, 0);
  }
}

void NodexRegisterDialogWindow(HWND dialog, std::wstring_view title, int headerHeight, int controlsWidth) noexcept {
  auto parent = mainWindow.load();
  if (!dialog || !parent || dialog == parent || GetWindowThreadProcessId(dialog, nullptr) != GetCurrentThreadId()) return;
  wchar_t actualTitle[256]{};
  if (!GetWindowTextW(dialog, actualTitle, static_cast<int>(std::size(actualTitle))) || title != actualTitle) return;
  DWORD_PTR existing{};
  if (GetWindowSubclass(dialog, DialogProcedure, DialogSubclass, &existing)) return;
  auto caption = new (std::nothrow) DialogCaption{headerHeight, controlsWidth};
  if (!caption) return;
  if (!SetWindowSubclass(dialog, DialogProcedure, DialogSubclass, reinterpret_cast<DWORD_PTR>(caption))) { delete caption; return; }
  ++dialogCount;
  UpdateDialogCaption(dialog, *caption);
}

std::string NodexWindowCommand(std::string const& method) {
  auto window = mainWindow.load();
  if (!window || !IsWindow(window)) return R"({"ok":false,"error":{"code":"WINDOW_UNAVAILABLE","message":"程序窗口尚未就绪"}})";
  if (method == "window.state") {
    return IsZoomed(window) ? R"({"ok":true,"data":{"maximized":true}})" : R"({"ok":true,"data":{"maximized":false}})";
  }
  WindowCommand command;
  if (method == "window.minimize") command = WindowCommand::Minimize;
  else if (method == "window.maximize") command = WindowCommand::Maximize;
  else if (method == "window.close") command = WindowCommand::Close;
  else if (method == "window.drag") command = WindowCommand::Drag;
  else return R"({"ok":false,"error":{"code":"UNSUPPORTED_METHOD","message":"不支持此窗口操作"}})";

  DWORD_PTR maximized{};
  if (command == WindowCommand::Drag) {
    PostMessageW(window, WindowCommandMessage, static_cast<WPARAM>(command), 0);
    maximized = IsZoomed(window);
  } else if (!SendMessageTimeoutW(window, WindowCommandMessage, static_cast<WPARAM>(command), 0, SMTO_ABORTIFHUNG, 1500, &maximized)) {
    return R"({"ok":false,"error":{"code":"WINDOW_BUSY","message":"窗口暂时忙，请稍后重试"}})";
  }
  return maximized ? R"({"ok":true,"data":{"maximized":true}})" : R"({"ok":true,"data":{"maximized":false}})";
}
