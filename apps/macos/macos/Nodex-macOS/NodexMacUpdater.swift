import AppKit

/// Mac 官网版的安装提交点。预检时旧程序和网络保持运行，助手仅在拿到提交指令、
/// 宿主完成网络清理并真正退出后才原子替换应用。全程使用当前用户，不请求 TUN 授权。
@MainActor
enum NodexMacUpdater {
  private static var preparing = false
  private(set) static var committed = false

  // 只确认由更新助手唤起的这一次启动。通知不包含订阅、配置或安装路径。
  private static var launchToken = ProcessInfo.processInfo.environment["NODEX_UPDATE_READY"]

  static func acknowledgeLaunch() {
    guard let token = launchToken else { return }
    launchToken = nil
    guard token.utf8.count == 32, token.allSatisfy({ $0.isHexDigit }) else { return }
    let name = "app.nodex.client.macos.ready." + token
    CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(),
      CFNotificationName(rawValue: name as CFString), nil, nil, true)
  }

  static func install(image: URL, digest: String, automatic: Bool) async throws {
    guard !preparing && !committed else {
      throw NodexNativeError(code: "UPDATE_INSTALL_FAILED", message: "已有更新正在进行")
    }
    preparing = true
    defer { preparing = false }
    let helper = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/nodex-updater")
    let directory = image.deletingLastPathComponent().deletingLastPathComponent()
    let request = try JSONSerialization.data(withJSONObject: [
      "directory": directory.path, "sha256": digest, "automatic": automatic
    ]) + Data([10])
    // 映像挂载、复制和签名验证可能比较慢，等待助手回复时不能阻塞 AppKit 主线程。
    let session = try await Task.detached(priority: .utility) {
      try Session.prepare(helper: helper, request: request)
    }.value
    defer { try? session.input.close() }
    guard session.process.isRunning else { throw failed() }
    try await NodexVPNController.shared.shutdown()
    let window = NodexWindowPlacement.mainWindow
    let hidden = NSApp.isHidden || window?.isMiniaturized == true || window?.isVisible == false
    let commit = hidden ? "COMMIT_HIDDEN\n" : "COMMIT\n"
    do {
      try session.input.write(contentsOf: Data(commit.utf8))
    } catch {
      throw failed()
    }
    committed = true
    DispatchQueue.main.async { NSApp.terminate(nil) }
  }

  private nonisolated static func failed(_ message: String = "") -> NodexNativeError {
    NodexNativeError(code: "UPDATE_INSTALL_FAILED", message: message.isEmpty ? "无法启动更新助手，已保留当前版本" : message)
  }

  private struct Session: Sendable {
    let process: Process
    let input: FileHandle

    static func prepare(helper: URL, request: Data) throws -> Session {
      let process = Process()
      let input = Pipe()
      let output = Pipe()
      process.executableURL = helper
      process.standardInput = input
      process.standardOutput = output
      process.standardError = FileHandle.nullDevice
      let writer = input.fileHandleForWriting
      _ = fcntl(writer.fileDescriptor, F_SETNOSIGPIPE, 1)
      do {
        try process.run()
        try writer.write(contentsOf: request)
        let response = try readReply(output.fileHandleForReading)
        let message = String(decoding: response, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        guard message == "READY" else { throw failed(message) }
        return Session(process: process, input: writer)
      } catch {
        // EOF 是取消指令，助手负责卸载映像、清理暂存目录。
        try? writer.close()
        throw (error as? NodexNativeError) ?? failed()
      }
    }

    // macOS 的 FileHandle.read(upToCount:) 可能等到读满或 EOF。助手发出 READY 后
    // 仍要等待宿主提交，用管道的实际可读字节解析一行，避免双方互相等待。
    private static func readReply(_ handle: FileHandle) throws -> Data {
      let deadline = ProcessInfo.processInfo.systemUptime + 360
      var descriptor = pollfd(fd: handle.fileDescriptor, events: Int16(POLLIN), revents: 0)
      var response = Data()
      var bytes = [UInt8](repeating: 0, count: 1024)
      while response.count < bytes.count {
        let remaining = deadline - ProcessInfo.processInfo.systemUptime
        guard remaining > 0 else { throw failed() }
        let ready = Darwin.poll(&descriptor, 1, Int32(remaining * 1000))
        if ready < 0 && errno == EINTR { continue }
        guard ready > 0 else { throw failed() }
        let count = bytes.withUnsafeMutableBytes {
          Darwin.read(handle.fileDescriptor, $0.baseAddress, $0.count)
        }
        if count < 0 && errno == EINTR { continue }
        guard count > 0 else { throw failed() }
        response.append(contentsOf: bytes.prefix(count))
        if response.contains(10) { return response }
      }
      throw failed()
    }
  }
}
