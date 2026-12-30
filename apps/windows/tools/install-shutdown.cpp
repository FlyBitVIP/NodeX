#include "../windows/Windows/NodexInstallShutdown.h"
#include "../windows/Windows/NodexConfigMigration.h"
#include <cerrno>
#include <cstdlib>

int wmain(int count, wchar_t** arguments) {
  using namespace NodexInstallShutdown;
  if (count == 4 && std::wstring(arguments[1]) == L"--migrate-config") {
    std::wstring sid;
    if (!CurrentSid(sid)) return IdentityUnavailable;
    try {NodexConfigMigration::Copy(arguments[2], arguments[3], sid); return Success;}
    catch (...) {return RequestFailed;}
  }
  if (count == 3 && std::wstring(arguments[1]) == L"--same-user") {
    wchar_t* end{}; errno = 0;
    auto pid = wcstoul(arguments[2], &end, 10);
    if (errno || !end || *end || !pid || arguments[2][0] == L'-') return IdentityUnavailable;
    return SameUserProcess(static_cast<DWORD>(pid));
  }
  if (count != 2 || std::wstring(arguments[1]) != L"--ui") return RequestFailed;
  std::wstring sid;
  if (!CurrentSid(sid)) return IdentityUnavailable;
  Options options; options.mutexName = L"Local\\nodex-ui-" + sid;
  return StopUi(options);
}
