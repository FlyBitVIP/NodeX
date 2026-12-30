#pragma once
#include <windows.h>
#include <filesystem>
#include <string>
#include <vector>
#include <stdexcept>
#include <sddl.h>
#include "NodexConfigDirectory.h"

// 界面程序位于 app 子目录或安装根目录时，配置均相对于同一安装根目录定位。
namespace NodexRuntimePaths {
namespace fs = std::filesystem;
inline fs::path ExecutableDirectory() {
  std::wstring value(32768, L'\0');
  auto count = GetModuleFileNameW(nullptr, value.data(), static_cast<DWORD>(value.size()));
  if (!count || count >= value.size()) throw std::runtime_error("APP_PATH_UNAVAILABLE");
  value.resize(count); return fs::path(value).parent_path();
}
inline fs::path InstallationRoot(fs::path const& executableDirectory) {
  auto parent = executableDirectory.parent_path();
  if (CompareStringOrdinal(executableDirectory.filename().c_str(), -1, L"app", -1, TRUE) == CSTR_EQUAL &&
      fs::is_regular_file(parent / L"nodex.exe")) return parent;
  return executableDirectory;
}
inline fs::path InstallationRoot() { return InstallationRoot(ExecutableDirectory()); }
inline std::wstring UserSid() {
  HANDLE token{};
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) throw std::runtime_error("APP_USER_UNAVAILABLE");
  struct Close { HANDLE value; ~Close() { CloseHandle(value); } } close{token};
  DWORD size{}; GetTokenInformation(token, TokenUser, nullptr, 0, &size);
  std::vector<BYTE> bytes(size);
  if (!size || !GetTokenInformation(token, TokenUser, bytes.data(), size, &size)) throw std::runtime_error("APP_USER_UNAVAILABLE");
  LPWSTR text{};
  if (!ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(bytes.data())->User.Sid, &text)) throw std::runtime_error("APP_USER_UNAVAILABLE");
  std::wstring result(text); LocalFree(text); return result;
}
inline fs::path DataDirectory() { return NodexConfigDirectory::Ensure(InstallationRoot(), UserSid()); }
inline fs::path BundleDirectory(fs::path const& root) {
  auto directory = root / L"resources" / L"Bundle";
  return fs::is_directory(directory) ? directory : root / L"Bundle";
}
inline fs::path CoreExecutable(fs::path const& root) {
  auto executable = root / L"core" / L"nodex-corehost.exe";
  return fs::is_regular_file(executable) ? executable : root / L"nodex-corehost.exe";
}
inline fs::path LogDirectory() {
  auto data = DataDirectory();
  for (auto const& directory : {data / L"core", data / L"core" / L"logs"}) {
    fs::create_directories(directory);
    auto attributes = GetFileAttributesW(directory.c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES || !(attributes & FILE_ATTRIBUTE_DIRECTORY) || (attributes & FILE_ATTRIBUTE_REPARSE_POINT))
      throw std::runtime_error("LOG_DIRECTORY_INVALID");
  }
  return data / L"core" / L"logs";
}
}
