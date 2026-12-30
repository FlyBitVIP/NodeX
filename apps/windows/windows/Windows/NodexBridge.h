#pragma once
#include "NativeModules.h"
#include <functional>
#include <memory>

bool NodexStopCoreForExit() noexcept;
bool NodexEmitTrayCommand(const char* action) noexcept;
void NodexEmitWindowRestored(bool presented = true) noexcept;
bool NodexIsAutomaticUpdateRunning() noexcept;
std::wstring NodexUiMutexName();
#if defined(NODEX_NATIVE_TESTS)
std::string NodexTestDesktopCapabilities(std::string reply);
using NodexTestCoreCall = std::function<std::string(std::string const&, std::string const&)>;
std::string NodexTestDispatch(std::string const& method, std::string const& payload, NodexTestCoreCall const& coreCall);
#endif

// 所有服务调用异步完成，JS 页面与主题生命周期不拥有核心进程。
REACT_TURBO_MODULE(NodexBridge, L"NodexBridge")
struct NodexBridge {
  REACT_INIT(Initialize)
  void Initialize(winrt::Microsoft::ReactNative::ReactContext const& context) noexcept { context_ = context; }
  REACT_METHOD(EnableDialogDrag, L"enableDialogDrag")
  void EnableDialogDrag(std::string title, int32_t headerHeight, int32_t controlsWidth) noexcept;
  REACT_METHOD(SetTrayState, L"setTrayState")
  void SetTrayState(bool dark, bool connected) noexcept;
  REACT_EVENT(OnTrayCommand, L"onTrayCommand")
  std::function<void(std::string)> OnTrayCommand;
  REACT_METHOD(SetTrayCommands, L"setTrayCommands")
  void SetTrayCommands(int32_t flags) noexcept;
  REACT_METHOD(FinishTrayCommand, L"finishTrayCommand")
  void FinishTrayCommand(bool show) noexcept;
  REACT_EVENT(OnWindowHidden, L"onWindowHidden")
  std::function<void()> OnWindowHidden;
  REACT_EVENT(OnWindowRestored, L"onWindowRestored")
  std::function<void()> OnWindowRestored;
  REACT_METHOD(SetWindowRestoreEvents, L"setWindowRestoreEvents")
  void SetWindowRestoreEvents(bool enabled) noexcept;
  REACT_METHOD(Invoke, L"invoke")
  void Invoke(std::string method, std::string payload,
              winrt::Microsoft::ReactNative::ReactPromise<std::string> promise) noexcept;
 private:
  winrt::Microsoft::ReactNative::ReactContext context_;
  std::shared_ptr<std::function<void(std::string)>> trayEmitter_;
  std::shared_ptr<std::function<void()>> windowRestoreEmitter_, windowHiddenEmitter_;
};
