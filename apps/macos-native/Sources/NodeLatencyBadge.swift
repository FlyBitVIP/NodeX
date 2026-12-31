import SwiftUI

/// 节点延迟的统一展示：节点页卡片与菜单第三级节点列表共用。
struct NodeLatencyBadge: View {
  let state: NodeLatencyState
  var compact = false

  var body: some View {
    switch state {
    case .untested:
      Text("未测").font(.system(size: compact ? 10 : 10.5, weight: .medium)).foregroundStyle(.primary.opacity(0.48)).monospacedDigit()
    case .testing:
      HStack(spacing: 4) {
        ProgressView().controlSize(.mini).scaleEffect(0.72)
        Text("测速中").font(.system(size: compact ? 10 : 10.5, weight: .medium)).foregroundStyle(.primary.opacity(0.72))
      }
    case .success(let delay):
      Text("\(delay) ms").font(.system(size: compact ? 10.5 : 11, weight: .semibold)).foregroundStyle(color(for: delay)).monospacedDigit()
    case .failed:
      Text("超时/失败").font(.system(size: compact ? 10 : 10.5, weight: .semibold)).foregroundStyle(.red)
    }
  }

  private func color(for delay: Int) -> Color {
    if delay <= 150 { return .green }
    if delay <= 300 { return .orange }
    return .red
  }
}
