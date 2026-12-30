#pragma once

#include <chrono>
#include <condition_variable>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <thread>

// 原生桥的工作线程按需创建，空闲后退出。等待 IPC 的慢任务不会占用窗口与连接控制的名额。
// 线程持有队列的共享所有权，React 实例重建不销毁正在执行的 Promise，也不阻塞 UI 等待线程退出。
class NodexWorkPool final {
  struct Job {
    size_t bytes;
    std::function<void()> run;
  };
  struct State {
    std::mutex mutex;
    std::condition_variable wake;
    std::deque<Job> pending;
    size_t bytes{}, workers{}, active{};
  };
  std::shared_ptr<State> state_ = std::make_shared<State>();
  const size_t limit_;

  static void Work(std::shared_ptr<State> state) noexcept {
    std::unique_lock lock(state->mutex);
    for (;;) {
      if (!state->wake.wait_for(lock, std::chrono::seconds(15), [&] {return !state->pending.empty();})) {
        --state->workers;
        return;
      }
      auto job = std::move(state->pending.front());
      state->pending.pop_front();
      state->bytes -= job.bytes;
      ++state->active;
      lock.unlock();
      try { job.run(); } catch (...) { /* 桥接层已处理失败，失效的回调不能终止工作线程。 */ }
      job.run = nullptr;
      lock.lock();
      --state->active;
    }
  }

 public:
  explicit NodexWorkPool(size_t limit) : limit_(limit) {}

  bool Submit(size_t bytes, std::function<void()> job) {
    auto state = state_;
    std::unique_lock lock(state->mutex);
    // 单个合法的大型备份可独立执行，限制的是排队积压的总量。
    if (state->pending.size() >= 128 || (!state->pending.empty() && state->bytes + bytes > 64 * 1024 * 1024)) return false;
    state->pending.push_back({bytes, std::move(job)});
    state->bytes += bytes;
    if (state->workers < limit_ && state->workers < state->active + state->pending.size()) {
      try {
        std::thread(Work, state).detach();
        ++state->workers;
      } catch (...) {
        if (!state->workers) {
          state->bytes -= bytes;
          state->pending.pop_back();
          return false;
        }
      }
    }
    lock.unlock();
    state->wake.notify_one();
    return true;
  }
};

inline NodexWorkPool& NodexWorkPoolFor(std::string const& method) {
  static NodexWorkPool probes(32), observation(3), controls(4), dialogs(2), ordinary(8);
  if (method == "core.delay" || method == "core.previewDelay") return probes;
  if (method == "core.snapshot" || method == "links.poll" || method == "traffic.get") return observation;
  if (method == "core.select" || method == "core.mode" || method == "core.stop" || method == "core.start" ||
      method.compare(0, 7, "window.") == 0) return controls;
  if (method == "files.pick" || method == "appearance.background.pick" ||
      method == "configBackup.importFile" || method == "configBackup.exportFile") return dialogs;
  return ordinary;
}
