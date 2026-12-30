#include "pch.h"
#include "NodexPortal.h"
#include "NodexRuntimePaths.h"
#include "NodexLinks.h"
#include <WebView2.h>
#include <wrl.h>
#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Foundation.h>
#include <commctrl.h>
#include <shellapi.h>
#include <wincrypt.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <future>
#include <memory>

namespace {
namespace json = winrt::Windows::Data::Json;
using Microsoft::WRL::Callback;
constexpr UINT PortalMessage = WM_APP + 101;
constexpr UINT PortalNavigateMessage = WM_APP + 103;
#ifdef NODEX_NATIVE_TESTS
constexpr UINT PortalScriptMessage = WM_APP + 102;
std::filesystem::path testDirectory;
#endif
constexpr wchar_t PortalClass[] = L"NodexUserCenterPortal";
HWND owner{};
winrt::Microsoft::UI::Content::DesktopChildSiteBridge compositionBridge{nullptr};

struct Portal {
  std::wstring session, baseUrl, origin, prefix, url, title, error, externalUrl, externalKind;
  std::wstring userAgent;
  std::filesystem::path dataDirectory;
  HWND container{};
  RECT bounds{};
  bool closed{}, dark{}, loading{true}, visible{true}, responseError{}, hasDocument{}, downloadNavigation{};
  uint64_t navigation{};
  winrt::com_ptr<ICoreWebView2Environment> environment;
  winrt::com_ptr<ICoreWebView2Controller> controller;
  winrt::com_ptr<ICoreWebView2> view;
#ifdef NODEX_NATIVE_TESTS
  unsigned downloads{};
#endif
};
std::shared_ptr<Portal> current;
struct Job {std::string method, payload; std::promise<std::string> completion; std::atomic<bool> cancelled{false};};
struct NavigationJob {std::weak_ptr<Portal> portal; std::wstring target;};
#ifdef NODEX_NATIVE_TESTS
struct ScriptJob {std::wstring script; std::promise<std::string> completion;};
#endif

std::string Result(json::JsonObject const& value) {
  json::JsonObject reply; reply.SetNamedValue(L"ok", json::JsonValue::CreateBooleanValue(true)); reply.SetNamedValue(L"data", value);
  return winrt::to_string(reply.Stringify());
}
std::string Error(wchar_t const* code, wchar_t const* message) {
  json::JsonObject error; error.SetNamedValue(L"code", json::JsonValue::CreateStringValue(code)); error.SetNamedValue(L"message", json::JsonValue::CreateStringValue(message));
  json::JsonObject reply; reply.SetNamedValue(L"ok", json::JsonValue::CreateBooleanValue(false)); reply.SetNamedValue(L"error", error);
  return winrt::to_string(reply.Stringify());
}
bool IsCurrent(std::shared_ptr<Portal> const& value) {return value && !value->closed && current == value;}
void Failed(std::shared_ptr<Portal> const& value, wchar_t const* error) {if (IsCurrent(value)) {value->loading = false; value->error = error;}}
std::wstring Id(json::JsonObject const& data, wchar_t const* key) {
  std::wstring value(data.GetNamedString(key));
  if (value.empty() || value.size() > 128 || std::any_of(value.begin(), value.end(), [](wchar_t c) {return c <= 32 || c == 127;})) throw std::runtime_error("PORTAL_ID_INVALID");
  return value;
}
struct Site {std::wstring canonical, origin, path;};
Site ParseSite(std::wstring const& value, bool base) {
  if (value.empty() || value.size() > 8192 || std::any_of(value.begin(), value.end(), [](wchar_t c) {return c <= 32 || c == 127 || c == L'\\';})) throw std::runtime_error("PORTAL_URL_INVALID");
  winrt::Windows::Foundation::Uri uri(value);
  auto scheme = uri.SchemeName();
  if ((scheme != L"http" && scheme != L"https") || uri.Host().empty() || !uri.UserName().empty() || !uri.Password().empty()) throw std::runtime_error("PORTAL_URL_INVALID");
  if (base && (!uri.Query().empty() || !uri.Fragment().empty())) throw std::runtime_error("PORTAL_BASE_INVALID");
  std::wstring host(uri.Host());
  if (host.find(L':') == std::wstring::npos) {
    // WinRT Uri 没有 .NET 的 DnsSafeHost；使用系统 IDN 转换，和浏览器 Blob origin
    // 一样采用 ASCII/punycode 名称。IPv6 字面量不经过 IDN 转换。
    auto length = IdnToAscii(0, host.data(), static_cast<int>(host.size()), nullptr, 0);
    if (!length) throw std::runtime_error("PORTAL_HOST_INVALID");
    std::wstring ascii(length, L'\0');
    if (!IdnToAscii(0, host.data(), static_cast<int>(host.size()), ascii.data(), length)) throw std::runtime_error("PORTAL_HOST_INVALID");
    host = std::move(ascii);
  }
  std::transform(host.begin(), host.end(), host.begin(), [](wchar_t c) {return static_cast<wchar_t>(towlower(c));});
  if (host.find(L':') != std::wstring::npos && host.front() != L'[') host = L"[" + host + L"]";
  auto origin = std::wstring(uri.SchemeName()) + L"://" + host;
  auto port = uri.Port();
  if (port != (scheme == L"https" ? 443 : 80)) origin += L":" + std::to_wstring(port);
  std::wstring path(uri.Path()); if (path.empty()) path = L"/";
  if (base) while (path.size() > 1 && path.back() == L'/') path.pop_back();
  return {base ? origin + (path == L"/" ? L"" : path) : std::wstring(uri.AbsoluteCanonicalUri()), origin, path};
}
bool Within(Portal const& portal, Site const& site) {
  return portal.origin == site.origin && (portal.prefix == L"/" || site.path == portal.prefix || site.path.rfind(portal.prefix + L"/", 0) == 0);
}
std::wstring ResourceUrl(Portal const& portal, std::wstring const& target) {
  auto site = ParseSite(target, false);
  if (portal.prefix == L"/" || site.origin != portal.origin || Within(portal, site)) return target;
  if (site.path.rfind(L"/assets/", 0) != 0 && site.path.rfind(L"/images/", 0) != 0 && site.path.rfind(L"/api/", 0) != 0 && site.path != L"/favicon.png") return target;
  winrt::Windows::Foundation::Uri original(target); return site.origin + portal.prefix + site.path + std::wstring(original.Query());
}
bool IsCheckoutHandoff(Portal const& portal, std::wstring const& target) {
  auto site = ParseSite(target, false); winrt::Windows::Foundation::Uri uri(target);
  if (!Within(portal, site) || !uri.Query().empty() || !uri.Fragment().empty()) return false;
  auto prefix = (portal.prefix == L"/" ? L"" : portal.prefix) + std::wstring(L"/api/guest/client-checkout/");
  if (site.path.rfind(prefix, 0) != 0) return false;
  auto ticket = site.path.substr(prefix.size());
  return ticket.size() == 64 && std::all_of(ticket.begin(), ticket.end(), [](wchar_t c) {return (c >= L'a' && c <= L'f') || (c >= L'0' && c <= L'9');});
}
std::wstring PublicUrl(std::wstring const& value) {
  try {auto site = ParseSite(value, false); return site.origin + site.path;} catch (...) {return {};}
}
std::wstring DirectoryKey(std::wstring const& profile, std::wstring const& url) {
  auto bytes = winrt::to_string(profile + L"\n" + url);
  HCRYPTPROV provider{}; HCRYPTHASH hash{};
  if (!CryptAcquireContextW(&provider, nullptr, nullptr, PROV_RSA_AES, CRYPT_VERIFYCONTEXT)) throw std::runtime_error("PORTAL_HASH_FAILED");
  struct Release {HCRYPTPROV provider; HCRYPTHASH& hash; ~Release() {if (hash) CryptDestroyHash(hash); CryptReleaseContext(provider, 0);}} release{provider, hash};
  if (!CryptCreateHash(provider, CALG_SHA_256, 0, 0, &hash) || !CryptHashData(hash, reinterpret_cast<BYTE const*>(bytes.data()), static_cast<DWORD>(bytes.size()), 0)) throw std::runtime_error("PORTAL_HASH_FAILED");
  BYTE digest[32]{}; DWORD length = sizeof(digest); if (!CryptGetHashParam(hash, HP_HASHVAL, digest, &length, 0) || length != 32) throw std::runtime_error("PORTAL_HASH_FAILED");
  constexpr wchar_t hex[] = L"0123456789abcdef"; std::wstring result;
  for (auto byte : digest) {result += hex[byte >> 4]; result += hex[byte & 15];} return result;
}
std::filesystem::path DataFolder(std::wstring const& profile, std::wstring const& baseUrl) {
  std::filesystem::path root;
#ifdef NODEX_NATIVE_TESTS
  if (!testDirectory.empty()) root = testDirectory;
  else
#endif
  root = NodexRuntimePaths::DataDirectory();
  for (auto const& path : {root / L"portal", root / L"portal" / DirectoryKey(profile, baseUrl)}) {
    std::filesystem::create_directories(path);
    auto attributes = GetFileAttributesW(path.c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES || !(attributes & FILE_ATTRIBUTE_DIRECTORY) || (attributes & FILE_ATTRIBUTE_REPARSE_POINT)) throw std::runtime_error("PORTAL_DIRECTORY_INVALID");
  }
  return root / L"portal" / DirectoryKey(profile, baseUrl);
}
RECT Bounds(json::JsonObject const& data) {
  auto value = data.GetNamedObject(L"bounds"); auto dpi = GetDpiForWindow(owner); RECT result{};
  auto coordinate = [&](wchar_t const* key) {
    auto number = value.GetNamedNumber(key);
    if (!std::isfinite(number) || number < 0 || number > 32768) throw std::runtime_error("PORTAL_BOUNDS_INVALID");
    return static_cast<LONG>(std::lround(number * dpi / 96));
  };
  result.left = coordinate(L"x"); result.top = coordinate(L"y"); result.right = result.left + coordinate(L"width"); result.bottom = result.top + coordinate(L"height");
  RECT client{}, clipped{}; if (!GetClientRect(owner, &client) || !IntersectRect(&clipped, &result, &client) || clipped.right <= clipped.left || clipped.bottom <= clipped.top) throw std::runtime_error("PORTAL_BOUNDS_INVALID");
  return clipped;
}
void Close(std::shared_ptr<Portal> const& value) {
  if (!value || value->closed) return;
  value->closed = true;
  if (value->controller) {value->controller->put_IsVisible(FALSE); value->controller->Close();}
  value->view = nullptr; value->controller = nullptr; value->environment = nullptr;
  if (value->container) {DestroyWindow(value->container); value->container = nullptr;}
}
void Layout(std::shared_ptr<Portal> const& value) {
  if (!IsCurrent(value) || !value->container) return;
  auto rect = value->bounds;
  if (compositionBridge) {
    auto window = winrt::Microsoft::UI::GetWindowFromWindowId(compositionBridge.WindowId());
    SetWindowLongPtrW(window, GWL_STYLE, GetWindowLongPtrW(window, GWL_STYLE) | WS_CLIPSIBLINGS);
    compositionBridge.MoveInZOrderBelow(winrt::Microsoft::UI::GetWindowIdFromWindow(value->container));
  }
  SetWindowPos(value->container, HWND_TOP, rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top,
    SWP_NOACTIVATE | (value->visible ? SWP_SHOWWINDOW : SWP_HIDEWINDOW));
  if (value->controller) {
    RECT client{}; GetClientRect(value->container, &client); value->controller->put_Bounds(client);
    value->controller->put_IsVisible(value->visible); value->controller->NotifyParentWindowPositionChanged();
  }
}
void Theme(std::shared_ptr<Portal> const& value) {
  if (!value->controller || !value->view) return;
  if (auto controller = value->controller.try_as<ICoreWebView2Controller2>()) controller->put_DefaultBackgroundColor(value->dark ? COREWEBVIEW2_COLOR{255, 9, 9, 10} : COREWEBVIEW2_COLOR{255, 255, 255, 255});
  if (auto web = value->view.try_as<ICoreWebView2_13>()) {winrt::com_ptr<ICoreWebView2Profile> profile; if (SUCCEEDED(web->get_Profile(profile.put()))) profile->put_PreferredColorScheme(value->dark ? COREWEBVIEW2_PREFERRED_COLOR_SCHEME_DARK : COREWEBVIEW2_PREFERRED_COLOR_SCHEME_LIGHT);}
}
std::wstring DocumentThemeScript(Portal const& value, wchar_t const* scheme) {
  // 文档脚本也会在 iframe 中执行，只把主题同步到当前订阅的顶层同源页面。
  auto origin = json::JsonValue::CreateStringValue(value.origin).Stringify();
  return L"(() => { if (window !== window.top || location.origin !== " + std::wstring(origin) +
    L") return; const scheme = " + scheme +
    L"; if (window.__NODEX_COLOR_SCHEME__ === scheme) return; window.__NODEX_COLOR_SCHEME__ = scheme;"
    L" window.dispatchEvent(new Event('nodex-color-scheme')); })();";
}
void UpdateDocumentTheme(Portal const& value) {
  auto script = DocumentThemeScript(value, value.dark ? L"'dark'" : L"'light'");
  value.view->ExecuteScript(script.c_str(), Callback<ICoreWebView2ExecuteScriptCompletedHandler>(
    [](HRESULT, LPCWSTR) -> HRESULT {return S_OK;}).Get());
}
void External(std::shared_ptr<Portal> const& value, std::wstring const& target, bool user) {
  if (!IsCurrent(value)) return;
  bool import = NodexIsImportLink(target);
  if (!import) {try {ParseSite(target, false);} catch (...) {return;}}
  // 异步付款跳转通常没有浏览器手势，需通过“在浏览器继续”按钮确认。
  value->externalUrl = import ? target : ResourceUrl(*value, target);
  value->externalKind = import ? L"import" : L"browser";
  // 包括用户手势在内也只呈现继续按钮；网页不能自行唤起外部程序或付款页。
  (void)user;
}
json::JsonObject Snapshot(std::shared_ptr<Portal> const& value) {
  json::JsonObject data; data.SetNamedValue(L"session", json::JsonValue::CreateStringValue(value->session));
  data.SetNamedValue(L"url", json::JsonValue::CreateStringValue(PublicUrl(value->url)));
  data.SetNamedValue(L"title", json::JsonValue::CreateStringValue(value->title));
  data.SetNamedValue(L"loading", json::JsonValue::CreateBooleanValue(value->loading));
    BOOL back{}, forward{}; if (value->view) {value->view->get_CanGoBack(&back); value->view->get_CanGoForward(&forward);}
  data.SetNamedValue(L"canGoBack", json::JsonValue::CreateBooleanValue(back)); data.SetNamedValue(L"canGoForward", json::JsonValue::CreateBooleanValue(forward));
  if (!value->error.empty()) data.SetNamedValue(L"error", json::JsonValue::CreateStringValue(value->error));
  if (!value->externalUrl.empty()) data.SetNamedValue(L"externalUrl", json::JsonValue::CreateStringValue(value->externalUrl));
  if (!value->externalUrl.empty()) data.SetNamedValue(L"externalKind", json::JsonValue::CreateStringValue(value->externalKind));
#ifdef NODEX_NATIVE_TESTS
  if (value->view) {
    winrt::com_ptr<ICoreWebView2Settings> settings; value->view->get_Settings(settings.put()); BOOL messages{}, objects{}, tools{};
    settings->get_IsWebMessageEnabled(&messages); settings->get_AreHostObjectsAllowed(&objects); settings->get_AreDevToolsEnabled(&tools);
    json::JsonObject policy; policy.SetNamedValue(L"messages", json::JsonValue::CreateBooleanValue(messages)); policy.SetNamedValue(L"objects", json::JsonValue::CreateBooleanValue(objects)); policy.SetNamedValue(L"devTools", json::JsonValue::CreateBooleanValue(tools));
    BOOL visible{}; if (value->controller) value->controller->get_IsVisible(&visible); policy.SetNamedValue(L"visible", json::JsonValue::CreateBooleanValue(visible)); policy.SetNamedValue(L"downloads", json::JsonValue::CreateNumberValue(value->downloads)); data.SetNamedValue(L"testPolicy", policy);
  }
#endif
  return data;
}
void Ready(std::shared_ptr<Portal> const& value) {
  auto weak = std::weak_ptr<Portal>(value); EventRegistrationToken token{};
  winrt::com_ptr<ICoreWebView2Settings> settings; winrt::check_hresult(value->view->get_Settings(settings.put()));
  settings->put_IsWebMessageEnabled(FALSE); settings->put_AreHostObjectsAllowed(FALSE); settings->put_AreDevToolsEnabled(FALSE);
  // 在首个页面导航前设置整个 WebView 的 UA，让页面和站内子请求使用同一个值。
  if (!value->userAgent.empty()) {
    auto settings2 = settings.as<ICoreWebView2Settings2>();
    winrt::check_hresult(settings2->put_UserAgent(value->userAgent.c_str()));
  }
  // 同源部署 prefix 只修正本站明确的绝对资源路径。只改 URI，保持方法、请求体、
  // 认证头与查询参数原样；不是网络代理，也不能把第三方请求转发到本站。
  winrt::check_hresult(value->view->AddWebResourceRequestedFilter(L"*", COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL));
  winrt::check_hresult(value->view->add_WebResourceRequested(Callback<ICoreWebView2WebResourceRequestedEventHandler>([weak](ICoreWebView2*, ICoreWebView2WebResourceRequestedEventArgs* args) -> HRESULT {
    auto value = weak.lock(); if (!IsCurrent(value) || value->prefix == L"/") return S_OK;
    try {
      winrt::com_ptr<ICoreWebView2WebResourceRequest> request; winrt::check_hresult(args->get_Request(request.put())); LPWSTR text{};
      request->get_Uri(&text); std::wstring target(text ? text : L""); CoTaskMemFree(text); auto next = ResourceUrl(*value, target);
      if (next != target) request->put_Uri(next.c_str());
    } catch (...) { /* 不能解析的资源留给浏览器失败，不扩大可重写地址范围。 */ }
    return S_OK;
  }).Get(), &token));
  // 网页仅通过站点登录，宿主不提供消息桥、Cookie 读取或凭据注入接口。
  value->view->add_NavigationStarting(Callback<ICoreWebView2NavigationStartingEventHandler>([weak](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) -> HRESULT {
    auto value = weak.lock(); if (!IsCurrent(value)) {args->put_Cancel(TRUE); return S_OK;}
    LPWSTR text{}; args->get_Uri(&text); std::wstring target(text ? text : L""); CoTaskMemFree(text);
    if (NodexIsImportLink(target)) {args->put_Cancel(TRUE); External(value, target, false); return S_OK;}
    // 站内页面生成的 Blob 用于附件下载。它没有任何本机文件权限，不当作 HTTP
    // 站点导航或外部协议执行；仅允许已加载页面所属的同源 Blob。
    if (value->hasDocument && target.rfind(L"blob:" + value->origin + L"/", 0) == 0) {value->downloadNavigation = true; args->get_NavigationId(&value->navigation); return S_OK;}
    try {
      auto effective = ResourceUrl(*value, target); auto site = ParseSite(effective, false);
      // 一次性支付交接由系统浏览器 GET，再由面板原样 POST 给网关；不能在本页执行
      // 后把跨站 POST 取消成仅 URL 的 GET，否则会丢失网关签名参数。
      if (IsCheckoutHandoff(*value, effective)) {args->put_Cancel(TRUE); External(value, effective, false); return S_OK;}
      if (!Within(*value, site)) {BOOL user{}; args->get_IsUserInitiated(&user); args->put_Cancel(TRUE); External(value, target, user != FALSE); return S_OK;}
      value->url = effective; value->loading = true; value->error.clear(); value->responseError = false; value->externalUrl.clear(); args->get_NavigationId(&value->navigation);
      auto path = site.path.substr(value->prefix == L"/" ? 0 : value->prefix.size()); value->downloadNavigation = path.rfind(L"/api/user/downloads/", 0) == 0 || path.rfind(L"/api/guest/assets/", 0) == 0;
    } catch (...) {args->put_Cancel(TRUE); Failed(value, L"用户中心阻止了不支持的网页地址。");}
    return S_OK;
  }).Get(), &token);
  value->view->add_NavigationCompleted(Callback<ICoreWebView2NavigationCompletedEventHandler>([weak](ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs* args) -> HRESULT {
    auto value = weak.lock(); if (!IsCurrent(value)) return S_OK;
    UINT64 id{}; args->get_NavigationId(&id); if (id != value->navigation) return S_OK;
    value->loading = false; BOOL success{}; args->get_IsSuccess(&success);
    COREWEBVIEW2_WEB_ERROR_STATUS error{}; args->get_WebErrorStatus(&error);
    // 浏览器下载、前进后退或新导航替换旧请求都会取消一个导航，并非页面访问错误。
    if (!success && error != COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED && value->externalUrl.empty() && !value->downloadNavigation) value->error = L"用户中心页面加载失败，请检查客户端通信地址、网络或站点证书后重试。";
    if (success && !value->responseError) {
      value->hasDocument = true;
      // 处理导航途中切换主题，以及旧运行库没有应用首屏颜色偏好的情况。
      UpdateDocumentTheme(*value);
    }
    return S_OK;
  }).Get(), &token);
  value->view->add_DocumentTitleChanged(Callback<ICoreWebView2DocumentTitleChangedEventHandler>([weak](ICoreWebView2* sender, IUnknown*) -> HRESULT {
    auto value = weak.lock(); if (!IsCurrent(value)) return S_OK;
    LPWSTR text{}; sender->get_DocumentTitle(&text); value->title = text ? text : L""; CoTaskMemFree(text);
    if (value->title.size() > 200) value->title.resize(200); return S_OK;
  }).Get(), &token);
  value->view->add_SourceChanged(Callback<ICoreWebView2SourceChangedEventHandler>([weak](ICoreWebView2* sender, ICoreWebView2SourceChangedEventArgs*) -> HRESULT {
    auto value = weak.lock(); if (!IsCurrent(value)) return S_OK;
    LPWSTR text{}; sender->get_Source(&text); std::wstring target(text ? text : L""); CoTaskMemFree(text);
    try {auto effective = ResourceUrl(*value, target); if (Within(*value, ParseSite(effective, false))) value->url = effective;} catch (...) {}
    return S_OK;
  }).Get(), &token);
  value->view->add_NewWindowRequested(Callback<ICoreWebView2NewWindowRequestedEventHandler>([weak](ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs* args) -> HRESULT {
    args->put_Handled(TRUE); auto value = weak.lock(); if (!IsCurrent(value)) return S_OK;
    LPWSTR text{}; BOOL user{}; args->get_Uri(&text); args->get_IsUserInitiated(&user); std::wstring target(text ? text : L""); CoTaskMemFree(text);
    try {
      bool scopedBlob = value->hasDocument && target.rfind(L"blob:" + value->origin + L"/", 0) == 0;
      auto effective = scopedBlob ? target : ResourceUrl(*value, target);
      if (!scopedBlob && IsCheckoutHandoff(*value, effective)) {External(value, effective, false); return S_OK;}
      if (scopedBlob || Within(*value, ParseSite(effective, false))) {
        // 站内 Markdown 等 _blank 链接继续当前隔离会话，不转系统浏览器丢登录态。
        // 在事件返回后再导航，避免嵌套 WebView2 回调产生重入。
        auto next = std::make_unique<NavigationJob>(NavigationJob{value, std::move(effective)});
        if (PostMessageW(owner, PortalNavigateMessage, 0, reinterpret_cast<LPARAM>(next.get()))) next.release();
        return S_OK;
      }
    } catch (...) { /* 特定客户端导入 URI 由下面的受控 pending 逻辑处理。 */ }
    External(value, target, user != FALSE); return S_OK;
  }).Get(), &token);
  value->view->add_ProcessFailed(Callback<ICoreWebView2ProcessFailedEventHandler>([weak](ICoreWebView2*, ICoreWebView2ProcessFailedEventArgs*) -> HRESULT {
    Failed(weak.lock(), L"用户中心浏览器进程已退出，请重新打开该订阅；代理连接不受影响。"); return S_OK;
  }).Get(), &token);
  // 通过 WebView2 下载事件识别 Content-Disposition 和 Blob 下载。
  if (auto web = value->view.try_as<ICoreWebView2_4>()) web->add_DownloadStarting(Callback<ICoreWebView2DownloadStartingEventHandler>([weak](ICoreWebView2*, ICoreWebView2DownloadStartingEventArgs* args) -> HRESULT {
    if (auto value = weak.lock(); IsCurrent(value)) {
      try {
        winrt::com_ptr<ICoreWebView2DownloadOperation> operation; args->get_DownloadOperation(operation.put()); LPWSTR text{}; operation->get_Uri(&text); std::wstring source(text ? text : L""); CoTaskMemFree(text);
        if (ResourceUrl(*value, source) == value->url) {value->downloadNavigation = true; value->loading = false; if (value->hasDocument && !value->responseError) value->error.clear();}
      } catch (...) { /* 非当前导航下载不能清除另一页面的真实错误。 */ }
#ifdef NODEX_NATIVE_TESTS
      ++value->downloads;
#endif
    }
#ifdef NODEX_NATIVE_TESTS
    // 夹具立即取消，验证能力但不向 Downloads 写任何文件；生产保留标准下载 UI。
    args->put_Cancel(TRUE); return S_OK;
#else
    (void)args; return S_OK;
#endif
  }).Get(), &token);
  if (auto web = value->view.try_as<ICoreWebView2_2>()) web->add_WebResourceResponseReceived(Callback<ICoreWebView2WebResourceResponseReceivedEventHandler>([weak](ICoreWebView2*, ICoreWebView2WebResourceResponseReceivedEventArgs* args) -> HRESULT {
    auto value = weak.lock(); if (!IsCurrent(value)) return S_OK;
    try {
      winrt::com_ptr<ICoreWebView2WebResourceRequest> request; winrt::check_hresult(args->get_Request(request.put())); LPWSTR text{};
      request->get_Uri(&text); std::wstring uri(text ? text : L""); CoTaskMemFree(text);
      if (uri != value->url) return S_OK;
      winrt::com_ptr<ICoreWebView2WebResourceResponseView> response; winrt::check_hresult(args->get_Response(response.put())); int status{}; response->get_StatusCode(&status);
      winrt::com_ptr<ICoreWebView2HttpResponseHeaders> headers; response->get_Headers(headers.put()); LPWSTR content{}; headers->GetHeader(L"Content-Type", &content); std::wstring type(content ? content : L""); CoTaskMemFree(content);
      std::transform(type.begin(), type.end(), type.begin(), [](wchar_t c) {return static_cast<wchar_t>(towlower(c));});
      if (status >= 400 || (!value->hasDocument && status >= 200 && status < 300 && type.find(L"text/html") == std::wstring::npos && type.find(L"application/xhtml+xml") == std::wstring::npos)) {
        value->responseError = true; Failed(value, L"客户端通信地址未提供用户中心网页，请在面板配置能访问用户中心的完整站点地址。");
      }
    } catch (...) { /* 部分缓存响应无 Content-Type，不能据此将正常页面误判成失败。 */ }
    return S_OK;
  }).Get(), &token);
  // 下载使用 WebView2 自带的受控保存界面，既不代写任意路径，也不自动执行附件。
  Theme(value);
  Layout(value);
  // 首次导航等待文档脚本注册完成，让页面读取主题时已经能取得客户端设置。
  auto script = DocumentThemeScript(*value, L"matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'");
  auto registered = value->view->AddScriptToExecuteOnDocumentCreated(script.c_str(),
    Callback<ICoreWebView2AddScriptToExecuteOnDocumentCreatedCompletedHandler>([weak](HRESULT, LPCWSTR) -> HRESULT {
      if (auto value = weak.lock(); IsCurrent(value) && FAILED(value->view->Navigate(value->url.c_str()))) {
        Failed(value, L"用户中心页面加载失败，请重试。");
      }
      return S_OK;
    }).Get());
  if (FAILED(registered)) winrt::check_hresult(value->view->Navigate(value->url.c_str()));
}
LRESULT CALLBACK ContainerProcedure(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
  if (message == WM_ERASEBKGND) return 1;
  if (message == WM_PAINT) {PAINTSTRUCT paint{}; auto dc = BeginPaint(window, &paint); RECT rect{}; GetClientRect(window, &rect); auto brush = CreateSolidBrush(current && current->dark ? RGB(9, 9, 10) : RGB(255, 255, 255)); FillRect(dc, &rect, brush); DeleteObject(brush); EndPaint(window, &paint); return 0;}
  return DefWindowProcW(window, message, wParam, lParam);
}
std::string Execute(std::string const& method, std::string const& payload) {
  auto data = json::JsonObject::Parse(winrt::to_hstring(payload)); auto session = Id(data, L"session");
  if (method == "portal.close") {bool matched = current && current->session == session; if (matched) {Close(current); current.reset();} json::JsonObject result; result.SetNamedValue(L"session", json::JsonValue::CreateStringValue(session)); result.SetNamedValue(L"closed", json::JsonValue::CreateBooleanValue(matched)); return Result(result);}
  if (method == "portal.open") {
    auto profile = Id(data, L"profileId"); auto site = ParseSite(std::wstring(data.GetNamedString(L"baseUrl")), true); auto target = ParseSite(std::wstring(data.GetNamedString(L"url")), false);
    auto value = std::make_shared<Portal>(); value->session = session; value->baseUrl = site.canonical; value->origin = site.origin; value->prefix = site.path;
    if (data.HasKey(L"userAgent")) {
      auto agent = data.GetNamedValue(L"userAgent");
      if (agent.ValueType() != json::JsonValueType::String) return Error(L"PORTAL_USER_AGENT_INVALID", L"订阅 User-Agent 无效。");
      value->userAgent = agent.GetString();
      if (value->userAgent.empty() || value->userAgent.size() > 512 ||
          std::any_of(value->userAgent.begin(), value->userAgent.end(), [](wchar_t c) {return c < 32 || c > 126;})) {
        return Error(L"PORTAL_USER_AGENT_INVALID", L"订阅 User-Agent 必须使用可打印的 ASCII 字符，最多 512 字符。");
      }
    }
    if (!Within(*value, target)) return Error(L"PORTAL_URL_INVALID", L"用户中心地址必须位于该订阅的客户端通信地址范围内。");
    value->url = target.canonical; value->bounds = Bounds(data); value->dark = data.GetNamedBoolean(L"dark", false); value->visible = data.GetNamedBoolean(L"visible", true);
    // WebView2 的环境或企业策略可能覆盖 userdata 参数。
    // 实际数据目录与订阅分区不符时拒绝加载，防止账户数据混用。
    if (GetEnvironmentVariableW(L"WEBVIEW2_USER_DATA_FOLDER", nullptr, 0) != 0) return Error(L"PORTAL_DATA_ISOLATION", L"系统设置覆盖了 WebView2 数据目录，无法保证订阅账户隔离；请移除 WEBVIEW2_USER_DATA_FOLDER 后重新打开。");
    auto directory = DataFolder(profile, site.canonical); // 新参数完整校验后才替换旧网页会话。
    value->dataDirectory = directory;
    value->container = CreateWindowExW(0, PortalClass, L"", WS_CHILD | WS_CLIPSIBLINGS | WS_CLIPCHILDREN, 0, 0, 1, 1, owner, nullptr, GetModuleHandleW(nullptr), nullptr);
    if (!value->container) return Error(L"PORTAL_UNAVAILABLE", L"无法建立用户中心显示区域。");
    Close(current); current = value; Layout(value);
  // 由 WebView2 读取 Windows 系统代理，页面、接口与静态资源使用同一代理策略，并遵循 PAC 与绕过规则。
  auto result = CreateCoreWebView2EnvironmentWithOptions(nullptr, directory.c_str(), nullptr, Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>([value](HRESULT status, ICoreWebView2Environment* environment) -> HRESULT {
      if (!IsCurrent(value)) return S_OK;
      if (FAILED(status) || !environment) {Failed(value, L"无法加载 Microsoft Edge WebView2 Runtime，请安装或修复该运行库后重试。"); return S_OK;}
      value->environment.copy_from(environment);
      auto environment7 = value->environment.try_as<ICoreWebView2Environment7>(); LPWSTR actual{};
      if (!environment7 || FAILED(environment7->get_UserDataFolder(&actual))) {Failed(value, L"当前 WebView2 Runtime 无法验证账户数据隔离，请更新运行库后重试。"); return S_OK;}
      std::filesystem::path actualDirectory(actual ? actual : L""); CoTaskMemFree(actual); std::error_code error;
      if (actualDirectory.empty() || !std::filesystem::equivalent(actualDirectory, value->dataDirectory, error) || error) {Failed(value, L"WebView2 数据目录被系统策略覆盖，已停止加载以防止订阅账户混用。"); value->environment = nullptr; return S_OK;}
      auto started = environment->CreateCoreWebView2Controller(value->container, Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>([value](HRESULT status, ICoreWebView2Controller* controller) -> HRESULT {
        if (!IsCurrent(value)) {if (controller) controller->Close(); return S_OK;}
        if (FAILED(status) || !controller) {Failed(value, L"用户中心浏览器初始化失败，请重新打开该订阅。"); return S_OK;}
        try {value->controller.copy_from(controller); winrt::check_hresult(controller->get_CoreWebView2(value->view.put())); Ready(value);} catch (...) {Failed(value, L"用户中心浏览器初始化失败，请重新打开该订阅。");}
        return S_OK;
      }).Get());
      if (FAILED(started)) Failed(value, L"无法建立用户中心浏览器，请重新打开该订阅。"); return S_OK;
    }).Get());
    if (FAILED(result)) Failed(value, L"无法加载 Microsoft Edge WebView2 Runtime，请安装或修复该运行库后重试。");
    return Result(Snapshot(value));
  }
  if (!current || current->closed || current->session != session) return Error(L"PORTAL_SESSION_CHANGED", L"用户中心会话已结束，请重新打开该订阅。");
  if (method == "portal.update") {
    auto action = data.GetNamedString(L"action", L"");
    if (action != L"" && action != L"reload" && action != L"back" && action != L"forward") return Error(L"PORTAL_ACTION_INVALID", L"不支持此用户中心操作。");
    // 校验完整候选后再一次性更新，错误参数不能只执行一半的显隐或布局操作。
    auto bounds = data.HasKey(L"bounds") ? Bounds(data) : current->bounds;
    auto dark = data.GetNamedBoolean(L"dark", current->dark), visible = data.GetNamedBoolean(L"visible", current->visible);
    auto themeChanged = current->dark != dark;
    current->bounds = bounds; current->dark = dark; current->visible = visible;
    if (themeChanged) {
      Theme(current);
      if (current->hasDocument && current->view) UpdateDocumentTheme(*current);
    }
    Layout(current);
    if (!action.empty() && current->view) {current->error.clear(); current->externalUrl.clear(); if (action == L"reload") current->view->Reload(); else if (action == L"back") current->view->GoBack(); else current->view->GoForward();}
  } else if (method != "portal.read") return Error(L"UNSUPPORTED_METHOD", L"不支持此用户中心操作。");
  return Result(Snapshot(current));
}
LRESULT CALLBACK ParentProcedure(HWND window, UINT message, WPARAM wParam, LPARAM lParam, UINT_PTR, DWORD_PTR) {
  if (message == PortalNavigateMessage) {
    std::unique_ptr<NavigationJob> job(reinterpret_cast<NavigationJob*>(lParam)); auto value = job->portal.lock();
    if (IsCurrent(value) && value->view) value->view->Navigate(job->target.c_str()); return 0;
  }
  if (message == PortalMessage) {
    std::unique_ptr<std::shared_ptr<Job>> retained(reinterpret_cast<std::shared_ptr<Job>*>(lParam)); auto job = *retained;
    if (!job->cancelled) {try {job->completion.set_value(Execute(job->method, job->payload));} catch (...) {job->completion.set_value(Error(L"PORTAL_INVALID", L"用户中心地址、会话或显示区域无效，请重新打开该订阅。"));}} return 0;
  }
#ifdef NODEX_NATIVE_TESTS
  if (message == PortalScriptMessage) {
    std::unique_ptr<std::shared_ptr<ScriptJob>> retained(reinterpret_cast<std::shared_ptr<ScriptJob>*>(lParam)); auto job = *retained;
    if (!current || !current->view) {job->completion.set_value("null"); return 0;}
    auto result = current->view->ExecuteScript(job->script.c_str(), Callback<ICoreWebView2ExecuteScriptCompletedHandler>([job](HRESULT status, LPCWSTR value) -> HRESULT {job->completion.set_value(SUCCEEDED(status) && value ? winrt::to_string(value) : "null"); return S_OK;}).Get());
    if (FAILED(result)) job->completion.set_value("null"); return 0;
  }
#endif
  if ((message == WM_MOVE || message == WM_MOVING) && current && current->controller) current->controller->NotifyParentWindowPositionChanged();
  if (message == WM_DESTROY) {Close(current); current.reset(); compositionBridge = nullptr; owner = nullptr;}
  return DefSubclassProc(window, message, wParam, lParam);
}
}

void NodexPortalRegister(HWND window, winrt::Microsoft::UI::Content::DesktopChildSiteBridge const& bridge) {
  owner = window; compositionBridge = bridge;
  SetWindowLongPtrW(window, GWL_STYLE, GetWindowLongPtrW(window, GWL_STYLE) | WS_CLIPCHILDREN);
  WNDCLASSW type{}; type.lpfnWndProc = ContainerProcedure; type.hInstance = GetModuleHandleW(nullptr); type.lpszClassName = PortalClass; RegisterClassW(&type);
  SetWindowSubclass(window, ParentProcedure, 101, 0);
}
std::string NodexPortalCommand(std::string const& method, std::string const& payload) {
  if (!owner || !IsWindow(owner)) return Error(L"PORTAL_UNAVAILABLE", L"程序窗口尚未就绪。");
  if (method != "portal.open" && method != "portal.update" && method != "portal.read" && method != "portal.close") return Error(L"UNSUPPORTED_METHOD", L"不支持此用户中心操作。");
  auto job = std::make_shared<Job>(); job->method = method; job->payload = payload; auto future = job->completion.get_future(); auto retained = std::make_unique<std::shared_ptr<Job>>(job);
  if (!PostMessageW(owner, PortalMessage, 0, reinterpret_cast<LPARAM>(retained.get()))) return Error(L"PORTAL_UNAVAILABLE", L"无法向用户中心发送请求。"); retained.release();
  if (future.wait_for(std::chrono::seconds(10)) != std::future_status::ready) {job->cancelled = true; return Error(L"PORTAL_TIMEOUT", L"用户中心未响应，请稍后重试。");} return future.get();
}
#ifdef NODEX_NATIVE_TESTS
void NodexPortalTestDirectory(std::filesystem::path const& directory) {testDirectory = directory;}
std::wstring NodexPortalTestOrigin(std::wstring const& uri) {return ParseSite(uri, false).origin;}
std::string NodexPortalTestExecute(std::wstring const& script) {
  auto job = std::make_shared<ScriptJob>(); job->script = script; auto future = job->completion.get_future(); auto retained = std::make_unique<std::shared_ptr<ScriptJob>>(job);
  if (!PostMessageW(owner, PortalScriptMessage, 0, reinterpret_cast<LPARAM>(retained.get()))) throw std::runtime_error("test script post failed"); retained.release();
  if (future.wait_for(std::chrono::seconds(10)) != std::future_status::ready) throw std::runtime_error("test script timeout"); return future.get();
}
#endif
