#include "../windows/Windows/NodexInstallShutdown.h"
#include <iostream>
#include <stdexcept>
#include <filesystem>

using namespace NodexInstallShutdown;
constexpr UINT FixtureCleanup = WM_APP + 74;
static bool ignoreExit{};

void Check(bool value, char const* message) { if (!value) throw std::runtime_error(message); }
std::wstring Self() { std::wstring value(32768, L'\0'); auto count = GetModuleFileNameW(nullptr, value.data(), static_cast<DWORD>(value.size())); Check(count != 0, "self path"); value.resize(count); return value; }
LRESULT CALLBACK FixtureProcedure(HWND window, UINT message, WPARAM first, LPARAM second) {
  if (message == ExitRequest) {if (!ignoreExit) SetTimer(window, 1, 80, nullptr); return 0;}
  if (message == WM_CLOSE) return 0; // 关闭窗口仅隐藏到托盘，进程仍在运行。
  if (message == FixtureCleanup || message == WM_TIMER) {DestroyWindow(window); PostQuitMessage(0); return 0;}
  return DefWindowProcW(window, message, first, second);
}

int Fixture(int count, wchar_t** arguments) {
  if (count != 7) return 10;
  Handle mutex(CreateMutexW(nullptr, TRUE, arguments[3]));
  if (!mutex.value) return 11;
  if (std::wstring(arguments[6]) == L"delayed") {
    Handle pending(OpenEventW(EVENT_MODIFY_STATE, FALSE, arguments[4]));
    if (!pending.value || !SetEvent(pending.value)) return 14;
    Sleep(180);
  }
  ignoreExit = std::wstring(arguments[6]) == L"ignore";
  WNDCLASSW klass{}; klass.hInstance = GetModuleHandleW(nullptr); klass.lpfnWndProc = FixtureProcedure; klass.lpszClassName = L"NodexPrivateShutdownFixture";
  if (!RegisterClassW(&klass)) return 12;
  auto window = CreateWindowExW(0, klass.lpszClassName, arguments[2], WS_OVERLAPPEDWINDOW, 0, 0, 400, 200, nullptr, nullptr, klass.hInstance, nullptr);
  if (!window) return 13;
  if (std::wstring(arguments[6]) == L"owned" || std::wstring(arguments[6]) == L"multiple") {
    auto owner = std::wstring(arguments[6]) == L"owned" ? window : nullptr;
    if (!CreateWindowExW(0, klass.lpszClassName, arguments[2], WS_OVERLAPPEDWINDOW, 0, 0, 200, 100, owner, nullptr, klass.hInstance, nullptr)) return 15;
  }
  Handle ready(OpenEventW(EVENT_MODIFY_STATE, FALSE, arguments[4]));
  if (!ready.value || !SetEvent(ready.value)) return 14;
  MSG message{};
  while (GetMessageW(&message, nullptr, 0, 0) > 0) {TranslateMessage(&message); DispatchMessageW(&message);}
  ReleaseMutex(mutex.value);
  return 0;
}

int LowProbe(int count, wchar_t** arguments) {
  if (count != 4) return 20;
  auto pid = static_cast<DWORD>(wcstoul(arguments[2], nullptr, 10));
  auto window = reinterpret_cast<HWND>(static_cast<uintptr_t>(_wcstoui64(arguments[3], nullptr, 10)));
  Handle token;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.value)) return 21;
  DWORD bytes{}; GetTokenInformation(token.value, TokenIntegrityLevel, nullptr, 0, &bytes);
  std::vector<BYTE> integrity(bytes);
  if (!GetTokenInformation(token.value, TokenIntegrityLevel, integrity.data(), bytes, &bytes)) return 22;
  auto sid = reinterpret_cast<TOKEN_MANDATORY_LABEL*>(integrity.data())->Label.Sid;
  if (*GetSidSubAuthority(sid, *GetSidSubAuthorityCount(sid) - 1) != SECURITY_MANDATORY_LOW_RID) return 23;
  // 低完整性进程读取同 SID 的高完整性进程令牌失败时，身份校验应拒绝请求。
  if (SameUserProcess(pid) != Success) return 24;
  std::wstring title(512, L'\0'); auto titleLength = GetWindowTextW(window, title.data(), static_cast<int>(title.size()));
  if (titleLength <= 0) return 25;
  title.resize(titleLength);
  Options options; options.title = title; options.imageName = std::filesystem::path(Self()).filename().wstring(); options.exitMs = 100;
  if (StopUi(options) != AccessDenied) return 26;
  return 0;
}

struct Child {
  PROCESS_INFORMATION info{};
  ~Child() {if (info.hThread) CloseHandle(info.hThread); if (info.hProcess) CloseHandle(info.hProcess);}
  Child() = default; Child(Child const&) = delete; Child& operator=(Child const&) = delete;
};
void Spawn(std::wstring const& arguments, Child& child, HANDLE token = nullptr) {
  std::wstring command = L"\"" + Self() + L"\" " + arguments;
  STARTUPINFOW startup{}; startup.cb = sizeof(startup);
  auto created = token ? CreateProcessAsUserW(token, Self().c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &startup, &child.info)
    : CreateProcessW(Self().c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &startup, &child.info);
  Check(created, "create private child");
}
DWORD WaitExit(Child const& child) {
  Check(WaitForSingleObject(child.info.hProcess, 5000) == WAIT_OBJECT_0, "private child did not exit normally");
  DWORD code{}; Check(GetExitCodeProcess(child.info.hProcess, &code), "private child exit code"); return code;
}

struct WindowFixture {
  std::wstring title, mutexName, eventName;
  Handle event;
  Child child;
  HWND window{};
  WindowFixture(int index, std::wstring const& mode = L"normal", bool wait = true) {
    auto suffix = std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(index);
    title = L"nodex-private-shutdown-" + suffix;
    mutexName = L"Local\\nodex-private-shutdown-mutex-" + suffix;
    eventName = L"Local\\nodex-private-shutdown-ready-" + suffix;
    event.value = CreateEventW(nullptr, TRUE, FALSE, eventName.c_str()); Check(event.value != nullptr, "fixture event");
    Spawn(L"--fixture \"" + title + L"\" \"" + mutexName + L"\" \"" + eventName + L"\" unused " + mode, child);
    if (wait) Ready();
  }
  void Ready() {Check(WaitForSingleObject(event.value, 5000) == WAIT_OBJECT_0, "fixture not ready"); window = FindWindowW(nullptr, title.c_str()); Check(window != nullptr, "fixture HWND");}
  Options Configuration() const {Options options; options.title = title; options.mutexName = mutexName; options.imageName = std::filesystem::path(Self()).filename().wstring(); options.discoverMs = 1500; options.exitMs = 3000; return options;}
  ~WindowFixture() {
    if (WaitForSingleObject(child.info.hProcess, 0) == WAIT_TIMEOUT) {
      auto ownedWindow = FindWindowW(nullptr, title.c_str()); DWORD pid{}; GetWindowThreadProcessId(ownedWindow, &pid);
      if (ownedWindow && pid == child.info.dwProcessId) PostMessageW(ownedWindow, FixtureCleanup, 0, 0);
      WaitForSingleObject(child.info.hProcess, 5000); // 仅等待测试窗口退出。
    }
  }
};

int wmain(int count, wchar_t** arguments) {
  if (count > 1 && std::wstring(arguments[1]) == L"--fixture") return Fixture(count, arguments);
  if (count > 1 && std::wstring(arguments[1]) == L"--low-probe") return LowProbe(count, arguments);
  try {
    Check(SameUserProcess(GetCurrentProcessId()) == Success, "same user identity");
    Check(SameUserProcess(0) == IdentityUnavailable, "unavailable identity must fail closed");
    std::cout << "PASS same SID and unavailable token checks\n";
    {
      WindowFixture fixture(1);
      Check(StopUi(fixture.Configuration()) == Success && WaitExit(fixture.child) == 0, "normal exit protocol and process confirmation");
      std::cout << "PASS normal WM_APP exit and exact process wait\n";
    }
    {
      WindowFixture fixture(2, L"ignore"); auto options = fixture.Configuration(); options.exitMs = 30;
      Check(StopUi(options) == TimedOut && WaitForSingleObject(fixture.child.info.hProcess, 0) == WAIT_TIMEOUT, "timeout must preserve process");
      std::cout << "PASS timeout retains live process without force\n";
    }
    {
      WindowFixture fixture(3); auto options = fixture.Configuration(); options.imageName = L"not-the-fixture.exe"; options.discoverMs = 30;
      Check(StopUi(options) == TimedOut, "unverified image with busy own mutex must not report exited");
      std::wstring own; Check(CurrentSid(own), "current SID"); DWORD session{}; Check(ProcessIdToSessionId(GetCurrentProcessId(), &session), "current session"); Target target;
      Check(Inspect(fixture.window, L"S-1-0-0", session, fixture.Configuration().imageName, target) == IdentityMismatch, "foreign SID must never be accepted");
      Check(WaitForSingleObject(fixture.child.info.hProcess, 0) == WAIT_TIMEOUT, "identity rejection must not exit child");
      std::cout << "PASS exact image and wrong SID rejected without messages\n";
    }
    {
      WindowFixture fixture(4);
      Child low;
      Handle own, restricted;
      Check(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT, &own.value), "open restricted child source token");
      Check(CreateRestrictedToken(own.value, DISABLE_MAX_PRIVILEGE, 0, nullptr, 0, nullptr, 0, nullptr, &restricted.value), "create restricted child token");
      PSID lowSid{}; Check(ConvertStringSidToSidW(L"S-1-16-4096", &lowSid), "low integrity SID");
      TOKEN_MANDATORY_LABEL lowLabel{}; lowLabel.Label.Sid = lowSid; lowLabel.Label.Attributes = SE_GROUP_INTEGRITY;
      auto lowered = SetTokenInformation(restricted.value, TokenIntegrityLevel, &lowLabel, sizeof(lowLabel) + GetLengthSid(lowSid)); LocalFree(lowSid);
      Check(lowered, "lower private child integrity before process creation");
      Spawn(L"--low-probe " + std::to_wstring(fixture.child.info.dwProcessId) + L" " + std::to_wstring(reinterpret_cast<uintptr_t>(fixture.window)), low, restricted.value);
      auto lowResult = WaitExit(low);
      if (lowResult) std::cerr << "low probe exit " << lowResult << "\n";
      Check(lowResult == 0, "actual low IL token query / UIPI block");
      Check(WaitForSingleObject(fixture.child.info.hProcess, 0) == WAIT_TIMEOUT, "UIPI request unexpectedly exited target");
      Check(StopUi(fixture.Configuration()) == Success && WaitExit(fixture.child) == 0, "same SID permitted caller fallback");
      std::cout << "PASS real low-to-medium UIPI blocked, SID query and same-SID fallback succeeded\n";
    }
    {
      WindowFixture fixture(5, L"delayed", false);
      Check(WaitForSingleObject(fixture.event.value, 5000) == WAIT_OBJECT_0, "startup mutex not ready");
      Check(StopUi(fixture.Configuration()) == Success && WaitExit(fixture.child) == 0, "mutex precedes HWND startup race");
      std::cout << "PASS startup mutex waits for actual window\n";
    }
    {
      Options missing; missing.title = L"nodex-private-no-such-window-" + std::to_wstring(GetCurrentProcessId()); missing.mutexName = L"Local\\" + missing.title;
      Check(StopUi(missing) == Success, "no UI should be harmless");
      std::cout << "PASS absent UI does not start any process\n";
    }
    {
      WindowFixture fixture(6);
      WNDCLASSW unrelatedClass{}; unrelatedClass.hInstance = GetModuleHandleW(nullptr); unrelatedClass.lpfnWndProc = DefWindowProcW; unrelatedClass.lpszClassName = L"NodexPrivateUnrelatedTitle";
      Check(RegisterClassW(&unrelatedClass) != 0, "register unrelated private window");
      auto unrelated = CreateWindowExW(0, unrelatedClass.lpszClassName, fixture.title.c_str(), WS_OVERLAPPEDWINDOW, 0, 0, 100, 100, nullptr, nullptr, unrelatedClass.hInstance, nullptr);
      Check(unrelated != nullptr, "unrelated same-title HWND");
      auto stopped = StopUi(fixture.Configuration());
      auto preserved = IsWindow(unrelated) != FALSE;
      DestroyWindow(unrelated); UnregisterClassW(unrelatedClass.lpszClassName, unrelatedClass.hInstance);
      Check(stopped == Success && WaitExit(fixture.child) == 0 && preserved, "unrelated same title blocked shutdown or was closed");
      std::cout << "PASS unrelated same-title window is ignored and preserved\n";
    }
    {
      WindowFixture fixture(7, L"owned");
      Check(StopUi(fixture.Configuration()) == Success && WaitExit(fixture.child) == 0, "owned dialog counted as another instance");
      WindowFixture multiple(8, L"multiple");
      Check(StopUi(multiple.Configuration()) == Success && WaitExit(multiple.child) == 0, "same process windows counted as separate instances");
      std::cout << "PASS owned dialogs and repeated same-PID windows are not extra instances\n";
    }
    Handle token; Check(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.value), "read own token");
    TOKEN_LINKED_TOKEN linked{}; DWORD size{};
    if (GetTokenInformation(token.value, TokenLinkedToken, &linked, sizeof(linked), &size)) {
      Handle high(linked.LinkedToken); std::wstring original, linkedSid;
      Check(TokenSid(token.value, original) && TokenSid(high.value, linkedSid) && original == linkedSid, "linked token SID query");
      std::cout << "PASS own linked elevated token SID query\n";
    } else std::cout << "SKIP linked elevated token unavailable; no elevation prompt requested\n";
    return 0;
  } catch (std::exception const& error) {std::cerr << "FAIL " << error.what() << " (Win32 " << GetLastError() << ")\n"; return 1;}
}
