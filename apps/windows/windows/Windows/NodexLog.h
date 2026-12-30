#pragma once
#include <algorithm>
#include <array>
#include <filesystem>
#include <fstream>
#include <regex>
#include <string>

enum class NodexHostLogKind { Startup, Warning, Error };
inline constexpr std::array<size_t, 3> NodexHostLogLimits{20, 50, 50};

// 宿主启动问题可能发生在 Go 服务可用之前。该文件按进程重置，
// 并在下一次写入将超过条数或 1 MiB 上限时滚动。
class NodexHostLogFile {
 public:
  void Append(std::filesystem::path const& path, std::string text, NodexHostLogKind kind, bool reset = false) {
    constexpr std::array<char const*, 3> labels{"[info] ", "[warning] ", "[error] "};
    auto index = static_cast<size_t>(kind);
    text.resize((std::min)(text.size(), size_t{4096}));
    std::replace(text.begin(), text.end(), '\r', ' ');
    std::replace(text.begin(), text.end(), '\n', ' ');
    text.insert(0, labels[index]);
    text.push_back('\n');
    bool rotate = reset || !started_ || counts_[index] >= NodexHostLogLimits[index] || bytes_ + text.size() > (1u << 20);
    std::ofstream stream(path, std::ios::binary | (rotate ? std::ios::trunc : std::ios::app));
    stream.write(text.data(), static_cast<std::streamsize>(text.size()));
    stream.close();
    if (!stream) {
      started_ = false;
      return;
    }
    if (rotate) {
      counts_ = {};
      bytes_ = 0;
    }
    started_ = true;
    counts_[index]++;
    bytes_ += text.size();
  }

 private:
  std::array<size_t, 3> counts_{};
  size_t bytes_{};
  bool started_{};
};

inline std::string NodexSanitizeLog(std::string const& message) {
  static const std::regex credential(R"((token|password|authorization|secret)["']?\s*[:=])", std::regex::icase);
  static const std::regex userInfo(R"((https?://)[^/@\s<>]+@)", std::regex::icase);
  static const std::regex subscription(R"((https?://[^\s<>"'?#]+?/(?:subscription|subscribe|sub|s)/)[^\s<>"']+)", std::regex::icase);
  static const std::regex bearer(R"(Bearer\s+[^\s,]+)", std::regex::icase);
  auto text = message.substr(0, 4096);
  // 宿主日志可能收到整段包含多行密钥的 JS 对象，避免把对象写入启动日志。
  // 普通请求保留路径、端口和错误原因，方便与内核报告核对。
  if (std::regex_search(text, credential)) return "诊断事件包含认证信息";
  text = std::regex_replace(text, userInfo, "$1");
  text = std::regex_replace(text, subscription, "$1");
  return std::regex_replace(text, bearer, "Bearer ***");
}
