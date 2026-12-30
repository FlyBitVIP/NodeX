#include "pch.h"
#include "NodexBridge.h"
#include "NodexWorkPool.h"
#include "NodexWindow.h"
#include "NodexCoreGate.h"
#include "NodexPipeClient.h"
#include "NodexEditor.h"
#include "NodexPortal.h"
#include "NodexRuntimePaths.h"
#include "NodexAppearance.h"
#include "NodexLinks.h"
#include "NodexLegacySettings.h"
#include "NodexConfigDirectory.h"
#include "NodexSecureRead.h"
#include "NodexInstallerTrust.h"
#include <psapi.h>
#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Foundation.h>
#include <shlobj.h>
#include <shellapi.h>
#include <shobjidl.h>
#include <sddl.h>
#include <wincrypt.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <shared_mutex>
#include <memory>
#include <string_view>
#include <thread>
#include <vector>

namespace {
namespace fs = std::filesystem;
std::mutex trayEmitterMutex;
std::weak_ptr<std::function<void(std::string)>> trayEmitter;
std::mutex windowRestoreEmitterMutex;
std::weak_ptr<std::function<void()>> windowRestoreEmitter, windowHiddenEmitter;
std::atomic_uint automaticInstallCount{};
namespace json = winrt::Windows::Data::Json;
using winrt::to_hstring;
using winrt::to_string;
constexpr size_t MaxBytes = 16 * 1024 * 1024;
constexpr size_t MaxBackupWireBytes = 48 * 1024 * 1024;
constexpr size_t MaxBackupImageBytes = 10 * 1024 * 1024;
std::mutex storageMutex;
std::mutex launchMutex;
// 普通 IPC 可以并发；权限交接期间阻止轮询误拉起一个新的普通核心。
NodexCoreGate coreGate;
std::atomic<uint64_t> sequence{0};

struct Handle {
  HANDLE value{INVALID_HANDLE_VALUE};
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
};

struct PendingElevation {
  std::shared_ptr<Handle> process;
  DWORD pid{};
  std::string originalState;
};
// 仅在 coreGate 独占期间设置或清除；超时子进程未结束时不允许发起新配置。
std::shared_ptr<PendingElevation> pendingElevation;

std::string Success(json::IJsonValue const& data = json::JsonValue::CreateNullValue()) {
  json::JsonObject value;
  value.SetNamedValue(L"ok", json::JsonValue::CreateBooleanValue(true));
  value.SetNamedValue(L"data", data);
  return to_string(value.Stringify());
}

std::string Failure(std::string const& code, std::string const& message, bool retryable = false) {
  json::JsonObject error;
  error.SetNamedValue(L"code", json::JsonValue::CreateStringValue(to_hstring(code)));
  error.SetNamedValue(L"message", json::JsonValue::CreateStringValue(to_hstring(message)));
  error.SetNamedValue(L"retryable", json::JsonValue::CreateBooleanValue(retryable));
  json::JsonObject value;
  value.SetNamedValue(L"ok", json::JsonValue::CreateBooleanValue(false));
  value.SetNamedValue(L"error", error);
  return to_string(value.Stringify());
}

// 旧目录仅作为迁移时的读取来源。
fs::path LegacyDataDirectory() {
  PWSTR local{};
  winrt::check_hresult(SHGetKnownFolderPath(FOLDERID_LocalAppData, KF_FLAG_CREATE, nullptr, &local));
  fs::path directory = fs::path(local) / L"nodex";
  CoTaskMemFree(local);
  return directory;
}

std::wstring CurrentUserSid() {
  Handle token;
  winrt::check_bool(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.value));
  DWORD size{};
  GetTokenInformation(token.value, TokenUser, nullptr, 0, &size);
  std::vector<BYTE> buffer(size);
  winrt::check_bool(GetTokenInformation(token.value, TokenUser, buffer.data(), size, &size));
  LPWSTR sid{};
  winrt::check_bool(ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(buffer.data())->User.Sid, &sid));
  std::wstring value(sid);
  LocalFree(sid);
  return value;
}

fs::path ExecutableDirectory();
fs::path DataDirectory() {
  static fs::path directory = NodexRuntimePaths::DataDirectory();
  return directory;
}

std::wstring PipeName() {
  return L"\\\\.\\pipe\\nodex-" + CurrentUserSid();
}

fs::path ExecutableDirectory() {
  std::wstring file(32768, L'\0');
  auto size = GetModuleFileNameW(nullptr, file.data(), static_cast<DWORD>(file.size()));
  winrt::check_bool(size != 0 && size < file.size());
  file.resize(size);
  return fs::path(file).parent_path();
}

fs::path CoreExecutable() {
  fs::path folder = NodexRuntimePaths::InstallationRoot(ExecutableDirectory());
  fs::path executable = NodexRuntimePaths::CoreExecutable(folder);
  if (!fs::is_regular_file(executable)) {
    for (auto parent = folder; !parent.empty(); parent = parent.parent_path()) {
      auto candidate = NodexRuntimePaths::CoreExecutable(parent / L"dist" / L"windows-amd64");
      if (fs::is_regular_file(candidate)) { executable = candidate; break; }
      if (parent == parent.root_path()) break;
    }
  }
  return executable;
}

bool LaunchCore(bool allowDuringExit) {
  std::lock_guard<std::mutex> lock(launchMutex);
  if (coreGate.IsExiting() && !allowDuringExit) return false;
  if (WaitNamedPipeW(PipeName().c_str(), 25)) return true;
  bool noPreviousPipe = GetLastError() == ERROR_FILE_NOT_FOUND;
  auto executable = CoreExecutable();
  if (!fs::is_regular_file(executable)) return false;
  auto coreDirectory = DataDirectory() / L"core";
  fs::create_directories(coreDirectory);
  // 宿主仅迁移恢复凭据，Go 内核在恢复前验证系统代理归属。
  if (!NodexConfigDirectory::MigrateProxyRecovery(LegacyDataDirectory() / L"core", coreDirectory, noPreviousPipe)) return false;
  auto command = L"\"" + executable.wstring() + L"\" --data-dir \"" + coreDirectory.wstring() + L"\"";
  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  startup.dwFlags = STARTF_USESHOWWINDOW;
  startup.wShowWindow = SW_HIDE;
  PROCESS_INFORMATION process{};
  if (!CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, FALSE,
                      CREATE_NO_WINDOW, nullptr, executable.parent_path().c_str(), &startup, &process)) return false;
  CloseHandle(process.hThread);
  CloseHandle(process.hProcess);
  for (int attempt = 0; attempt < 50; ++attempt) {
    if (WaitNamedPipeW(PipeName().c_str(), 100)) return true;
    Sleep(100);
  }
  return false;
}

DWORD Transfer(HANDLE pipe, bool write, void* buffer, DWORD size, ULONGLONG deadline) {
  Handle event{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
  winrt::check_bool(event.value != nullptr);
  OVERLAPPED overlapped{};
  overlapped.hEvent = event.value;
  DWORD count{};
  BOOL done = write ? WriteFile(pipe, buffer, size, &count, &overlapped)
                    : ReadFile(pipe, buffer, size, &count, &overlapped);
  if (!done && GetLastError() == ERROR_IO_PENDING) {
    auto now = GetTickCount64();
    auto remaining = deadline > now ? deadline - now : 0;
    if (WaitForSingleObject(event.value, static_cast<DWORD>(remaining)) != WAIT_OBJECT_0) {
      CancelIoEx(pipe, &overlapped);
      GetOverlappedResult(pipe, &overlapped, &count, TRUE);
      throw std::runtime_error("IPC_TIMEOUT");
    }
    winrt::check_bool(GetOverlappedResult(pipe, &overlapped, &count, FALSE));
  } else if (!done) { winrt::throw_last_error(); }
  return count;
}

#if defined(NODEX_NATIVE_TESTS)
thread_local NodexTestCoreCall const* testCoreCall{};
#endif

bool WaitForExitedCore(HANDLE process, std::wstring const& pipeName) {
  if (process && process != INVALID_HANDLE_VALUE) return WaitForSingleObject(process, 5000) == WAIT_OBJECT_0;
  // 普通窗口可能无法获得管理员核心的进程句柄。已确认清理的情况下，等旧管道撤销后再关闭窗口。
  const auto deadline = GetTickCount64() + 5000;
  do {
    if (!WaitNamedPipeW(pipeName.c_str(), 50) && GetLastError() == ERROR_FILE_NOT_FOUND) return true;
    Sleep(20);
  } while (GetTickCount64() < deadline);
  return false;
}

std::string CoreCallRaw(std::string const& method, std::string const& payload, bool allowLaunch = true, bool allowLaunchDuringExit = true) {
#if defined(NODEX_NATIVE_TESTS)
  if (testCoreCall) return (*testCoreCall)(method, payload);
#endif
  auto pipeName = PipeName();
  const auto shutdown = method == "core.desktopExit";
  Handle pipe{NodexOpenCorePipe(pipeName, 2000)};
  if (pipe.value == INVALID_HANDLE_VALUE && GetLastError() == ERROR_FILE_NOT_FOUND) {
    // UI 可能在第一次 IPC 前退出。没有内核时无需再启动一个空实例覆盖此前记录。
    if (shutdown) return Success();
    if (allowLaunch) {
      if (!LaunchCore(allowLaunchDuringExit)) return Failure("CORE_UNAVAILABLE", "未找到或无法启动 Nodex 内核，请检查完整安装包。");
      pipe.value = NodexOpenCorePipe(pipeName, 2000);
    }
  }
  if (pipe.value == INVALID_HANDLE_VALUE) return Failure("CORE_UNAVAILABLE", "无法连接 Nodex 本机服务，请稍后重试。");
  Handle exitingProcess;
  ULONG exitPid{};
  if (shutdown && GetNamedPipeServerProcessId(pipe.value, &exitPid)) {
    // 用发送退出请求前取得的句柄等待确切的旧核心，不受进程号复用影响。
    exitingProcess.value = OpenProcess(SYNCHRONIZE, FALSE, exitPid);
  }
  json::JsonObject request;
  request.SetNamedValue(L"id", json::JsonValue::CreateNumberValue(static_cast<double>(++sequence)));
  request.SetNamedValue(L"method", json::JsonValue::CreateStringValue(to_hstring(method)));
  auto body = json::JsonObject::Parse(to_hstring(payload));
  request.SetNamedValue(L"payload", body);
  std::string encoded = to_string(request.Stringify()) + "\n";
  if (encoded.size() > MaxBytes) return Failure("REQUEST_TOO_LARGE", "请求内容超过安全限制。");
  ULONGLONG wait = !allowLaunch && !shutdown ? 2000 : method == "updates.download" ? 180000 : method == "host.restoreState" ? 90000 : method == "core.services" ? 70000 : 45000;
  if (allowLaunch && method == "core.subscriptionDownload") {
    // 下载预算由 Go 核心执行，额外预留 5 秒用于管道传输、解码和往返。
    auto requested = body.GetNamedValue(L"timeout", json::JsonValue::CreateNullValue());
    double timeout = requested.ValueType() == json::JsonValueType::Number ? requested.GetNumber() : 5000;
    wait = 5000 + (timeout >= 1 && timeout <= 2147483647 && std::floor(timeout) == timeout
                     ? static_cast<ULONGLONG>(timeout) : 5000);
  }
  ULONGLONG deadline = GetTickCount64() + wait;
  size_t offset{};
  while (offset < encoded.size()) {
    auto written = Transfer(pipe.value, true, encoded.data() + offset,
                             static_cast<DWORD>(encoded.size() - offset), deadline);
    if (!written) throw std::runtime_error("IPC_CLOSED");
    offset += written;
  }
  std::string reply;
  std::vector<char> chunk(4096);
  for (;;) {
    auto count = Transfer(pipe.value, false, chunk.data(), static_cast<DWORD>(chunk.size()), deadline);
    if (!count) throw std::runtime_error("IPC_CLOSED");
    // 只在新到达的管道分片内找帧结束符，避免反复扫描已接收的大订阅。
    auto end = static_cast<const char*>(std::memchr(chunk.data(), '\n', count));
    auto bytes = end ? static_cast<size_t>(end - chunk.data()) : count;
    if (bytes > MaxBytes - reply.size()) return Failure("RESPONSE_TOO_LARGE", "服务返回内容超过安全限制。");
    reply.append(chunk.data(), bytes);
    if (end) break;
    // 状态轮询和操作反馈通常只需一个小分片，大响应仍按 64 KiB 读取。
    if (count == chunk.size() && chunk.size() < 65536) chunk.resize(65536);
  }
  if (shutdown) {
    auto response = json::JsonObject::Parse(to_hstring(reply));
    if (response.GetNamedBoolean(L"ok", false)) {
      auto data = response.GetNamedObject(L"data");
      if (!data.GetNamedBoolean(L"stopped", false) || (exitPid && data.GetNamedNumber(L"pid", 0) != exitPid))
        return Failure("CORE_EXIT_PENDING", "未能确认当前内核已完成退出清理。");
      CloseHandle(pipe.value);
      pipe.value = INVALID_HANDLE_VALUE;
      if (!WaitForExitedCore(exitingProcess.value, pipeName))
        return Failure("CORE_EXIT_PENDING", "未能确认旧内核已退出，请稍后重试。");
    }
  }
  return reply;
}

DWORD CoreProcessId() {
  Handle pipe{CreateFileW(PipeName().c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr)};
  ULONG pid{};
  if (pipe.value == INVALID_HANDLE_VALUE || !GetNamedPipeServerProcessId(pipe.value, &pid)) return 0;
  return pid;
}

std::string DesktopCapabilities(std::string replyText) {
  // 只有核心快照具备 capabilities。日志、DNS、资源和诊断等大回复直接交给 JS
  // 解析，避免在宿主进程同时保留 UTF-8、UTF-16 和整棵 WinRT JSON 对象树。
  if (replyText.find("\"capabilities\"") == std::string::npos) return replyText;
  auto reply = json::JsonObject::Parse(to_hstring(replyText));
  auto data = reply.GetNamedValue(L"data", json::JsonValue::CreateNullValue());
  if (reply.GetNamedBoolean(L"ok", false) && data.ValueType() == json::JsonValueType::Object) {
    auto object = data.GetObject();
    if (object.HasKey(L"state") && object.HasKey(L"capabilities")) {
      auto capabilities = object.GetNamedObject(L"capabilities");
      bool requiresAuthorization = !capabilities.GetNamedBoolean(L"tun", false);
      capabilities.SetNamedValue(L"tun", json::JsonValue::CreateBooleanValue(true));
      capabilities.SetNamedValue(L"tunRequiresAuthorization", json::JsonValue::CreateBooleanValue(requiresAuthorization));
      capabilities.SetNamedValue(L"openLogsFolder", json::JsonValue::CreateBooleanValue(true));
      capabilities.SetNamedValue(L"backgroundImage", json::JsonValue::CreateBooleanValue(true));
      object.SetNamedValue(L"capabilities", capabilities);
      // UI 和 Go 内核分别上报各自进程的 RSS。
      PROCESS_MEMORY_COUNTERS memory{}; memory.cb = sizeof(memory);
      if (K32GetProcessMemoryInfo(GetCurrentProcess(), &memory, sizeof(memory)))
        object.SetNamedValue(L"applicationMemory", json::JsonValue::CreateNumberValue(static_cast<double>(memory.WorkingSetSize)));
      reply.SetNamedValue(L"data", object);
    }
  }
  return to_string(reply.Stringify());
}

std::string SnapshotWithoutLaunch() noexcept {
  try { return CoreCallRaw("core.snapshot", "{}", false); }
  catch (...) { return Failure("CORE_UNAVAILABLE", "核心尚未就绪。"); }
}

bool IsRunning(std::string const& replyText) {
  auto reply = json::JsonObject::Parse(to_hstring(replyText));
  return reply.GetNamedBoolean(L"ok", false) && reply.GetNamedObject(L"data").GetNamedString(L"state", L"") == L"running";
}

std::string RestoreOriginal(std::string const& originalState) {
  // 仅在没有运行中内核时恢复配置，避免覆盖其他会话。
  if (IsRunning(SnapshotWithoutLaunch())) return Failure("ELEVATION_FAILED", "虚拟网卡未能开启，原有代理仍在运行。");
  try {
    auto restored = json::JsonObject::Parse(to_hstring(CoreCallRaw("host.restoreState", originalState)));
    if (restored.GetNamedBoolean(L"ok", false)) return Failure("TUN_START_FAILED", "虚拟网卡未能开启，已恢复原代理连接。");
  } catch (...) { }
  return Failure("ELEVATION_RECOVERY_FAILED", "虚拟网卡启动失败，原配置恢复也未成功，请重新连接。");
}

std::string ResolvePendingElevation(bool stopping) {
  if (!pendingElevation) return {};
  if (WaitForSingleObject(pendingElevation->process->value, 0) == WAIT_OBJECT_0) {
    auto original = pendingElevation->originalState;
    pendingElevation.reset(); coreGate.SetPending(false);
    if (stopping) return {};
    return RestoreOriginal(original);
  }
  if (CoreProcessId() == pendingElevation->pid) {
    auto snapshot = json::JsonObject::Parse(to_hstring(SnapshotWithoutLaunch()));
    if (snapshot.GetNamedBoolean(L"ok", false)) {
      // 宿主只在交接流程结束后接受请求；能返回快照即已无迟到交接动作。
      auto original = pendingElevation->originalState;
      bool running = snapshot.GetNamedObject(L"data").GetNamedString(L"state", L"") == L"running";
      pendingElevation.reset(); coreGate.SetPending(false);
      if (!running && !stopping) return RestoreOriginal(original);
      return {};
    }
  }
  return Failure("ELEVATION_PENDING", "管理员核心仍在退出或恢复，请稍后重试；当前不会启动其他核心。");
}

std::string ElevateTun() {
  // 仅受保护宿主协议可导出凭据；此结果只保存在当前工作线程，不返回 JS、不落盘。
  auto exported = CoreCallRaw("host.exportState", "{}");
  auto original = json::JsonObject::Parse(to_hstring(exported));
  if (!original.GetNamedBoolean(L"ok", false)) return exported;
  auto originalState = to_string(original.GetNamedObject(L"data").Stringify());

  GUID nonce{};
  winrt::check_hresult(CoCreateGuid(&nonce));
  wchar_t guid[40]{};
  StringFromGUID2(nonce, guid, 40);
  // 提权握手和命名管道使用同一个完整的账户 SID。
  auto ownerSid = CurrentUserSid();
  auto eventName = L"Local\\nodex-uac-" + ownerSid + L"-" + guid;
  Handle ready{CreateEventW(nullptr, TRUE, FALSE, eventName.c_str())};
  if (!ready.value) return Failure("ELEVATION_FAILED", "无法准备管理员授权，当前连接保持原状。");
  auto abortName = eventName + L"-abort";
  Handle abort{CreateEventW(nullptr, TRUE, FALSE, abortName.c_str())};
  if (!abort.value) return Failure("ELEVATION_FAILED", "无法准备授权取消握手，当前连接保持原状。");
  auto executable = CoreExecutable();
  auto executableDirectory = executable.parent_path();
  auto directory = DataDirectory() / L"core";
  auto arguments = L"--enable-tun --owner-sid \"" + ownerSid + L"\" --ready-event \"" + eventName + L"\" --data-dir \"" + directory.wstring() + L"\"";
  SHELLEXECUTEINFOW execute{};
  execute.cbSize = sizeof(execute);
  execute.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
  const auto before = NodexBeforeElevation();
  execute.hwnd = before.owner;
  execute.lpVerb = L"runas";
  execute.lpFile = executable.c_str();
  execute.lpParameters = arguments.c_str();
  execute.lpDirectory = executableDirectory.c_str();
  execute.nShow = SW_HIDE;
  // 用户取消 UAC 授权时，当前内核保持运行。
  const auto launched = ShellExecuteExW(&execute);
  const auto launchError = launched ? ERROR_SUCCESS : GetLastError();
  NodexAfterElevation(before);
  if (!launched) {
    if (launchError == ERROR_CANCELLED) return Failure("ELEVATION_CANCELLED", "已取消管理员授权，原有连接继续运行。");
    return Failure("ELEVATION_FAILED", "无法请求管理员授权，原有连接继续运行。");
  }
  Handle process{execute.hProcess};
  if (!process.value || process.value == INVALID_HANDLE_VALUE) {
    // 无法追踪授权进程时立即撤销握手，不能留下可能迟到执行的交接。
    SetEvent(abort.value);
    return Failure("ELEVATION_FAILED", "未取得授权进程，已取消交接请求。");
  }
  HANDLE signals[] = {ready.value, process.value};
  auto waited = WaitForMultipleObjects(2, signals, FALSE, 120000);
  auto pid = GetProcessId(process.value);
  if (waited == WAIT_TIMEOUT || waited == WAIT_FAILED) {
    SetEvent(abort.value);
    WaitForSingleObject(process.value, 5000);
  }
  // ready 信号可能早于管道 Accept，探测期间只连接已有核心。
  auto probeDeadline = GetTickCount64() + 5000;
  for (int attempt = 0; attempt < 50 && GetTickCount64() < probeDeadline && WaitForSingleObject(process.value, 0) != WAIT_OBJECT_0; ++attempt) {
    if (CoreProcessId() != pid) { Sleep(100); continue; }
    auto replyText = SnapshotWithoutLaunch();
    auto reply = json::JsonObject::Parse(to_hstring(replyText));
    if (reply.GetNamedBoolean(L"ok", false)) {
      auto snapshot = reply.GetNamedObject(L"data");
      if (snapshot.GetNamedString(L"state", L"") == L"running") {
        if (snapshot.GetNamedBoolean(L"tun", false)) return replyText;
        auto reason = to_string(snapshot.GetNamedString(L"lastError", L"虚拟网卡未能启动，已恢复原代理连接。"));
        return Failure("TUN_START_FAILED", reason);
      }
      return RestoreOriginal(originalState);
    }
    Sleep(100);
  }
  if (WaitForSingleObject(process.value, 0) != WAIT_OBJECT_0) {
    // 保留精确子进程句柄。迟到动作结束前拒绝新配置，并允许后续状态读取恢复控制。
    auto retained = std::make_shared<Handle>(); retained->value = process.value; process.value = INVALID_HANDLE_VALUE;
    pendingElevation = std::make_shared<PendingElevation>(PendingElevation{retained, pid, originalState});
    coreGate.SetPending(true);
    return Failure("ELEVATION_PENDING", "管理员核心仍在退出或恢复，请稍后重试；原配置仍保存在内存中。");
  }
  return RestoreOriginal(originalState);
}

std::string CoreCall(std::string const& method, std::string const& payload) {
  bool enablingTun = false;
  bool allowTunElevation = false;
  if (method == "core.tun") {
    auto options = json::JsonObject::Parse(to_hstring(payload));
    enablingTun = options.GetNamedBoolean(L"enabled", false);
    allowTunElevation = options.GetNamedBoolean(L"allowElevation", false);
  }
  // 进度查询复用已运行的服务。启动新服务既拿不到正在下载的任务，也会拖慢轮询。
  const auto allowLaunch = method != "updates.progress";
  const auto changesNetwork = method == "core.start" || method == "core.stop" || method == "core.systemProxy"
      || method == "core.tun" || method == "core.lan" || method == "core.desktopResume" || method == "mitm.set";
  auto unavailable = [] { return Failure("DESKTOP_EXITING", "Nodex 正在退出，暂不接收内核请求。"); };
  return coreGate.RunRequest(changesNetwork, [&] {
    return coreGate.Run(enablingTun, [&]() -> std::string {
      if (!changesNetwork && coreGate.IsExiting()) return unavailable();
      if (!enablingTun) return DesktopCapabilities(CoreCallRaw(method, payload, allowLaunch, changesNetwork));
      auto currentText = CoreCallRaw("core.snapshot", "{}");
      auto current = json::JsonObject::Parse(to_hstring(currentText));
      if (!current.GetNamedBoolean(L"ok", false)) return currentText;
      auto capabilities = current.GetNamedObject(L"data").GetNamedObject(L"capabilities");
      if (capabilities.GetNamedBoolean(L"tun", false)) return DesktopCapabilities(CoreCallRaw(method, payload));
      // 当前宿主可能在客户端读到快照后更换。只有用户触发的操作可请求 Windows 授权。
      if (!allowTunElevation) return Failure("TUN_AUTHORIZATION_REQUIRED", "请在首页主动开启虚拟网卡并确认 Windows 授权。");
      return DesktopCapabilities(ElevateTun());
    }, [&] {
      if (!changesNetwork && coreGate.IsExiting()) return unavailable();
      return ResolvePendingElevation(method == "core.stop");
    });
  }, unavailable);
}

fs::path StoragePath(json::JsonObject const& payload, bool legacy = false) {
  auto key = to_string(payload.GetNamedString(L"key"));
  if (key.empty() || key.size() > 96 || key.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-") != std::string::npos)
    throw std::runtime_error("INVALID_STORAGE_KEY");
  auto folder = (legacy ? LegacyDataDirectory() : DataDirectory()) / L"secure";
  if (!legacy) fs::create_directories(folder);
  return folder / (to_hstring(key).c_str() + std::wstring(L".bin"));
}

std::string Storage(std::string const& method, json::JsonObject const& payload) {
  std::lock_guard<std::mutex> lock(storageMutex);
  try {
    auto file = StoragePath(payload);
    if (method == "storage.get" || method == "storage.recover") {
      auto legacy = fs::exists(file) ? file : StoragePath(payload, true);
      if (method == "storage.get") return Success(NodexSecureRead::Read(file, legacy, MaxBytes));
      auto archive = NodexSecureRead::Recover(file, legacy, payload.GetNamedValue(L"value"), MaxBytes);
      json::JsonObject result;
      result.SetNamedValue(L"backupPath", json::JsonValue::CreateStringValue(archive.wstring()));
      return Success(result);
    }
    NodexSecureRead::Write(file, payload.GetNamedValue(L"value"), MaxBytes);
    return Success();
  } catch (NodexSecureRead::Error const& error) {
    return Failure(error.code, error.what(), error.retryable);
  } catch (std::filesystem::filesystem_error const&) {
    const auto error = method == "storage.get" ? NodexSecureRead::ReadFailed()
      : method == "storage.recover" ? NodexSecureRead::RecoveryFailed() : NodexSecureRead::WriteFailed();
    return Failure(error.code, error.what(), error.retryable);
  }
}

// 对话框返回的路径由 Shell 分配。转换为独立路径后立即释放，异常退出也不会遗留缓冲区。
// 各类选择器的取消协议不同，仍由调用方在获取结果前处理。
fs::path SelectedFilePath(IFileDialog* dialog) {
  winrt::com_ptr<IShellItem> item;
  winrt::check_hresult(dialog->GetResult(item.put()));
  PWSTR selected{};
  winrt::check_hresult(item->GetDisplayName(SIGDN_FILESYSPATH, &selected));
  std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> ownedPath(selected, &CoTaskMemFree);
  return fs::path(ownedPath.get());
}

std::string PickFile(bool script) {
  winrt::com_ptr<IFileOpenDialog> dialog;
  winrt::check_hresult(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(dialog.put())));
  COMDLG_FILTERSPEC filters[] = {{L"订阅配置", L"*.yaml;*.yml;*.json;*.txt"}, {L"全部文件", L"*.*"}};
  if (script) filters[0] = {L"JavaScript", L"*.js;*.txt"};
  dialog->SetFileTypes(2, filters);
  dialog->SetTitle(script ? L"选择分流脚本" : L"导入 Nodex 订阅配置");
  HRESULT shown = dialog->Show(nullptr);
  if (shown == HRESULT_FROM_WIN32(ERROR_CANCELLED)) return Failure("CANCELLED", "已取消选择文件。");
  winrt::check_hresult(shown);
  const auto file = SelectedFilePath(dialog.get());
  if (fs::file_size(file) > (script ? 128 * 1024 : 10 * 1024 * 1024)) {
    return Failure("FILE_TOO_LARGE", script ? "分流脚本不能超过 128 KiB。" : "订阅文件不能超过 10 MiB。");
  }
  std::ifstream input(file, std::ios::binary);
  std::string text((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
  if (!input.eof() && input.fail()) throw std::runtime_error("FILE_READ_FAILED");
  json::JsonObject data;
  data.SetNamedValue(L"name", json::JsonValue::CreateStringValue(file.filename().wstring()));
  data.SetNamedValue(L"content", json::JsonValue::CreateStringValue(to_hstring(text)));
  return Success(data);
}

std::string BackupFile(std::string const& method, json::JsonObject const& payload) {
  auto exporting = method == "configBackup.exportFile";
  std::string content;
  if (exporting) {
    content = to_string(payload.GetNamedString(L"content", L""));
    if (content.empty() || content.size() > MaxBytes) {
      return Failure("BACKUP_SIZE", "配置备份必须是大小不超过 16 MiB 的 UTF-8 文本。");
    }
  }
  winrt::com_ptr<IFileDialog> dialog;
  if (exporting) {
    winrt::com_ptr<IFileSaveDialog> picker;
    winrt::check_hresult(CoCreateInstance(CLSID_FileSaveDialog, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(picker.put())));
    winrt::check_hresult(picker->SetFileName(L"config.nodex"));
    winrt::check_hresult(picker->SetDefaultExtension(L"nodex"));
    dialog = picker.as<IFileDialog>();
  } else {
    winrt::com_ptr<IFileOpenDialog> picker;
    winrt::check_hresult(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(picker.put())));
    dialog = picker.as<IFileDialog>();
  }
  COMDLG_FILTERSPEC filter{L"Nodex 配置", L"*.nodex"};
  winrt::check_hresult(dialog->SetFileTypes(1, &filter));
  winrt::check_hresult(dialog->SetTitle(exporting ? L"导出 Nodex 配置" : L"导入 Nodex 配置"));
  FILEOPENDIALOGOPTIONS options{};
  winrt::check_hresult(dialog->GetOptions(&options));
  options |= FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_DONTADDTORECENT;
  options |= exporting ? FOS_OVERWRITEPROMPT : FOS_FILEMUSTEXIST;
  winrt::check_hresult(dialog->SetOptions(options));
  auto shown = dialog->Show(NodexMainWindow());
  json::JsonObject result;
  if (shown == HRESULT_FROM_WIN32(ERROR_CANCELLED)) {
    result.SetNamedValue(L"cancelled", json::JsonValue::CreateBooleanValue(true));
    return Success(result);
  }
  winrt::check_hresult(shown);
  const auto file = SelectedFilePath(dialog.get());
  if (exporting) {
    // 先完整写入同目录的唯一临时文件，保存失败时保留目标原件。
    auto temp = file.parent_path() / (L".nodex-" + NodexAppearance::UniqueName() + L".tmp");
    struct RemoveTemp {fs::path file; ~RemoveTemp() {if (!file.empty()) DeleteFileW(file.c_str());}} cleanup;
    {
      Handle writer{CreateFileW(temp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr)};
      if (writer.value == INVALID_HANDLE_VALUE) return Failure("BACKUP_FILE_ERROR", "无法保存配置备份，请检查目标文件夹权限。");
      cleanup.file = temp;
      DWORD count{};
      if (!WriteFile(writer.value, content.data(), static_cast<DWORD>(content.size()), &count, nullptr) ||
          count != content.size() || !FlushFileBuffers(writer.value)) {
        return Failure("BACKUP_FILE_ERROR", "无法写入配置备份。");
      }
    }
    if (!MoveFileExW(temp.c_str(), file.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
      return Failure("BACKUP_FILE_ERROR", "无法保存配置备份，请检查目标文件夹权限。");
    }
    cleanup.file.clear();
    result.SetNamedValue(L"saved", json::JsonValue::CreateBooleanValue(true));
    return Success(result);
  }
  Handle reader{CreateFileW(file.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
  BY_HANDLE_FILE_INFORMATION info{};
  if (reader.value == INVALID_HANDLE_VALUE || GetFileType(reader.value) != FILE_TYPE_DISK ||
      !GetFileInformationByHandle(reader.value, &info) || info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) {
    return Failure("BACKUP_FILE_ERROR", "请选择可读取的普通配置备份文件。");
  }
  if (info.nFileSizeHigh || !info.nFileSizeLow || info.nFileSizeLow > MaxBytes) {
    return Failure("BACKUP_SIZE", "配置备份必须是大小不超过 16 MiB 的 UTF-8 文本。");
  }
  content.resize(info.nFileSizeLow);
  DWORD count{};
  if (!ReadFile(reader.value, content.data(), info.nFileSizeLow, &count, nullptr) || count != info.nFileSizeLow) {
    return Failure("BACKUP_FILE_ERROR", "无法读取选中的配置备份文件。");
  }
  if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, content.data(), static_cast<int>(content.size()), nullptr, 0)) {
    return Failure("BACKUP_ENCODING", "配置备份必须使用 UTF-8 编码。");
  }
  result.SetNamedValue(L"content", json::JsonValue::CreateStringValue(to_hstring(content)));
  return Success(result);
}

std::string BackupBackground(std::string const& method, json::JsonObject const& payload) {
  try {
    auto directory = DataDirectory() / L"appearance";
    json::JsonObject data;
    if (method == "configBackup.readBackground") {
      auto file = NodexAppearance::ManagedUriPath(payload.GetNamedString(L"uri").c_str());
      NodexAppearance::SafeDirectory(directory);
      if (!NodexAppearance::ManagedName(file.filename().wstring()) ||
          CompareStringOrdinal(file.parent_path().c_str(), -1, directory.lexically_normal().c_str(), -1, TRUE) != CSTR_EQUAL) {
        return Failure("BACKGROUND_URI_INVALID", "仅允许读取 Nodex 管理的背景图片。");
      }
      auto bytes = NodexAppearance::ReadImage(file, MaxBackupImageBytes, true);
      DWORD size{};
      constexpr DWORD base64Format = CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF;
      winrt::check_bool(CryptBinaryToStringA(bytes.data(), static_cast<DWORD>(bytes.size()), base64Format, nullptr, &size));
      std::string encoded(size, '\0');
      winrt::check_bool(CryptBinaryToStringA(bytes.data(), static_cast<DWORD>(bytes.size()), base64Format, encoded.data(), &size));
      encoded.resize(size);
      data.SetNamedValue(L"base64", json::JsonValue::CreateStringValue(to_hstring(encoded)));
      data.SetNamedValue(L"extension", json::JsonValue::CreateStringValue(L"png"));
    } else {
      auto encoded = to_string(payload.GetNamedString(L"base64"));
      auto extension = payload.GetNamedString(L"extension");
      if (encoded.empty() || encoded.size() > 4 * ((MaxBackupImageBytes + 2) / 3) ||
          (extension != L"png" && extension != L"jpg" && extension != L"webp")) {
        return Failure("BACKGROUND_INVALID", "配置备份中的背景图片无效或超过大小限制。");
      }
      DWORD size{};
      auto length = static_cast<DWORD>(encoded.size());
      constexpr DWORD base64Strict = CRYPT_STRING_BASE64 | CRYPT_STRING_STRICT;
      winrt::check_bool(CryptStringToBinaryA(encoded.data(), length, base64Strict, nullptr, &size, nullptr, nullptr));
      if (!size || size > MaxBackupImageBytes) return Failure("BACKGROUND_INVALID", "配置备份中的背景图片无效或超过大小限制。");
      std::vector<BYTE> bytes(size);
      winrt::check_bool(CryptStringToBinaryA(encoded.data(), length, base64Strict, bytes.data(), &size, nullptr, nullptr));
      auto name = std::wstring(payload.GetNamedString(L"name", L"背景图片")).substr(0, 200);
      auto image = NodexAppearance::ImportBytes(bytes, std::move(name), directory, extension == L"webp");
      data.SetNamedValue(L"uri", json::JsonValue::CreateStringValue(NodexAppearance::FileUri(image.file)));
      data.SetNamedValue(L"name", json::JsonValue::CreateStringValue(image.name));
    }
    return Success(data);
  } catch (std::runtime_error const& error) {
    if (std::string_view(error.what()) == "BACKGROUND_TOO_LARGE") return Failure("BACKGROUND_TOO_LARGE", "备份里的背景图片不能超过 10 MiB。");
    return Failure("BACKGROUND_INVALID", "无法读写备份里的背景图片，请检查图片格式和本机配置目录权限。");
  } catch (...) { return Failure("BACKGROUND_INVALID", "无法读写备份里的背景图片，请检查图片格式和本机配置目录权限。"); }
}

std::string PickBackgroundImage() {
  winrt::com_ptr<IFileOpenDialog> dialog;
  winrt::check_hresult(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(dialog.put())));
  COMDLG_FILTERSPEC filters[] = {{L"PNG / JPEG 图片", L"*.png;*.jpg;*.jpeg"}};
  dialog->SetFileTypes(1, filters);
  dialog->SetOptions(FOS_FORCEFILESYSTEM | FOS_FILEMUSTEXIST | FOS_PATHMUSTEXIST);
  dialog->SetTitle(L"选择 Nodex 背景图片");
  auto shown = dialog->Show(NodexMainWindow());
  if (shown == HRESULT_FROM_WIN32(ERROR_CANCELLED)) {
    json::JsonObject data;
    data.SetNamedValue(L"cancelled", json::JsonValue::CreateBooleanValue(true));
    return Success(data);
  }
  winrt::check_hresult(shown);
  const auto source = SelectedFilePath(dialog.get());
  try {
    auto image = NodexAppearance::Import(source, DataDirectory() / L"appearance");
    json::JsonObject data;
    data.SetNamedValue(L"uri", json::JsonValue::CreateStringValue(NodexAppearance::FileUri(image.file)));
    data.SetNamedValue(L"name", json::JsonValue::CreateStringValue(image.name));
    data.SetNamedValue(L"width", json::JsonValue::CreateNumberValue(image.width));
    data.SetNamedValue(L"height", json::JsonValue::CreateNumberValue(image.height));
    return Success(data);
  } catch (std::runtime_error const& error) {
    if (std::string_view(error.what()) == "BACKGROUND_TOO_LARGE") return Failure("BACKGROUND_TOO_LARGE", "背景图片不能超过 20 MiB。");
    if (std::string_view(error.what()) == "BACKGROUND_PIXELS_TOO_LARGE") return Failure("BACKGROUND_PIXELS_TOO_LARGE", "背景图片不能超过 4000 万像素。");
    if (std::string_view(error.what()) == "BACKGROUND_FORMAT_INVALID") return Failure("BACKGROUND_FORMAT_INVALID", "请选择有效的 PNG 或 JPEG 图片。");
    return Failure("BACKGROUND_SAVE_FAILED", "无法读取或保存背景图片，请检查文件和应用配置目录的操作权限。");
  } catch (winrt::hresult_error const&) {return Failure("BACKGROUND_IMAGE_INVALID", "图片无法解码或转换，请选择有效的 PNG 或 JPEG 图片。");}
}

std::string InstallUpdate(bool automatic) {
  auto replyText = CoreCall("updates.prepareInstall", "{}");
  auto reply = json::JsonObject::Parse(to_hstring(replyText));
  if (!reply.GetNamedBoolean(L"ok", false)) return replyText;
  auto data = reply.GetNamedObject(L"data");
  fs::path file(data.GetNamedString(L"path").c_str());
  auto parent = (DataDirectory() / L"core" / L"updates").lexically_normal();
  if (file.parent_path().lexically_normal() != parent || file.extension() != L".exe")
    return Failure("UPDATE_PATH_INVALID", "更新包不在受控暂存目录。");
  auto attributes = GetFileAttributesW(file.c_str());
  if (attributes == INVALID_FILE_ATTRIBUTES || (attributes & FILE_ATTRIBUTE_REPARSE_POINT))
    return Failure("UPDATE_PATH_INVALID", "更新包路径不安全。");
  // 持有禁止写入/替换的句柄，系统验签与创建安装进程使用同一份文件。
  Handle locked{CreateFileW(file.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr)};
  if (locked.value == INVALID_HANDLE_VALUE)
    return Failure("UPDATE_SIGNATURE_INVALID", "无法锁定更新包，当前版本保持运行。");
  // 锁定后再次验证哈希，避免校验与安装之间替换成同发布者的其他旧包。
  auto lockedReply = json::JsonObject::Parse(to_hstring(CoreCall("updates.prepareInstall", "{}")));
  if (!lockedReply.GetNamedBoolean(L"ok", false) || lockedReply.GetNamedObject(L"data").GetNamedString(L"path") != data.GetNamedString(L"path"))
    return Failure("UPDATE_SIGNATURE_INVALID", "安装前更新包完整性复核失败。");
  std::string signatureError;
  if (!nodex::windows_update::TrustedInstaller(file, data.GetNamedString(L"publisherIdentity").c_str(), locked.value, &signatureError))
    return Failure("UPDATE_SIGNATURE_INVALID", signatureError);
  // 安装器负责请求系统授权，后台更新通过退出状态报告错误。
  auto directory = file.parent_path();
  SHELLEXECUTEINFOW launch{sizeof(launch)};
  launch.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
  launch.lpVerb = L"open";
  launch.lpFile = file.c_str();
  launch.lpParameters = automatic
    ? L"/SP- /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /NODEXRELAUNCH"
    : L"/SP- /SILENT /NORESTART /NODEXRELAUNCH";
  launch.lpDirectory = directory.c_str();
  launch.nShow = automatic ? SW_HIDE : SW_SHOWNORMAL;
  struct ScopedAutomaticInstall {
    bool automatic;
    explicit ScopedAutomaticInstall(bool enabled) noexcept : automatic(enabled) {
      if (automatic) ++automaticInstallCount;
    }
    ~ScopedAutomaticInstall() { if (automatic) --automaticInstallCount; }
  } installation(automatic);
  if (!ShellExecuteExW(&launch)) {
    if (GetLastError() == ERROR_CANCELLED) return Failure("UPDATE_INSTALL_CANCELLED", "已取消更新所需的 Windows 管理员授权。");
    return Failure("UPDATE_INSTALL_FAILED", "无法启动安装器，当前版本保持运行。");
  }
  CloseHandle(locked.value);
  locked.value = INVALID_HANDLE_VALUE;
  // 更新成功时安装器会关闭旧进程。若在此前失败，让当前界面收到错误并允许重试。
  Handle installer{launch.hProcess};
  DWORD exitCode{};
  if (installer.value &&
      (WaitForSingleObject(installer.value, INFINITE) != WAIT_OBJECT_0 || !GetExitCodeProcess(installer.value, &exitCode) || exitCode != 0)) {
    return Failure("UPDATE_INSTALL_FAILED", "Windows 安装器未完成更新，请重试。");
  }
  json::JsonObject result;
  result.SetNamedValue(L"started", json::JsonValue::CreateBooleanValue(true));
  return Success(result);
}

std::string CopyClipboardText(json::JsonObject const& data) {
  auto text = data.GetNamedString(L"text", L"");
  if (text.empty() || text.size() > 65'536 || std::wstring_view(text).find(L'\0') != std::wstring_view::npos)
    return Failure("COPY_INVALID", "复制内容无效或过长。");
  auto window = NodexMainWindow();
  if (!window) return Failure("COPY_FAILED", "无法取得 Nodex 窗口，未能写入剪贴板。");

  // 复制整段 UTF-16 文本和结束符。只有写入成功才把内存所有权移交给系统。
  auto bytes = (static_cast<size_t>(text.size()) + 1) * sizeof(wchar_t);
  auto buffer = GlobalAlloc(GMEM_MOVEABLE, bytes);
  if (!buffer) return Failure("COPY_FAILED", "无法准备剪贴板内容。");
  auto destination = GlobalLock(buffer);
  if (!destination) {
    GlobalFree(buffer);
    return Failure("COPY_FAILED", "无法准备剪贴板内容。");
  }
  std::memcpy(destination, text.c_str(), bytes);
  GlobalUnlock(buffer);

  // 剪贴板可能短暂被其他窗口占用。在原生工作线程重试，界面仍可响应。
  bool copied = false;
  for (int attempt = 0; attempt < 5; ++attempt) {
    if (OpenClipboard(window)) {
      copied = EmptyClipboard() && SetClipboardData(CF_UNICODETEXT, buffer) != nullptr;
      CloseClipboard();
      break;
    }
    if (attempt < 4) std::this_thread::sleep_for(std::chrono::milliseconds(15));
  }
  if (!copied) {
    GlobalFree(buffer);
    return Failure("COPY_FAILED", "无法写入系统剪贴板，请重试。");
  }
  json::JsonObject result;
  result.SetNamedValue(L"copied", json::JsonValue::CreateBooleanValue(true));
  return Success(result);
}

// 通用转发放在宿主专用分支之后。安装更新、调试进程归属和退出流程需要宿主先处理。
bool CanForwardToCore(std::string_view method) noexcept {
  if (method.rfind("core.", 0) == 0 || method.rfind("updates.", 0) == 0) return true;
  static constexpr std::string_view methods[] = {
    "diagnostics.get", "logs.get", "logs.clear", "records.get",
    "settings.get", "settings.set", "settings.sync",
    "resources.list", "resources.update", "resources.prepareRule", "resources.ruleStatus", "resources.ruleContents",
    "startup.get", "startup.set",
    "traffic.get", "traffic.clear", "traffic.retention",
    "mitm.get", "mitm.configure", "mitm.certificate", "mitm.records", "mitm.clear",
    "dns.query", "dns.records", "dns.clear",
  };
  for (auto allowed : methods) {
    if (method == allowed) return true;
  }
  return false;
}

std::string Dispatch(std::string const& method, std::string const& payload) {
  auto limit = method == "configBackup.exportFile" ? MaxBackupWireBytes : MaxBytes;
  if (payload.size() > limit) return Failure("REQUEST_TOO_LARGE", "请求过大。");
  auto data = json::JsonObject::Parse(to_hstring(payload));
  if (method == "storage.get" || method == "storage.set" || method == "storage.recover") return Storage(method, data);
  if (method == "settings.legacy.get") {
    try {
      auto file = DataDirectory() / L"core" / L"core-settings.json";
      if (!fs::exists(file)) file = LegacyDataDirectory() / L"core" / L"core-settings.json";
      return Success(NodexLegacySettings::Read(file));
    }
    catch (NodexLegacySettings::ReadError const& error) { return Failure(error.code, error.what()); }
  }
  if (method == "files.pick") return PickFile(data.GetNamedString(L"kind", L"") == L"script");
  if (method == "configBackup.exportFile" || method == "configBackup.importFile") return BackupFile(method, data);
  if (method == "configBackup.readBackground" || method == "configBackup.writeBackground") return BackupBackground(method, data);
  if (method == "appearance.background.pick") return PickBackgroundImage();
  if (method == "appearance.background.prune") {
    try {
      auto count = NodexAppearance::Prune(DataDirectory() / L"appearance", std::wstring(data.GetNamedString(L"uri")));
      json::JsonObject result;
      result.SetNamedValue(L"removed", json::JsonValue::CreateNumberValue(count));
      return Success(result);
    } catch (...) {
      return Failure("BACKGROUND_URI_INVALID", "仅允许清理本账户应用目录中自动生成的旧背景文件。");
    }
  }
  if (method == "links.poll") return NodexPollLinks();
  if (method == "editor.open" || method == "editor.read" || method == "editor.layout" || method == "editor.close" || method == "editor.find" || method == "editor.replace") return NodexEditorCommand(method, payload);
  if (method == "portal.open" || method == "portal.update" || method == "portal.read" || method == "portal.close") return NodexPortalCommand(method, payload);
  if (method == "window.minimize" || method == "window.maximize" || method == "window.close" || method == "window.drag" || method == "window.state") return NodexWindowCommand(method);
  if (method == "platform.copyText") return CopyClipboardText(data);
  if (method == "platform.openUrl") {
    winrt::Windows::Foundation::Uri uri(data.GetNamedString(L"url"));
    if (uri.SchemeName() != L"https" && uri.SchemeName() != L"http") return Failure("URL_INVALID", "只允许打开 HTTP(S) 网页。");
    auto launched = reinterpret_cast<INT_PTR>(ShellExecuteW(nullptr, L"open", uri.AbsoluteUri().c_str(), nullptr, nullptr, SW_SHOWNORMAL));
    return launched > 32 ? Success() : Failure("OPEN_URL_FAILED", "无法打开系统浏览器。");
  }
  if (method == "updates.install") return InstallUpdate(data.GetNamedBoolean(L"automatic", false));
  if (method == "platform.openLogsFolder") {
    auto directory = NodexRuntimePaths::LogDirectory();
    auto launched = reinterpret_cast<INT_PTR>(ShellExecuteW(nullptr, L"open", directory.c_str(), nullptr, nullptr, SW_SHOWNORMAL));
    if (launched <= 32) return Failure("OPEN_LOGS_FAILED", "无法打开本机日志文件夹。");
    json::JsonObject result; result.SetNamedValue(L"opened", json::JsonValue::CreateBooleanValue(true)); return Success(result);
  }
  if (method == "mitm.set") {
    // 来源由窗口宿主提供，页面不能传入另一个进程的 PID 延长调试生命周期。
    if (data.GetNamedBoolean(L"enabled", false))
      data.SetNamedValue(L"ownerPid", json::JsonValue::CreateNumberValue(GetCurrentProcessId()));
    else if (data.HasKey(L"ownerPid")) data.Remove(L"ownerPid");
    return CoreCall(method, to_string(data.Stringify()));
  }
  if (method == "core.desktopExit") return Failure("UNSUPPORTED_METHOD", "请使用 Windows 托盘菜单退出 Nodex。");
  if (CanForwardToCore(method)) return CoreCall(method, payload);
  return Failure("UNSUPPORTED_METHOD", "当前 Windows 宿主不支持此操作。");
}
} // namespace

#if defined(NODEX_NATIVE_TESTS)
std::string NodexTestDesktopCapabilities(std::string reply) {
  return DesktopCapabilities(std::move(reply));
}

std::string NodexTestDispatch(std::string const& method, std::string const& payload, NodexTestCoreCall const& coreCall) {
  // 测试将内核调用重定向到隔离数据，其他桥接分发逻辑照常执行。
  struct RestoreCoreCall {
    NodexTestCoreCall const* previous;
    ~RestoreCoreCall() { testCoreCall = previous; }
  } restore{testCoreCall};
  testCoreCall = &coreCall;
  return Dispatch(method, payload);
}
#endif

bool NodexStopCoreForExit() noexcept {
  try {
    winrt::init_apartment(winrt::apartment_type::single_threaded);
    struct ApartmentGuard { ~ApartmentGuard() { winrt::uninit_apartment(); } } apartment;
    return coreGate.TryExit([] {
      auto response = coreGate.Run(false, [] {
        // 等可能已开始的启动操作完成，退出只连接现有宿主；收到确认后禁止后台轮询重新拉起核心。
        std::lock_guard lock(launchMutex);
        return CoreCallRaw("core.desktopExit", "{}", false);
      }, [] { return ResolvePendingElevation(true); });
      return json::JsonObject::Parse(to_hstring(response)).GetNamedBoolean(L"ok", false);
    });
  } catch (...) { return false; }
}

std::wstring NodexUiMutexName() {
  return L"Local\\nodex-ui-" + CurrentUserSid();
}

void NodexBridge::SetTrayState(bool dark, bool connected) noexcept {
  // 与常规 IPC 工作线程分开，按界面更新顺序投递；窗口隐藏到托盘后仍接收此消息。
  if (auto window = NodexMainWindow()) {
    PostMessageW(window, NodexTrayStateMessage, static_cast<WPARAM>(dark), static_cast<LPARAM>(connected));
  }
}

void NodexBridge::SetTrayCommands(int32_t flags) noexcept {
  try {
    // RNW 在 JS 订阅 onTrayCommand 时创建对应的 TurboModule EventEmitter。
    // HWND 仅持有弱引用，React 宿主关闭或重新加载后不会留存旧 JS 实例。
    {
      std::lock_guard lock(trayEmitterMutex);
      if (!trayEmitter_) trayEmitter_ = std::make_shared<std::function<void(std::string)>>(OnTrayCommand);
      trayEmitter = trayEmitter_;
    }
    if (auto window = NodexMainWindow()) PostMessageW(window, NodexTrayCommandsMessage, static_cast<WPARAM>(flags), 0);
  } catch (...) {}
}

bool NodexEmitTrayCommand(const char* action) noexcept {
  try {
    std::shared_ptr<std::function<void(std::string)>> emit;
    { std::lock_guard lock(trayEmitterMutex); emit = trayEmitter.lock(); }
    if (!emit || !*emit) return false;
    (*emit)(action);
    return true;
  } catch (...) { return false; }
}

void NodexBridge::SetWindowRestoreEvents(bool enabled) noexcept {
  try {
    std::lock_guard lock(windowRestoreEmitterMutex);
    if (enabled) {
      if (!windowRestoreEmitter_) windowRestoreEmitter_ = std::make_shared<std::function<void()>>(OnWindowRestored);
      windowRestoreEmitter = windowRestoreEmitter_;
      if (!windowHiddenEmitter_) windowHiddenEmitter_ = std::make_shared<std::function<void()>>(OnWindowHidden);
      windowHiddenEmitter = windowHiddenEmitter_;
    } else {
      // 窗口只保存弱引用。订阅卸载或 React 实例重建后，不再调用旧的 JS 回调。
      windowRestoreEmitter_.reset();
      windowHiddenEmitter_.reset();
    }
  } catch (...) {}
}

void NodexEmitWindowRestored(bool presented) noexcept {
  try {
    std::shared_ptr<std::function<void()>> emit;
    { std::lock_guard lock(windowRestoreEmitterMutex); emit = (presented ? windowRestoreEmitter : windowHiddenEmitter).lock(); }
    if (emit && *emit) (*emit)();
  } catch (...) {}
}

bool NodexIsAutomaticUpdateRunning() noexcept { return automaticInstallCount.load() != 0; }

void NodexBridge::FinishTrayCommand(bool show) noexcept {
  if (auto window = NodexMainWindow()) PostMessageW(window, NodexTrayFinishedMessage, static_cast<WPARAM>(show), 0);
}

void NodexBridge::EnableDialogDrag(std::string title, int32_t headerHeight, int32_t controlsWidth) noexcept {
  // RNW 创建每个模态窗口时把它自己的 HWND 存在 ReactContext 中。即便弹窗叠加，
  // 只为名称匹配的弹窗注册拖动区域，避免误选前台窗口。
  auto context = context_;
  context.UIDispatcher().Post([context, title = std::move(title), headerHeight, controlsWidth]() noexcept {
    auto hwnd = reinterpret_cast<HWND>(winrt::Microsoft::ReactNative::ReactCoreInjection::GetTopLevelWindowId(context.Properties().Handle()));
    NodexRegisterDialogWindow(hwnd, winrt::to_hstring(title), headerHeight, controlsWidth);
  });
}

void NodexBridge::Invoke(std::string method, std::string payload,
    winrt::Microsoft::ReactNative::ReactPromise<std::string> promise) noexcept {
  try {
    auto& pool = NodexWorkPoolFor(method);
    auto bytes = payload.size();
    const bool accepted = pool.Submit(bytes, [method=std::move(method), payload=std::move(payload), promise]() mutable {
      try {
        winrt::init_apartment(winrt::apartment_type::single_threaded);
        struct Apartment { ~Apartment() { winrt::uninit_apartment(); } } apartment;
        promise.Resolve(Dispatch(method, payload));
      } catch (std::exception const& error) {
        if (std::string(error.what()) == "APP_CONFIG_PERMISSION")
          promise.Resolve(Failure("APP_CONFIG_PERMISSION", "无法写入安装目录的 config 文件夹，请重新运行安装程序授权。"));
        else promise.Resolve(Failure("NATIVE_OPERATION_FAILED", "本机操作失败或超时，请检查服务状态与访问权限。"));
      } catch (...) {
        promise.Resolve(Failure("NATIVE_OPERATION_FAILED", "本机操作失败，请稍后重试。"));
      }
    });
    if (!accepted) promise.Resolve(Failure("NATIVE_BUSY", "本机正在处理其他任务，请稍后重试。"));
  } catch (...) {
    try { promise.Resolve(Failure("NATIVE_BUSY", "本机暂时无法创建工作任务，请稍后重试。")); } catch (...) { }
  }
}
