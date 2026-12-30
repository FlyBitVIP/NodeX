#include "../windows/Windows/NodexCoreGate.h"
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <future>
#include <iostream>
#include <mutex>
#include <string>
#include <thread>
#ifdef _WIN32
#include "../windows/Windows/NodexPipeClient.h"
#include <vector>
#endif

using namespace std::chrono_literals;

// 超时直接结束测试进程，避免 std::future 的析构等待掩盖死锁并永久挂住测试。
static void Require(bool condition, char const* message) {
  if (!condition) { std::cerr << "FAILED: " << message << '\n'; std::exit(1); }
}

template <typename T> static T Complete(std::future<T>& result) {
  Require(result.wait_for(5s) == std::future_status::ready, "worker exceeded bounded wait");
  return result.get();
}

static void QueuedRequestsCannotSkipPending() {
  NodexCoreGate gate;
  std::promise<void> entered, release, readerAttempted, writerAttempted;
  auto releaseSignal = release.get_future().share();
  std::atomic<int> rawCalls{0}, resolutions{0};
  auto resolver = [&] { ++resolutions; return std::string("ELEVATION_PENDING"); };
  auto promotion = std::async(std::launch::async, [&] {
    return gate.Run(true, [&] {
      entered.set_value();
      Require(releaseSignal.wait_for(5s) == std::future_status::ready, "promotion release timeout");
      gate.SetPending(true);
      return std::string("promotion timed out");
    }, resolver);
  });
  auto enteredSignal = entered.get_future();
  Require(enteredSignal.wait_for(5s) == std::future_status::ready, "exclusive did not enter");
  auto reader = std::async(std::launch::async, [&] {
    readerAttempted.set_value();
    return gate.Run(false, [&] { ++rawCalls; return std::string("unexpected reader raw"); }, resolver);
  });
  auto writer = std::async(std::launch::async, [&] {
    writerAttempted.set_value();
    return gate.Run(true, [&] { ++rawCalls; return std::string("unexpected writer raw"); }, resolver);
  });
  auto readerStarted = readerAttempted.get_future(), writerStarted = writerAttempted.get_future();
  Require(readerStarted.wait_for(5s) == std::future_status::ready, "reader did not start");
  Require(writerStarted.wait_for(5s) == std::future_status::ready, "second exclusive did not start");
  // 两个请求在权限交接期间排队，获得锁后必须重新检查 pending。
  Require(reader.wait_for(30ms) == std::future_status::timeout, "reader bypassed exclusive lock");
  Require(writer.wait_for(30ms) == std::future_status::timeout, "writer bypassed exclusive lock");
  release.set_value();
  Require(Complete(promotion) == "promotion timed out", "promotion response changed");
  Require(Complete(reader) == "ELEVATION_PENDING", "queued reader skipped resolver");
  Require(Complete(writer) == "ELEVATION_PENDING", "queued exclusive skipped resolver");
  Require(rawCalls == 0 && resolutions == 2, "raw request ran while unresolved");
  Require(gate.IsPending(), "failed resolution cleared pending guard");
}

static void SuccessfulResolutionAllowsActions() {
  NodexCoreGate gate;
  auto unexpected = [] { return std::string("unexpected resolver"); };
  gate.Run(true, [&] { gate.SetPending(true); return std::string(); }, unexpected);
  int resolved = 0, actions = 0;
  auto result = gate.Run(false, [&] { ++actions; return std::string("snapshot"); }, [&] {
    ++resolved; gate.SetPending(false); return std::string();
  });
  Require(result == "snapshot" && resolved == 1 && actions == 1 && !gate.IsPending(), "shared action did not resume after recovery");
  gate.Run(true, [&] { gate.SetPending(true); return std::string(); }, unexpected);
  result = gate.Run(true, [&] { ++actions; return std::string("next promotion"); }, [&] {
    ++resolved; gate.SetPending(false); return std::string();
  });
  Require(result == "next promotion" && resolved == 2 && actions == 2, "exclusive action did not resume after recovery");
}

static void ReadersReallyRunInParallel() {
  NodexCoreGate gate;
  std::mutex mutex;
  std::condition_variable condition;
  int entered = 0;
  bool release = false;
  auto reader = [&] {
    return gate.Run(false, [&] {
      std::unique_lock<std::mutex> lock(mutex);
      ++entered; condition.notify_all();
      Require(condition.wait_for(lock, 5s, [&] { return release; }), "shared reader release timeout");
      return std::string("read");
    }, [] { return std::string("unexpected resolver"); });
  };
  auto first = std::async(std::launch::async, reader), second = std::async(std::launch::async, reader);
  {
    std::unique_lock<std::mutex> lock(mutex);
    Require(condition.wait_for(lock, 5s, [&] { return entered == 2; }), "ordinary readers serialized");
    release = true;
  }
  condition.notify_all();
  Require(Complete(first) == "read" && Complete(second) == "read", "parallel read failed");
}

static void InvalidResolverNeverAllowsRaw() {
  NodexCoreGate gate;
  gate.Run(true, [&] { gate.SetPending(true); return std::string(); }, [] { return std::string(); });
  bool ran = false, rejected = false;
  try { gate.Run(false, [&] { ran = true; return std::string(); }, [] { return std::string(); }); }
  catch (std::logic_error const&) { rejected = true; }
  Require(rejected && !ran && gate.IsPending(), "empty resolver silently opened pending gate");
}

static void ExitDrainsNetworkChangesWithoutWaitingForReads() {
  NodexCoreGate gate;
  std::promise<void> mutationEntered, readEntered, releaseMutation, releaseRead;
  auto mutationReady = mutationEntered.get_future(), readReady = readEntered.get_future();
  auto finishMutation = releaseMutation.get_future(), finishRead = releaseRead.get_future();
  auto unavailable = [] { return std::string("exiting"); };
  auto mutation = std::async(std::launch::async, [&] {
    return gate.RunRequest(true, [&] {
      mutationEntered.set_value();
      Require(finishMutation.wait_for(5s) == std::future_status::ready, "network change release timeout");
      return std::string("network applied");
    }, unavailable);
  });
  auto read = std::async(std::launch::async, [&] {
    return gate.RunRequest(false, [&] {
      readEntered.set_value();
      Require(finishRead.wait_for(5s) == std::future_status::ready, "read release timeout");
      return std::string("read finished");
    }, unavailable);
  });
  Require(mutationReady.wait_for(5s) == std::future_status::ready, "network change did not start");
  Require(readReady.wait_for(5s) == std::future_status::ready, "read did not start");
  auto exit = std::async(std::launch::async, [&] { return gate.TryExit([] { return true; }); });
  const auto deadline = std::chrono::steady_clock::now() + 5s;
  while (!gate.IsExiting() && std::chrono::steady_clock::now() < deadline) std::this_thread::yield();
  Require(gate.IsExiting(), "exit admission did not close");
  auto unexpected = [] { return std::string("unexpected action"); };
  Require(gate.RunRequest(true, unexpected, unavailable) == "exiting", "new network change bypassed exit admission");
  Require(exit.wait_for(30ms) == std::future_status::timeout, "exit did not wait for a running network change");
  releaseMutation.set_value();
  Require(Complete(mutation) == "network applied", "accepted network change was interrupted");
  Require(Complete(exit), "long read blocked exit cleanup");
  Require(gate.RunRequest(false, unexpected, unavailable) == "exiting", "polling could restart the core after exit");
  releaseRead.set_value();
  Require(Complete(read) == "read finished", "running read should be allowed to complete");
}

static void FailedExitReopensAdmissionForRetry() {
  NodexCoreGate gate;
  Require(!gate.TryExit([] { return false; }) && !gate.IsExiting(), "failed cleanup blocked retry");
  auto action = [] { return std::string("applied"); };
  auto unavailable = [] { return std::string("exiting"); };
  Require(gate.RunRequest(true, action, unavailable) == "applied", "failed exit left controls disabled");
  Require(gate.TryExit([] { return true; }) && gate.IsExiting(), "cleanup retry failed");
}

#ifdef _WIN32
// 私有测试管道逐个释放实例，模拟八个读者同时竞争。
// 连接需同时保持，以验证并发测速不会被串行化。
static void ConcurrentClientsWaitForPipeInstances() {
  const auto name = L"\\\\.\\pipe\\nodex-delay-test-" + std::to_wstring(GetCurrentProcessId());
  auto server = [&] {
    auto pipe = CreateNamedPipeW(name.c_str(), PIPE_ACCESS_DUPLEX,
                                 PIPE_TYPE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                                 PIPE_UNLIMITED_INSTANCES, 1024, 1024, 0, nullptr);
    Require(pipe != INVALID_HANDLE_VALUE, "private test pipe creation failed");
    return pipe;
  };
  std::vector<HANDLE> servers{server()};
  std::vector<HANDLE> clients{NodexOpenCorePipe(name, 3000)};
  Require(clients.front() != INVALID_HANDLE_VALUE, "initial busy pipe unavailable");
  std::vector<std::future<HANDLE>> readers;
  for (int i = 0; i < 8; ++i) {
    readers.push_back(std::async(std::launch::async, [&] {return NodexOpenCorePipe(name, 3000);}));
  }
  Require(readers.front().wait_for(35ms) == std::future_status::timeout, "busy pipe failed immediately");
  auto accept = std::async(std::launch::async, [&] {
    for (int i = 0; i < 8; ++i) {
      auto pipe = server(); servers.push_back(pipe);
      Require(ConnectNamedPipe(pipe, nullptr) || GetLastError() == ERROR_PIPE_CONNECTED, "connect test pipe");
    }
    return true;
  });
  for (auto& reader : readers) {
    auto client = Complete(reader);
    Require(client != INVALID_HANDLE_VALUE, "a concurrent pipe request was lost"); clients.push_back(client);
  }
  Require(Complete(accept), "private server did not receive eight concurrent clients");
  for (auto client : clients) CloseHandle(client);
  for (auto pipe : servers) CloseHandle(pipe);
}
#endif

int main() {
  QueuedRequestsCannotSkipPending();
  SuccessfulResolutionAllowsActions();
  ReadersReallyRunInParallel();
  InvalidResolverNeverAllowsRaw();
  ExitDrainsNetworkChangesWithoutWaitingForReads();
  FailedExitReopensAdmissionForRetry();
#ifdef _WIN32
  ConcurrentClientsWaitForPipeInstances();
  std::cout << "core-gate: 7 tests passed\n";
#else
  std::cout << "core-gate: 6 tests passed\n";
#endif
  return 0;
}
