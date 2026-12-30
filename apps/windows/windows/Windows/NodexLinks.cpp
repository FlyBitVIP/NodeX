#include "pch.h"
#include "NodexLinks.h"
#include <commctrl.h>
#include <winrt/Windows.Data.Json.h>
#include <algorithm>
#include <deque>
#include <functional>
#include <mutex>
#include <thread>
#include <chrono>

namespace {
constexpr ULONG_PTR LinkMessage = 0x4E445831; // NDX1：仅 Nodex 实例之间传递订阅链接。
constexpr UINT LinkReadyMessage = WM_APP + 94;
constexpr size_t MaxLinkChars = 16384;
std::mutex linksMutex;
std::deque<std::wstring> links;

LRESULT CALLBACK LinkProcedure(HWND window, UINT message, WPARAM wParam, LPARAM lParam, UINT_PTR, DWORD_PTR) {
  // 无副作用探测：只有接收子类已注册才应确认可接收 URI。
  if (message == LinkReadyMessage) return LinkMessage;
  if (message == WM_COPYDATA) {
    auto data = reinterpret_cast<COPYDATASTRUCT const*>(lParam);
    if (data && data->dwData == LinkMessage && data->lpData && data->cbData >= 2 * sizeof(wchar_t) &&
        data->cbData <= (MaxLinkChars + 1) * sizeof(wchar_t) && data->cbData % sizeof(wchar_t) == 0) {
      auto value = static_cast<wchar_t const*>(data->lpData); auto length = data->cbData / sizeof(wchar_t);
      if (value[length - 1] == L'\0' && std::find(value, value + length - 1, L'\0') == value + length - 1)
        return NodexQueueLink(std::wstring(value, length - 1)) ? 1 : 0;
    }
    return 0;
  }
  return DefSubclassProc(window, message, wParam, lParam);
}

bool ActivateWhenReady(std::wstring const& value, std::function<HWND()> const& findWindow, HWND* acceptedWindow, DWORD timeoutMilliseconds) {
  if (acceptedWindow) *acceptedWindow = nullptr;
  if (!value.empty() && !NodexIsImportLink(value)) return false;
  auto budget = (std::min)(timeoutMilliseconds, DWORD{10000});
  auto started = GetTickCount64();
  while (GetTickCount64() - started < budget) {
    auto window = findWindow();
    auto remaining = static_cast<DWORD>(budget - (std::min)(GetTickCount64() - started, static_cast<ULONGLONG>(budget)));
    DWORD_PTR ready{};
    if (window && remaining && SendMessageTimeoutW(window, LinkReadyMessage, 0, 0,
        SMTO_ABORTIFHUNG | SMTO_BLOCK, (std::min)(remaining, DWORD{100}), &ready) && ready == LinkMessage) {
      // 就绪探测可重复，含订阅地址的 WM_COPYDATA 只能发送一次。
      // 拒绝/超时可能已被接收方处理，不能靠重发制造重复导入。
      if (!value.empty() && !NodexForwardLink(window, value)) return false;
      if (acceptedWindow) *acceptedWindow = window;
      return true;
    }
    remaining = static_cast<DWORD>(budget - (std::min)(GetTickCount64() - started, static_cast<ULONGLONG>(budget)));
    if (remaining) std::this_thread::sleep_for(std::chrono::milliseconds((std::min)(remaining, DWORD{20})));
  }
  return false;
}
}
bool NodexIsImportLink(std::wstring const& value) noexcept {
  if (value.empty() || value.size() > MaxLinkChars || value.find_first_of(L"\r\n\0", 0, 3) != std::wstring::npos) return false;
  auto begins = [&](wchar_t const* prefix) { auto length = wcslen(prefix); return value.size() >= length && CompareStringOrdinal(value.data(), static_cast<int>(length), prefix, static_cast<int>(length), TRUE) == CSTR_EQUAL; };
  // 宿主仅接收数据，不执行 URI 指令；具体 install-config/目标网址由共享层再次严格验证。
  return begins(L"nodex://") || begins(L"clash://");
}
bool NodexQueueLink(std::wstring const& value) {
  if (!NodexIsImportLink(value)) return false;
  std::lock_guard<std::mutex> guard(linksMutex);
  if (std::find(links.begin(), links.end(), value) != links.end()) return true;
  if (links.size() >= 8) return false;
  links.push_back(value); return true;
}
bool NodexForwardLink(HWND window, std::wstring const& value) {
  if (!window || !NodexIsImportLink(value)) return false;
  COPYDATASTRUCT data{}; data.dwData = LinkMessage; data.cbData = static_cast<DWORD>((value.size() + 1) * sizeof(wchar_t)); data.lpData = const_cast<wchar_t*>(value.c_str());
  DWORD_PTR accepted{};
  return SendMessageTimeoutW(window, WM_COPYDATA, 0, reinterpret_cast<LPARAM>(&data), SMTO_ABORTIFHUNG | SMTO_BLOCK, 2500, &accepted) && accepted == 1;
}
bool NodexActivateWhenReady(std::wstring const& value, HWND* acceptedWindow, DWORD timeoutMilliseconds) {
  // 资源管理器打开同名目录时，按标题找到的第一个窗口未必是 Nodex。
  const auto findWindow = []() -> HWND {
    HWND window{};
    while ((window = FindWindowExW(nullptr, window, nullptr, L"Nodex"))) {
      DWORD pid{};
      GetWindowThreadProcessId(window, &pid);
      winrt::handle process{OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid)};
      if (!process) continue;
      wchar_t image[32768];
      DWORD length = static_cast<DWORD>(std::size(image));
      if (!QueryFullProcessImageNameW(process.get(), 0, image, &length)) continue;
      const auto filename = wcsrchr(image, L'\\');
      if (filename && CompareStringOrdinal(filename + 1, -1, L"nodex.exe", -1, TRUE) == CSTR_EQUAL) return window;
    }
    return nullptr;
  };
  return ActivateWhenReady(value, findWindow, acceptedWindow, timeoutMilliseconds);
}
#ifdef NODEX_NATIVE_TESTS
bool NodexForwardLinkWhenReadyForTests(std::wstring const& value, std::function<HWND()> const& findWindow, HWND* acceptedWindow, DWORD timeoutMilliseconds) {
  return ActivateWhenReady(value, findWindow, acceptedWindow, timeoutMilliseconds);
}
#endif
void NodexLinksRegister(HWND window) { SetWindowSubclass(window, LinkProcedure, 93, 0); }
std::string NodexPollLinks() {
  std::deque<std::wstring> pending;
  { std::lock_guard<std::mutex> guard(linksMutex); pending.swap(links); }
  winrt::Windows::Data::Json::JsonArray values;
  for (auto const& value : pending) values.Append(winrt::Windows::Data::Json::JsonValue::CreateStringValue(value));
  winrt::Windows::Data::Json::JsonObject reply;
  reply.SetNamedValue(L"ok", winrt::Windows::Data::Json::JsonValue::CreateBooleanValue(true)); reply.SetNamedValue(L"data", values);
  return winrt::to_string(reply.Stringify());
}
