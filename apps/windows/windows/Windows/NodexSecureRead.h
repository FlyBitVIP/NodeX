#pragma once
#include <filesystem>
#include <fstream>
#include <array>
#include <stdexcept>
#include <string>
#include <vector>
#include <objbase.h>
#include <wincrypt.h>
#include <winrt/Windows.Data.Json.h>

namespace NodexSecureRead {
struct Error : std::runtime_error {
  char const* code;
  bool retryable;
  Error(char const* code, char const* message, bool retryable = false)
      : std::runtime_error(message), code(code), retryable(retryable) {}
};

inline Error TooLarge() { return {"STORAGE_TOO_LARGE", "本地配置超过安全存储大小限制。"}; }
inline Error ReadFailed() { return {"STORAGE_READ_FAILED", "暂时无法读取本地配置，请稍后重试。", true}; }
inline Error WriteFailed() { return {"STORAGE_WRITE_FAILED", "无法写入本地配置，原配置仍已保留。", true}; }
inline Error RecoveryFailed() { return {"STORAGE_RECOVERY_FAILED", "无法备份并恢复本地配置，原配置仍已保留。", true}; }

struct Handle {
  HANDLE value;
  ~Handle() { if (value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  explicit operator bool() const { return value != INVALID_HANDLE_VALUE; }
};

// 只清理本次事务实际创建的文件。成功提交后由调用方解除自动清理。
struct StagedFile {
  std::filesystem::path path;
  bool created = false;
  ~StagedFile() { if (created) DeleteFileW(path.c_str()); }
};

inline std::wstring UniqueSuffix() {
  GUID identifier{};
  winrt::check_hresult(CoCreateGuid(&identifier));
  wchar_t text[39]{};
  if (StringFromGUID2(identifier, text, 39) == 0) throw WriteFailed();
  return text;
}

inline void WriteBytes(HANDLE output, void const* bytes, DWORD count, Error const& failure) {
  DWORD written{};
  if (!WriteFile(output, bytes, count, &written, nullptr) || written != count) throw failure;
}

inline void SaveJson(StagedFile& staging, winrt::Windows::Data::Json::IJsonValue const& value, size_t maxBytes) {
  auto plaintext = winrt::to_string(value.Stringify());
  struct WipeText { std::string& value; ~WipeText() { SecureZeroMemory(value.data(), value.size()); } } text{plaintext};
  if (plaintext.size() > maxBytes) throw TooLarge();
  Handle output{CreateFileW(staging.path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr)};
  if (!output) throw WriteFailed();
  staging.created = true;
  WriteBytes(output.value, plaintext.data(), static_cast<DWORD>(plaintext.size()), WriteFailed());
  if (!FlushFileBuffers(output.value)) throw WriteFailed();
}

inline void Write(std::filesystem::path const& target, winrt::Windows::Data::Json::IJsonValue const& value, size_t maxBytes) {
  StagedFile staging{target.wstring() + L".new-" + UniqueSuffix()};
  SaveJson(staging, value, maxBytes);
  if (!MoveFileExW(staging.path.c_str(), target.c_str(), MOVEFILE_WRITE_THROUGH | MOVEFILE_REPLACE_EXISTING)) throw WriteFailed();
  staging.created = false;
}

inline std::filesystem::path Recover(std::filesystem::path const& target, std::filesystem::path const& legacy,
    winrt::Windows::Data::Json::IJsonValue const& value, size_t maxBytes) {
  auto current = std::filesystem::exists(target);
  auto const& source = current ? target : legacy;
  auto suffix = UniqueSuffix();
  StagedFile staging{target.wstring() + L".new-" + suffix};
  StagedFile backup{target.wstring() + L".recovery-" + suffix};
  SaveJson(staging, value, maxBytes);
  {
    // 备份原始文件的每个字节，包括无法解密或超过读取上限的记录；在私有目录中创建新文件。
    Handle input{CreateFileW(source.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr)};
    if (!input) throw RecoveryFailed();
    Handle output{CreateFileW(backup.path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr)};
    if (!output) throw RecoveryFailed();
    backup.created = true;
    std::array<char, 64 * 1024> bytes;
    for (;;) {
      DWORD count{};
      if (!ReadFile(input.value, bytes.data(), static_cast<DWORD>(bytes.size()), &count, nullptr)) throw RecoveryFailed();
      if (count == 0) break;
      WriteBytes(output.value, bytes.data(), count, RecoveryFailed());
    }
    if (!FlushFileBuffers(output.value)) throw RecoveryFailed();
  }
  // 从旧目录恢复时不改原文件，也不覆盖恢复期间另外创建的当前记录。
  auto flags = MOVEFILE_WRITE_THROUGH | (current ? MOVEFILE_REPLACE_EXISTING : 0);
  if (!MoveFileExW(staging.path.c_str(), target.c_str(), flags)) throw RecoveryFailed();
  staging.created = false;
  backup.created = false;
  return std::move(backup.path);
}

// 优先读取当前安装记录。仅对旧 DPAPI 数据解密，验证 JSON 后原子迁移到用户私有目录。
// 返回显式 value 包装，缺记录的 null 与已存在但内容为 {} 的坏设置不可混淆。
inline winrt::Windows::Data::Json::JsonObject Read(std::filesystem::path const& target,
    std::filesystem::path const& legacy, size_t maxBytes) {
  namespace json = winrt::Windows::Data::Json;
  json::JsonObject result;
  auto source = std::filesystem::exists(target) ? target : legacy;
  if (!std::filesystem::exists(source)) {
    result.SetNamedValue(L"value", json::JsonValue::CreateNullValue()); return result;
  }
  // DPAPI 密文含头部与摘要开销，解密后单独检查明文字节上限。
  const auto maxCipherBytes = maxBytes + 64 * 1024;
  std::error_code sizeError;
  const auto length = std::filesystem::file_size(source, sizeError);
  if (sizeError) throw ReadFailed();
  if (length > maxCipherBytes) throw TooLarge();
  std::ifstream input(source, std::ios::binary);
  if (!input) throw ReadFailed();
  std::vector<BYTE> bytes(static_cast<size_t>(length) + 1);
  input.read(reinterpret_cast<char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
  bytes.resize(static_cast<size_t>(input.gcount()));
  if (input.bad() || bytes.size() != length) throw ReadFailed();
  input.close();
  // 旧 DPAPI 记录以二进制版本号开头，普通 UTF-8 JSON 无此控制字符。
  const bool sealed = !bytes.empty() && bytes.front() == 1;
  std::string plaintext;
  if (sealed) {
    DATA_BLOB encrypted{static_cast<DWORD>(bytes.size()), bytes.data()}, decoded{};
    if (!CryptUnprotectData(&encrypted, nullptr, nullptr, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &decoded)) {
      switch (GetLastError()) {
      case ERROR_INVALID_DATA:
      case ERROR_INVALID_PARAMETER:
      case ERROR_INVALID_PASSWORD:
      case static_cast<DWORD>(NTE_BAD_KEY_STATE):
      case static_cast<DWORD>(NTE_BAD_KEY):
      case static_cast<DWORD>(NTE_BAD_DATA):
      case static_cast<DWORD>(NTE_NO_KEY):
      case static_cast<DWORD>(NTE_BAD_KEYSET):
        throw Error("STORAGE_DECRYPT_FAILED", "无法解密旧配置，已保留原文件。");
      default: throw ReadFailed();
      }
    }
    struct Wipe {
      DATA_BLOB& value;
      ~Wipe() { SecureZeroMemory(value.pbData, value.cbData); LocalFree(value.pbData); }
    } retained{decoded};
    if (decoded.cbData > maxBytes) throw TooLarge();
    plaintext.assign(reinterpret_cast<char*>(decoded.pbData), decoded.cbData);
  } else {
    if (bytes.size() > maxBytes) throw TooLarge();
    plaintext.assign(bytes.begin(), bytes.end());
  }
  struct WipeText { std::string& value; ~WipeText() { SecureZeroMemory(value.data(), value.size()); } } text{plaintext};
  json::JsonValue value{nullptr};
  bool parsed = false;
  try { parsed = json::JsonValue::TryParse(winrt::to_hstring(plaintext), value); }
  catch (winrt::hresult_error const& error) {
    if (error.code() != HRESULT_FROM_WIN32(ERROR_NO_UNICODE_TRANSLATION)) throw;
  }
  if (!parsed) throw Error("STORAGE_CORRUPT", "本地配置内容已损坏。");
  if (sealed || source != target) {
    StagedFile staging{target.wstring() + L".migrate-" + UniqueSuffix()};
    SaveJson(staging, value, maxBytes);
    // 跨目录迁移时保留旧文件，且不能覆盖同时出现的新记录。
    const DWORD flags = MOVEFILE_WRITE_THROUGH | (source == target ? MOVEFILE_REPLACE_EXISTING : 0);
    if (!MoveFileExW(staging.path.c_str(), target.c_str(), flags))
      throw Error("STORAGE_MIGRATION_FAILED", "暂时无法迁移旧配置，请稍后重试。", true);
    staging.created = false;
  }
  result.SetNamedValue(L"value", value);
  return result;
}
}
