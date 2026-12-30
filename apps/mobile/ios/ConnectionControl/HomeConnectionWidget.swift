import AppIntents
import SwiftUI
import WidgetKit

struct NodexHomeConnectionWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: NodexWidgetData.kind, provider: NodexHomeWidgetProvider()) { entry in
      let view = NodexHomeWidgetView(entry: entry)
      if #available(iOS 17.0, *) {
        view.containerBackground(Color(uiColor: .systemBackground), for: .widget)
      } else {
        view.padding(14).background(Color(uiColor: .systemBackground))
      }
    }
    .configurationDisplayName("Nodex 连接")
    .description("查看节点和网速，连接 VPN 或切换出站模式。")
    .supportedFamilies([.systemSmall, .systemMedium])
  }
}

private struct NodexHomeWidgetEntry: TimelineEntry {
  let date: Date
  let connected: Bool?
  let presentation: NodexWidgetPresentation?
  let traffic: NodexWidgetTraffic?

  var mode: String? { traffic?.mode ?? presentation?.mode }
  var title: String {
    if let traffic, traffic.matches(presentation), let name = traffic.selectedNode { return name }
    return presentation?.selectedNode ?? "未选择节点"
  }
  var status: String {
    guard let connected else { return "状态待确认" }
    return connected ? "已连接" : "未连接"
  }

  func rate(_ keyPath: KeyPath<NodexWidgetTraffic, Int64>) -> String {
    if connected == false { return "0 B/s" }
    guard let traffic, traffic.ratesExpiration(matching: presentation, at: date) != nil else { return "—" }
    let bytes = traffic[keyPath: keyPath]
    let units = ["B/s", "KB/s", "MB/s", "GB/s", "TB/s"]
    var value = Double(bytes)
    var unit = 0
    while value >= 1024 && unit < units.count - 1 { value /= 1024; unit += 1 }
    return "\(value.formatted(.number.precision(.fractionLength(0...1)))) \(units[unit])"
  }

  // WidgetKit 可以直接使用第二条记录，无需每分钟唤醒扩展。
  // 仅使速率过期，保留节点名、模式和订阅余量，后续刷新会替换整条时间轴。
  var timelineEntries: [Self] {
    guard connected == true, let expiry = traffic?.ratesExpiration(matching: presentation, at: date) else {
      return [self]
    }
    let expired = Self(date: expiry, connected: connected, presentation: presentation, traffic: traffic)
    return [self, expired]
  }

  static func read() -> Self {
    let now = Date()
    let connected = try? NodexControlPresence.active()
    return Self(date: now, connected: connected, presentation: NodexWidgetData.presentation(),
      traffic: connected == true ? NodexWidgetData.lastTunnelSample() : nil)
  }

  static var placeholder: Self {
    Self(date: Date(), connected: false,
      presentation: NodexWidgetPresentation(selectedNode: "所选节点", profileName: "当前订阅", group: nil, mode: "rule"),
      traffic: nil)
  }
}

private struct NodexHomeWidgetProvider: TimelineProvider {
  func placeholder(in context: Context) -> NodexHomeWidgetEntry { .placeholder }

  func getSnapshot(in context: Context, completion: @escaping (NodexHomeWidgetEntry) -> Void) {
    completion(context.isPreview ? .placeholder : .read())
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<NodexHomeWidgetEntry>) -> Void) {
    let entry = NodexHomeWidgetEntry.read()
    // 连接变化额外请求刷新。流量是最近采样，WidgetKit 决定桌面实际刷新频率。
    completion(Timeline(entries: entry.timelineEntries,
      policy: .after(entry.date.addingTimeInterval(entry.connected == true ? 15 * 60 : 60 * 60))))
  }
}

private struct NodexHomeWidgetView: View {
  @Environment(\.widgetFamily) private var family
  @ScaledMetric(relativeTo: .headline) private var smallTitleSize = 15.0
  @ScaledMetric(relativeTo: .headline) private var mediumTitleSize = 17.0
  @ScaledMetric(relativeTo: .caption2) private var detailSize = 10.0
  @ScaledMetric(relativeTo: .caption) private var valueSize = 11.0
  @ScaledMetric(relativeTo: .subheadline) private var modeSize = 13.0
  let entry: NodexHomeWidgetEntry

  private let accent = Color(uiColor: .systemTeal)
  private var medium: Bool { family == .systemMedium }

  var body: some View {
    VStack(alignment: .leading, spacing: medium ? 4 : 2) {
      HStack(spacing: 3) {
        Text(entry.title)
          .font(.system(size: medium ? mediumTitleSize : smallTitleSize, weight: .semibold)).lineLimit(1)
          .frame(maxWidth: .infinity, alignment: .leading)
        if #available(iOS 17.0, *) {
          Button(intent: RefreshNodexWidgetState()) {
            Image(systemName: "arrow.clockwise").font(.system(size: 14, weight: .semibold))
              .frame(width: 30, height: medium ? 28 : 24).contentShape(Rectangle())
          }.buttonStyle(.plain).foregroundStyle(.secondary).accessibilityLabel("刷新网速和连接状态")
        }
      }
      HStack(spacing: 5) {
        Circle().fill(entry.connected == true ? accent : Color.secondary.opacity(0.5)).frame(width: 6, height: 6)
        Text(entry.status).fixedSize()
        if medium, let profile = entry.presentation?.profileName { Text("· " + profile).lineLimit(1) }
      }.font(.system(size: detailSize)).foregroundStyle(.secondary)
      Spacer(minLength: 0)
      if medium {
        VStack(alignment: .leading, spacing: 5) {
          HStack(spacing: 9) {
            metric("已上传", "arrow.up.to.line", entry.presentation?.quota?.upload)
            separator
            metric("已下载", "arrow.down.to.line", entry.presentation?.quota?.download)
            separator
            metric("剩余流量", "chart.pie", entry.presentation?.quota?.remaining)
          }
          HStack(spacing: 9) {
            metric("上传速度", "arrow.up", entry.rate(\.up))
            separator
            metric("下载速度", "arrow.down", entry.rate(\.down))
          }
        }
      } else {
        VStack(spacing: 2) {
          compactAmount("上传", entry.presentation?.quota?.upload, rate: entry.rate(\.up))
          compactAmount("下载", entry.presentation?.quota?.download, rate: entry.rate(\.down))
          compactAmount("剩余", entry.presentation?.quota?.remaining, rate: nil)
        }
      }
      Spacer(minLength: 0)
      if #available(iOS 17.0, *) {
        HStack(spacing: 4) {
          if medium {
            HStack(spacing: 18) {
              modeButton(.rule, "规则")
              modeButton(.global, "全局")
              modeButton(.direct, "直连")
            }
          } else {
            let current = NodexWidgetAction(rawValue: entry.mode ?? "") ?? .rule
            let next: NodexWidgetAction = current == .rule ? .global : current == .global ? .direct : .rule
            Button(intent: PerformNodexWidgetAction(next)) {
              HStack(spacing: 4) { Text(modeTitle(current)); Image(systemName: "chevron.right") }
                .font(.system(size: valueSize, weight: .semibold)).padding(.horizontal, 7).frame(height: 29)
                .background(accent.opacity(0.12), in: Capsule())
            }.buttonStyle(.plain).disabled(entry.connected != true)
              .accessibilityLabel("切换到" + modeTitle(next) + "模式")
          }
          Spacer(minLength: 0)
          if let connected = entry.connected {
            Button(intent: SetNodexWidgetConnection(!connected)) {
              NodexWidgetSwitch(connected: connected, tint: accent)
            }.buttonStyle(.plain)
              .accessibilityLabel(connected ? "断开 VPN" : "连接 VPN")
              .accessibilityValue(connected ? "已连接" : "已断开")
          } else if let url = URL(string: "nodex://open/home") {
            Link(destination: url) { Image(systemName: "power").frame(width: 44, height: 32) }
              .accessibilityLabel("打开 Nodex 查看连接状态")
          }
        }
      } else if let url = URL(string: "nodex://open/home") {
        Link("打开 Nodex", destination: url).font(.system(size: valueSize, weight: .semibold))
      }
    }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
  }

  @available(iOS 17.0, *)
  private func modeButton(_ mode: NodexWidgetAction, _ label: String) -> some View {
    let selected = entry.mode == mode.rawValue
    return Button(intent: PerformNodexWidgetAction(mode)) {
      VStack(spacing: 2) {
        Text(label).font(.system(size: modeSize, weight: selected ? .semibold : .regular)).lineLimit(1)
        Capsule().fill(selected ? accent : .clear).frame(width: 14, height: 2)
      }
      .foregroundStyle(selected ? Color.primary : .secondary)
      .frame(minWidth: 34, minHeight: 28).contentShape(Rectangle())
    }.buttonStyle(.plain).disabled(entry.connected != true)
      .accessibilityLabel(label + "模式")
  }

  @available(iOS 17.0, *)
  private func modeTitle(_ mode: NodexWidgetAction) -> String {
    switch mode { case .rule: return "规则"; case .global: return "全局"; case .direct: return "直连" }
  }

  private var separator: some View {
    Rectangle().fill(Color.secondary.opacity(0.3)).frame(width: 1, height: 11).accessibilityHidden(true)
  }

  private func metric(_ label: String, _ symbol: String, _ value: String?) -> some View {
    HStack(spacing: 3) {
      Image(systemName: symbol).font(.system(size: detailSize, weight: .semibold)).foregroundStyle(.secondary)
      Text(value ?? "—").font(.system(size: valueSize).monospacedDigit()).lineLimit(1).minimumScaleFactor(0.75)
    }.accessibilityElement(children: .ignore).accessibilityLabel(label).accessibilityValue(value ?? "暂无数据")
  }

  private func compactAmount(_ label: String, _ value: String?, rate: String?) -> some View {
    HStack(spacing: 3) {
      Text(label).foregroundStyle(.secondary)
      Text(value ?? "—").fontWeight(.semibold)
      Spacer(minLength: 0)
      if let rate { Text(rate).foregroundStyle(.secondary) }
    }.font(.system(size: detailSize).monospacedDigit()).lineLimit(1).minimumScaleFactor(0.72)
  }

}

/// 使用 WidgetKit 可归档的图形绘制开关，由绑定 AppIntent 的按钮把明确的目标状态提交给宿主。
private struct NodexWidgetSwitch: View {
  let connected: Bool
  let tint: Color
  var body: some View {
    Capsule().fill(connected ? tint : Color.secondary.opacity(0.35))
      .frame(width: 44, height: 25)
      .overlay(alignment: connected ? .trailing : .leading) {
        Circle().fill(.white).frame(width: 21, height: 21).padding(.horizontal, 2)
      }
      .frame(minHeight: 32).contentShape(Rectangle())
  }
}
