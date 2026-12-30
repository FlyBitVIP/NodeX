#pragma once
#include <windows.h>
#include <string>
#include <winrt/Microsoft.UI.Content.h>

void NodexEditorRegister(HWND window, winrt::Microsoft::UI::Content::DesktopChildSiteBridge const &bridge = nullptr);
std::string NodexEditorCommand(std::string const &method, std::string const &payload);
#ifdef NODEX_NATIVE_TESTS
unsigned NodexEditorTestBrowserId();
std::string NodexEditorTestMouse(std::string const &coordinates);
std::string NodexEditorTestScript(std::wstring const &script);
#endif
