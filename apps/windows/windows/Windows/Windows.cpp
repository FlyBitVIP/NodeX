#include "pch.h"
#include "NodexApp.h"
#include "NodexAppearance.h"
#include "NodexTray.h"
#include "NodexTaskbarId.h"
#include "NodexLog.h"
#include "NodexWindow.h"
#include "NodexEditor.h"
#include "NodexPortal.h"
#include "NodexLinks.h"
#include "NodexRuntimePaths.h"
#include "NodexInstallerTrust.h"

#include "AutolinkedNativeModules.g.h"

#include "NativeModules.h"
#include <filesystem>
#include <fstream>
#include <mutex>
#ifdef NODEX_NATIVE_TESTS
int NodexRunNativeHostTests(std::wstring const& reportPath);
#endif

static void TraceStartup(char const* text, NodexHostLogKind kind = NodexHostLogKind::Startup, bool reset = false) noexcept {
  try {
    static std::mutex logMutex;
    static NodexHostLogFile log;
    std::lock_guard<std::mutex> guard(logMutex);
    log.Append(NodexRuntimePaths::LogDirectory() / L"startup.log", text, kind, reset);
  } catch (...) { /* 日志写入失败不能阻止客户端启动。 */ }
}


// 仅接管应用生成的背景图，其他本地资源由 RNW 默认加载。
struct NodexBackgroundImageProvider : winrt::implements<NodexBackgroundImageProvider,
    winrt::Microsoft::ReactNative::Composition::IUriImageProvider> {
  bool CanLoadImageUri(winrt::Microsoft::ReactNative::IReactContext const&,
      winrt::Windows::Foundation::Uri const& uri) noexcept {
    try {
      return uri && uri.SchemeName() == L"file" &&
          NodexAppearance::ManagedName(NodexAppearance::ManagedUriPath(std::wstring(uri.RawUri())).filename().wstring());
    } catch (...) { return false; }
  }

  winrt::Windows::Foundation::IAsyncOperation<winrt::Microsoft::ReactNative::Composition::ImageResponse>
  GetImageResponseAsync(winrt::Microsoft::ReactNative::IReactContext const&,
      winrt::Microsoft::ReactNative::Composition::ImageSource const& source) {
    namespace Composition = winrt::Microsoft::ReactNative::Composition;
    try {
      std::wstring uri(source.Uri().RawUri());
      co_await winrt::resume_background();
      auto stream = co_await NodexAppearance::OpenManagedImage(NodexRuntimePaths::DataDirectory() / L"appearance", std::move(uri));
      co_return Composition::StreamImageResponse(stream);
    } catch (...) { co_return Composition::ImageFailedResponse(L"无法读取 Nodex 保存的背景图片"); }
  }
};

// 注册原生模块和应用专用的背景图读取器。
struct CompReactPackageProvider
    : winrt::implements<CompReactPackageProvider, winrt::Microsoft::ReactNative::IReactPackageProvider> {
 public: // IReactPackageProvider
  void CreatePackage(winrt::Microsoft::ReactNative::IReactPackageBuilder const &packageBuilder) noexcept {
    AddAttributedModules(packageBuilder, true);
    if (auto fabric = packageBuilder.try_as<winrt::Microsoft::ReactNative::IReactPackageBuilderFabric>())
      fabric.AddUriImageProvider(winrt::make<NodexBackgroundImageProvider>());
  }
};

static int RunNodex() {
  TraceStartup("begin", NodexHostLogKind::Startup, true);
  winrt::init_apartment(winrt::apartment_type::single_threaded);
  TraceStartup("winrt initialized");
  if (FAILED(NodexSetProcessTaskbarId())) TraceStartup("Taskbar identity unavailable", NodexHostLogKind::Warning);

  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

  TraceStartup("activating Microsoft.ReactNative.ReactNativeAppBuilder");
  auto reactNativeWin32App{winrt::Microsoft::ReactNative::ReactNativeAppBuilder().Build()};
  TraceStartup("app built");

  auto settings{reactNativeWin32App.ReactNativeHost().InstanceSettings()};
  // 启动日志记录经过脱敏的 RN 警告和错误。
  settings.NativeLogger([](winrt::Microsoft::ReactNative::LogLevel level, winrt::hstring const& message) {
    if (level >= winrt::Microsoft::ReactNative::LogLevel::Warning) {
      auto kind = level == winrt::Microsoft::ReactNative::LogLevel::Warning ? NodexHostLogKind::Warning : NodexHostLogKind::Error;
      try { TraceStartup(NodexSanitizeLog(winrt::to_string(message)).c_str(), kind); } catch (...) { }
    }
  });
  RegisterAutolinkedNativeModulePackages(settings.PackageProviders());
  settings.PackageProviders().Append(winrt::make<CompReactPackageProvider>());

  // 本地构建包和 Metro 分别使用 index.windows 和 index 入口。
  auto bundleDirectory = NodexRuntimePaths::BundleDirectory(NodexRuntimePaths::InstallationRoot());
  settings.BundleRootPath((L"file://" + bundleDirectory.wstring() + L"\\").c_str());

  settings.JavaScriptBundleFile(L"index.windows");

  settings.DebugBundlePath(L"index");

#if BUNDLE || !defined(_DEBUG)
  settings.UseFastRefresh(false);
#else
  settings.UseFastRefresh(true);
#endif
#if _DEBUG
  settings.UseDirectDebugger(true);
  settings.UseDeveloperSupport(true);
#else
  settings.UseDirectDebugger(false);
  settings.UseDeveloperSupport(false);
#endif

  TraceStartup("settings ready");
  auto appWindow{reactNativeWin32App.AppWindow()};
  appWindow.Title(L"Nodex");
  // 仅移除系统标题栏，保留可调整大小的系统边框与窗口管理行为。
  auto presenter = appWindow.Presenter().try_as<winrt::Microsoft::UI::Windowing::OverlappedPresenter>();
  if (presenter) {
    try { presenter.SetBorderAndTitleBar(true, false); }
    catch (winrt::hresult_error const&) {
      TraceStartup("Using system title bar", NodexHostLogKind::Warning);
    }
  }

  auto viewOptions{reactNativeWin32App.ReactViewOptions()};
  viewOptions.ComponentName(L"NodexDesktop");

  auto window = winrt::Microsoft::UI::GetWindowFromWindowId(appWindow.Id());
  NodexSetMainWindowIcons(window);
  const auto placement = NodexStartupWindowPlacement(window);
  if (placement) {
    const auto& bounds = placement->bounds;
    appWindow.MoveAndResize({bounds.left, bounds.top, bounds.right - bounds.left, bounds.bottom - bounds.top});
  } else {
    appWindow.Resize({1280, 860});
  }
  NodexRegisterWindow(window);
  // 编辑器和用户中心都支持普通 Win32 子窗口，无须在启动时强制取得合成接口。
  winrt::Microsoft::UI::Content::DesktopChildSiteBridge bridge{nullptr};
  try {
    bridge = reactNativeWin32App.ReactNativeWindow().ContentSiteBridge().try_as<winrt::Microsoft::UI::Content::DesktopChildSiteBridge>();
  } catch (winrt::hresult_error const&) {
    TraceStartup("Using Win32 child window layout", NodexHostLogKind::Warning);
  }
  NodexEditorRegister(window, bridge);
  NodexPortalRegister(window, bridge);
  NodexLinksRegister(window);
  NodexTray tray(window);
  appWindow.Closing([&tray](auto const& sender, auto const& args) {
    if (tray.CanClose()) return;
    args.Cancel(true);
    if (tray.CanHide()) sender.Hide();
    else tray.BeginExit();
  });

  if (placement && placement->maximize) {
    // 保留已设置的正常态位置，并显式设置最大化状态，避免受快捷方式的首次显示参数影响。
    WINDOWPLACEMENT startup{sizeof(startup)};
    const auto queried = GetWindowPlacement(window, &startup);
    startup.showCmd = SW_SHOWMAXIMIZED;
    if (!queried || !SetWindowPlacement(window, &startup)) ShowWindow(window, SW_MAXIMIZE);
  }
  TraceStartup("starting UI");
  reactNativeWin32App.Start();
  TraceStartup("UI returned");
  return 0;
}

_Use_decl_annotations_ int CALLBACK WinMain(HINSTANCE, HINSTANCE, PSTR, int) {
  try {
    // 同一用户只有一个控制界面，避免两个窗口同时覆盖同一份订阅与凭据快照。
    int argumentCount{};
    auto arguments=CommandLineToArgvW(GetCommandLineW(),&argumentCount);
    // 安装包验证入口仅读取目标文件，不启动界面或安装器。
    if (arguments && argumentCount == 4 && std::wstring_view(arguments[1]) == L"--verify-update-package") {
      auto package = std::filesystem::path(arguments[2]);
      std::wstring publisher(arguments[3]);
      LocalFree(arguments);
      auto file = CreateFileW(package.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
          OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
      if (file == INVALID_HANDLE_VALUE) return 2;
      auto accepted = nodex::windows_update::TrustedInstaller(package, publisher, file);
      CloseHandle(file);
      return accepted ? 0 : 1;
    }
#ifdef NODEX_NATIVE_TESTS
    if (arguments && argumentCount == 3 && std::wstring(arguments[1]) == L"--native-test") {
      std::wstring reportPath(arguments[2]); LocalFree(arguments);
      return NodexRunNativeHostTests(reportPath);
    }
#endif
    bool shutdown=arguments && argumentCount==2 && std::wstring(arguments[1])==L"--shutdown";
    std::wstring importLink;
    if (arguments && argumentCount == 2 && NodexIsImportLink(arguments[1])) importLink = arguments[1];
    if (arguments) LocalFree(arguments);
    auto mutex=CreateMutexW(nullptr,TRUE,NodexUiMutexName().c_str());
    if (!mutex) return 1;
    if (GetLastError()==ERROR_ALREADY_EXISTS) {
      if (shutdown) {
        auto previous=FindWindowW(nullptr,L"Nodex");
        if (!previous) { CloseHandle(mutex); return 2; }
        PostMessageW(previous,NodexTray::ExitRequestMessage,0,0);
        auto waited=WaitForSingleObject(mutex,55000);
        if (waited==WAIT_OBJECT_0 || waited==WAIT_ABANDONED) { ReleaseMutex(mutex); CloseHandle(mutex); return 0; }
        CloseHandle(mutex); return 2;
      }
      HWND previous{};
      if (NodexActivateWhenReady(importLink, &previous)) {
        ShowWindowAsync(previous, IsIconic(previous) ? SW_RESTORE : SW_SHOW);
        SetForegroundWindow(previous);
        CloseHandle(mutex);
        return 0;
      }
      // 首实例可能在创建窗口时退出；只有取得同一把锁才接手启动。
      auto ownership = WaitForSingleObject(mutex, 0);
      if (ownership != WAIT_OBJECT_0 && ownership != WAIT_ABANDONED) {
        CloseHandle(mutex);
        return HRESULT_FROM_WIN32(ERROR_TIMEOUT);
      }
    }
    if (shutdown) { ReleaseMutex(mutex); CloseHandle(mutex); return 0; }
    if (!importLink.empty()) NodexQueueLink(importLink);
    auto code=RunNodex();
    ReleaseMutex(mutex); CloseHandle(mutex); return code;
  }
  catch (winrt::hresult_error const& error) {
    char code[16]{};
    sprintf_s(code, "0x%08lX", static_cast<unsigned long>(error.code().value));
    TraceStartup((std::string(code) + " " + winrt::to_string(error.message())).c_str(), NodexHostLogKind::Error);
    return error.code();
  }
  catch (std::exception const& error) {TraceStartup(error.what(), NodexHostLogKind::Error);return 1;}
  catch (...) {TraceStartup("unknown native startup failure", NodexHostLogKind::Error);return 1;}
}
