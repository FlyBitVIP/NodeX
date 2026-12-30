#pragma once
#include <string>
#include <filesystem>
#include <windows.h>
#include <winrt/Microsoft.UI.Content.h>

// 用户中心网页独占受控矩形，与 React/核心、订阅凭据和本机代理生命周期相互隔离。
void NodexPortalRegister(HWND window, winrt::Microsoft::UI::Content::DesktopChildSiteBridge const& bridge = nullptr);
std::string NodexPortalCommand(std::string const& method, std::string const& payload);
#ifdef NODEX_NATIVE_TESTS
void NodexPortalTestDirectory(std::filesystem::path const& directory);
std::string NodexPortalTestExecute(std::wstring const& script);
std::wstring NodexPortalTestOrigin(std::wstring const& uri);
#endif
