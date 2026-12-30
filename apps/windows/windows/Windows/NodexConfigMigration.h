#pragma once
#include <windows.h>
#include <filesystem>
#include <string>
#include <stdexcept>
#include "NodexConfigDirectory.h"

// 安装目录变更后只补当前原用户的配置。源保留不动、目标已有值优先，不遍历其他 SID。
namespace NodexConfigMigration {
namespace fs = std::filesystem;
inline void Directory(fs::path const& path) {
  auto attributes = GetFileAttributesW(path.c_str());
  if (attributes == INVALID_FILE_ATTRIBUTES || !(attributes & FILE_ATTRIBUTE_DIRECTORY) || (attributes & FILE_ATTRIBUTE_REPARSE_POINT))
    throw std::runtime_error("CONFIG_MIGRATION_PATH_INVALID");
}
inline bool Within(fs::path const& path, fs::path const& parent) {
  auto child = path.lexically_normal().wstring(), root = parent.lexically_normal().wstring();
  if (!root.empty() && root.back() != L'\\') root += L'\\';
  return child.size() >= root.size() && CompareStringOrdinal(child.data(), static_cast<int>(root.size()), root.data(), static_cast<int>(root.size()), TRUE) == CSTR_EQUAL;
}
inline bool Same(fs::path const& left, fs::path const& right) {
  return CompareStringOrdinal(left.lexically_normal().c_str(), -1, right.lexically_normal().c_str(), -1, TRUE) == CSTR_EQUAL;
}
inline void Copy(fs::path const& oldRoot, fs::path const& newRoot, std::wstring const& sid) {
  if (!oldRoot.is_absolute() || !newRoot.is_absolute() || oldRoot == oldRoot.root_path() || newRoot == newRoot.root_path())
    throw std::runtime_error("CONFIG_MIGRATION_PATH_INVALID");
  if (sid.rfind(L"S-1-", 0) != 0 || sid.find_first_not_of(L"S-0123456789") != std::wstring::npos)
    throw std::runtime_error("CONFIG_MIGRATION_OWNER_INVALID");
  Directory(oldRoot); Directory(newRoot);
  if (Same(oldRoot, newRoot)) return;
  auto source = oldRoot / L"config" / sid;
  if (!fs::exists(source)) return;
  Directory(oldRoot / L"config"); Directory(source);
  auto target = NodexConfigDirectory::Ensure(newRoot, sid);
  if (Same(source, target) || Within(source, target) || Within(target, source)) throw std::runtime_error("CONFIG_MIGRATION_OVERLAP");
  for (auto const& entry : fs::recursive_directory_iterator(source)) {
    auto relative = entry.path().lexically_relative(source);
    if (relative.empty() || relative.is_absolute()) throw std::runtime_error("CONFIG_MIGRATION_PATH_INVALID");
    for (auto const& part : relative) if (part == L"..") throw std::runtime_error("CONFIG_MIGRATION_PATH_INVALID");
    auto destination = target / relative;
    auto attributes = GetFileAttributesW(entry.path().c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES || (attributes & FILE_ATTRIBUTE_REPARSE_POINT)) throw std::runtime_error("CONFIG_MIGRATION_REPARSE_POINT");
    if (attributes & FILE_ATTRIBUTE_DIRECTORY) {
      fs::create_directory(destination); Directory(destination);
    } else {
      Directory(destination.parent_path());
      auto existing = GetFileAttributesW(destination.c_str());
      if (existing != INVALID_FILE_ATTRIBUTES) {
        if (existing & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) throw std::runtime_error("CONFIG_MIGRATION_TARGET_INVALID");
        continue;
      }
      // 先完整复制到同目录临时文件再原子更名；中途磁盘失败不能留下看似存在的半份主配置。
      auto temporary = destination.parent_path() / (L".nodex-migrate-" + std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(GetTickCount64()) + L".tmp");
      if (!CopyFileW(entry.path().c_str(), temporary.c_str(), TRUE)) throw std::runtime_error("CONFIG_MIGRATION_COPY_FAILED");
      if (!MoveFileW(temporary.c_str(), destination.c_str())) {
        auto error = GetLastError(); DeleteFileW(temporary.c_str());
        if (error != ERROR_ALREADY_EXISTS && error != ERROR_FILE_EXISTS) throw std::runtime_error("CONFIG_MIGRATION_COPY_FAILED");
      }
    }
  }
}
}
