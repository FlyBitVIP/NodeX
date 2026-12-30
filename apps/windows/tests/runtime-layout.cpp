#include "../windows/Windows/NodexRuntimePaths.h"
#include "../windows/Windows/NodexConfigMigration.h"
#include <fstream>
#include <iostream>
#include <vector>

namespace fs = std::filesystem;
void Check(bool value, char const* message) { if (!value) throw std::runtime_error(message); }
void Text(fs::path const& path, std::string const& text) {fs::create_directories(path.parent_path()); std::ofstream stream(path, std::ios::binary); stream << text; Check(stream.good(), "write fixture");}
std::string Read(fs::path const& path) {std::ifstream stream(path, std::ios::binary); return {std::istreambuf_iterator<char>(stream), {}};}
std::string Utf8(std::wstring const& text) {auto size = WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr); std::string value(size, '\0'); WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), value.data(), size, nullptr, nullptr); return value;}
struct Handle {HANDLE value{}; ~Handle() {if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value);} };
struct Child {PROCESS_INFORMATION process{}; ~Child() {if (process.hThread) CloseHandle(process.hThread); if (process.hProcess) CloseHandle(process.hProcess);} };
void Start(fs::path const& file, std::wstring const& args, Child& child) {
  auto command = L"\"" + file.wstring() + L"\" " + args;
  STARTUPINFOW startup{}; startup.cb = sizeof(startup); startup.dwFlags = STARTF_USESHOWWINDOW; startup.wShowWindow = SW_HIDE;
  Check(CreateProcessW(file.c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &startup, &child.process), "start isolated fixture");
}
DWORD Exit(Child& child) {Check(WaitForSingleObject(child.process.hProcess, 10000) == WAIT_OBJECT_0, "fixture exit timeout"); DWORD code{}; Check(GetExitCodeProcess(child.process.hProcess, &code), "fixture exit code"); return code;}
// 仅在隔离桌面中查找测试启动器的错误窗口。
struct FixtureDesktop {
  HDESK previous = GetThreadDesktop(GetCurrentThreadId());
  std::wstring name = L"NodexLauncherTest-" + std::to_wstring(GetCurrentProcessId());
  HDESK handle = CreateDesktopW(name.c_str(), nullptr, nullptr, 0, GENERIC_ALL, nullptr);
  ~FixtureDesktop() {
    SetThreadDesktop(previous);
    if (handle) CloseDesktop(handle);
  }
};
struct DialogCheck {
  DWORD processId;
  std::wstring errorCode;
  bool matched{};
  std::wstring observed;
};
BOOL CALLBACK FindFixtureError(HWND window, LPARAM context) {
  auto& check = *reinterpret_cast<DialogCheck*>(context);
  DWORD processId{};
  GetWindowThreadProcessId(window, &processId);
  if (processId != check.processId || !GetDlgItem(window, IDOK)) return TRUE;
  HWND label{};
  while ((label = FindWindowExW(window, label, L"Static", nullptr)) != nullptr) {
    wchar_t text[1024]{};
    DWORD_PTR copied{};
    if (!SendMessageTimeoutW(label, WM_GETTEXT, ARRAYSIZE(text), reinterpret_cast<LPARAM>(text),
                            SMTO_ABORTIFHUNG, 500, &copied)) continue;
    if (copied) check.observed.assign(text);
    if (std::wstring_view(text).find(check.errorCode) != std::wstring_view::npos) {
      check.matched = true;
      return FALSE;
    }
  }
  return TRUE;
}
void CheckLauncherError(fs::path const& launcher, FixtureDesktop& desktop, std::wstring const& arguments,
                        std::wstring const& errorCode) {
  std::wstring command = L"\"" + launcher.wstring() + L"\" " + arguments;
  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  startup.lpDesktop = desktop.name.data();
  Child child;
  Check(CreateProcessW(launcher.c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr,
                       nullptr, &startup, &child.process), "start launcher on private desktop");
  DialogCheck check{child.process.dwProcessId, errorCode, false, {}};
  for (int attempt = 0; attempt < 250 && !check.matched; ++attempt) {
    EnumDesktopWindows(desktop.handle, FindFixtureError, reinterpret_cast<LPARAM>(&check));
    if (WaitForSingleObject(child.process.hProcess, 20) == WAIT_OBJECT_0) break;
  }
  // 隔离桌面不接受真实用户输入；读取弹窗后只回收本测试持有句柄的启动器。
  if (WaitForSingleObject(child.process.hProcess, 0) != WAIT_OBJECT_0) {
    TerminateProcess(child.process.hProcess, 1);
    Exit(child);
  }
  if (!check.matched) {
    std::cerr << "Expected " << Utf8(errorCode) << ", observed " << Utf8(check.observed) << "\n";
    throw std::runtime_error("launcher did not report the expected error code");
  }
}
int FixtureChild(int count, wchar_t** args, int marker) {
  if (count != marker + 7) return 20;
  // 启动器在主窗口可见后退出，测试窗口位于屏幕外。
  HWND window = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, L"STATIC", L"Nodex", WS_POPUP | WS_VISIBLE,
                                -32000, -32000, 1, 1, nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
  if (!window) return 23;
  Handle ready{OpenEventW(EVENT_MODIFY_STATE, FALSE, args[marker + 2])}, gate{OpenEventW(SYNCHRONIZE, FALSE, args[marker + 3])};
  if (!ready.value || !gate.value || !SetEvent(ready.value)) return 21;
  if (WaitForSingleObject(gate.value, 5000) != WAIT_OBJECT_0) return 22;
  auto payload = std::to_string(GetCurrentProcessId()) + "\n";
  for (int index = marker + 4; index < count; ++index) payload += Utf8(args[index]) + "\n";
  Text(args[marker + 1], payload);
  return marker == 2 ? 27 : 0;
}
int wmain(int count, wchar_t** args) {
  if (count == 2 && std::wstring_view(args[1]) == L"--fixture-loader-failure") return static_cast<int>(0xC0000135u);
  for (int index = 1; index < count; ++index) if (std::wstring(args[index]) == L"--fixture-child") return FixtureChild(count, args, index);
  if (count != 3) return 10;
  auto launcher = fs::absolute(args[1]), helper = fs::absolute(args[2]);
  wchar_t temporary[MAX_PATH]{}; GetTempPathW(MAX_PATH, temporary);
  auto root = fs::path(temporary) / (L"Nodex-layout-fixture-" + std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(GetTickCount64()));
  int passed = 0;
  try {
    fs::create_directories(root);
    auto package = root / L"package", old = root / L"old", target = root / L"new";
    fs::create_directories(package / L"app"); fs::create_directories(package / L"core"); fs::create_directories(package / L"resources" / L"Bundle");
    Check(CopyFileW(launcher.c_str(), (package / L"nodex.exe").c_str(), TRUE), "copy launcher");
    // 与实际 UI 相同的 GUI 子系统，避免在隔离桌面上创建控制台进程或 Windows Terminal。
    auto fixtureUI = NodexRuntimePaths::ExecutableDirectory() / L"fixture-ui.exe";
    Check(CopyFileW(fixtureUI.c_str(), (package / L"app" / L"nodex.exe").c_str(), TRUE), "copy private UI fixture");
    Text(package / L"core" / L"nodex-corehost.exe", "fixture-only");
    Check(NodexRuntimePaths::InstallationRoot(package / L"app") == package, "new runtime root");
    Check(NodexRuntimePaths::InstallationRoot(old) == old, "legacy runtime root");
    Check(NodexRuntimePaths::CoreExecutable(package) == package / L"core" / L"nodex-corehost.exe", "new core path");
    Check(NodexRuntimePaths::CoreExecutable(old) == old / L"nodex-corehost.exe", "legacy core path");
    Check(NodexRuntimePaths::BundleDirectory(package) == package / L"resources" / L"Bundle", "new bundle path");
    Check(NodexRuntimePaths::BundleDirectory(old) == old / L"Bundle", "legacy bundle path");
    std::cout << "PASS runtime/legacy core, bundle and installation root\n"; passed++;

    fs::create_directories(old); fs::create_directories(target);
    auto sid = NodexRuntimePaths::UserSid();
    Text(old / L"config" / sid / L"prefs.bin", "encrypted-like-original");
    Text(old / L"config" / sid / L"nested" / L"extra.bin", "nested-value");
    Text(old / L"config" / L"S-1-5-99999" / L"other-user.bin", "must-not-copy");
    NodexConfigMigration::Copy(old, target, sid);
    Check(Read(target / L"config" / sid / L"prefs.bin") == "encrypted-like-original", "copy same SID bytes");
    Check(Read(target / L"config" / sid / L"nested" / L"extra.bin") == "nested-value", "copy nested bytes");
    Check(!fs::exists(target / L"config" / L"S-1-5-99999"), "never copy another SID");
    Check(Read(old / L"config" / sid / L"prefs.bin") == "encrypted-like-original", "source preserved");
    std::cout << "PASS same SID copy, nested files, other SID exclusion and source preservation\n"; passed++;
    Text(target / L"config" / sid / L"prefs.bin", "existing-target-wins");
    NodexConfigMigration::Copy(old, target, sid);
    Check(Read(target / L"config" / sid / L"prefs.bin") == "existing-target-wins", "never overwrite target");
    bool rejected = false; try {NodexConfigMigration::Copy(L"relative-root", target, sid);} catch (...) {rejected = true;}
    Check(rejected, "reject relative migration path");
    std::cout << "PASS existing target wins and relative source rejected\n"; passed++;

    auto helperTarget = root / L"helper-target"; fs::create_directories(helperTarget);
    Child migrate; Start(helper, L"--migrate-config \"" + old.wstring() + L"\" \"" + helperTarget.wstring() + L"\"", migrate);
    Check(Exit(migrate) == 0, "original-user helper migrate success");
    Check(Read(helperTarget / L"config" / sid / L"prefs.bin") == "encrypted-like-original", "helper derives actual SID");
    Check(!fs::exists(helperTarget / L"config" / L"S-1-5-99999"), "helper excludes other SID");
    std::cout << "PASS standalone helper derives caller SID without UI/core shutdown\n"; passed++;

    for (int management = 0; management < 2; ++management) {
      auto suffix = std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(management);
      auto readyName = L"Local\\NodexLayoutReady-" + suffix, gateName = L"Local\\NodexLayoutGate-" + suffix;
      Handle ready{CreateEventW(nullptr, TRUE, FALSE, readyName.c_str())}, gate{CreateEventW(nullptr, TRUE, FALSE, gateName.c_str())};
      auto report = root / (management ? L"shutdown-report.txt" : L"normal-report.txt");
      std::wstring value = L"中文 with spaces", link = L"nodex://install-config?url=https%3A%2F%2Ffixture.invalid%2Fa";
      auto arguments = (management ? std::wstring(L"--shutdown ") : L"") + L"--fixture-child \"" + report.wstring() + L"\" \"" + readyName + L"\" \"" + gateName + L"\" \"" + value + L"\" \"" + link + L"\" marker";
      Child launched; Start(package / L"nodex.exe", arguments, launched);
      Check(WaitForSingleObject(ready.value, 5000) == WAIT_OBJECT_0, "child ready");
      if (management) Check(WaitForSingleObject(launched.process.hProcess, 30) == WAIT_TIMEOUT, "shutdown waits for child");
      else Check(Exit(launched) == 0, "normal launcher exits while child waits");
      SetEvent(gate.value);
      if (management) Check(Exit(launched) == 27, "shutdown returns actual child exit code");
      for (int attempt = 0; attempt < 1000 && !fs::exists(report); ++attempt) Sleep(5);
      auto text = Read(report);
      Check(text.find(Utf8(value)) != std::string::npos && text.find(Utf8(link)) != std::string::npos, "Unicode and URI forwarded exactly");
      auto fixturePid = static_cast<DWORD>(std::stoul(text));
      Handle fixture{OpenProcess(SYNCHRONIZE, FALSE, fixturePid)};
      if (fixture.value) Check(WaitForSingleObject(fixture.value, 5000) == WAIT_OBJECT_0, "private child ended");
      std::cout << (management ? "PASS management launcher waits and propagates exit code\n" : "PASS async launcher forwards Unicode and URI arguments\n"); passed++;
    }
    auto entry = package / L"nodex.exe";
    {
      FixtureDesktop desktop;
      Check(desktop.handle != nullptr && SetThreadDesktop(desktop.handle), "enter private desktop for startup failure dialog");
      CheckLauncherError(entry, desktop, L"--fixture-loader-failure", L"0xC0000135");
    }
    // 独占夹具中的界面文件，让 CreateProcess 确定返回 ERROR_SHARING_VIOLATION。
    {
      Handle locked{CreateFileW((package / L"app" / L"nodex.exe").c_str(), GENERIC_READ, 0, nullptr,
                                OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr)};
      Check(locked.value != INVALID_HANDLE_VALUE, "lock private UI fixture");
      Child shutdown;
      Start(entry, L"--shutdown", shutdown);
      Check(Exit(shutdown) == 3, "process creation failure does not prompt in unattended mode");
    }
    std::cout << "PASS interactive startup shows the loader code and management reports process creation failure unattended\n"; passed++;
    auto temporaryRoot = fs::path(temporary);
    if (temporaryRoot.filename().empty()) temporaryRoot = temporaryRoot.parent_path();
    Check(root.parent_path() == temporaryRoot && root.filename().wstring().rfind(L"Nodex-layout-fixture-", 0) == 0, "owned fixture cleanup path");
    fs::remove_all(root);
    std::cout << "RESULT " << passed << " passed; only private fixture processes/config were used\n";
    return 0;
  } catch (std::exception const& error) {std::cerr << "FAIL " << error.what() << "; fixture retained: " << root.string() << "\n"; return 1;}
}
