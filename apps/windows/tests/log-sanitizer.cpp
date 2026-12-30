#include "../windows/Windows/NodexLog.h"
#include <cassert>
#include <chrono>

int main() {
  assert(NodexSanitizeLog("password=\"top secret\"").find("secret") == std::string::npos);
  assert(NodexSanitizeLog("{\"refreshToken\":\"ab cd\\\"ef\"}").find("ab cd") == std::string::npos);
  assert(NodexSanitizeLog("password=\"line1\nline2\"").find("line2") == std::string::npos);
  assert(NodexSanitizeLog("GET https://example.test/subscription/secret-token").find("secret-token") == std::string::npos);
  assert(NodexSanitizeLog("request Bearer abc123").find("abc123") == std::string::npos);
  assert(NodexSanitizeLog("bundle could not load") == "bundle could not load");
  assert(NodexSanitizeLog("Head https://www.gstatic.com:443/generate_204 timeout") ==
         "Head https://www.gstatic.com:443/generate_204 timeout");
  auto path = std::filesystem::temp_directory_path() / ("nodex-host-log-test-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()) + ".log");
  NodexHostLogFile log;
  for (auto kind : {NodexHostLogKind::Warning, NodexHostLogKind::Error, NodexHostLogKind::Startup}) {
    int limit = kind == NodexHostLogKind::Startup ? 20 : 50;
    std::string prefix = kind == NodexHostLogKind::Warning ? "[warning] " : kind == NodexHostLogKind::Error ? "[error] " : "[info] ";
    for (int i = 0; i < limit; i++) log.Append(path, "a\nb", kind, i == 0);
    {
      std::ifstream input(path);
      std::string line;
      int found = 0;
      while (std::getline(input, line)) { assert(line == prefix + "a b"); found++; }
      assert(found == limit);
    }
    log.Append(path, "latest", kind);
    std::ifstream input(path);
    std::string line;
    assert(std::getline(input, line) && line == prefix + "latest");
    assert(!std::getline(input, line));
  }
  std::filesystem::remove(path);
  return 0;
}
