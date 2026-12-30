#pragma once
#include <filesystem>
#include <string>
#include <stdexcept>
#include <sddl.h>
#include <aclapi.h>

namespace NodexConfigDirectory {
inline bool TrustedOwner(PSID owner, std::wstring const& sid) {
  PSID expected{};
  if (!owner || !ConvertStringSidToSidW(sid.c_str(), &expected)) return false;
  bool trusted = EqualSid(owner, expected) || IsWellKnownSid(owner, WinLocalSystemSid) || IsWellKnownSid(owner, WinBuiltinAdministratorsSid);
  LocalFree(expected); return trusted;
}

// 仅在旧管道关闭后补齐缺失的备份，避免覆盖当前安装的恢复凭据。
inline bool MigrateProxyRecovery(std::filesystem::path const& oldCore,
    std::filesystem::path const& newCore, bool previousPipeAbsent) {
  if (!previousPipeAbsent) return true;
  auto marker = newCore / L"legacy-proxy-migration-v1.done";
  if (std::filesystem::exists(marker)) return true;
  auto source = oldCore / L"system-proxy-backup.json", target = newCore / L"system-proxy-backup.json";
  if (std::filesystem::exists(source) && !std::filesystem::exists(target)) {
    if (std::filesystem::file_size(source) > 1024 * 1024) return false;
    if (!CopyFileW(source.c_str(), target.c_str(), TRUE) && GetLastError() != ERROR_FILE_EXISTS) return false;
  }
  // 包含新目录已有备份、明确没有旧备份两种情况；Go 消费新备份后也不能复活旧值。
  auto handle = CreateFileW(marker.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr, CREATE_NEW,
    FILE_ATTRIBUTE_NORMAL | FILE_FLAG_WRITE_THROUGH, nullptr);
  if (handle == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_FILE_EXISTS;
  char const version[] = "v1\n"; DWORD written{};
  bool saved = WriteFile(handle, version, sizeof(version) - 1, &written, nullptr) && written == sizeof(version) - 1 && FlushFileBuffers(handle);
  CloseHandle(handle); return saved;
}

// config 位于安装目录；各系统账户仍隔离，不能把订阅凭据暴露给另一账户。
// 安装器只授予 config 根目录写入权，不放开 EXE、DLL 或 Bundle 的权限。
inline std::filesystem::path Ensure(std::filesystem::path const& executableDirectory, std::wstring const& sid) {
  if (sid.rfind(L"S-1-", 0) != 0 || sid.find_first_not_of(L"S-0123456789") != std::wstring::npos)
    throw std::runtime_error("INVALID_CONFIG_OWNER");
  auto root = executableDirectory / L"config";
  std::error_code error;
  std::filesystem::create_directories(root, error);
  if (error) throw std::runtime_error("APP_CONFIG_PERMISSION");
  auto rootAttributes = GetFileAttributesW(root.c_str());
  if (rootAttributes == INVALID_FILE_ATTRIBUTES || !(rootAttributes & FILE_ATTRIBUTE_DIRECTORY) || (rootAttributes & FILE_ATTRIBUTE_REPARSE_POINT))
    throw std::runtime_error("APP_CONFIG_PERMISSION");
  auto directory = root / sid;
  auto rule = L"D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;" + sid + L")";
  PSECURITY_DESCRIPTOR descriptor{};
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(rule.c_str(), SDDL_REVISION_1, &descriptor, nullptr))
    throw std::runtime_error("APP_CONFIG_PERMISSION");
  struct Release { PSECURITY_DESCRIPTOR value; ~Release() { LocalFree(value); } } retained{descriptor};
  SECURITY_ATTRIBUTES attributes{sizeof(attributes), descriptor, FALSE};
  if (!CreateDirectoryW(directory.c_str(), &attributes) && GetLastError() != ERROR_ALREADY_EXISTS)
    throw std::runtime_error("APP_CONFIG_PERMISSION");
  // 按句柄设置 ACL，不跟随预先放置的 junction/symlink，也避免路径替换竞态。
  auto handle = CreateFileW(directory.c_str(), READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES,
    FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (handle == INVALID_HANDLE_VALUE) throw std::runtime_error("APP_CONFIG_PERMISSION");
  struct Close { HANDLE value; ~Close() { CloseHandle(value); } } opened{handle};
  BY_HANDLE_FILE_INFORMATION info{};
  if (!GetFileInformationByHandle(handle, &info) || !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) || (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT))
    throw std::runtime_error("APP_CONFIG_PERMISSION");
  PSID actualOwner{}; PSECURITY_DESCRIPTOR ownerDescriptor{};
  auto ownerResult = GetSecurityInfo(handle, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION,
    &actualOwner, nullptr, nullptr, nullptr, &ownerDescriptor);
  Release ownerRecord{ownerDescriptor};
  // 仅修改 DACL 不能夺走原 Owner 的 WRITE_DAC，必须拒绝其他用户预先占位的目录。
  if (ownerResult != ERROR_SUCCESS || !TrustedOwner(actualOwner, sid))
    throw std::runtime_error("APP_CONFIG_PERMISSION");
  PACL acl{}; BOOL present{}, defaulted{};
  if (!GetSecurityDescriptorDacl(descriptor, &present, &acl, &defaulted) || !present ||
      SetSecurityInfo(handle, SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, nullptr, nullptr, acl, nullptr) != ERROR_SUCCESS)
    throw std::runtime_error("APP_CONFIG_PERMISSION");
  return directory;
}
}
