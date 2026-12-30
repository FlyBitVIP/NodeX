// 打包验收程序使用与最终宿主相同的内嵌清单，以全新的 STA 进程激活 RNW。
#include <windows.h>
#include <roapi.h>
#include <winrt/Microsoft.ReactNative.h>
#include <cstdio>
#include <filesystem>

int wmain(int argc, wchar_t** argv) {
  if (argc != 2) return 1;
  try {
    winrt::init_apartment(winrt::apartment_type::single_threaded);
    winrt::hstring className{L"Microsoft.ReactNative.ReactNativeAppBuilder"};
    winrt::Windows::Foundation::IActivationFactory factory{nullptr};
    // 必须由系统按清单找到工厂。C++/WinRT 自行搜索同名 DLL 的回退会掩盖漏打清单。
    winrt::check_hresult(RoGetActivationFactory(static_cast<HSTRING>(winrt::get_abi(className)),
        __uuidof(::IActivationFactory), winrt::put_abi(factory)));
    auto builder = factory.ActivateInstance<winrt::Microsoft::ReactNative::ReactNativeAppBuilder>();
    if (!builder || !builder.Build()) return 2;

    // 构建机通常已安装 VC++ 运行库。读取模块实际路径，防止误用系统副本仍然通过。
    for (const auto* name : {L"Microsoft.ReactNative.dll", L"msvcp140_app.dll", L"msvcp140.dll",
                             L"vcruntime140_app.dll", L"vcruntime140.dll",
                             L"vcruntime140_1_app.dll", L"vcruntime140_1.dll"}) {
      wchar_t loadedPath[32768]{};
      auto module = GetModuleHandleW(name);
      auto length = module ? GetModuleFileNameW(module, loadedPath, ARRAYSIZE(loadedPath)) : 0;
      std::error_code pathError;
      if (!length || length >= ARRAYSIZE(loadedPath) ||
          !std::filesystem::equivalent(std::filesystem::path(loadedPath).parent_path(), argv[1], pathError)) {
        std::fprintf(stderr, "模块 %s 未从打包目录加载，实际路径：%s\n",
            winrt::to_string(name).c_str(), winrt::to_string(loadedPath).c_str());
        return 3;
      }
    }
    return 0;
  } catch (winrt::hresult_error const& error) {
    std::fprintf(stderr, "RNW 工厂激活失败，HRESULT 0x%08lX：%s\n",
        static_cast<unsigned long>(error.code().value), winrt::to_string(error.message()).c_str());
  } catch (std::exception const& error) {
    std::fprintf(stderr, "%s\n", error.what());
  }
  return 1;
}
