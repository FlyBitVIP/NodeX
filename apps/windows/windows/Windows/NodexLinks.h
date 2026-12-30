#pragma once
#include <windows.h>
#include <string>

bool NodexIsImportLink(std::wstring const& value) noexcept;
bool NodexQueueLink(std::wstring const& value);
bool NodexForwardLink(HWND window, std::wstring const& value);
// 普通双击只等待首个界面就绪。协议链接在就绪后转发一次。
bool NodexActivateWhenReady(std::wstring const& value, HWND* acceptedWindow, DWORD timeoutMilliseconds = 8000);
void NodexLinksRegister(HWND window);
std::string NodexPollLinks();
#ifdef NODEX_NATIVE_TESTS
#include <functional>
bool NodexForwardLinkWhenReadyForTests(std::wstring const& value, std::function<HWND()> const& findWindow, HWND* acceptedWindow, DWORD timeoutMilliseconds);
#endif
