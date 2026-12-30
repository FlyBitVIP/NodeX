#pragma once
#include <atomic>
#include <functional>
#include <mutex>
#include <shared_mutex>
#include <stdexcept>
#include <string>

/**
 * 核心请求的并发门：普通 IPC 可并行，权限交接及其恢复必须独占。
 * pending 必须在取得实际锁后检查，不能让交接前排队的请求绕过恢复。
 * action/resolve 均不可递归调用 Run；resolve 已在独占锁内执行。
 */
class NodexCoreGate {
 public:
  std::string RunRequest(bool changesNetwork, std::function<std::string()> const& action,
                         std::function<std::string()> const& unavailable) {
    if (IsExiting()) return unavailable();
    std::shared_lock lock(lifecycleMutex_, std::defer_lock);
    if (changesNetwork) lock.lock();
    // 退出等待已提交的网络变更。队列中的操作获得锁后需复查退出状态，避免重新开启代理。
    return IsExiting() ? unavailable() : action();
  }

  bool TryExit(std::function<bool()> const& stop) {
    if (exiting_.exchange(true)) return false;
    try {
      std::unique_lock lock(lifecycleMutex_);
      if (stop()) return true;
    } catch (...) {
      exiting_ = false;
      throw;
    }
    exiting_ = false;
    return false;
  }

  bool IsExiting() const noexcept { return exiting_.load(); }

  std::string Run(bool exclusive, std::function<std::string()> action, std::function<std::string()> resolve) {
    if (exclusive) {
      std::unique_lock<std::shared_mutex> lock(mutex_);
      auto error = ResolveLocked(resolve);
      return error.empty() ? action() : error;
    }
    for (;;) {
      {
        std::shared_lock<std::shared_mutex> lock(mutex_);
        if (!pending_.load(std::memory_order_acquire)) return action();
      }
      // shared_mutex 不提供原子升级；释放共享锁再独占恢复，然后循环重新检查。
      // 两次锁之间可能又有交接设置 pending，因此不能恢复后直接运行 action。
      {
        std::unique_lock<std::shared_mutex> lock(mutex_);
        auto error = ResolveLocked(resolve);
        if (!error.empty()) return error;
      }
    }
  }

  /** 仅允许在 Run 的独占 action 或独占 resolve 中调用；不自行再次加锁。 */
  void SetPending(bool pending) noexcept { pending_.store(pending, std::memory_order_release); }
  bool IsPending() const noexcept { return pending_.load(std::memory_order_acquire); }

 private:
  std::string ResolveLocked(std::function<std::string()> const& resolve) {
    if (!pending_.load(std::memory_order_acquire)) return {};
    auto error = resolve();
    if (!error.empty()) return error;
    // 恢复后 pending 仍有效时拒绝原始 IPC，空响应本身不足以确认恢复完成。
    if (pending_.load(std::memory_order_acquire)) throw std::logic_error("pending core handoff was not resolved");
    return {};
  }

  std::shared_mutex mutex_;
  std::atomic<bool> pending_{false};
  std::shared_mutex lifecycleMutex_;
  std::atomic<bool> exiting_{false};
};
