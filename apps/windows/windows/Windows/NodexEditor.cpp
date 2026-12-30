#include "pch.h"
#include "NodexEditor.h"
#include "NodexRuntimePaths.h"
#include <WebView2.h>
#include <wrl.h>
#include <winrt/Windows.Data.Json.h>
#include <commctrl.h>
#include <atomic>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <future>
#include <map>
#include <memory>
#include <utility>

namespace {
namespace json = winrt::Windows::Data::Json;
using Microsoft::WRL::Callback;
using Bridge = winrt::Microsoft::UI::Content::DesktopChildSiteBridge;
constexpr UINT EditorMessage = WM_APP + 91;
constexpr UINT EditorTimeoutMessage = WM_APP + 109;
constexpr wchar_t Host[] = L"editor.nodex.invalid";
constexpr wchar_t Url[] = L"https://editor.nodex.invalid/index.html";
constexpr size_t MaxDocumentBytes = 10 * 1024 * 1024;
HWND owner{};
Bridge composition{nullptr};
std::atomic<unsigned> nextId{};

std::string Reply(json::JsonObject const &data) {
  json::JsonObject reply;
  reply.SetNamedValue(L"ok", json::JsonValue::CreateBooleanValue(true));
  reply.SetNamedValue(L"data", data);
  return winrt::to_string(reply.Stringify());
}
std::string Error(std::wstring const &reason) {
  json::JsonObject error, reply;
  error.SetNamedValue(L"code", json::JsonValue::CreateStringValue(L"EDITOR_FAILED"));
  error.SetNamedValue(L"message", json::JsonValue::CreateStringValue(reason));
  reply.SetNamedValue(L"ok", json::JsonValue::CreateBooleanValue(false));
  reply.SetNamedValue(L"error", error);
  return winrt::to_string(reply.Stringify());
}
struct Job {
  std::string method, payload;
  unsigned openId{};
  winrt::hstring openMessage;
  std::promise<std::string> pending;
  std::atomic<bool> finished{};
  void Done(std::string result) {
    if (!finished.exchange(true))
      pending.set_value(std::move(result));
  }
};
struct Editor {
  std::wstring session;
  RECT rect{};
  HWND host{};
  bool dark{}, readOnly{}, ready{}, visible{true};
  winrt::hstring initial;
  std::map<unsigned, std::shared_ptr<Job>> pending;
  winrt::com_ptr<ICoreWebView2Controller> controller;
  winrt::com_ptr<ICoreWebView2> view;
};
std::shared_ptr<Editor> current;

// 在 UI 线程销毁控件，拒绝会话中尚未回复的读取。迟到的浏览器回调持弱引用。
void Close() {
  auto old = std::exchange(current, {});
  if (!old)
    return;
  for (const auto &[id, job] : old->pending)
    job->Done(Error(L"编辑会话已关闭"));
  old->pending.clear();
  old->initial.clear();
  if (old->controller)
    old->controller->Close();
  old->view = nullptr;
  old->controller = nullptr;
  if (old->host)
    DestroyWindow(old->host);
}
void Fail(std::shared_ptr<Editor> const &value, std::wstring const &reason) {
  if (!value || current != value)
    return;
  for (const auto &[id, job] : value->pending)
    job->Done(Error(reason));
  Close();
}
RECT Bounds(json::JsonObject const &data) {
  auto rect = data.GetNamedObject(L"rect");
  auto pixel = [&](wchar_t const *key) {
    auto n = rect.GetNamedNumber(key);
    if (!std::isfinite(n) || n < 0 || n > 32768)
      throw std::invalid_argument("EDITOR_RECT");
    return static_cast<LONG>(std::lround(n * GetDpiForWindow(owner) / 96));
  };
  RECT r{}, client{}, clipped{};
  r.left = pixel(L"x");
  r.top = pixel(L"y");
  r.right = r.left + pixel(L"width");
  r.bottom = r.top + pixel(L"height");
  if (!GetClientRect(owner, &client) || !IntersectRect(&clipped, &r, &client))
    throw std::invalid_argument("EDITOR_RECT");
  return clipped;
}
void Arrange(Editor &e) {
  // WebView2 启动时还没有正文，先安排离屏布局。等 Monaco 完成首屏渲染
  // 后才将子窗口放到 RN 内容上方，避免默认白色的 STATIC 窗口闪现。
  const bool show = e.ready && e.visible;
  if (show && composition) {
    auto window = winrt::Microsoft::UI::GetWindowFromWindowId(composition.WindowId());
    SetWindowLongPtrW(window, GWL_STYLE, GetWindowLongPtrW(window, GWL_STYLE) | WS_CLIPSIBLINGS);
    composition.MoveInZOrderBelow(winrt::Microsoft::UI::GetWindowIdFromWindow(e.host));
  }
  const auto &r = e.rect;
  SetWindowPos(e.host, HWND_TOP, r.left, r.top, r.right - r.left, r.bottom - r.top,
               SWP_NOACTIVATE | (show ? SWP_SHOWWINDOW : SWP_HIDEWINDOW));
  if (e.controller) {
    RECT bounds{};
    GetClientRect(e.host, &bounds);
    e.controller->put_Bounds(bounds);
    e.controller->put_IsVisible(show);
    e.controller->NotifyParentWindowPositionChanged();
  }
}
std::wstring Take(LPWSTR text) {
  std::wstring result(text ? text : L"");
  CoTaskMemFree(text);
  return result;
}
void Connect(std::shared_ptr<Editor> const &value, std::filesystem::path const &folder) {
  auto web = value->view.as<ICoreWebView2_3>();
  winrt::check_hresult(
      web->SetVirtualHostNameToFolderMapping(Host, folder.c_str(), COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_DENY_CORS));
  winrt::com_ptr<ICoreWebView2Settings> settings;
  winrt::check_hresult(value->view->get_Settings(settings.put()));
  settings->put_AreHostObjectsAllowed(FALSE);
  settings->put_IsWebMessageEnabled(TRUE);
  settings->put_AreDevToolsEnabled(FALSE);
  settings->put_AreDefaultContextMenusEnabled(FALSE);
  settings->put_AreDefaultScriptDialogsEnabled(FALSE);
  EventRegistrationToken token{};
  value->view->add_NavigationStarting(
      Callback<ICoreWebView2NavigationStartingEventHandler>([](auto *, ICoreWebView2NavigationStartingEventArgs *args)
                                                                -> HRESULT {
        LPWSTR uri{};
        args->get_Uri(&uri);
        args->put_Cancel(Take(uri) != Url);
        return S_OK;
      }).Get(),
      &token);
  value->view->add_NewWindowRequested(
      Callback<ICoreWebView2NewWindowRequestedEventHandler>([](auto *, ICoreWebView2NewWindowRequestedEventArgs *args)
                                                                -> HRESULT {
        args->put_Handled(TRUE);
        return S_OK;
      }).Get(),
      &token);
  std::weak_ptr<Editor> weak(value);
  value->view->add_ProcessFailed(Callback<ICoreWebView2ProcessFailedEventHandler>([weak](auto *, auto *) -> HRESULT {
                                   Fail(weak.lock(), L"编辑器进程已退出，请重新打开订阅");
                                   return S_OK;
                                 }).Get(),
                                 &token);
  value->view->add_NavigationCompleted(Callback<ICoreWebView2NavigationCompletedEventHandler>(
                                           [weak](auto *, ICoreWebView2NavigationCompletedEventArgs *args) -> HRESULT {
                                             BOOL ok{};
                                             args->get_IsSuccess(&ok);
                                             if (!ok)
                                               Fail(weak.lock(), L"未能载入随程序安装的订阅编辑器资源");
                                             return S_OK;
                                           })
                                           .Get(),
                                       &token);
  value->view->add_WebMessageReceived(
      Callback<ICoreWebView2WebMessageReceivedEventHandler>([weak](auto *,
                                                                   ICoreWebView2WebMessageReceivedEventArgs *args)
                                                                -> HRESULT {
        auto e = weak.lock();
        if (!e || e != current)
          return S_OK;
        try {
          LPWSTR raw{};
          args->get_Source(&raw);
          if (Take(raw) != Url)
            return S_OK;
          args->get_WebMessageAsJson(&raw);
          auto msg = json::JsonObject::Parse(Take(raw));
          if (msg.GetNamedBoolean(L"ready", false)) {
            if (!e->initial.empty()) {
              winrt::check_hresult(e->view->PostWebMessageAsJson(e->initial.c_str()));
              e->initial.clear(); // 清除宿主打开时的全文副本。后续输入始终保留在 Monaco model 中。
            }
            return S_OK;
          }
          const auto id = static_cast<unsigned>(msg.GetNamedNumber(L"id"));
          auto it = e->pending.find(id);
          if (it == e->pending.end())
            return S_OK;
          auto job = it->second;
          if (msg.HasKey(L"error"))
            job->Done(Error(std::wstring(msg.GetNamedString(L"error"))));
          else {
            msg.SetNamedValue(L"session", json::JsonValue::CreateStringValue(e->session));
            if (job->method == "editor.open") {
              e->ready = true;
              Arrange(*e);
            }
            job->Done(Reply(msg));
          }
          e->pending.erase(it);
        } catch (...) {
          Fail(e, L"订阅编辑器返回了无效的数据");
        }
        return S_OK;
      }).Get(),
      &token);
  if (auto c = value->controller.try_as<ICoreWebView2Controller2>())
    c->put_DefaultBackgroundColor(value->dark ? COREWEBVIEW2_COLOR{255, 19, 19, 20}
                                              : COREWEBVIEW2_COLOR{255, 255, 255, 255});
  Arrange(*value);
  winrt::check_hresult(value->view->Navigate(Url));
}
void Start(std::shared_ptr<Editor> const &value, std::filesystem::path const &folder) {
  // 与远程用户中心保持不同的浏览器数据目录；只允许本地编辑器文档。关闭后释放全部 COM 引用。
  auto directory = NodexRuntimePaths::DataDirectory() / L"editor-webview";
#ifdef NODEX_NATIVE_TESTS
  directory =
      std::filesystem::temp_directory_path() / (L"Nodex-editor-smoke-" + std::to_wstring(GetCurrentProcessId()));
#endif
  std::weak_ptr<Editor> weak(value);
  auto status = CreateCoreWebView2EnvironmentWithOptions(
      nullptr, directory.c_str(), nullptr,
      Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>([weak, folder](HRESULT hr,
                                                                                          ICoreWebView2Environment *env)
                                                                               -> HRESULT {
        auto e = weak.lock();
        if (!e || e != current)
          return S_OK;
        if (FAILED(hr) || !env) {
          Fail(e, L"无法启动 WebView2，请安装或修复 Microsoft Edge WebView2 Runtime");
          return S_OK;
        }
        auto started = env->CreateCoreWebView2Controller(
            e->host, Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
                         [weak, folder](HRESULT hr, ICoreWebView2Controller *controller) -> HRESULT {
                           auto e = weak.lock();
                           if (!e || e != current) {
                             if (controller)
                               controller->Close();
                             return S_OK;
                           }
                           try {
                             winrt::check_hresult(hr);
                             if (!controller)
                               throw std::runtime_error("EDITOR_CONTROLLER");
                             e->controller.copy_from(controller);
                             winrt::check_hresult(controller->get_CoreWebView2(e->view.put()));
                             Connect(e, folder);
                           } catch (...) {
                             Fail(e, L"无法建立本地订阅编辑器");
                           }
                           return S_OK;
                         })
                         .Get());
        if (FAILED(started))
          Fail(e, L"无法建立 WebView2 编辑窗口");
        return S_OK;
      }).Get());
  if (FAILED(status))
    Fail(value, L"未能启动 WebView2 订阅编辑器");
}
void Execute(std::shared_ptr<Job> const &job) {
  if (job->finished.load())
    return;
#ifdef NODEX_NATIVE_TESTS
  if (job->method == "test.pid") {
    UINT32 id = 0;
    if (current && current->view)
      current->view->get_BrowserProcessId(&id);
    job->Done(std::to_string(id));
    return;
  }
  if (job->method == "test.mouse") {
    if (!current || !current->view) {
      job->Done("null");
      return;
    }
    auto hr = current->view->CallDevToolsProtocolMethod(
        L"Input.dispatchMouseEvent", winrt::to_hstring(job->payload).c_str(),
        Callback<ICoreWebView2CallDevToolsProtocolMethodCompletedHandler>([job](HRESULT status, LPCWSTR) -> HRESULT {
          job->Done(SUCCEEDED(status) ? "ok" : "error");
          return S_OK;
        }).Get());
    if (FAILED(hr))
      job->Done("error");
    return;
  }
  if (job->method == "test.script") {
    if (!current || !current->view) {
      job->Done("null");
      return;
    }
    auto hr = current->view->ExecuteScript(
        winrt::to_hstring(job->payload).c_str(),
        Callback<ICoreWebView2ExecuteScriptCompletedHandler>([job](HRESULT status, LPCWSTR result) -> HRESULT {
          job->Done(SUCCEEDED(status) && result ? winrt::to_string(result) : "null");
          return S_OK;
        }).Get());
    if (FAILED(hr))
      job->Done("null");
    return;
  }
#endif
  auto data = json::JsonObject::Parse(winrt::to_hstring(job->payload));
  std::string().swap(job->payload);
  const std::wstring session(data.GetNamedString(L"session"));
  if (session.empty() || session.size() > 128)
    throw std::invalid_argument("EDITOR_SESSION");
  json::JsonObject reply;
  reply.SetNamedValue(L"session", json::JsonValue::CreateStringValue(session));
  const bool matched = current && current->session == session;
  if (job->method == "editor.close") {
    if (matched)
      Close();
    reply.SetNamedValue(L"closed", json::JsonValue::CreateBooleanValue(matched));
    job->Done(Reply(reply));
    return;
  }
  if (job->method == "editor.open") {
    auto rect = Bounds(data);
    auto folder = NodexRuntimePaths::InstallationRoot() / L"resources" / L"editor";
    if (!std::filesystem::is_regular_file(folder / L"index.html"))
      throw std::runtime_error("EDITOR_ASSETS");
    auto e = std::make_shared<Editor>();
    e->session = session;
    e->rect = rect;
    e->dark = data.GetNamedBoolean(L"dark");
    e->readOnly = data.GetNamedBoolean(L"readOnly");
    e->visible = data.GetNamedBoolean(L"visible", true);
    e->host = CreateWindowExW(0, L"STATIC", L"", WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS, 0, 0, 1, 1, owner,
                              nullptr, GetModuleHandleW(nullptr), nullptr);
    if (!e->host)
      throw std::runtime_error("EDITOR_WINDOW");
    Close();
    current = e;
    Arrange(*e);
    e->pending[job->openId] = job;
    e->initial = std::move(job->openMessage);
    try {
      Start(e, folder);
    } catch (...) {
      Fail(e, L"未能初始化编辑器");
    }
    return;
  }
  if (!matched || !current->ready) {
    job->Done(Error(L"当前编辑会话未就绪或已关闭"));
    return;
  }
  if (job->method == "editor.layout") {
    current->rect = Bounds(data);
    current->visible = data.GetNamedBoolean(L"visible", true);
    Arrange(*current);
    if (data.GetNamedBoolean(L"showFind", false))
      current->view->PostWebMessageAsJson(LR"({"op":"showFind"})");
    const bool dark = data.GetNamedBoolean(L"dark", current->dark);
    if (current->dark != dark) {
      current->dark = dark;
      data.SetNamedValue(L"op", json::JsonValue::CreateStringValue(L"theme"));
      winrt::check_hresult(current->view->PostWebMessageAsJson(data.Stringify().c_str()));
    }
    job->Done(Reply(reply));
    return;
  }
  auto op = job->method.substr(7);
  if (op != "read" && op != "find" && op != "replace")
    throw std::invalid_argument("EDITOR_COMMAND");
  if (op == "replace" && current->readOnly) {
    job->Done(Error(L"原始订阅只读"));
    return;
  }
  auto id = ++nextId;
  data.SetNamedValue(L"id", json::JsonValue::CreateNumberValue(id));
  data.SetNamedValue(L"op", json::JsonValue::CreateStringValue(winrt::to_hstring(op)));
  winrt::check_hresult(current->view->PostWebMessageAsJson(data.Stringify().c_str()));
  current->pending[id] = job;
}
LRESULT CALLBACK WindowProc(HWND hwnd, UINT message, WPARAM w, LPARAM l, UINT_PTR, DWORD_PTR) {
  if (message == EditorTimeoutMessage) {
    std::unique_ptr<std::shared_ptr<Job>> pointer(reinterpret_cast<std::shared_ptr<Job> *>(l));
    if (current) {
      auto entry = std::find_if(current->pending.begin(), current->pending.end(),
                                [&](auto const &p) { return p.second == *pointer; });
      if (entry != current->pending.end()) {
        current->pending.erase(entry);
        if ((*pointer)->method == "editor.open")
          Close();
      }
    }
    return 0;
  }
  if (message == EditorMessage) {
    std::unique_ptr<std::shared_ptr<Job>> pointer(reinterpret_cast<std::shared_ptr<Job> *>(l));
    try {
      Execute(*pointer);
    } catch (...) {
      (*pointer)->Done(Error(L"编辑器参数、安装资源或窗口状态无效"));
    }
    return 0;
  }
  if ((message == WM_MOVE || message == WM_MOVING) && current && current->controller)
    current->controller->NotifyParentWindowPositionChanged();
  if (message == WM_DESTROY) {
    Close();
    owner = nullptr;
    composition = nullptr;
  }
  return DefSubclassProc(hwnd, message, w, l);
}
// Dispatch 运行于桥接工作线程。提前校验并序列化全文，UI 线程只解析
// 窗口布局、会话和显示选项。两个线程间只传递字符串，不传 COM 对象。
void PrepareOpen(Job &job) {
  auto data = json::JsonObject::Parse(winrt::to_hstring(job.payload));
  auto text = data.GetNamedString(L"content");
  if (text.size() > MaxDocumentBytes || winrt::to_string(text).size() > MaxDocumentBytes ||
      std::wstring_view(text).find(L'\0') != std::wstring_view::npos)
    throw std::invalid_argument("EDITOR_CONTENT");
  job.openId = ++nextId;
  data.SetNamedValue(L"id", json::JsonValue::CreateNumberValue(job.openId));
  data.SetNamedValue(L"op", json::JsonValue::CreateStringValue(L"open"));
  job.openMessage = data.Stringify();
  data.Remove(L"content");
  job.payload = winrt::to_string(data.Stringify());
}
std::string Dispatch(std::string method, std::string payload) {
  if (!owner)
    return Error(L"主窗口尚未就绪");
  auto job = std::make_shared<Job>();
  job->method = std::move(method);
  job->payload = std::move(payload);
  if (job->method == "editor.open") {
    try {
      PrepareOpen(*job);
    } catch (...) {
      return Error(L"编辑器内容或参数无效");
    }
  }
  auto result = job->pending.get_future();
  auto holder = std::make_unique<std::shared_ptr<Job>>(job);
  if (!PostMessageW(owner, EditorMessage, 0, reinterpret_cast<LPARAM>(holder.get())))
    return Error(L"未能向编辑器提交请求");
  holder.release();
  if (result.wait_for(std::chrono::seconds(25)) != std::future_status::ready) {
    job->Done(Error(L"编辑器未在限时内响应，请重试"));
    // 打开超时时释放页面、WebView 和原文；只取回本次请求，不触碰新的编辑会话。
    auto timedOut = std::make_unique<std::shared_ptr<Job>>(job);
    if (PostMessageW(owner, EditorTimeoutMessage, 0, reinterpret_cast<LPARAM>(timedOut.get())))
      timedOut.release();
  }
  return result.get();
}
} // namespace
void NodexEditorRegister(HWND window, Bridge const &bridge) {
  owner = window;
  composition = bridge;
  SetWindowSubclass(window, WindowProc, 91, 0);
}
std::string NodexEditorCommand(std::string const &method, std::string const &payload) {
  return Dispatch(method, payload);
}
#ifdef NODEX_NATIVE_TESTS
unsigned NodexEditorTestBrowserId() { return static_cast<unsigned>(std::stoul(Dispatch("test.pid", ""))); }
std::string NodexEditorTestMouse(std::string const &coordinates) { return Dispatch("test.mouse", coordinates); }
std::string NodexEditorTestScript(std::wstring const &script) {
  return Dispatch("test.script", winrt::to_string(script));
}
#endif
