import Foundation

// 在 macOS 下运行，无需签名、App Group 或真实网络。
// swiftc ConnectionControl/WidgetData.swift tests/WidgetTimelineTest.swift -o /tmp/nodex-widget-test && /tmp/nodex-widget-test
@main
enum WidgetTimelineTest {
  static func main() {
    let start = Date(timeIntervalSince1970: 1_769_000_000)
    let original = NodexWidgetPresentation(selectedNode: "节点 A", profileId: "A",
      profileName: "订阅 A", group: "默认", mode: "global")
    let sample = NodexWidgetTraffic(["selectedNode": "节点 A", "up": 1024, "down": 4096],
      presentation: original, sampledAt: start)
    let deadline = start.addingTimeInterval(60)
    for offset: TimeInterval in [-5, 0, 30, 59.9] {
      precondition(sample.ratesExpiration(matching: original, at: start.addingTimeInterval(offset)) == deadline)
    }
    // 到达第二条时间轴记录时，仍可使用实际节点名，但不能继续显示旧速率。
    precondition(sample.ratesExpiration(matching: original, at: deadline) == nil)
    precondition(sample.selectedNode == "节点 A" && sample.matches(original))
    precondition(sample.ratesExpiration(matching: original, at: start.addingTimeInterval(-6)) == nil)
    var changed = original
    changed.profileId = "B"
    precondition(sample.ratesExpiration(matching: changed, at: start) == nil)
    let fresh = NodexWidgetTraffic(["up": 4096], presentation: changed, sampledAt: deadline)
    precondition(fresh.ratesExpiration(matching: changed, at: deadline) == deadline.addingTimeInterval(60))
  }
}
