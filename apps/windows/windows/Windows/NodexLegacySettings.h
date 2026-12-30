#pragma once
#include <filesystem>
#include <fstream>
#include <iterator>
#include <stdexcept>
#include <string>
#include <winrt/Windows.Data.Json.h>

namespace NodexLegacySettings {
constexpr size_t MaxBytes = 256 * 1024;

struct ReadError : std::runtime_error {
  std::string code;
  ReadError(char const* code, char const* message) : std::runtime_error(message), code(code) {}
};

// 只供应用设置首次迁移：调用方固定旧文件路径，不接受 JS 路径，不连接运行中的 Go/Mihomo。
// 缺文件与坏文件严格区分；读取不会补默认值，也不会修改旧文件。
inline winrt::Windows::Data::Json::JsonObject Read(std::filesystem::path const& file) {
  namespace json = winrt::Windows::Data::Json;
  std::error_code error;
  bool present = std::filesystem::exists(file, error);
  if (error) throw ReadError("SETTINGS_LEGACY_READ", "无法读取旧版应用设置，请检查文件访问权限");
  json::JsonObject result;
  result.SetNamedValue(L"present", json::JsonValue::CreateBooleanValue(present));
  if (!present) return result;
  auto size = std::filesystem::file_size(file, error);
  if (error) throw ReadError("SETTINGS_LEGACY_READ", "无法读取旧版应用设置文件");
  if (size > MaxBytes) throw ReadError("SETTINGS_LEGACY_TOO_LARGE", "旧版应用设置超过 256 KiB 限制，未覆盖原文件");
  std::ifstream input(file, std::ios::binary);
  if (!input) throw ReadError("SETTINGS_LEGACY_READ", "无法读取旧版应用设置，请检查文件访问权限");
  // 有界读取也覆盖预检之后文件增长的情况。
  std::string bytes(MaxBytes + 1, '\0');
  input.read(bytes.data(), static_cast<std::streamsize>(bytes.size()));
  bytes.resize(static_cast<size_t>(input.gcount()));
  if (input.bad()) throw ReadError("SETTINGS_LEGACY_READ", "读取旧版应用设置失败");
  if (bytes.size() > MaxBytes) throw ReadError("SETTINGS_LEGACY_TOO_LARGE", "旧版应用设置超过 256 KiB 限制，未覆盖原文件");
  if (bytes.empty() || !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, bytes.data(), static_cast<int>(bytes.size()), nullptr, 0))
    throw ReadError("SETTINGS_LEGACY_INVALID", "旧版应用设置编码或内容无效，未覆盖原文件");
  json::JsonObject settings;
  if (!json::JsonObject::TryParse(winrt::to_hstring(bytes), settings))
    throw ReadError("SETTINGS_LEGACY_INVALID", "旧版应用设置不是有效的 JSON 对象，未覆盖原文件");
  result.SetNamedValue(L"settings", settings);
  return result;
}
}
