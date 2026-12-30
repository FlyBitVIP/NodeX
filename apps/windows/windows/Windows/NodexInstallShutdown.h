#pragma once
#include <windows.h>
#include <sddl.h>
#include <string>
#include <vector>
#include <utility>

// 安装助手通过托盘退出协议请求安全关停，无需加载 RN 或 Go。
namespace NodexInstallShutdown {
constexpr UINT ExitRequest = WM_APP + 73;
enum Result : int { Success = 0, TimedOut = 2, IdentityUnavailable = 3, IdentityMismatch = 4, AccessDenied = 5, RequestFailed = 6 };

struct Handle {
  HANDLE value{};
  Handle() = default;
  explicit Handle(HANDLE input) : value(input) {}
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  Handle(Handle const&) = delete;
  Handle& operator=(Handle const&) = delete;
  Handle(Handle&& other) noexcept : value(std::exchange(other.value, nullptr)) {}
  Handle& operator=(Handle&& other) noexcept { if (this != &other) { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); value = std::exchange(other.value, nullptr); } return *this; }
};

inline bool TokenSid(HANDLE token, std::wstring& result) {
  DWORD size{};
  GetTokenInformation(token, TokenUser, nullptr, 0, &size);
  if (!size) return false;
  std::vector<BYTE> bytes(size);
  if (!GetTokenInformation(token, TokenUser, bytes.data(), size, &size)) return false;
  LPWSTR text{};
  if (!ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(bytes.data())->User.Sid, &text)) return false;
  result = text; LocalFree(text); return !result.empty();
}

inline bool ProcessSid(HANDLE process, std::wstring& sid) {
  Handle token;
  return OpenProcessToken(process, TOKEN_QUERY, &token.value) && TokenSid(token.value, sid);
}

inline bool CurrentSid(std::wstring& sid) { return ProcessSid(GetCurrentProcess(), sid); }

// 以原用户调用此模式核对安装器身份。查询失败与 SID 不同都是拒绝，不能当作同账户。
inline int SameUserProcess(DWORD pid) {
  Handle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid));
  std::wstring own, target;
  DWORD ownSession{}, targetSession{};
  if (!process.value || !CurrentSid(own) || !ProcessSid(process.value, target) ||
      !ProcessIdToSessionId(GetCurrentProcessId(), &ownSession) || !ProcessIdToSessionId(pid, &targetSession)) return IdentityUnavailable;
  return own == target && ownSession == targetSession ? Success : IdentityMismatch;
}

struct Options {
  std::wstring title = L"Nodex";
  std::wstring legacyTitle = L"nodex";
  std::wstring imageName = L"nodex.exe";
  std::wstring mutexName;
  DWORD discoverMs = 5000;
  DWORD exitMs = 55000;
};
struct Target { HWND window{}; DWORD pid{}; Handle process; };

inline int Inspect(HWND window, std::wstring const& expectedSid, DWORD session, std::wstring const& imageName, Target& target) {
  DWORD pid{}, actualSession{};
  GetWindowThreadProcessId(window, &pid);
  if (!pid || pid == GetCurrentProcessId()) return IdentityMismatch;
  if (!ProcessIdToSessionId(pid, &actualSession)) return IdentityUnavailable;
  if (actualSession != session) return IdentityMismatch;
  Handle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid));
  if (!process.value) return GetLastError() == ERROR_ACCESS_DENIED ? AccessDenied : IdentityUnavailable;
  std::wstring sid;
  if (!ProcessSid(process.value, sid)) return GetLastError() == ERROR_ACCESS_DENIED ? AccessDenied : IdentityUnavailable;
  if (sid != expectedSid) return IdentityMismatch;
  std::wstring image(32768, L'\0'); DWORD length = static_cast<DWORD>(image.size());
  if (!QueryFullProcessImageNameW(process.value, 0, image.data(), &length)) return IdentityUnavailable;
  image.resize(length);
  auto separator = image.find_last_of(L"\\/");
  auto name = image.substr(separator == std::wstring::npos ? 0 : separator + 1);
  if (CompareStringOrdinal(name.c_str(), -1, imageName.c_str(), -1, TRUE) != CSTR_EQUAL) return IdentityMismatch;
  if (WaitForSingleObject(process.value, 0) != WAIT_TIMEOUT) return IdentityUnavailable;
  target.window = window; target.pid = pid; target.process = std::move(process); return Success;
}

inline int StopUi(Options const& options) {
  std::wstring sid; DWORD session{};
  if (!CurrentSid(sid) || !ProcessIdToSessionId(GetCurrentProcessId(), &session)) return IdentityUnavailable;
  const auto deadline = GetTickCount64() + options.discoverMs;
  for (;;) {
    if (GetTickCount64() > deadline) return TimedOut;
    struct Search { Options const* options; std::wstring const* sid; DWORD session; Target target; int error = Success; bool duplicate{}; } search{&options, &sid, session};
    if (!EnumWindows([](HWND window, LPARAM parameter) -> BOOL {
      auto& search = *reinterpret_cast<Search*>(parameter);
      if (GetWindow(window, GW_OWNER)) return TRUE;
      if (GetWindowTextLengthW(window) != static_cast<int>(search.options->title.size())) return TRUE;
      std::wstring title(search.options->title.size() + 1, L'\0');
      auto count = GetWindowTextW(window, title.data(), static_cast<int>(title.size())); title.resize(count > 0 ? count : 0);
      if (title != search.options->title && !(search.options->title == L"Nodex" && title == search.options->legacyTitle)) return TRUE;
      Target target;
      auto inspected = Inspect(window, *search.sid, search.session, search.options->imageName, target);
      if (inspected != Success) {
        // 同名文件夹/其他账户窗口已被身份检查排除，不是本用户的目标程序。
        // 无法读取身份的可能目标仍然拒绝；不能把权限失败当成已经退出。
        if (inspected != IdentityMismatch) search.error = inspected;
        return TRUE;
      }
      if (search.target.process.value && search.target.pid != target.pid) search.duplicate = true;
      else search.target = std::move(target);
      return TRUE;
    }, reinterpret_cast<LPARAM>(&search))) return IdentityUnavailable;
    if (search.duplicate) return IdentityMismatch;
    if (search.target.process.value) {
      // 持有进程句柄后再核对 HWND/PID，防止 PID/HWND 复用；等待的是该确切进程。
      DWORD currentPid{}; GetWindowThreadProcessId(search.target.window, &currentPid);
      if (currentPid != search.target.pid || WaitForSingleObject(search.target.process.value, 0) != WAIT_TIMEOUT) continue;
      SetLastError(ERROR_SUCCESS);
      if (!PostMessageW(search.target.window, ExitRequest, 0, 0)) return GetLastError() == ERROR_ACCESS_DENIED ? AccessDenied : RequestFailed;
      return WaitForSingleObject(search.target.process.value, options.exitMs) == WAIT_OBJECT_0 ? Success : TimedOut;
    }
    if (search.error != Success) return search.error;
    if (options.mutexName.empty()) return Success;
    Handle mutex(OpenMutexW(SYNCHRONIZE | MUTEX_MODIFY_STATE, FALSE, options.mutexName.c_str()));
    if (!mutex.value) return GetLastError() == ERROR_FILE_NOT_FOUND ? Success : AccessDenied;
    auto wait = WaitForSingleObject(mutex.value, 0);
    if (wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED) {ReleaseMutex(mutex.value); return Success;}
    if (wait != WAIT_TIMEOUT) return IdentityUnavailable;
    if (GetTickCount64() >= deadline) return TimedOut;
    Sleep(50);
  }
}
}
