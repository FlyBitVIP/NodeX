import Foundation
import SwiftUI

@MainActor
private final class LogsViewModel: ObservableObject {
  @Published var filter: String = "all"
}

/// 运行日志区块（嵌入「日志与统计」页）：实时读取内核日志，支持级别过滤与清空。
struct LogsContent: View {
  @EnvironmentObject private var store: CoreStore
  @StateObject private var model = LogsViewModel()

  private var filtered: [NativeLogRecord] {
    store.logs.filter { record in
      let level = (record.level ?? "info").lowercased()
      switch model.filter {
      case "error": return level == "error"
      case "warning": return level == "warning" || level == "warn"
      case "info": return level == "info" || level == "debug"
      default: return true
      }
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      notices
      toolbar
      if filtered.isEmpty {
        NodexNotice(symbol: "doc.text", text: store.logs.isEmpty ? "暂无日志。" : "当前筛选条件下没有日志。", tint: .secondary)
      } else {
        logList
      }
    }
    .onDisappear { store.clearLogsCache() }
    .task(id: store.isInteractive) {
      guard store.isInteractive else { return }
      while !Task.isCancelled, store.isInteractive {
        await store.refreshLogs()
        do { try await Task.sleep(nanoseconds: 2_000_000_000) } catch { break }
      }
    }
  }

  @ViewBuilder private var notices: some View {
    if let error = store.logsError {
      NodexNotice(symbol: "exclamationmark.triangle.fill", text: "读取日志失败：\(error)", tint: .orange)
    }
    if let toast = store.toast {
      NodexNotice(symbol: store.toastIsSticky ? "exclamationmark.triangle.fill" : "checkmark.circle.fill", text: toast, tint: store.toastIsSticky ? .orange : .green, onDismiss: { store.dismissToast() })
    }
  }

  private var toolbar: some View {
    HStack(spacing: 12) {
      Picker("级别", selection: $model.filter) {
        Text("全部").tag("all")
        Text("信息").tag("info")
        Text("警告").tag("warning")
        Text("错误").tag("error")
      }
      .pickerStyle(.segmented)
      .labelsHidden()
      .frame(maxWidth: 320)
      Text("共 \(store.logs.count) 条 · 每 2 秒自动刷新")
        .font(.system(size: 11.5, weight: .medium)).foregroundStyle(.primary.opacity(0.74))
      Spacer()
      Button("刷新") { Task { await store.refreshLogs() } }.buttonStyle(.bordered).controlSize(.small)
      Button("清空日志") { store.clearLogs() }.buttonStyle(.bordered).controlSize(.small).disabled(store.busy)
    }
  }

  private var logList: some View {
    VStack(alignment: .leading, spacing: 0) {
      ForEach(Array(filtered.enumerated()), id: \.offset) { _, record in
        LogRow(record: record)
        if record.id != filtered.last?.id { Divider().opacity(0.35).padding(.vertical, 7) }
      }
    }
    .nodexCard(padding: 14)
  }
}

private struct LogRow: View {
  let record: NativeLogRecord

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 10) {
      Text(Self.clock(record.time)).font(.system(size: 11, design: .monospaced)).foregroundStyle(.primary.opacity(0.68)).frame(width: 62, alignment: .leading)
      Text(levelLabel)
        .font(.system(size: 10.5, weight: .semibold))
        .foregroundStyle(levelColor)
        .padding(.horizontal, 6).padding(.vertical, 1.5)
        .background(levelColor.opacity(0.12), in: Capsule())
        .frame(width: 48, alignment: .center)
      Text(record.message ?? "")
        .font(.system(size: 12, design: .monospaced))
        .foregroundStyle(.primary)
        .textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
    }
  }

  private var normalizedLevel: String { (record.level ?? "info").lowercased() }

  private var levelLabel: String {
    switch normalizedLevel {
    case "error": return "错误"
    case "warning", "warn": return "警告"
    case "debug": return "调试"
    default: return "信息"
    }
  }

  private var levelColor: Color {
    switch normalizedLevel {
    case "error": return .red
    case "warning", "warn": return .orange
    default: return .accentColor
    }
  }

  private static func clock(_ value: String?) -> String {
    guard let value else { return "--:--:--" }
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    var date = formatter.date(from: value)
    if date == nil { formatter.formatOptions = [.withInternetDateTime]; date = formatter.date(from: value) }
    guard let date else { return value }
    let clock = DateFormatter()
    clock.dateFormat = "HH:mm:ss"
    return clock.string(from: date)
  }
}
