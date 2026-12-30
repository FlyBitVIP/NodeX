#include "../windows/Windows/pch.h"
#include "../windows/Windows/NodexBridge.h"
#include "../windows/Windows/NodexWorkPool.h"
#include "../windows/Windows/NodexInstallShutdown.h"
#include "../windows/Windows/NodexEditor.h"
#include "../windows/Windows/NodexLinks.h"
#include "../windows/Windows/NodexLegacySettings.h"
#include "../windows/Windows/NodexConfigDirectory.h"
#include "../windows/Windows/NodexSecureRead.h"
#include "../windows/Windows/NodexAppearance.h"
#include "../windows/Windows/NodexTrayMenu.h"
#include "../windows/Windows/NodexTaskbarId.h"
#include "../windows/Windows/resource.h"
#include "../windows/Windows/NodexWindow.h"
#include "../windows/Windows/NodexPortal.h"
#include <winrt/Microsoft.UI.Input.h>
#include <winrt/Windows.Data.Json.h>
#include <commctrl.h>
#include <psapi.h>
#include <tlhelp32.h>
#include <set>
#include <chrono>
#include <array>
#include <atomic>
#include <filesystem>
#include <fstream>
#include <future>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#if defined(NODEX_NATIVE_TESTS)

namespace {
namespace json = winrt::Windows::Data::Json;
struct CaseResult { std::string name; bool passed{}; std::string error; ULONGLONG elapsed{}; };
using Cases = std::vector<CaseResult>;
constexpr size_t ExpectedCases = 49;

struct EditorMemory {
  uint64_t hostBefore{}, hostOpen{}, hostAfter{}, browserPrivate{}, shareListPrivate{};
  size_t processes{}, exited{};
} editorMemory;
uint64_t PrivateBytes(HANDLE process) {
  PROCESS_MEMORY_COUNTERS_EX value{sizeof(value)};
  if (!GetProcessMemoryInfo(process,reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&value),sizeof(value))) return 0;
  return value.PrivateUsage;
}
// 记录独占测试 UDF 的浏览器、renderer、GPU 等全部后代，只跟踪它们的进程句柄。
std::vector<winrt::handle> EditorProcesses(DWORD browser) {
  winrt::handle snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS,0));
  PROCESSENTRY32W row{sizeof(row)}; std::vector<PROCESSENTRY32W> rows;
  if (Process32FirstW(snapshot.get(),&row)) do {rows.push_back(row);} while (Process32NextW(snapshot.get(),&row));
  std::set<DWORD> tree{browser};
  for (size_t prior=0;prior!=tree.size();) {
    prior=tree.size(); for (auto const& p:rows) if (tree.count(p.th32ParentProcessID)) tree.insert(p.th32ProcessID);
  }
  std::vector<winrt::handle> processes;
  for (auto id:tree) {winrt::handle h(OpenProcess(SYNCHRONIZE|PROCESS_QUERY_INFORMATION|PROCESS_VM_READ,FALSE,id)); if (h) processes.push_back(std::move(h));}
  return processes;
}

void Check(bool condition, char const* message) {
  if (!condition) throw std::runtime_error(message);
}

constexpr WPARAM CloseDialogDuringResize = 9001;

LRESULT CALLBACK CloseOnResize(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
  if (message == WM_SIZE && wParam == CloseDialogDuringResize) {
    DestroyWindow(window);
    return 0;
  }
  return DefWindowProcW(window, message, wParam, lParam);
}

// 托盘菜单和图标绘制到独立的 32 位位图，不触碰 Explorer 通知区域或用户当前窗口。
struct TrayCanvas {
  HDC dc = CreateCompatibleDC(nullptr);
  HBITMAP bitmap{};
  HGDIOBJ previous{};
  TrayCanvas() {
    BITMAPINFO info{};
    info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    info.bmiHeader.biWidth = 192;
    info.bmiHeader.biHeight = -48;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB;
    void* pixels{};
    if (dc) bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &pixels, nullptr, 0);
    if (bitmap) previous = SelectObject(dc, bitmap);
  }
  ~TrayCanvas() {
    if (previous) SelectObject(dc, previous);
    if (bitmap) DeleteObject(bitmap);
    if (dc) DeleteDC(dc);
  }
};

json::JsonObject Payload(std::wstring const& session) {
  json::JsonObject value;
  value.SetNamedValue(L"session", json::JsonValue::CreateStringValue(session));
  return value;
}
json::JsonObject Rectangle() {
  json::JsonObject value;
  value.SetNamedValue(L"x", json::JsonValue::CreateNumberValue(12));
  value.SetNamedValue(L"y", json::JsonValue::CreateNumberValue(18));
  value.SetNamedValue(L"width", json::JsonValue::CreateNumberValue(720));
  value.SetNamedValue(L"height", json::JsonValue::CreateNumberValue(420));
  return value;
}
json::JsonObject Call(char const* method, json::JsonObject const& payload) {
  auto reply = json::JsonObject::Parse(winrt::to_hstring(NodexEditorCommand(method, winrt::to_string(payload.Stringify()))));
  if (!reply.GetNamedBoolean(L"ok", false)) {
    auto error = reply.GetNamedObject(L"error");
    throw std::runtime_error(winrt::to_string(error.GetNamedString(L"code", L"NATIVE_ERROR")) + ": " + winrt::to_string(error.GetNamedString(L"message", L"Editor command failed")));
  }
  return reply.GetNamedObject(L"data");
}
json::JsonObject PortalCall(char const* method, json::JsonObject const& payload) {
  auto reply = json::JsonObject::Parse(winrt::to_hstring(NodexPortalCommand(method, winrt::to_string(payload.Stringify()))));
  if (!reply.GetNamedBoolean(L"ok", false)) throw std::runtime_error(winrt::to_string(reply.GetNamedObject(L"error").GetNamedString(L"message")));
  return reply.GetNamedObject(L"data");
}
json::JsonObject PortalOpen(std::wstring const& session, std::wstring const& profile, std::wstring const& base, std::wstring const& path = L"/portal") {
  auto value = Payload(session); value.SetNamedValue(L"profileId", json::JsonValue::CreateStringValue(profile));
  value.SetNamedValue(L"baseUrl", json::JsonValue::CreateStringValue(base)); value.SetNamedValue(L"url", json::JsonValue::CreateStringValue(base + path));
  value.SetNamedValue(L"bounds", Rectangle()); value.SetNamedValue(L"dark", json::JsonValue::CreateBooleanValue(true)); return value;
}
json::JsonObject PortalWait(std::wstring const& session, bool error = false) {
  auto deadline = GetTickCount64() + 12000; json::JsonObject last;
  do {
    last = PortalCall("portal.read", Payload(session));
    if (!last.GetNamedBoolean(L"loading", true)) {
      if (error) Check(last.HasKey(L"error"), "expected explicit HTML/HTTP portal failure");
      else Check(!last.HasKey(L"error"), last.HasKey(L"error") ? winrt::to_string(last.GetNamedString(L"error")).c_str() : "portal load failed");
      return last;
    }
    Sleep(30);
  } while (GetTickCount64() < deadline);
  throw std::runtime_error("private portal load timeout");
}
json::JsonObject OpenPayload(std::wstring const& session, std::wstring const& content, bool readOnly = false) {
  auto value = Payload(session);
  value.SetNamedValue(L"content", json::JsonValue::CreateStringValue(content));
  value.SetNamedValue(L"readOnly", json::JsonValue::CreateBooleanValue(readOnly));
  value.SetNamedValue(L"dark", json::JsonValue::CreateBooleanValue(true));
  value.SetNamedValue(L"rect", Rectangle());
  return value;
}
json::JsonObject Open(std::wstring const& session, std::wstring const& content, bool readOnly = false) {
  return Call("editor.open", OpenPayload(session, content, readOnly));
}
std::wstring Text(json::JsonObject const& value) { return std::wstring(value.GetNamedString(L"content")); }

struct ImageFixture {
  std::filesystem::path root, temporary;
  ImageFixture() {
    wchar_t path[32768]{}; Check(GetTempPathW(32768, path) != 0, "image fixture temp path");
    temporary = std::filesystem::path(path); if (temporary.filename().empty()) temporary = temporary.parent_path();
    root = temporary / (L"Nodex-image-native-" + std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(GetTickCount64()));
    Check(CreateDirectoryW(root.c_str(), nullptr) != FALSE, "create private image fixture");
  }
  ~ImageFixture() {
    if (root.parent_path() == temporary && root.filename().wstring().rfind(L"Nodex-image-native-", 0) == 0) {std::error_code ignored; std::filesystem::remove_all(root, ignored);}
  }
};
void FixtureImage(std::filesystem::path const& file, UINT width, UINT height, bool jpeg = false) {
  winrt::com_ptr<IWICImagingFactory> factory;
  winrt::check_hresult(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(factory.put())));
  std::vector<BYTE> pixels(static_cast<size_t>(width) * height * 4, 180);
  winrt::com_ptr<IWICBitmap> bitmap; winrt::check_hresult(factory->CreateBitmapFromMemory(width, height, GUID_WICPixelFormat32bppBGRA, width * 4, static_cast<UINT>(pixels.size()), pixels.data(), bitmap.put()));
  winrt::com_ptr<IWICStream> stream; winrt::check_hresult(factory->CreateStream(stream.put())); winrt::check_hresult(stream->InitializeFromFilename(file.c_str(), GENERIC_WRITE));
  winrt::com_ptr<IWICBitmapEncoder> encoder; winrt::check_hresult(factory->CreateEncoder(jpeg ? GUID_ContainerFormatJpeg : GUID_ContainerFormatPng, nullptr, encoder.put()));
  winrt::check_hresult(encoder->Initialize(stream.get(), WICBitmapEncoderNoCache));
  winrt::com_ptr<IWICBitmapFrameEncode> frame; winrt::com_ptr<IPropertyBag2> properties;
  winrt::check_hresult(encoder->CreateNewFrame(frame.put(), properties.put())); winrt::check_hresult(frame->Initialize(properties.get())); winrt::check_hresult(frame->SetSize(width, height));
  auto format = jpeg ? GUID_WICPixelFormat24bppBGR : GUID_WICPixelFormat32bppBGRA; winrt::check_hresult(frame->SetPixelFormat(&format));
  winrt::com_ptr<IWICFormatConverter> converter; winrt::check_hresult(factory->CreateFormatConverter(converter.put()));
  winrt::check_hresult(converter->Initialize(bitmap.get(), format, WICBitmapDitherTypeNone, nullptr, 0, WICBitmapPaletteTypeCustom));
  winrt::check_hresult(frame->WriteSource(converter.get(), nullptr)); winrt::check_hresult(frame->Commit()); winrt::check_hresult(encoder->Commit());
}

LRESULT Send(HWND window, UINT message, WPARAM wParam = 0, LPARAM lParam = 0) {
  Check(window && IsWindow(window), "test RichEdit HWND is unavailable");
  DWORD_PTR response{};
  Check(SendMessageTimeoutW(window, message, wParam, lParam, SMTO_ABORTIFHUNG | SMTO_BLOCK, 2500, &response) != 0,
    "test control did not respond within 2500 ms");
  return static_cast<LRESULT>(response);
}

// 首个失败即终止控件操作，避免无效状态影响后续断言。
template <typename Action> void Test(Cases& cases, char const* name, Action action) {
  auto started = GetTickCount64();
  try { action(); cases.push_back({name, true, {}, GetTickCount64() - started}); }
  catch (winrt::hresult_error const& error) {
    cases.push_back({name, false, winrt::to_string(error.message()), GetTickCount64() - started}); throw;
  } catch (std::exception const& error) {
    cases.push_back({name, false, error.what(), GetTickCount64() - started}); throw;
  } catch (...) { cases.push_back({name, false, "unknown native exception", GetTickCount64() - started}); throw; }
}

json::JsonArray Poll() {
  auto reply = json::JsonObject::Parse(winrt::to_hstring(NodexPollLinks()));
  Check(reply.GetNamedBoolean(L"ok", false), "link poll failed");
  return reply.GetNamedArray(L"data");
}

// 独立测试窗口分两阶段出现：先无 HWND，再有窗口但尚未注册 URI 子类。
// 不查找生产窗口，不运行 React/Go；使用真实 WM_COPYDATA 计数验证正文只发一次。
class StartupLinkWindow {
  HANDLE createEvent{}, registerEvent{}, stopEvent{};
  std::atomic<HWND> window{};
  std::atomic<unsigned> seenWindow{};
  std::future<void> thread;
  static LRESULT CALLBACK CountDelivery(HWND hwnd, UINT message, WPARAM wParam, LPARAM lParam, UINT_PTR, DWORD_PTR reference) {
    if (message == WM_COPYDATA) ++reinterpret_cast<StartupLinkWindow*>(reference)->deliveries;
    return DefSubclassProc(hwnd, message, wParam, lParam);
  }
 public:
  std::atomic<unsigned> lookups{}, deliveries{};
  StartupLinkWindow() {
    createEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    registerEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!createEvent || !registerEvent || !stopEvent) {
      if (createEvent) CloseHandle(createEvent); if (registerEvent) CloseHandle(registerEvent); if (stopEvent) CloseHandle(stopEvent);
      throw std::runtime_error("unable to create private startup test events");
    }
    thread = std::async(std::launch::async, [this] {
      HANDLE startWait[]{stopEvent, createEvent};
      if (WaitForMultipleObjects(2, startWait, FALSE, 2500) != WAIT_OBJECT_0 + 1) return;
      constexpr wchar_t ClassName[] = L"NodexPrivateLinkStartupSmoke";
      WNDCLASSW type{}; type.hInstance = GetModuleHandleW(nullptr); type.lpfnWndProc = DefWindowProcW; type.lpszClassName = ClassName;
      Check(RegisterClassW(&type) || GetLastError() == ERROR_CLASS_ALREADY_EXISTS, "private startup class registration failed");
      auto hwnd = CreateWindowExW(0, ClassName, L"private URI startup test", WS_OVERLAPPEDWINDOW, 0, 0, 1, 1, nullptr, nullptr, type.hInstance, nullptr);
      Check(hwnd != nullptr, "private startup HWND creation failed"); window = hwnd;
      HANDLE waits[]{stopEvent, registerEvent};
      bool done = false, registered = false;
      while (!done) {
        auto result = MsgWaitForMultipleObjectsEx(2, waits, 100, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
        if (result == WAIT_OBJECT_0) done = true;
        if (result == WAIT_OBJECT_0 + 1) {
          ResetEvent(registerEvent);
          if (!registered) {
            NodexLinksRegister(hwnd);
            SetWindowSubclass(hwnd, CountDelivery, 194, reinterpret_cast<DWORD_PTR>(this));
            registered = true;
          }
        }
        MSG message{};
        while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) { TranslateMessage(&message); DispatchMessageW(&message); }
      }
      window = nullptr; DestroyWindow(hwnd); UnregisterClassW(ClassName, type.hInstance);
    });
  }
  ~StartupLinkWindow() {
    SetEvent(stopEvent);
    try { if (thread.valid()) thread.get(); } catch (...) {}
    CloseHandle(createEvent); CloseHandle(registerEvent); CloseHandle(stopEvent);
  }
  HWND Find() {
    ++lookups;
    auto found = window.load();
    if (!found) SetEvent(createEvent);
    else if (++seenWindow >= 2) SetEvent(registerEvent);
    return found;
  }
};

Cases RunCases(HWND host, HWND compositionWindow) {
  winrt::init_apartment(winrt::apartment_type::single_threaded);
  Cases cases;
  std::wstring const original = L"name: \"东京 🇯🇵 🚀\"\nmessage: \"中文与 emoji 原文\"\nenabled: true\nport: 7890\n";
  std::wstring const appended = L"# 测试修改 ✓";
  std::unique_ptr<ImageFixture> portalFixture;
  std::wstring portalBase;
  try {
    Test(cases, "bridge.bounded_workers_and_independent_controls", [] {
      NodexWorkPool pool(2);
      std::promise<void> release;
      auto gate = release.get_future().share();
      auto started = std::make_shared<std::atomic_int>();
      auto done = std::make_shared<std::atomic_int>();
      auto block = [gate, started, done] {
        ++*started;
        gate.wait();
        ++*done;
      };
      Check(pool.Submit(1, block) && pool.Submit(1, block), "first jobs not accepted");
      const auto until = GetTickCount64() + 5000;
      while (*started < 2 && GetTickCount64() < until) Sleep(1);
      Check(*started == 2, "workers did not start");
      for (int i = 0; i < 128; ++i) Check(pool.Submit(1, block), "bounded queue rejected early");
      Check(!pool.Submit(1, block), "queue exceeded bound");
      Check(*started == 2, "native concurrency exceeded limit");
      Check(&NodexWorkPoolFor("core.delay") != &NodexWorkPoolFor("core.mode") &&
            &NodexWorkPoolFor("core.previewDelay") != &NodexWorkPoolFor("core.snapshot"), "probes starve controls");
      release.set_value();
      const auto deadline = GetTickCount64() + 5000;
      while (*done != 130 && GetTickCount64() < deadline) Sleep(1);
      Check(*done == 130, "accepted jobs lost or executed twice");
    });
    Test(cases, "bridge.record_payload_passthrough_and_windows_snapshot", [] {
      // 原始 JSON 保留 ASCII 转义及 64 位整数精度，WinRT 重序列化会将数字转为浮点数。
      std::string records = R"({"ok":true,"data":[{"name":"\u4e2d","total":9007199254740993}]})";
      Check(NodexTestDesktopCapabilities(records) == records, "records response was re-encoded");
      auto raw = NodexTestDesktopCapabilities(R"({"ok":true,"data":{"state":"stopped","capabilities":{"tun":false}}})");
      auto state = json::JsonObject::Parse(winrt::to_hstring(raw)).GetNamedObject(L"data");
      auto caps = state.GetNamedObject(L"capabilities");
      Check(caps.GetNamedBoolean(L"tun") && caps.GetNamedBoolean(L"tunRequiresAuthorization") &&
            caps.GetNamedBoolean(L"openLogsFolder") && caps.GetNamedBoolean(L"backgroundImage") &&
            state.GetNamedNumber(L"applicationMemory") > 0, "Windows snapshot lost native capabilities or working set");
    });
    Test(cases, "bridge.traffic_history_routes_to_native_core", [] {
      struct TrafficCase { const char* method; const char* request; const char* response; };
      TrafficCase const trafficCases[] = {
        {"traffic.get", R"({ "profileIds": ["\u6d4b\u8bd5"] })",
         R"({"ok":true,"data":{"retentionDays":180,"today":"2026-11-19","rows":[{"date":"2026-11-19","upload":4321,"download":8765}]}})"},
        {"traffic.retention", R"({"retentionDays":30})",
         R"({"ok":true,"data":{"retentionDays":30,"today":"2026-11-19","rows":[{"date":"2026-11-19","upload":4321,"download":8765}]}})"},
        {"traffic.clear", R"({"profileIds":["\u6d4b\u8bd5"]})",
         R"({"ok":true,"data":{"retentionDays":30,"today":"2026-11-19","rows":[]}})"},
      };
      for (auto const& item : trafficCases) {
        int calls = 0;
        auto reply = NodexTestDispatch(item.method, item.request, [&](auto const& method, auto const& payload) {
          ++calls;
          Check(method == item.method && payload == item.request, "traffic request changed before forwarding");
          return std::string(item.response);
        });
        if (calls != 1 || reply != item.response)
          throw std::runtime_error(std::string(item.method) + " was not forwarded with its response intact: " + reply);
      }
      auto blocked = NodexTestDispatch("traffic.timezone", "{}", [](auto const&, auto const&) -> std::string {
        throw std::runtime_error("the Windows bridge exposed the internal timezone method");
      });
      auto error = json::JsonObject::Parse(winrt::to_hstring(blocked)).GetNamedObject(L"error");
      Check(error.GetNamedString(L"code") == L"UNSUPPORTED_METHOD", "the internal timezone method was not rejected");
    });
    Test(cases, "bridge.update_progress_bypasses_in_flight_download", [] {
      std::string const request = R"({"id":"download-fixture"})";
      std::string const downloadReply = R"({"ok":true,"data":{"verified":true}})";
      std::string const progressReply = R"({"ok":true,"data":{"active":true,"receivedBytes":125,"totalBytes":250,"route":"proxy"}})";
      std::promise<void> downloadEntered;
      std::promise<void> releaseDownload;
      auto entered = downloadEntered.get_future();
      auto release = releaseDownload.get_future();
      auto download = std::async(std::launch::async, [&] {
        winrt::init_apartment();
        return NodexTestDispatch("updates.download", request, [&](auto const& method, auto const& payload) {
          Check(method == "updates.download" && payload == request, "download request was changed");
          downloadEntered.set_value();
          Check(release.wait_for(std::chrono::seconds(10)) == std::future_status::ready, "download fixture was not released");
          return downloadReply;
        });
      });
      auto const downloadInFlight = entered.wait_for(std::chrono::seconds(2)) == std::future_status::ready;
      auto progress = std::async(std::launch::async, [&] {
        winrt::init_apartment();
        return NodexTestDispatch("updates.progress", request, [&](auto const& method, auto const& payload) {
          Check(method == "updates.progress" && payload == request, "progress request was changed");
          return progressReply;
        });
      });
      auto const progressResponded = progress.wait_for(std::chrono::seconds(2)) == std::future_status::ready;
      releaseDownload.set_value();
      Check(downloadInFlight, "download did not reach the core");
      Check(progressResponded && progress.get() == progressReply, "progress was blocked by the download");
      Check(download.get() == downloadReply, "download reply was changed");
    });
    Test(cases, "bridge.desktop_exit_is_host_owned", [] {
      auto blocked = NodexTestDispatch("core.desktopExit", "{}", [](auto const&, auto const&) -> std::string {
        throw std::runtime_error("renderer can bypass native desktop exit coordination");
      });
      auto error = json::JsonObject::Parse(winrt::to_hstring(blocked)).GetNamedObject(L"error");
      Check(error.GetNamedString(L"code") == L"UNSUPPORTED_METHOD", "desktop exit must stay private to the host");
      std::string const saved = R"({"ok":true,"data":{"systemProxy":true,"tun":false}})";
      auto resumed = NodexTestDispatch("core.desktopResume", "{}", [&](auto const& method, auto const& payload) {
        Check(method == "core.desktopResume" && payload == "{}", "desktop resume did not reach the core");
        return saved;
      });
      Check(resumed == saved, "saved desktop resume state changed in bridge");
    });
    Test(cases, "tray.menu_renders_current_theme_and_selection", [] {
      TrayCanvas surface;
      Check(surface.previous != nullptr, "unable to create tray menu bitmap");
      HIGHCONTRASTW contrast{sizeof(contrast)};
      SystemParametersInfoW(SPI_GETHIGHCONTRAST, sizeof(contrast), &contrast, 0);
      for (const bool dark : {false, true}) {
        NodexTrayMenu menu(dark, true, 96);
        MENUITEMINFOW item{sizeof(item)};
        item.fMask = MIIM_ID | MIIM_FTYPE | MIIM_DATA;
        Check(GetMenuItemInfoW(menu.Handle(), 1, FALSE, &item) && item.wID == 1, "missing show-window command");
        const auto exitState = GetMenuState(menu.Handle(), 2, MF_BYCOMMAND);
        Check(exitState != UINT(-1) && (exitState & (MF_GRAYED | MF_DISABLED)), "exit command must be disabled during shutdown");
        if (contrast.dwFlags & HCF_HIGHCONTRASTON) {
          Check(!(item.fType & MFT_OWNERDRAW), "high contrast must use the native menu");
          continue;
        }
        Check((item.fType & MFT_OWNERDRAW) != 0, "tray menu bypassed themed drawing");
        DRAWITEMSTRUCT draw{};
        draw.CtlType = ODT_MENU; draw.itemID = item.wID; draw.itemAction = ODA_DRAWENTIRE;
        draw.hwndItem = reinterpret_cast<HWND>(menu.Handle()); draw.itemData = item.dwItemData;
        draw.hDC = surface.dc; draw.rcItem = {0, 0, 192, 44};
        for (const bool selected : {false, true}) {
          draw.itemState = selected ? ODS_SELECTED : 0;
          Check(menu.Draw(draw), "tray menu ignored its own item");
          COLORREF expected = dark ? (selected ? RGB(28,28,30) : RGB(18,18,19)) : (selected ? RGB(236,238,241) : RGB(255,255,255));
          Check(GetPixel(surface.dc, 175, 22) == expected, "incorrect tray menu background");
        }
      }
    });
    Test(cases, "tray.commands_follow_confirmed_mode_startup_and_proxy_state", [] {
      using Menu = NodexTrayMenu;
      auto check = [](HMENU menu, UINT id, bool enabled, bool checked = false) {
        auto flags = GetMenuState(menu, id, MF_BYCOMMAND);
        Check(flags != UINT(-1) && !(flags & MF_GRAYED) == enabled && !!(flags & MF_CHECKED) == checked, "incorrect tray action state");
      };
      Menu online(true, false, 144, Menu::Running | Menu::Power | Menu::Mode | Menu::IsGlobal | Menu::Startup | Menu::AutoEnabled);
      Check(GetMenuItemCount(online.Handle()) == 10, "incorrect tray menu length");
      const UINT ids[]{Menu::Show, Menu::Stop, 0, Menu::Rule, Menu::Global, Menu::Direct, 0, Menu::AutoOff, 0, Menu::Exit};
      for (int i = 0; i < 10; ++i) {
        if (ids[i]) Check(GetMenuItemID(online.Handle(), i) == ids[i], "incorrect tray menu order");
        else Check(GetMenuState(online.Handle(), i, MF_BYPOSITION) & MF_SEPARATOR, "missing tray section separator");
      }
      check(online.Handle(), Menu::Stop, true); check(online.Handle(), Menu::Rule, true); check(online.Handle(), Menu::Global, true, true);
      check(online.Handle(), Menu::Direct, true); check(online.Handle(), Menu::AutoOff, true, true);
      Menu unknown(false, false, 96);
      check(unknown.Handle(), Menu::Start, false); check(unknown.Handle(), Menu::Rule, false); check(unknown.Handle(), Menu::AutoOn, false);
      check(unknown.Handle(), Menu::Exit, true);
      Menu stopping(true, false, 96, Menu::ChangingCore | Menu::Running);
      check(stopping.Handle(), Menu::Stop, false); check(stopping.Handle(), Menu::Exit, false);
      Check(Menu::Action(Menu::Show) == nullptr && std::string(Menu::Action(Menu::Stop)) == "stop", "incorrect tray command routing");
    });
    Test(cases, "tray.icon_resources_are_gray_offline_and_color_online", [] {
      TrayCanvas surface;
      Check(surface.previous != nullptr, "unable to create tray icon bitmap");
      for (const int id : {IDI_ICON1, IDI_TRAY_DISCONNECTED}) {
        HICON icon = static_cast<HICON>(LoadImageW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(id), IMAGE_ICON, 32, 32, LR_SHARED));
        Check(icon != nullptr, "tray icon resource is missing");
        PatBlt(surface.dc, 0, 0, 32, 32, BLACKNESS);
        Check(DrawIconEx(surface.dc, 0, 0, icon, 32, 32, 0, nullptr, DI_NORMAL), "unable to render tray icon");
        int visible = 0, colored = 0;
        for (int y = 0; y < 32; ++y) for (int x = 0; x < 32; ++x) {
          const auto pixel = GetPixel(surface.dc, x, y);
          if (pixel == RGB(0,0,0)) continue;
          ++visible;
          if (GetRValue(pixel) != GetGValue(pixel) || GetGValue(pixel) != GetBValue(pixel)) ++colored;
        }
        Check(visible > 16, "tray icon is blank");
        Check(id == IDI_ICON1 ? colored > 16 : colored == 0, "tray icon has incorrect color state");
      }
    });
    // 只读迁移器使用独立临时目录；测试不访问真实用户的应用设置或运行核心。
    struct LegacyFixture {
      std::filesystem::path parent, directory, file;
      LegacyFixture() {
        parent = std::filesystem::absolute(std::filesystem::temp_directory_path()).lexically_normal();
        directory = parent / (L"nodex-native-settings-" + std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(GetTickCount64()));
        Check(std::filesystem::create_directory(directory), "unable to create private settings fixture");
        file = directory / L"core-settings.json";
      }
      void Write(std::string const& content) { std::ofstream output(file, std::ios::binary | std::ios::trunc); output.write(content.data(), content.size()); Check(static_cast<bool>(output), "unable to write private settings fixture"); }
      ~LegacyFixture() {
        // 删除前核对绝对目标仍位于系统临时目录，且名称属于本测试创建的目录。
        if (directory.is_absolute() && directory.parent_path() == parent && directory.filename().wstring().rfind(L"nodex-native-settings-", 0) == 0) {
          std::error_code ignored; std::filesystem::remove_all(directory, ignored);
        }
      }
    } fixture;
    Test(cases, "settings.legacy_missing_does_not_create_defaults_or_file", [&] {
      auto result = NodexLegacySettings::Read(fixture.file);
      Check(!result.GetNamedBoolean(L"present") && !result.HasKey(L"settings"), "missing settings were replaced by defaults");
      Check(!std::filesystem::exists(fixture.file), "read created a settings file");
    });
    Test(cases, "settings.legacy_preserves_exact_object_and_source", [&] {
      std::string const original = "{\"testTimeout\":5000,\"ipv6\":false,\"dns\":null,\"ports\":{\"mixed\":0},\"label\":\"中文\"}";
      fixture.Write(original);
      auto result = NodexLegacySettings::Read(fixture.file);
      auto settings = result.GetNamedObject(L"settings");
      Check(result.GetNamedBoolean(L"present") && !settings.GetNamedBoolean(L"ipv6") && settings.GetNamedValue(L"dns").ValueType() == json::JsonValueType::Null,
        "legacy false or null value changed");
      Check(!settings.HasKey(L"overrides"), "reader silently added missing application preference");
      Check(settings.GetNamedObject(L"ports").GetNamedNumber(L"mixed") == 0 && settings.GetNamedString(L"label") == L"中文", "zero or UTF-8 text changed");
      std::ifstream input(fixture.file, std::ios::binary); std::string after((std::istreambuf_iterator<char>(input)), {});
      Check(after == original, "reader changed the legacy settings file");
    });
    Test(cases, "settings.legacy_corrupt_utf8_and_nonobject_are_explicit_errors", [&] {
      for (auto const& value : {std::string("{broken"), std::string("[]"), std::string("\xff\xfe")}) {
        fixture.Write(value); bool rejected = false;
        try { NodexLegacySettings::Read(fixture.file); }
        catch (NodexLegacySettings::ReadError const& error) { rejected = error.code == "SETTINGS_LEGACY_INVALID"; }
        Check(rejected, "invalid legacy data was treated as missing or defaults");
      }
    });
    Test(cases, "settings.legacy_oversized_file_is_rejected", [&] {
      fixture.Write(std::string(NodexLegacySettings::MaxBytes + 1, ' ')); bool rejected = false;
      try { NodexLegacySettings::Read(fixture.file); }
      catch (NodexLegacySettings::ReadError const& error) { rejected = error.code == "SETTINGS_LEGACY_TOO_LARGE"; }
      Check(rejected, "oversized legacy settings were accepted");
    });
    auto writeBinary = [&](std::filesystem::path const& file, std::string const& bytes) {
      std::ofstream output(file, std::ios::binary | std::ios::trunc); output.write(bytes.data(), bytes.size());
      Check(static_cast<bool>(output), "unable to write secure migration fixture");
    };
    auto seal = [&](std::string const& value) {
      DATA_BLOB input{static_cast<DWORD>(value.size()), reinterpret_cast<BYTE*>(const_cast<char*>(value.data()))}, output{};
      Check(CryptProtectData(&input, L"nodex native migration fixture", nullptr, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &output), "fixture encryption failed");
      std::string bytes(reinterpret_cast<char const*>(output.pbData), output.cbData); LocalFree(output.pbData); return bytes;
    };
    Test(cases, "settings.secure_missing_is_explicit_null", [&] {
      auto value = NodexSecureRead::Read(fixture.directory / L"missing-new.bin", fixture.directory / L"missing-old.bin", 4096);
      Check(value.HasKey(L"value") && value.GetNamedValue(L"value").ValueType() == json::JsonValueType::Null, "missing record was confused with a stored object");
    });
    Test(cases, "settings.secure_migration_writes_json_and_preserves_old_source", [&] {
      auto oldFile = fixture.directory / L"old.bin", newFile = fixture.directory / L"new.bin";
      auto encrypted = seal("{\"marker\":\"existing-application-settings\",\"enabled\":false}"); writeBinary(oldFile, encrypted);
      auto value = NodexSecureRead::Read(newFile, oldFile, 4096).GetNamedObject(L"value");
      Check(!value.GetNamedBoolean(L"enabled"), "migrated false changed");
      for (auto const& file : {newFile, oldFile}) {
        std::ifstream input(file, std::ios::binary); std::string contents((std::istreambuf_iterator<char>(input)), {});
        if (file == oldFile) Check(contents == encrypted, "migration changed the old source");
        else Check(contents.find("existing-application-settings") != std::string::npos, "migration did not save JSON");
      }
    });
    Test(cases, "settings.secure_current_record_wins_and_corruption_never_defaults", [&] {
      auto oldFile = fixture.directory / L"fallback.bin", newFile = fixture.directory / L"current.bin";
      writeBinary(oldFile, "invalid old encrypted data"); writeBinary(newFile, seal("{\"current\":true}"));
      Check(NodexSecureRead::Read(newFile, oldFile, 4096).GetNamedObject(L"value").GetNamedBoolean(L"current"), "old path overwrote current record");
      writeBinary(oldFile, seal("{\"legacy\":true}")); writeBinary(newFile, "invalid current encrypted data");
      bool rejected = false; try { NodexSecureRead::Read(newFile, oldFile, 4096); } catch (...) { rejected = true; }
      Check(rejected, "current corruption silently fell back to old settings");
      auto emptyFile = fixture.directory / L"empty-object.bin"; writeBinary(emptyFile, seal("{}"));
      Check(NodexSecureRead::Read(emptyFile, oldFile, 4096).GetNamedValue(L"value").ValueType() == json::JsonValueType::Object,
        "stored empty object was confused with an absent record");
    });
    const auto readBinary = [](std::filesystem::path const& file) {
      std::ifstream input(file, std::ios::binary);
      Check(static_cast<bool>(input), "cannot open fixture bytes");
      return std::string((std::istreambuf_iterator<char>(input)), {});
    };
    const auto readError = [&](std::filesystem::path const& file, size_t maxBytes) {
      try { NodexSecureRead::Read(file, file, maxBytes); }
      catch (NodexSecureRead::Error const& error) { return std::pair{std::string(error.code), error.retryable}; }
      return std::pair{std::string(), false};
    };
    Test(cases, "settings.secure_distinguishes_corrupt_oversized_and_temporarily_unreadable", [&] {
      auto file = fixture.directory / L"storage-error.bin";
      writeBinary(file, std::string(1, char(1)) + "invalid DPAPI ciphertext");
      Check(readError(file, 4096) == std::pair{std::string("STORAGE_DECRYPT_FAILED"), false}, "invalid cipher returned no stable definitive error");
      writeBinary(file, seal("{invalid json}"));
      Check(readError(file, 4096) == std::pair{std::string("STORAGE_CORRUPT"), false}, "invalid decrypted JSON returned no stable definitive error");
      writeBinary(file, seal(std::string(4097, ' ')));
      Check(readError(file, 4096) == std::pair{std::string("STORAGE_TOO_LARGE"), false}, "oversized plaintext was accepted");
      NodexSecureRead::Handle occupied{CreateFileW(file.c_str(), GENERIC_READ, 0, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr)};
      Check(static_cast<bool>(occupied), "could not open exclusive fixture");
      Check(readError(file, 4096) == std::pair{std::string("STORAGE_READ_FAILED"), true}, "temporary sharing failure was treated as corrupt");
    });
    Test(cases, "settings.secure_recovery_archives_exact_current_or_legacy_before_writing_json", [&] {
      auto legacy = fixture.directory / L"recovery-legacy.bin", current = fixture.directory / L"recovery-current.bin";
      auto defaults = json::JsonObject::Parse(L"{\"marker\":\"tested-fresh-defaults\"}");
      auto oldBytes = seal("{broken previous format}"); writeBinary(legacy, oldBytes);
      auto oldBackup = NodexSecureRead::Recover(current, legacy, defaults, 4096);
      Check(oldBackup.parent_path() == current.parent_path() && readBinary(oldBackup) == oldBytes && readBinary(legacy) == oldBytes,
        "legacy recovery changed or failed to archive exact bytes");
      Check(readBinary(current).find("tested-fresh-defaults") != std::string::npos &&
        NodexSecureRead::Read(current, legacy, 4096).GetNamedObject(L"value").GetNamedString(L"marker") == L"tested-fresh-defaults",
        "legacy recovery failed to save readable plaintext defaults");
      std::string unreadable(73000, '\0'); writeBinary(current, unreadable);
      auto newBackup = NodexSecureRead::Recover(current, legacy, defaults, 4096);
      Check(newBackup != oldBackup && readBinary(oldBackup) == oldBytes && readBinary(newBackup) == unreadable,
        "current recovery lost a backup or discarded oversized original bytes");
    });
    Test(cases, "settings.secure_recovery_failed_commit_keeps_original_and_removes_staging", [&] {
      auto folder = fixture.directory / L"failed-storage-recovery"; std::filesystem::create_directory(folder);
      auto current = folder / L"current.bin", legacy = folder / L"legacy.bin";
      auto defaults = json::JsonObject::Parse(L"{\"version\":1}");
      writeBinary(current, "original current bytes");
      {
        NodexSecureRead::Handle occupied{CreateFileW(current.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr)};
        Check(static_cast<bool>(occupied), "could not block replacement fixture");
        bool rejected = false;
        try { NodexSecureRead::Recover(current, legacy, defaults, 4096); }
        catch (NodexSecureRead::Error const& error) { rejected = std::string(error.code) == "STORAGE_RECOVERY_FAILED"; }
        Check(rejected, "could replace a current file with an exclusive delete lock");
      }
      Check(readBinary(current) == "original current bytes" &&
        std::distance(std::filesystem::directory_iterator(folder), std::filesystem::directory_iterator()) == 1,
        "failed recovery changed its source or left staged data");
      writeBinary(legacy, "original legacy bytes");
      auto absent = folder / L"no-current.bin";
      {
        NodexSecureRead::Handle occupied{CreateFileW(legacy.c_str(), GENERIC_READ, 0, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr)};
        Check(static_cast<bool>(occupied), "could not block legacy source fixture");
        bool rejected = false;
        try { NodexSecureRead::Recover(absent, legacy, defaults, 4096); }
        catch (NodexSecureRead::Error const& error) { rejected = error.retryable; }
        Check(rejected, "could read an exclusively held legacy file");
      }
      Check(!std::filesystem::exists(absent) && readBinary(legacy) == "original legacy bytes" &&
        std::distance(std::filesystem::directory_iterator(folder), std::filesystem::directory_iterator()) == 2,
        "failed legacy archive installed an active shadow or left staged data");
    });
    Test(cases, "settings.install_directory_is_private_and_owner_scoped", [&] {
      HANDLE token{}; Check(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token), "cannot query fixture owner");
      DWORD needed{}; GetTokenInformation(token, TokenUser, nullptr, 0, &needed); std::vector<BYTE> data(needed);
      bool received = GetTokenInformation(token, TokenUser, data.data(), needed, &needed) != FALSE; CloseHandle(token); Check(received, "cannot read fixture owner");
      LPWSTR sid{}; Check(ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(data.data())->User.Sid, &sid), "cannot encode fixture owner");
      std::wstring owner(sid); LocalFree(sid);
      Check(NodexConfigDirectory::TrustedOwner(reinterpret_cast<TOKEN_USER*>(data.data())->User.Sid, owner), "current owner was rejected");
      BYTE other[SECURITY_MAX_SID_SIZE]{}; DWORD otherSize = sizeof(other);
      Check(CreateWellKnownSid(WinWorldSid, nullptr, other, &otherSize) && !NodexConfigDirectory::TrustedOwner(other, owner), "foreign config owner was accepted");
      auto directory = NodexConfigDirectory::Ensure(fixture.directory, owner);
      Check(directory == fixture.directory / L"config" / owner, "application config escaped installation directory");
      PSECURITY_DESCRIPTOR descriptor{}; PACL acl{};
      Check(GetNamedSecurityInfoW(const_cast<wchar_t*>(directory.c_str()), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
        nullptr, nullptr, &acl, nullptr, &descriptor) == ERROR_SUCCESS, "cannot read config protection");
      SECURITY_DESCRIPTOR_CONTROL control{}; DWORD revision{}; bool protectedAcl = GetSecurityDescriptorControl(descriptor, &control, &revision) && (control & SE_DACL_PROTECTED);
      bool exactAcl = acl && acl->AceCount == 3; LocalFree(descriptor);
      Check(protectedAcl && exactAcl, "config inherited broad write/read permissions");
      bool rejected = false; try { NodexConfigDirectory::Ensure(fixture.directory, L"../outside"); } catch (...) { rejected = true; }
      Check(rejected, "invalid config owner escaped installation directory");
    });
    Test(cases, "settings.proxy_recovery_migration_never_touches_active_or_current_backup", [&] {
      auto oldCore = fixture.directory / L"old-core", newCore = fixture.directory / L"new-core";
      std::filesystem::create_directory(oldCore); std::filesystem::create_directory(newCore);
      auto source = oldCore / L"system-proxy-backup.json", target = newCore / L"system-proxy-backup.json";
      writeBinary(source, "old-proxy-recovery-fixture");
      Check(NodexConfigDirectory::MigrateProxyRecovery(oldCore, newCore, false) && !std::filesystem::exists(target), "active host recovery file was migrated");
      Check(NodexConfigDirectory::MigrateProxyRecovery(oldCore, newCore, true), "offline recovery backup failed to migrate");
      writeBinary(source, "changed-old-fixture");
      Check(NodexConfigDirectory::MigrateProxyRecovery(oldCore, newCore, true), "current recovery backup was rejected");
      std::ifstream input(target, std::ios::binary); std::string contents((std::istreambuf_iterator<char>(input)), {});
      Check(contents == "old-proxy-recovery-fixture" && std::filesystem::exists(source), "current backup was overwritten or old source removed");
      input.close(); Check(DeleteFileW(target.c_str()), "unable to simulate consumed test backup");
      Check(NodexConfigDirectory::MigrateProxyRecovery(oldCore, newCore, true) && !std::filesystem::exists(target), "consumed legacy backup was resurrected");
      auto currentCore = fixture.directory / L"current-core"; std::filesystem::create_directory(currentCore);
      auto currentBackup = currentCore / L"system-proxy-backup.json"; writeBinary(currentBackup, "current-recovery-fixture");
      Check(NodexConfigDirectory::MigrateProxyRecovery(oldCore, currentCore, true), "existing new backup did not complete migration");
      Check(DeleteFileW(currentBackup.c_str()), "unable to consume current test backup");
      Check(NodexConfigDirectory::MigrateProxyRecovery(oldCore, currentCore, true) && !std::filesystem::exists(currentBackup), "old backup resurrected after current backup consumed");
      auto emptyCore = fixture.directory / L"empty-core"; std::filesystem::create_directory(emptyCore);
      writeBinary(source, std::string(1024 * 1024 + 1, ' '));
      Check(!NodexConfigDirectory::MigrateProxyRecovery(oldCore, emptyCore, true) && !std::filesystem::exists(emptyCore / L"system-proxy-backup.json"), "oversized recovery data was copied");
    });
    editorMemory.hostBefore = PrivateBytes(GetCurrentProcess());
    // 使用正式 WebView2、离线 Monaco 页面及 YAML worker，编辑器使用临时独立账户。
    auto browserCheck = [&](std::wstring const& script, char const* failure) {
      auto deadline = GetTickCount64() + 8000;
      while (GetTickCount64() < deadline) {
        if (NodexEditorTestScript(script) == "true") return;
        Sleep(80);
      }
      throw std::runtime_error(std::string(failure) + " : " + NodexEditorTestScript(LR"js((()=>({hovers:[...document.querySelectorAll('[class*=hover]')].filter(x=>x.textContent?.trim()).slice(-10).map(x=>x.textContent.slice(0,120)), hit:document.querySelector('.view-line')?.innerHTML.slice(0,200), hovered:[...document.querySelectorAll(':hover')].slice(-4).map(x=>x.tagName+'.'+x.className), focused:document.hasFocus()}))())js"));
    };
    Test(cases, "editor.monaco_unicode_viewport_minimap", [&] {
      Open(L"smoke-A", original);
      Check(Text(Call("editor.read", Payload(L"smoke-A"))) == original, "UTF-16/emoji/newlines changed");
      browserCheck(L"!!document.querySelector('.monaco-editor .view-line') && !!document.querySelector('.minimap canvas')", "Monaco or minimap not rendered");
    });
    Test(cases, "editor.first_frame_while_hidden", [&] {
      // 即使有弹窗遮挡也须完成第一屏布局，不能依赖隐藏页面的动画帧。
      auto request = OpenPayload(L"hidden", original, true);
      request.SetNamedValue(L"visible", json::JsonValue::CreateBooleanValue(false));
      Call("editor.open", request);
      Check(NodexEditorTestScript(L"document.hidden && !!document.querySelector('.view-line')") == "true",
            "hidden editor was shown or opened before its first layout");
      auto layout = Payload(L"hidden");
      layout.SetNamedValue(L"rect", Rectangle());
      layout.SetNamedValue(L"visible", json::JsonValue::CreateBooleanValue(true));
      Call("editor.layout", layout);
      browserCheck(L"!document.hidden && getComputedStyle(document.body).backgroundColor === 'rgb(19, 19, 20)'",
                   "editor theme or visibility mismatch");
      Check(Text(Call("editor.read", Payload(L"hidden"))) == original, "hidden open changed the document");
    });
    Test(cases, "editor.offline_schema_real_worker", [&] {
      Open(L"schema", L"mixed-port: invalid\ndns:\n  use-hosts: true\n  proxy-server-nameserver: [1.1.1.1]\n");
      browserCheck(L"!!document.querySelector('.squiggly-error,.squiggly-warning')", "offline schema did not flag wrong port type");
      auto search=Payload(L"schema"); search.SetNamedValue(L"query", json::JsonValue::CreateStringValue(L"invalid")); search.SetNamedValue(L"replacement", json::JsonValue::CreateStringValue(L"7890"));
      Call("editor.replace", search);
      browserCheck(L"!document.querySelector('.squiggly-error,.squiggly-warning')", "schema marker did not clear");
      // 悬浮提示用于验证内置 Schema 对 use-hosts 的说明。
      auto coords = NodexEditorTestScript(LR"js((()=>{const token=[...document.querySelectorAll('.view-line span span')].find(el=>el.textContent.includes('use-hosts')); if(!token)return null; const r=token.getBoundingClientRect();return {type:'mouseMoved',x:r.x+r.width/2,y:r.y+r.height/2}})())js");
      Check(coords != "null" && NodexEditorTestMouse(coords) == "ok", "schema token did not receive native mouse input");
      browserCheck(L"[...document.querySelectorAll('.monaco-hover')].some(el=>el.textContent.includes('启用配置中的') && el.textContent.includes('hosts'))", "real schema hover is missing");
    });
    Test(cases, "editor.search_replace_single_all_and_conditional_read", [&] {
      Open(L"search", L"node: 東京🚀\nother: 東京🚀\n");
      auto find=Payload(L"search"); find.SetNamedValue(L"query",json::JsonValue::CreateStringValue(L"東京🚀"));
      auto first = Call("editor.find",find); auto next=Call("editor.find",find);
      Check(first.GetNamedBoolean(L"found") && next.GetNamedObject(L"selection").GetNamedNumber(L"start") > first.GetNamedObject(L"selection").GetNamedNumber(L"start"), "search did not advance");
      find.SetNamedValue(L"replacement",json::JsonValue::CreateStringValue(L"香港"));
      Check(Call("editor.replace",find).GetNamedNumber(L"replaced")==1,"single replacement");
      find.SetNamedValue(L"all",json::JsonValue::CreateBooleanValue(true));
      auto result=Call("editor.replace",find);
      Check(Text(result)==L"node: 香港\nother: 香港\n", "replace all");
      auto read=Payload(L"search"); read.SetNamedValue(L"version",result.GetNamedValue(L"version"));
      Check(!Call("editor.read",read).HasKey(L"content"),"unchanged snapshot crossed bridge");
    });
    Test(cases, "editor.readonly_stale_close_and_invalid_open", [&] {
      Open(L"safe",original,true);
      auto old=Call("editor.close",Payload(L"search")); Check(!old.GetNamedBoolean(L"closed"),"old close changed active editor");
      auto change=Payload(L"safe"); change.SetNamedValue(L"query",json::JsonValue::CreateStringValue(L"name")); change.SetNamedValue(L"replacement",json::JsonValue::CreateStringValue(L"wrong"));
      auto denied=json::JsonObject::Parse(winrt::to_hstring(NodexEditorCommand("editor.replace",winrt::to_string(change.Stringify()))));
      Check(!denied.GetNamedBoolean(L"ok",true),"raw editor allowed edits");
      auto invalid=OpenPayload(L"invalid", L"bad"); auto r=Rectangle(); r.SetNamedValue(L"width",json::JsonValue::CreateNumberValue(0)); invalid.SetNamedValue(L"rect",r);
      denied=json::JsonObject::Parse(winrt::to_hstring(NodexEditorCommand("editor.open",winrt::to_string(invalid.Stringify()))));
      Check(!denied.GetNamedBoolean(L"ok",true) && Text(Call("editor.read",Payload(L"safe")))==original, "invalid open destroyed source");
      auto ui=Payload(L"safe");ui.SetNamedValue(L"rect",Rectangle());ui.SetNamedValue(L"showFind",json::JsonValue::CreateBooleanValue(true));Call("editor.layout",ui);
      browserCheck(L"!!document.querySelector('.find-widget.visible')","built-in find widget failed to open");
      ui.Remove(L"showFind"); ui.SetNamedValue(L"visible",json::JsonValue::CreateBooleanValue(false)); Call("editor.layout",ui);
      browserCheck(L"document.hidden","native web surface remained visible beneath a modal");
      ui.SetNamedValue(L"visible",json::JsonValue::CreateBooleanValue(true)); Call("editor.layout",ui);
      browserCheck(L"!document.hidden && !!document.querySelector('.monaco-editor')","web surface not restored after modal");

    });
    Test(cases, "editor.raw_links_skip_yaml_language_service", [&] {
      std::wstring links;
      for (size_t i = 0; i < 16000; ++i) links += L"ss://ZXhhbXBsZQ@127.0.0.1:1080#node\n";
      Open(L"links", links, true);
      browserCheck(L"document.querySelectorAll('.view-line').length > 0", "share list did not render");
      Check(Text(Call("editor.read", Payload(L"links"))) == links, "share links changed while viewing");
      auto schemaRequests = NodexEditorTestScript(L"performance.getEntriesByType('resource').filter(r => r.name.endsWith('meta-json-schema.json')).length");
      for (auto const& peer : EditorProcesses(NodexEditorTestBrowserId())) editorMemory.shareListPrivate += PrivateBytes(peer.get());
      Call("editor.close", Payload(L"links"));
      Check(schemaRequests == "0", "read-only share links loaded the YAML language service");
    });
    Test(cases, "editor.large_document_virtualization_and_disposal", [&] {
      std::wstring large=L"mixed-port: invalid\nrules:\n";
      for(size_t i=0;i<16000;i++) large+=L"  - MATCH,DIRECT\n";
      Open(L"large",large,false);
      browserCheck(L"!!document.querySelector('.squiggly-error,.squiggly-warning')","large editable document missed schema diagnostics");
      browserCheck(L"document.querySelectorAll('.view-line').length>0 && document.querySelectorAll('.view-line').length<200","full document rendered in DOM");
      Check(Text(Call("editor.read",Payload(L"large")))==large,"large document did not round-trip");
      auto peers=EditorProcesses(NodexEditorTestBrowserId());
      editorMemory.hostOpen=PrivateBytes(GetCurrentProcess());
      for (auto const& peer:peers) editorMemory.browserPrivate+=PrivateBytes(peer.get());
      editorMemory.processes=peers.size();
      Check(editorMemory.processes>1, "editor browser and renderer were not observed");
      Check(Call("editor.close",Payload(L"large")).GetNamedBoolean(L"closed"),"session not closed");
      Check(NodexEditorTestScript(L"document.title")=="null","closed web surface retained");
      auto deadline=GetTickCount64()+8000;
      for (auto const& peer:peers) {
        auto now=GetTickCount64(); if (WaitForSingleObject(peer.get(),now<deadline?static_cast<DWORD>(deadline-now):0)==WAIT_OBJECT_0) ++editorMemory.exited;
      }
      editorMemory.hostAfter=PrivateBytes(GetCurrentProcess());
      Check(editorMemory.exited==peers.size(),"editor WebView processes still running after close");
      Check(!Call("editor.close",Payload(L"large")).GetNamedBoolean(L"closed"),"close not idempotent");
    });
    Test(cases, "appearance.wic_resize_png_jpeg_controlled_uri_and_safe_pruning", [&] {
      ImageFixture fixture; auto png = fixture.root / L"source.png", jpeg = fixture.root / L"source.jpg", directory = fixture.root / L"背景 图片";
      FixtureImage(png, 3000, 100); FixtureImage(jpeg, 20, 10, true);
      auto first = NodexAppearance::Import(png, directory), second = NodexAppearance::Import(jpeg, directory);
      Check(first.width == 2560 && first.height <= 100 && second.width == 20 && second.height == 10, "background image was not correctly resized/decoded");
      auto uri = NodexAppearance::FileUri(first.file); Check(uri.find(L"%") != std::wstring::npos, "Unicode file URI was not encoded");
      {std::ofstream file(directory / L"notes.txt"); file << "preserve unrelated file";}
      Check(NodexAppearance::Prune(directory, uri) == 1, "prune did not remove only unused generated background");
      Check(std::filesystem::exists(first.file) && !std::filesystem::exists(second.file) && std::filesystem::exists(png) && std::filesystem::exists(jpeg) && std::filesystem::exists(directory / L"notes.txt"), "prune touched source/current/unrelated files");
      bool rejected = false; try {NodexAppearance::Prune(directory, NodexAppearance::FileUri(png));} catch (...) {rejected = true;} Check(rejected, "external image URI was accepted for pruning");
      // 外部原图删除后，已保存的 URI 仍应指向可以读取的独立副本。
      Check(std::filesystem::remove(png), "could not remove the external image fixture");
      auto outside = fixture.root / first.file.filename();
      std::filesystem::copy_file(first.file, outside);
      std::async(std::launch::async, [directory, uri, outsideUri = NodexAppearance::FileUri(outside), staleUri = NodexAppearance::FileUri(second.file)] {
        winrt::init_apartment(winrt::apartment_type::multi_threaded);
        struct Apartment { ~Apartment() { winrt::uninit_apartment(); } } apartment;
        auto stream = NodexAppearance::OpenManagedImage(directory, uri).get();
        Check(stream && stream.Size() > 8, "could not load the copied background from a Unicode path");
        winrt::Windows::Storage::Streams::DataReader reader(stream);
        constexpr std::array<BYTE, 8> signature{0x89, 'P', 'N', 'G', 13, 10, 26, 10};
        Check(reader.LoadAsync(static_cast<uint32_t>(signature.size())).get() == signature.size(), "copied background could not be read");
        for (auto byte : signature) Check(reader.ReadByte() == byte, "copied background is not PNG");
        for (auto const& rejectedUri : {outsideUri, staleUri}) {
          bool denied = false;
          try { denied = !NodexAppearance::OpenManagedImage(directory, rejectedUri).get(); } catch (...) { denied = true; }
          Check(denied, "background reader accepted an unmanaged or missing file");
        }
      }).get();
      Check(NodexAppearance::Prune(directory, L"") == 1 && std::filesystem::exists(directory / L"notes.txt"), "clear did not stay within generated file names");
    });
    Test(cases, "window.startup_uses_display_pixels_and_work_area", [] {
      const auto verify = [](RECT screen, RECT work, RECT expected, bool maximize) {
        const auto placement = NodexStartupWindowPlacement(screen, work);
        Check(placement.maximize == maximize && EqualRect(&placement.bounds, &expected), "incorrect initial display placement");
      };
      verify({-3840, 0, 0, 2160}, {-3840, 0, 0, 2112}, {-2880, 516, -960, 1596}, false);
      verify({0, 0, 2560, 1080}, {0, 24, 2560, 1080}, {320, 24, 2240, 1080}, false);
      verify({0, 0, 1920, 1200}, {0, 0, 1920, 1160}, {0, 40, 1920, 1120}, false);
      verify({0, 0, 1920, 1080}, {0, 0, 1920, 1040}, {320, 90, 1600, 950}, true);
      verify({0, 0, 1366, 768}, {0, 0, 1366, 720}, {43, 0, 1323, 720}, true);
      verify({0, 0, 1080, 1920}, {0, 0, 1080, 1880}, {0, 510, 1080, 1370}, true);
    });
    Test(cases, "window.minimized_size_preserves_native_surface_and_editor", [&] {
      Open(L"minimize-preserved", L"retained: 中文与状态\n"); auto input = NodexEditorTestScript(L"window.__nodexTestMinimize = performance.now()");
      RECT before{}, after{}, client{}; Check(GetClientRect(compositionWindow, &before), "composition bounds before minimize"); Check(GetClientRect(host, &client), "host bounds");
      auto oldMetrics = NodexWindowMetrics();
      Send(host, WM_SIZE, SIZE_MINIMIZED, 0); Send(host, WM_SIZE, SIZE_MINIMIZED, 0);
      auto minimized = NodexWindowMetrics(); Check(minimized.minimizedSizesSkipped == oldMetrics.minimizedSizesSkipped + 2 && minimized.normalSizesForwarded == oldMetrics.normalSizesForwarded, "minimize propagated a zero layout to composition");
      Check(GetClientRect(compositionWindow, &after) && EqualRect(&before, &after), "minimize replaced retained composition surface bounds");
      Send(host, WM_SIZE, SIZE_RESTORED, MAKELPARAM(client.right, client.bottom));
      auto restored = NodexWindowMetrics(); Check(restored.normalSizesForwarded == minimized.normalSizesForwarded + 1, "restore did not reach existing framework window procedure");
      Check(NodexEditorTestScript(L"window.__nodexTestMinimize") == input && Text(Call("editor.read", Payload(L"minimize-preserved"))) == L"retained: 中文与状态\n", "restore rebuilt editor or lost its state"); Call("editor.close", Payload(L"minimize-preserved"));
    });
    Test(cases, "window.error_dialog_can_close_during_native_resize", [&] {
      constexpr wchar_t className[] = L"NodexPrivateResizeSmoke";
      constexpr wchar_t title[] = L"操作失败";
      WNDCLASSW type{};
      type.hInstance = GetModuleHandleW(nullptr);
      type.lpfnWndProc = CloseOnResize;
      type.lpszClassName = className;
      Check(RegisterClassW(&type), "private error dialog class registration failed");
      auto dialog = CreateWindowExW(0, className, title, WS_POPUP, 0, 0, 400, 200, nullptr, nullptr, type.hInstance, nullptr);
      Check(dialog != nullptr, "private error dialog creation failed");
      NodexRegisterDialogWindow(dialog, title, 56, 52);
      auto oldCursor = GetCursor();
      auto cursorHandled = SendMessageW(dialog, WM_SETCURSOR, reinterpret_cast<WPARAM>(dialog), MAKELPARAM(HTCAPTION, WM_MOUSEMOVE));
      auto captionCursor = GetCursor();
      SetCursor(oldCursor);
      Check(cursorHandled && captionCursor == LoadCursorW(nullptr, IDC_HAND), "native dialog drag area did not use the hand cursor");
      SendMessageW(dialog, WM_SIZE, CloseDialogDuringResize, MAKELPARAM(400, 200));
      Check(!IsWindow(dialog) && IsWindow(host), "closing a resized error dialog affected the main window");
      UnregisterClassW(className, type.hInstance);
    });
    Test(cases, "portal.real_html_theme_and_web_messages_are_disabled", [&] {
      wchar_t url[8192]{}; auto length = GetEnvironmentVariableW(L"NODEX_PORTAL_FIXTURE", url, 8192); Check(length > 0 && length < 8192, "loopback HTTP portal fixture is required");
      portalBase = url; portalFixture = std::make_unique<ImageFixture>(); NodexPortalTestDirectory(portalFixture->root);
      auto resources = [&](wchar_t const* expected) {
        auto deadline = GetTickCount64() + 5000;
        while (NodexPortalTestExecute(L"!!window.fixtureApi") != "true" && GetTickCount64() < deadline) Sleep(30);
        Check(NodexPortalTestExecute(L"window.absoluteScriptLoaded === true") == "true", "absolute same-origin asset did not load through expected prefix");
        auto answer = json::JsonObject::Parse(winrt::to_hstring(NodexPortalTestExecute(L"window.fixtureApi")));
        Check(answer.GetNamedString(L"url") == expected && answer.GetNamedString(L"method") == L"POST" && answer.GetNamedString(L"body") == L"original-body" && answer.GetNamedString(L"header") == L"unchanged", "prefix rewrite changed URI query, method, headers/body or double-prefixed API");
      };
      PortalCall("portal.open", PortalOpen(L"portal-root", L"profile-root", portalBase)); PortalWait(L"portal-root"); resources(L"/api/fixture?x=1");
      auto request = PortalOpen(L"portal-A", L"profile-A", portalBase + L"/panel");
      request.SetNamedValue(L"userAgent", json::JsonValue::CreateStringValue(L"Nodex-Test/1 (clash.meta)"));
      PortalCall("portal.open", request); auto loaded = PortalWait(L"portal-A");
      resources(L"/panel/api/fixture?x=1");
      Check(NodexPortalTestExecute(L"window.fixtureDocumentUserAgent === 'Nodex-Test/1 (clash.meta)' && window.fixtureApi.userAgent === window.fixtureDocumentUserAgent && navigator.userAgent === window.fixtureDocumentUserAgent") == "true",
        "subscription User-Agent was not used on the first navigation, subrequest and navigator");
      Check(loaded.GetNamedString(L"title") == L"Nodex 用户中心夹具", "real HTML title was not read");
      Check(NodexPortalTestExecute(L"document.body.textContent.includes('真实 WebView2 页面')") == "true", "real HTML content did not render");
      Check(NodexPortalTestExecute(L"matchMedia('(prefers-color-scheme: dark)').matches") == "true", "browser profile did not inherit requested theme");
      Check(NodexPortalTestExecute(L"window.fixtureInitialTheme") == "\"dark\"", "portal did not receive the dark theme before running its scripts");
      auto theme = Payload(L"portal-A");
      theme.SetNamedValue(L"dark", json::JsonValue::CreateBooleanValue(false));
      PortalCall("portal.update", theme);
      auto themeDeadline = GetTickCount64() + 3000;
      while (NodexPortalTestExecute(L"window.fixtureUpdatedTheme") != "\"light\"" && GetTickCount64() < themeDeadline) Sleep(20);
      Check(NodexPortalTestExecute(L"window.fixtureInitialTheme === 'dark' && window.fixtureUpdatedTheme === 'light'") == "true", "live theme did not change without reloading the document");
      auto policy = loaded.GetNamedObject(L"testPolicy"); Check(!policy.GetNamedBoolean(L"messages", true) && !policy.GetNamedBoolean(L"objects", true) && !policy.GetNamedBoolean(L"devTools", true), "native messages, host objects or devtools remained enabled");
    });
    Test(cases, "portal.invalid_url_prefix_and_protocol_preserve_current_page", [&] {
      Check(NodexPortalTestOrigin(L"https://EXAMPLE.com:443/portal") == L"https://example.com", "default HTTPS port/origin canonicalization changed");
      Check(NodexPortalTestOrigin(L"http://example.com:80/portal") == L"http://example.com", "default HTTP port was incorrectly explicit");
      Check(NodexPortalTestOrigin(L"http://[::1]:80/portal") == L"http://[::1]", "IPv6 origin lost its literal brackets");
      Check(NodexPortalTestOrigin(L"https://bücher.example/portal") == L"https://xn--bcher-kva.example", "IDN origin did not use browser-compatible ASCII host");
      for (auto const& url : {L"file:///C:/Windows/win.ini", L"javascript:alert(1)", L"data:text/html,blocked", L"https://user:password@example.invalid", L"https://example.invalid/api?token=secret"}) {
        auto request = PortalOpen(L"invalid-portal", L"profile-X", url);
        auto denied = json::JsonObject::Parse(winrt::to_hstring(NodexPortalCommand("portal.open", winrt::to_string(request.Stringify())))); Check(!denied.GetNamedBoolean(L"ok", true), "unsafe portal base URL accepted");
      }
      auto request = PortalOpen(L"invalid-prefix", L"profile-X", portalBase + L"/panel"); request.SetNamedValue(L"url", json::JsonValue::CreateStringValue(portalBase + L"/panel-other/portal"));
      auto denied = json::JsonObject::Parse(winrt::to_hstring(NodexPortalCommand("portal.open", winrt::to_string(request.Stringify())))); Check(!denied.GetNamedBoolean(L"ok", true), "base prefix sibling bypassed portal isolation");
      auto invalidAgent = PortalOpen(L"invalid-agent", L"profile-X", portalBase + L"/panel");
      invalidAgent.SetNamedValue(L"userAgent", json::JsonValue::CreateStringValue(L"Nodex-Test\r\nControl"));
      auto badAgent = json::JsonObject::Parse(winrt::to_hstring(NodexPortalCommand("portal.open", winrt::to_string(invalidAgent.Stringify()))));
      Check(!badAgent.GetNamedBoolean(L"ok", true) && badAgent.GetNamedObject(L"error").GetNamedString(L"code") == L"PORTAL_USER_AGENT_INVALID",
        "invalid User-Agent header was accepted");
      Check(SetEnvironmentVariableW(L"WEBVIEW2_USER_DATA_FOLDER", L"C:\\invalid-fixture-folder"), "set process-only test WebView override");
      auto override = PortalOpen(L"invalid-override", L"profile-X", portalBase + L"/panel");
      auto overridden = json::JsonObject::Parse(winrt::to_hstring(NodexPortalCommand("portal.open", winrt::to_string(override.Stringify()))));
      SetEnvironmentVariableW(L"WEBVIEW2_USER_DATA_FOLDER", nullptr);
      Check(!overridden.GetNamedBoolean(L"ok", true) && overridden.GetNamedObject(L"error").GetNamedString(L"code") == L"PORTAL_DATA_ISOLATION", "environment override bypassed per-subscription browser isolation");
      Check(PortalCall("portal.read", Payload(L"portal-A")).GetNamedString(L"session") == L"portal-A", "invalid open replaced a good portal session");
    });
    Test(cases, "portal_same_origin_profiles_isolate_cookies_and_localstorage", [&] {
      Check(NodexPortalTestExecute(L"localStorage.setItem('nodex-fixture','A'); document.cookie='fixture=A;path=/;Max-Age=3600'; true") == "true", "profile A storage setup failed");
      PortalCall("portal.open", PortalOpen(L"portal-B", L"profile-B", portalBase + L"/panel")); PortalWait(L"portal-B");
      Check(NodexPortalTestExecute(L"localStorage.getItem('nodex-fixture')") == "null", "profile B shared profile A localStorage");
      Check(NodexPortalTestExecute(L"document.cookie.includes('fixture=A')") == "false", "profile B shared profile A cookies");
      NodexPortalTestExecute(L"localStorage.setItem('nodex-fixture','B'); true");
      auto reopen = PortalOpen(L"portal-A-reopen", L"profile-A", portalBase + L"/panel");
      reopen.SetNamedValue(L"userAgent", json::JsonValue::CreateStringValue(L"Nodex-Test/2 (clash.meta)"));
      PortalCall("portal.open", reopen); PortalWait(L"portal-A-reopen");
      Check(NodexPortalTestExecute(L"localStorage.getItem('nodex-fixture')") == "\"A\"", "reopened profile lost its own storage or read profile B");
      Check(NodexPortalTestExecute(L"document.cookie.includes('fixture=A')") == "true", "reopened profile lost its own cookie");
      Check(NodexPortalTestExecute(L"window.fixtureDocumentUserAgent === 'Nodex-Test/2 (clash.meta)'") == "true", "reopened profile used the previous User-Agent");
    });
    Test(cases, "portal_visibility_and_stale_commands_do_not_close_current", [&] {
      auto request = Payload(L"portal-A-reopen"); request.SetNamedValue(L"visible", json::JsonValue::CreateBooleanValue(false)); Check(!PortalCall("portal.update", request).GetNamedObject(L"testPolicy").GetNamedBoolean(L"visible", true), "native portal stayed above hidden React popup");
      request.SetNamedValue(L"visible", json::JsonValue::CreateBooleanValue(true)); Check(PortalCall("portal.update", request).GetNamedObject(L"testPolicy").GetNamedBoolean(L"visible", false), "hidden portal did not resume");
      Check(NodexPortalTestExecute(L"localStorage.getItem('nodex-fixture')") == "\"A\"", "hiding for a React dialog rebuilt portal state");
      Check(!PortalCall("portal.close", Payload(L"portal-A")).GetNamedBoolean(L"closed", true), "stale close ended new portal session");
      auto denied = json::JsonObject::Parse(winrt::to_hstring(NodexPortalCommand("portal.update", winrt::to_string(Payload(L"portal-B").Stringify())))); Check(!denied.GetNamedBoolean(L"ok", true), "stale update changed new portal");
      Check(PortalCall("portal.read", Payload(L"portal-A-reopen")).GetNamedString(L"session") == L"portal-A-reopen", "stale operation displaced current portal");
      NodexPortalTestExecute(L"history.pushState({},'', 'next?token=private-fixture');true");
      Check(PortalCall("portal.read", Payload(L"portal-A-reopen")).GetNamedString(L"url") == portalBase + L"/panel/next", "SPA URL tracking exposed query data or failed to observe history");
      request = Payload(L"portal-A-reopen"); request.SetNamedValue(L"action", json::JsonValue::CreateStringValue(L"back")); PortalCall("portal.update", request);
      auto deadline = GetTickCount64() + 3000;
      while (PortalCall("portal.read", Payload(L"portal-A-reopen")).GetNamedString(L"url") != portalBase + L"/panel/portal" && GetTickCount64() < deadline) Sleep(20);
      Check(PortalCall("portal.read", Payload(L"portal-A-reopen")).GetNamedString(L"url") == portalBase + L"/panel/portal", "native back failed to preserve prefix or history");
    });
    Test(cases, "portal_formdata_upload_and_blob_download_keep_browser_features", [&] {
      NodexPortalTestExecute(L"(()=>{let form=new FormData();form.append('attachment',new File(['fixture-upload-中文'],'fixture.txt',{type:'text/plain'})); fetch('/api/fixture?upload=1',{method:'POST',headers:{'X-Nodex-Fixture':'multipart'},body:form}).then(r=>r.json()).then(v=>window.fixtureUpload=v);return true})()");
      auto deadline = GetTickCount64() + 5000; while (NodexPortalTestExecute(L"!!window.fixtureUpload") != "true" && GetTickCount64() < deadline) Sleep(30);
      auto result = json::JsonObject::Parse(winrt::to_hstring(NodexPortalTestExecute(L"window.fixtureUpload")));
      Check(result.GetNamedString(L"url") == L"/panel/api/fixture?upload=1" && result.GetNamedString(L"method") == L"POST" && result.GetNamedString(L"header") == L"multipart" && std::wstring(result.GetNamedString(L"body")).find(L"fixture.txt") != std::wstring::npos, "real multipart upload was corrupted or used wrong prefix");
      NodexPortalTestExecute(L"(()=>{let a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['fixture download'],{type:'text/plain'}));a.download='nodex-fixture.txt';document.body.append(a);a.click();a.remove();return true})()");
      deadline = GetTickCount64() + 5000; json::JsonObject state;
      do {state = PortalCall("portal.read", Payload(L"portal-A-reopen")); if (state.GetNamedObject(L"testPolicy").GetNamedNumber(L"downloads") > 0) break; Sleep(30);} while (GetTickCount64() < deadline);
      Check(state.GetNamedObject(L"testPolicy").GetNamedNumber(L"downloads") > 0, "real Blob attachment did not reach browser download handler"); Check(!state.HasKey(L"error"), "Blob attachment was treated as unsafe page navigation");
      auto before = state.GetNamedObject(L"testPolicy").GetNamedNumber(L"downloads");
      NodexPortalTestExecute(L"window.open('/assets/fixture.bin?ticket=keep','_blank');true"); deadline = GetTickCount64() + 5000;
      do {state = PortalCall("portal.read", Payload(L"portal-A-reopen")); if (state.GetNamedObject(L"testPolicy").GetNamedNumber(L"downloads") > before) break; Sleep(30);} while (GetTickCount64() < deadline);
      Check(state.GetNamedObject(L"testPolicy").GetNamedNumber(L"downloads") > before, "generic Content-Disposition response missed the real download handler or lost query/prefix");
      Check(!state.HasKey(L"error"), "successful generic attachment was mislabeled as page failure");
      before = state.GetNamedObject(L"testPolicy").GetNamedNumber(L"downloads");
      NodexPortalTestExecute(L"window.open('/api/downloads/clients/fixture?ticket=keep','_blank');true"); deadline = GetTickCount64() + 5000;
      do {state = PortalCall("portal.read", Payload(L"portal-A-reopen")); if (state.GetNamedObject(L"testPolicy").GetNamedNumber(L"downloads") > before) break; Sleep(30);} while (GetTickCount64() < deadline);
      Check(state.GetNamedObject(L"testPolicy").GetNamedNumber(L"downloads") > before && !state.HasKey(L"error"), "legacy API client download lost isolation, query or was reported as failed");
      // 附件下载不应替换文档或重置当前页面的 Cookie 和 localStorage。
      Check(NodexPortalTestExecute(L"localStorage.getItem('nodex-fixture')") == "\"A\"", "download replaced the authenticated document");
    });
    Test(cases, "portal_external_payment_and_import_wait_for_confirmation", [&] {
      NodexPortalTestExecute(L"window.open('next?from=markdown','_blank');true");
      auto deadline = GetTickCount64() + 3000; json::JsonObject sameSite;
      do {sameSite = PortalCall("portal.read", Payload(L"portal-A-reopen")); if (sameSite.GetNamedString(L"url") == portalBase + L"/panel/next" && !sameSite.GetNamedBoolean(L"loading", true)) break; Sleep(20);} while (GetTickCount64() < deadline);
      Check(sameSite.GetNamedString(L"url") == portalBase + L"/panel/next" && !sameSite.HasKey(L"externalUrl") && NodexPortalTestExecute(L"localStorage.getItem('nodex-fixture')") == "\"A\"", "same-site blank link lost isolated storage or opened external browser");
      auto back = Payload(L"portal-A-reopen"); back.SetNamedValue(L"action", json::JsonValue::CreateStringValue(L"back")); PortalCall("portal.update", back);
      deadline = GetTickCount64() + 3000;
      while (PortalCall("portal.read", Payload(L"portal-A-reopen")).GetNamedString(L"url") != portalBase + L"/panel/portal" && GetTickCount64() < deadline) Sleep(20);
      PortalWait(L"portal-A-reopen");
      NodexPortalTestExecute(L"window.open('/api/guest/client-checkout/'+'a'.repeat(64),'_blank');true"); deadline = GetTickCount64() + 2000;
      auto handoff = PortalCall("portal.read", Payload(L"portal-A-reopen"));
      while (!handoff.HasKey(L"externalUrl") && GetTickCount64() < deadline) {Sleep(20); handoff = PortalCall("portal.read", Payload(L"portal-A-reopen"));}
      Check(handoff.GetNamedString(L"externalKind") == L"browser" && handoff.GetNamedString(L"externalUrl") == portalBase + L"/panel/api/guest/client-checkout/" + std::wstring(64, L'a'), "valid same-site checkout was not kept for external confirmation with exact prefix/ticket");
      Check(NodexPortalTestExecute(L"localStorage.getItem('nodex-fixture')") == "\"A\"", "checkout handoff navigated away from authenticated portal");
      NodexPortalTestExecute(L"window.open('https://payments.example.invalid/checkout?order=fixture','_blank'); true");
      auto request = PortalCall("portal.read", Payload(L"portal-A-reopen")); deadline = GetTickCount64() + 2000;
      while (!request.HasKey(L"externalUrl") && GetTickCount64() < deadline) {Sleep(20); request = PortalCall("portal.read", Payload(L"portal-A-reopen"));}
      Check(request.GetNamedString(L"externalUrl") == L"https://payments.example.invalid/checkout?order=fixture" && request.GetNamedString(L"externalKind") == L"browser", "external payment was not presented for explicit continuation");
      NodexPortalTestExecute(L"location.href='clash://install-config?url=https%3A%2F%2Fexample.invalid%2Fsubscription'; true"); Sleep(50);
      request = PortalCall("portal.read", Payload(L"portal-A-reopen"));
      Check(request.GetNamedString(L"externalKind") == L"import", "client scheme did not use controlled import continuation");
      Check(Poll().Size() == 0, "web page automatically imported a subscription without confirmation");
      Check(request.GetNamedString(L"url") == portalBase + L"/panel/portal", "external navigation replaced the user center");
    });
    Test(cases, "portal_api_only_and_missing_web_pages_have_explicit_errors", [&] {
      PortalCall("portal.open", PortalOpen(L"portal-json", L"profile-json", portalBase + L"/json")); auto jsonResult = PortalWait(L"portal-json", true);
      Check(!jsonResult.GetNamedString(L"error").empty(), "API-only URL silently displayed a blank page");
      PortalCall("portal.open", PortalOpen(L"portal-missing", L"profile-missing", portalBase + L"/missing")); PortalWait(L"portal-missing", true);
    });
    Test(cases, "portal_actual_vue_user_center_mounts_and_reloads_with_prefix", [&] {
      PortalCall("portal.open", PortalOpen(L"portal-vue", L"profile-vue", portalBase + L"/app", L"/portal?nodex-client=1")); PortalWait(L"portal-vue");
      auto mounted = [] {
        auto deadline = GetTickCount64() + 12000;
        do {
          if (NodexPortalTestExecute(L"!!document.querySelector('input[placeholder=\"请输入用户名或邮箱\"]') && !!document.querySelector('input[type=password]')") == "true") return;
          Sleep(40);
        } while (GetTickCount64() < deadline);
        throw std::runtime_error("actual Vue login inputs did not mount in WebView2");
      };
      mounted();
      Check(NodexPortalTestExecute(L"location.pathname.startsWith('/app/') && document.body.textContent.includes('Nodex 完整用户中心夹具')") == "true", "actual Vue user center lost prefix or site name");
      Check(NodexPortalTestExecute(L"document.documentElement.classList.contains('dark')") == "true", "FBoard did not apply the initial client theme");
      auto theme = Payload(L"portal-vue");
      theme.SetNamedValue(L"dark", json::JsonValue::CreateBooleanValue(false));
      PortalCall("portal.update", theme);
      auto themeDeadline = GetTickCount64() + 3000;
      while (NodexPortalTestExecute(L"document.documentElement.classList.contains('dark')") != "false" && GetTickCount64() < themeDeadline) Sleep(20);
      Check(NodexPortalTestExecute(L"!document.documentElement.classList.contains('dark')") == "true", "FBoard did not follow the live client theme");
      NodexPortalTestExecute(L"fetch('/app/api/__fixture/requests').then(r=>r.json()).then(v=>window.actualVueRequests=v.data.requests);true");
      auto deadline = GetTickCount64() + 3000; while (NodexPortalTestExecute(L"Array.isArray(window.actualVueRequests)") != "true" && GetTickCount64() < deadline) Sleep(30);
      // 显式指定通信地址时跳过推荐域检查，所有实际 API 请求应使用同一路径前缀。
      Check(NodexPortalTestExecute(L"actualVueRequests.some(r=>r.url.startsWith('/app/api/guest/config')) && actualVueRequests.filter(r=>r.url.includes('/api/')).every(r=>r.url.startsWith('/app/api/')) && !actualVueRequests.some(r=>r.url.startsWith('/app/app/api/'))") == "true", "actual Vue API requests did not use exactly one deployment prefix");
      auto reload = Payload(L"portal-vue"); reload.SetNamedValue(L"action", json::JsonValue::CreateStringValue(L"reload")); PortalCall("portal.update", reload);
      Sleep(100); PortalWait(L"portal-vue"); mounted();
      Check(NodexPortalTestExecute(L"location.pathname.startsWith('/app/') && !document.documentElement.classList.contains('dark')") == "true", "Vue reload lost the saved communication prefix or client theme");
      PortalCall("portal.close", Payload(L"portal-vue"));
    });
    Test(cases, "portal_pending_close_and_new_generation_ignore_late_callbacks", [&] {
      PortalCall("portal.open", PortalOpen(L"portal-pending", L"profile-pending", portalBase + L"/panel")); Check(PortalCall("portal.close", Payload(L"portal-pending")).GetNamedBoolean(L"closed", false), "pending portal was not closed");
      PortalCall("portal.open", PortalOpen(L"portal-last", L"profile-last", portalBase + L"/panel")); PortalWait(L"portal-last"); Sleep(100);
      Check(PortalCall("portal.read", Payload(L"portal-last")).GetNamedString(L"session") == L"portal-last", "late old create callback reopened closed portal");
      PortalCall("portal.close", Payload(L"portal-last")); NodexPortalTestDirectory({});
      // Chromium 异步退出。数据库仍在使用时跳过目录清理。
      portalFixture.reset();
    });
    Test(cases, "installer.ui_mutex_matches_current_user", [&] {
      // 安装器与窗口必须构造完全相同的单实例名，包括完整 SID；否则升级可能漏掉运行实例。
      std::wstring sid;
      Check(NodexInstallShutdown::CurrentSid(sid), "shutdown helper could not obtain current SID");
      Check(NodexUiMutexName() == L"Local\\nodex-ui-" + sid, "window and shutdown helper use different mutex names");
    });
    Test(cases, "links.capacity_dedup_and_one_shot_poll", [&] {
      Check(Poll().Size() == 0, "private test process unexpectedly started with links");
      std::vector<std::wstring> expected;
      for (int index = 0; index < 8; ++index) {
        auto link = std::wstring(L"nodex://install-config?url=https%3A%2F%2Fexample.invalid%2Ftest-") + std::to_wstring(index);
        Check(NodexQueueLink(link), "link queue rejected one of the first eight links"); expected.push_back(link);
      }
      Check(NodexQueueLink(expected.front()), "duplicate at capacity was not deduplicated");
      Check(!NodexQueueLink(L"nodex://install-config?url=https%3A%2F%2Fexample.invalid%2Fninth"), "link queue accepted a ninth distinct link");
      auto first = Poll(); Check(first.Size() == 8, "poll count did not match bounded queue");
      for (uint32_t index = 0; index < first.Size(); ++index) Check(std::wstring(first.GetStringAt(index)) == expected[index], "link queue changed order or text");
      Check(Poll().Size() == 0, "poll returned links more than once");
      Check(!NodexQueueLink(L"javascript:alert(1)"), "non-import scheme entered queue");
    });
    Test(cases, "links.wm_copydata_delivery_is_one_shot", [&] {
      std::wstring const link = L"clash://install-config?url=https%3A%2F%2Fexample.invalid%2Fcopydata";
      Check(NodexForwardLink(host, link), "WM_COPYDATA import was not accepted by private HWND");
      Check(NodexForwardLink(host, link), "duplicate WM_COPYDATA import did not acknowledge safely");
      auto data = Poll(); Check(data.Size() == 1 && std::wstring(data.GetStringAt(0)) == link, "WM_COPYDATA was lost or duplicated");
      Check(Poll().Size() == 0, "WM_COPYDATA poll was not one-shot");
      COPYDATASTRUCT invalid{}; invalid.dwData = 0; invalid.cbData = static_cast<DWORD>((link.size() + 1) * sizeof(wchar_t)); invalid.lpData = const_cast<wchar_t*>(link.c_str());
      Check(Send(host, WM_COPYDATA, 0, reinterpret_cast<LPARAM>(&invalid)) == 0, "unrecognized WM_COPYDATA marker was accepted");
      Check(Poll().Size() == 0, "invalid WM_COPYDATA polluted link queue");
    });
    Test(cases, "links.startup_waits_for_window_and_registered_receiver", [&] {
      Check(Poll().Size() == 0, "startup test began with pending links");
      StartupLinkWindow destination;
      std::wstring const link = L"nodex://install-config?url=https%3A%2F%2Fexample.invalid%2Fstartup";
      HWND accepted{};
      Check(NodexForwardLinkWhenReadyForTests(link, [&] { return destination.Find(); }, &accepted, 1500), "URI was lost while the first window/receiver was starting");
      Check(accepted != nullptr && destination.lookups >= 3, "startup test skipped the missing-window or unregistered-window stage");
      Check(destination.deliveries == 1, "startup wait sent the URI body more than once");
      auto data = Poll(); Check(data.Size() == 1 && std::wstring(data.GetStringAt(0)) == link, "startup URI was changed or lost");
      Check(Poll().Size() == 0, "startup URI was returned more than once");
    });
    Test(cases, "activation.double_click_waits_for_first_window_without_import", [&] {
      StartupLinkWindow destination;
      HWND accepted{};
      Check(NodexForwardLinkWhenReadyForTests(L"", [&] { return destination.Find(); }, &accepted, 1500), "double click missed initializing window");
      Check(accepted && destination.lookups >= 3 && destination.deliveries == 0, "activation did not wait or sent an empty URI");
    });
    Test(cases, "links.startup_deadline_and_rejection_do_not_resend", [&] {
      std::wstring const link = L"clash://install-config?url=https%3A%2F%2Fexample.invalid%2Frejected";
      auto started = GetTickCount64(); HWND accepted = host;
      Check(!NodexForwardLinkWhenReadyForTests(link, [] { return HWND{}; }, &accepted, 80), "missing target did not time out");
      Check(accepted == nullptr && GetTickCount64() - started < 1000, "startup wait was not bounded");
      for (int index = 0; index < 8; ++index)
        Check(NodexQueueLink(std::wstring(L"nodex://install-config?url=https%3A%2F%2Fexample.invalid%2Ffull-") + std::to_wstring(index)), "unable to fill private link queue");
      StartupLinkWindow destination;
      Check(!NodexForwardLinkWhenReadyForTests(link, [&] { return destination.Find(); }, &accepted, 1500), "full receiver unexpectedly accepted a ninth URI");
      Check(accepted == nullptr && destination.deliveries == 1, "rejected URI was resent or reported as accepted");
      Check(Poll().Size() == 8 && Poll().Size() == 0, "rejected URI changed queued imports");
    });
  } catch (...) {
    // 所有会话都属于本测试；失败时也尝试清理最后可能存在的会话。
    try { Call("editor.close", Payload(L"smoke-A")); Call("editor.close", Payload(L"smoke-readonly")); Call("editor.close", Payload(L"smoke-B")); } catch (...) { }
    for (auto const* session : {L"portal-root", L"portal-A", L"portal-B", L"portal-A-reopen", L"portal-json", L"portal-missing", L"portal-vue", L"portal-pending", L"portal-last"}) {try {PortalCall("portal.close", Payload(session));} catch (...) {}}
    NodexPortalTestDirectory({}); portalFixture.reset();
  }
  winrt::uninit_apartment();
  return cases;
}

void WriteReport(std::wstring const& reportPath, Cases const& cases, bool timeout, ULONGLONG elapsed) {
  bool passed = !timeout && cases.size() == ExpectedCases;
  json::JsonArray results;
  for (auto const& item : cases) {
    passed = passed && item.passed;
    json::JsonObject value;
    value.SetNamedValue(L"name", json::JsonValue::CreateStringValue(winrt::to_hstring(item.name)));
    value.SetNamedValue(L"passed", json::JsonValue::CreateBooleanValue(item.passed));
    value.SetNamedValue(L"elapsedMs", json::JsonValue::CreateNumberValue(static_cast<double>(item.elapsed)));
    if (!item.error.empty()) value.SetNamedValue(L"error", json::JsonValue::CreateStringValue(winrt::to_hstring(item.error)));
    results.Append(value);
  }
  json::JsonObject report;
  report.SetNamedValue(L"schema", json::JsonValue::CreateStringValue(L"nodex.native-host-smoke.v1"));
  report.SetNamedValue(L"ok", json::JsonValue::CreateBooleanValue(passed));
  report.SetNamedValue(L"timeout", json::JsonValue::CreateBooleanValue(timeout));
  report.SetNamedValue(L"elapsedMs", json::JsonValue::CreateNumberValue(static_cast<double>(elapsed)));
  json::JsonObject memory;
  memory.SetNamedValue(L"hostBefore",json::JsonValue::CreateNumberValue(static_cast<double>(editorMemory.hostBefore)));
  memory.SetNamedValue(L"hostOpen",json::JsonValue::CreateNumberValue(static_cast<double>(editorMemory.hostOpen)));
  memory.SetNamedValue(L"hostAfter",json::JsonValue::CreateNumberValue(static_cast<double>(editorMemory.hostAfter)));
  memory.SetNamedValue(L"browserPrivate",json::JsonValue::CreateNumberValue(static_cast<double>(editorMemory.browserPrivate)));
  memory.SetNamedValue(L"shareListPrivate",json::JsonValue::CreateNumberValue(static_cast<double>(editorMemory.shareListPrivate)));
  memory.SetNamedValue(L"processes",json::JsonValue::CreateNumberValue(static_cast<double>(editorMemory.processes)));
  memory.SetNamedValue(L"exited",json::JsonValue::CreateNumberValue(static_cast<double>(editorMemory.exited)));
  report.SetNamedValue(L"editorPrivateBytes",memory);
  report.SetNamedValue(L"cases", results);
  std::filesystem::path output(reportPath);
  if (!output.parent_path().empty()) std::filesystem::create_directories(output.parent_path());
  std::ofstream stream(output, std::ios::binary | std::ios::trunc);
  auto encoded = winrt::to_string(report.Stringify()); stream.write(encoded.data(), static_cast<std::streamsize>(encoded.size())); stream.close();
  Check(static_cast<bool>(stream), "unable to write native test JSON report");
}
}

/** 仅 --native-test 独立测试进程调用：不运行 React、Go，也不加载用户配置或凭据。 */
int NodexRunNativeHostTests(std::wstring const& reportPath) {
  winrt::init_apartment(winrt::apartment_type::single_threaded);
  NodexSetProcessTaskbarId();
  auto started = GetTickCount64();
  constexpr wchar_t TestClass[] = L"NodexPrivateNativeSmokeHost";
  HWND host{};
  try {
    // 专用测试入口未启动 AppFactory 的 comctl32 v6 activation context。
    // WIN95 类集兼容系统默认版本；实际编辑体仍由生产代码加载 Msftedit.dll 并创建。
    INITCOMMONCONTROLSEX controls{sizeof(controls), ICC_WIN95_CLASSES};
    SetLastError(ERROR_SUCCESS);
    if (!InitCommonControlsEx(&controls)) {
      auto error = GetLastError();
      throw std::runtime_error("InitCommonControlsEx(ICC_WIN95_CLASSES) failed; GetLastError=" + std::to_string(error));
    }
    // 隐藏测试窗口使用 AppWindow 和 DesktopChildSiteBridge，
    // 以检查 Fabric 同级合成窗口对原生控件的遮挡。
    auto queue = winrt::Microsoft::UI::Dispatching::DispatcherQueueController::CreateOnCurrentThread();
    auto compositor = winrt::Microsoft::UI::Composition::Compositor();
    auto appWindow = winrt::Microsoft::UI::Windowing::AppWindow::Create(); appWindow.Resize({900, 650});
    auto visual = compositor.CreateSpriteVisual(); visual.Size({900, 650});
    visual.Brush(compositor.CreateColorBrush({255, 37, 38, 40}));
    auto island = winrt::Microsoft::UI::Content::ContentIsland::Create(visual);
    auto bridge = winrt::Microsoft::UI::Content::DesktopChildSiteBridge::Create(compositor, appWindow.Id());
    bridge.Connect(island); bridge.ResizePolicy(winrt::Microsoft::UI::Content::ContentSizePolicy::ResizeContentToParentWindow); bridge.Show();
    host = winrt::Microsoft::UI::GetWindowFromWindowId(appWindow.Id());
    Check(host != nullptr, "private hidden HWND creation failed");
    NodexSetMainWindowIcons(host);
    NodexRegisterWindow(host); NodexEditorRegister(host, bridge); NodexPortalRegister(host, bridge); NodexLinksRegister(host);
    auto compositionWindow = winrt::Microsoft::UI::GetWindowFromWindowId(bridge.WindowId());
    auto worker = std::async(std::launch::async, [host, compositionWindow] { return RunCases(host, compositionWindow); });
    for (;;) {
      if (worker.wait_for(std::chrono::milliseconds(0)) == std::future_status::ready) break;
      if (GetTickCount64() - started >= 60000) {
        WriteReport(reportPath, {{"native_host_deadline", false, "test exceeded 60 seconds", 60000}}, true, GetTickCount64() - started);
        // WM_DESTROY 会同步关闭本测试的原生编辑体。硬截止只结束这个专用进程，避免 async 析构无限等待。
        DestroyWindow(host); UnregisterClassW(TestClass, GetModuleHandleW(nullptr));
        ExitProcess(124);
      }
      MSG message{};
      while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
        if (message.message == WM_QUIT) continue;
        TranslateMessage(&message); DispatchMessageW(&message);
      }
      MsgWaitForMultipleObjectsEx(0, nullptr, 20, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
    }
    auto cases = worker.get();
    // RNW Modal 的命中区域和移动边界可通过原生弹窗直接检查。
    Test(cases, "window.modal_title_drags_without_capturing_controls_or_owner", [&] {
      using namespace winrt::Microsoft::UI::Input;
      auto popup = winrt::Microsoft::UI::Content::DesktopPopupSiteBridge::Create(island);
      auto modal = winrt::Microsoft::UI::Windowing::AppWindow::GetFromWindowId(popup.WindowId());
      modal.Title(L"Nodex · 操作失败");
      modal.ResizeClient({400, 200});
      HWND dialog = winrt::Microsoft::UI::GetWindowFromWindowId(popup.WindowId());
      NodexRegisterDialogWindow(dialog, L"Nodex · 操作失败", 56, 49);
      auto source = InputNonClientPointerSource::GetForWindowId(popup.WindowId());
      auto regions = source.GetRegionRects(NonClientRegionKind::Caption);
      RECT client{};
      GetClientRect(dialog, &client);
      auto dpi = GetDpiForWindow(dialog);
      Check(regions.size() == 1 && regions[0].X == 0 && regions[0].Y == 0 &&
            regions[0].Width == client.right - MulDiv(49, dpi, 96) &&
            regions[0].Height == MulDiv(56, dpi, 96), "drag area overlaps the close button or dialog content");
      RECT parent{}, before{}, after{};
      GetClientRect(host, &parent);
      MapWindowPoints(host, nullptr, reinterpret_cast<POINT*>(&parent), 2);
      GetWindowRect(host, &before);
      RECT inside{parent.left + 25, parent.top + 30, parent.left + 425, parent.top + 230};
      auto requested = inside;
      Check(SendMessageW(dialog, WM_MOVING, 0, reinterpret_cast<LPARAM>(&inside)) == TRUE &&
            EqualRect(&requested, &inside), "valid drag position was altered");
      RECT outside{parent.right + 30, parent.top - 50, parent.right + 430, parent.top + 150};
      SendMessageW(dialog, WM_MOVING, 0, reinterpret_cast<LPARAM>(&outside));
      GetWindowRect(host, &after);
      Check(outside.right == parent.right && outside.top == parent.top && outside.right - outside.left == 400 &&
            outside.bottom - outside.top == 200 && EqualRect(&before, &after), "dialog escaped owner bounds or moved owner");
      popup.Close();
    });
    Test(cases, "window.hidden_and_minimized_restore_emit_once", [&] {
      // 隐藏、显示和还原操作通过 Win32 消息触发窗口子类回调。
      auto probe = CreateWindowExW(WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_LAYERED, L"STATIC", L"",
        WS_POPUP, 0, 0, 32, 32, nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
      Check(probe != nullptr, "restore probe window could not be created");
      struct RestoreHost {
        HWND probe;
        HWND host;
        ~RestoreHost() { DestroyWindow(probe); NodexRegisterWindow(host); }
      } cleanup{probe, host};
      Check(SetLayeredWindowAttributes(probe, 0, 0, LWA_ALPHA), "restore probe must stay transparent");
      NodexRegisterWindow(probe);
      size_t notifications{};
      NodexBridge receiver;
      receiver.OnWindowRestored = [&] { ++notifications; };
      receiver.SetWindowRestoreEvents(true);

      ShowWindow(probe, SW_SHOWNOACTIVATE);
      Check(IsWindowVisible(probe) && notifications == 1, "initial show did not emit exactly once");
      ShowWindow(probe, SW_SHOWNOACTIVATE);
      Check(SetWindowPos(probe, nullptr, 40, 40, 64, 64, SWP_NOACTIVATE | SWP_NOZORDER), "restore probe could not be resized");
      Check(notifications == 1, "already visible or ordinary resize refreshed update");

      ShowWindow(probe, SW_HIDE);
      Check(!IsWindowVisible(probe) && notifications == 1, "hiding emitted a restore event");
      ShowWindow(probe, SW_SHOWNOACTIVATE);
      Check(IsWindowVisible(probe) && notifications == 2, "hidden window did not emit exactly one restore");

      ShowWindow(probe, SW_SHOWMINNOACTIVE);
      Check(IsIconic(probe) && notifications == 2, "minimizing emitted a restore event");
      ShowWindow(probe, SW_SHOWNOACTIVATE);
      Check(!IsIconic(probe) && notifications == 3, "minimized window did not emit exactly one restore");

      receiver.SetWindowRestoreEvents(false);
      ShowWindow(probe, SW_HIDE);
      Check(SetWindowPos(probe, nullptr, 0, 0, 32, 32, SWP_NOACTIVATE | SWP_NOZORDER | SWP_SHOWWINDOW), "restore probe could not be shown");
      Check(IsWindowVisible(probe) && notifications == 3, "unsubscribed bridge received restore");
      // 透明测试窗口模拟 UAC 前后的窗口状态，不发起提权请求。
      auto before = NodexBeforeElevation();
      before.foreground = true;
      auto finishElevation = [&] {
        NodexAfterElevation(before);
        MSG message{};
        while (PeekMessageW(&message, probe, WM_APP, 0xbfff, PM_REMOVE)) DispatchMessageW(&message);
      };
      ShowWindow(probe, SW_SHOWMINNOACTIVE);
      finishElevation();
      Check(!IsIconic(probe), "UAC left a foreground owner minimized");
      ShowWindow(probe, SW_HIDE);
      finishElevation();
      Check(!IsWindowVisible(probe), "UAC reopened the tray window");
      ShowWindow(probe, SW_SHOWNOACTIVATE);
      SendMessageW(probe, WM_SYSCOMMAND, SC_MINIMIZE, 0);
      finishElevation();
      Check(IsIconic(probe), "UAC overrode a manual minimize");
    });
    Test(cases, "window.taskbar_icon_survives_minimize_and_tray_restore", [&] {
      PWSTR appId{};
      const auto result = GetCurrentProcessExplicitAppUserModelID(&appId);
      const bool matchesShortcut = SUCCEEDED(result) && appId && std::wstring_view(appId) == L"" NODEX_TASKBAR_APP_ID;
      CoTaskMemFree(appId);
      Check(matchesShortcut, "UI process does not use the installed shortcut's taskbar identity");

      // AppWindow 测试窗口全透明，不接收焦点，也不出现在任务切换器中。
      appWindow.IsShownInSwitchers(false);
      SetWindowLongPtrW(host, GWL_EXSTYLE, GetWindowLongPtrW(host, GWL_EXSTYLE) | WS_EX_NOACTIVATE | WS_EX_LAYERED);
      Check(SetLayeredWindowAttributes(host, 0, 0, LWA_ALPHA), "taskbar probe must be transparent");
      const auto checkIcons = [&] {
        const auto dpi = GetDpiForWindow(host);
        for (const bool useSmallIcon : {false, true}) {
          const auto expected = LoadImageW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(IDI_ICON1), IMAGE_ICON,
              GetSystemMetricsForDpi(useSmallIcon ? SM_CXSMICON : SM_CXICON, dpi),
              GetSystemMetricsForDpi(useSmallIcon ? SM_CYSMICON : SM_CYICON, dpi), LR_SHARED);
          Check(expected != nullptr, "missing Nodex application icon");
          Check(GetClassLongPtrW(host, useSmallIcon ? GCLP_HICONSM : GCLP_HICON) == reinterpret_cast<ULONG_PTR>(expected),
                "taskbar class icon reverted to the Windows default");
          Check(SendMessageW(host, WM_GETICON, useSmallIcon ? ICON_SMALL : ICON_BIG, dpi) == reinterpret_cast<LRESULT>(expected),
                "window preview lost its Nodex icon");
        }
      };
      checkIcons();
      ShowWindow(host, SW_SHOWNOACTIVATE);
      ShowWindow(host, SW_SHOWMINNOACTIVE);
      Check(IsIconic(host), "taskbar probe did not minimize");
      checkIcons();
      ShowWindow(host, SW_SHOWNOACTIVATE);
      Check(IsWindowVisible(host) && !IsIconic(host), "taskbar probe did not restore");
      checkIcons();
      appWindow.Hide();
      Check(!IsWindowVisible(host), "taskbar probe did not hide to tray");
      checkIcons();
      ShowWindow(host, SW_SHOWNOACTIVATE);
      Check(IsWindowVisible(host), "taskbar probe did not return from tray");
      checkIcons();
      appWindow.Hide();
    });
    bool passed = cases.size() == ExpectedCases;
    for (auto const& item : cases) passed = passed && item.passed;
    // 正常路径的最后一项已确认关闭；异常路径由后台清理，DestroyWindow 再作最后的生命周期清理。
    appWindow.Destroy(); host = nullptr;
    bridge.Close(); island.Close(); compositor.Close(); queue.ShutdownQueue();
    WriteReport(reportPath, cases, false, GetTickCount64() - started);
    return passed ? 0 : 1;
  } catch (std::exception const& error) {
    if (host) DestroyWindow(host);
    UnregisterClassW(TestClass, GetModuleHandleW(nullptr));
    try { WriteReport(reportPath, {{"native_host_setup", false, error.what(), GetTickCount64() - started}}, false, GetTickCount64() - started); } catch (...) { }
  } catch (...) {
    if (host) DestroyWindow(host);
    UnregisterClassW(TestClass, GetModuleHandleW(nullptr));
    try { WriteReport(reportPath, {{"native_host_setup", false, "native setup exception", GetTickCount64() - started}}, false, GetTickCount64() - started); } catch (...) { }
  }
  winrt::uninit_apartment();
  return 1;
}
#endif
