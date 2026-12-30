#pragma once
#include <shellapi.h>
#include <commctrl.h>
#include <atomic>
#include <thread>
#include "resource.h"
#include "NodexBridge.h"
#include "NodexWindow.h"
#include "NodexTrayMenu.h"

// 窗口及进程退出属于宿主；代理和自启动菜单沿用共享控制器的命令与状态。
class NodexTray {
 public:
  static constexpr UINT ExitRequestMessage = WM_APP + 73;
  explicit NodexTray(HWND window) : window_(window) {
    icon_.cbSize = sizeof(icon_);
    icon_.hWnd = window_;
    icon_.uID = 1;
    icon_.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
    icon_.uCallbackMessage = TrayMessage;
    // 使用共享资源句柄，两种状态只更换通知区域图标，窗口和任务栏继续使用应用图标。
    auto module = GetModuleHandleW(nullptr);
    disconnectedIcon_ = LoadIconW(module, MAKEINTRESOURCEW(IDI_TRAY_DISCONNECTED));
    connectedIcon_ = LoadIconW(module, MAKEINTRESOURCEW(IDI_ICON1));
    icon_.hIcon = disconnectedIcon_;
    wcscpy_s(icon_.szTip, L"Nodex");
    SetWindowSubclass(window_, Procedure, 1, reinterpret_cast<DWORD_PTR>(this));
    taskbarCreated_ = RegisterWindowMessageW(L"TaskbarCreated");
    AddIcon();
  }
  ~NodexTray() {
    Shell_NotifyIconW(NIM_DELETE, &icon_);
    RemoveWindowSubclass(window_, Procedure, 1);
  }
  bool CanHide() const noexcept { return added_ && !allowClose_; }
  bool CanClose() const noexcept { return allowClose_; }

  void BeginExit() {
    if (!exiting_.exchange(true)) {
      // 只有核心保存开关并拆除本机网络接管后，才允许真正关闭窗口。
      try {
        std::thread([window=window_]() {
          auto stopped = NodexStopCoreForExit();
          PostMessageW(window, ExitMessage, stopped ? 1 : 0, 0);
        }).detach();
      } catch (...) { exiting_ = false; }
    }
  }
 private:
  static constexpr UINT TrayMessage = WM_APP + 71;
  static constexpr UINT ExitMessage = WM_APP + 72;
  HWND window_{};
  NOTIFYICONDATAW icon_{};
  HICON disconnectedIcon_{};
  HICON connectedIcon_{};
  UINT taskbarCreated_{};
  bool added_{};
  bool allowClose_{};
  std::atomic<bool> exiting_{false};
  bool darkMenu_{};
  UINT commandFlags_{};
  bool commandPending_{};
  NodexTrayMenu* activeMenu_{};

  void AddIcon() {
    added_ = Shell_NotifyIconW(NIM_ADD, &icon_) != FALSE;
    if (added_) { icon_.uVersion = NOTIFYICON_VERSION_4; Shell_NotifyIconW(NIM_SETVERSION, &icon_); }
  }
  void SetConnected(bool connected) {
    const auto next = connected ? connectedIcon_ : disconnectedIcon_;
    if (icon_.hIcon == next && added_) return;
    // 先记住目标图标，让 Explorer 广播 TaskbarCreated 时能还原最近一次确认的连接状态。
    icon_.hIcon = next;
    if (!added_ || !Shell_NotifyIconW(NIM_MODIFY, &icon_)) AddIcon();
  }
  void Show() {
    ShowWindow(window_, IsIconic(window_) ? SW_RESTORE : SW_SHOW);
    SetForegroundWindow(window_);
  }
  void Menu() {
    if (activeMenu_) return;
    POINT point{}; GetCursorPos(&point);
    // 窗口可能隐藏在另一台显示器，按托盘所在屏幕的 DPI 绘制。
    auto dpi = GetDpiForWindow(WindowFromPoint(point));
    NodexTrayMenu menu(darkMenu_, exiting_.load(), dpi ? dpi : GetDpiForWindow(window_), commandFlags_, commandPending_);
    if (!menu.Handle()) return;
    SetForegroundWindow(window_);
    activeMenu_ = &menu;
    auto selected = TrackPopupMenu(menu.Handle(), TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON, point.x, point.y, 0, window_, nullptr);
    activeMenu_ = nullptr;
    PostMessageW(window_, WM_NULL, 0, 0);
    if (selected == NodexTrayMenu::Show) Show();
    else if (selected == NodexTrayMenu::Exit) BeginExit();
    else if (auto action = NodexTrayMenu::Action(selected); action && !commandPending_ && !exiting_) {
      commandPending_ = NodexEmitTrayCommand(action);
    }
  }
  static LRESULT CALLBACK Procedure(HWND window, UINT message, WPARAM wParam, LPARAM lParam, UINT_PTR, DWORD_PTR data) {
    auto self = reinterpret_cast<NodexTray*>(data);
    if (message == NodexTrayCommandsMessage) {
      const auto flags = static_cast<UINT>(wParam);
      if (self->commandFlags_ != flags && self->activeMenu_) EndMenu();
      self->commandFlags_ = flags;
      return 0;
    }
    if (message == NodexTrayFinishedMessage) {
      if (self->commandPending_ && self->activeMenu_) EndMenu();
      self->commandPending_ = false;
      if (wParam) self->Show();
      return 0;
    }
    if (message == NodexTrayStateMessage) {
      if (self->darkMenu_ != (wParam != 0)) {
        self->darkMenu_ = wParam != 0;
        // 若系统在菜单展开期间切换主题，关闭旧弹层，再次打开时使用新配色。
        if (self->activeMenu_) EndMenu();
      }
      self->SetConnected(lParam != 0);
      return 0;
    }
    if (self->activeMenu_ && message == WM_MEASUREITEM && lParam && self->activeMenu_->Measure(*reinterpret_cast<MEASUREITEMSTRUCT*>(lParam))) return TRUE;
    if (self->activeMenu_ && message == WM_DRAWITEM && lParam && self->activeMenu_->Draw(*reinterpret_cast<DRAWITEMSTRUCT const*>(lParam))) return TRUE;
    if (message == self->taskbarCreated_) { self->AddIcon(); return 0; }
    if (message == TrayMessage) {
      auto event = LOWORD(lParam);
      if (event == WM_CONTEXTMENU || event == WM_RBUTTONUP) self->Menu();
      else if (event == NIN_SELECT || event == NIN_KEYSELECT || event == WM_LBUTTONDBLCLK) self->Show();
      return 0;
    }
    if (message == ExitMessage) {
      if (wParam) { self->allowClose_ = true; PostMessageW(window, WM_CLOSE, 0, 0); }
      else {
        self->exiting_ = false;
        if (!NodexIsAutomaticUpdateRunning()) {
          self->Show();
          MessageBoxW(window, L"未能完成退出清理，请稍后重试。", L"Nodex", MB_OK | MB_ICONWARNING);
        }
      }
      return 0;
    }
    if (message == ExitRequestMessage) { self->BeginExit(); return 0; }
    return DefSubclassProc(window, message, wParam, lParam);
  }
};
