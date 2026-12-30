import AppIntents
import SwiftUI
import WidgetKit

/// 桌面组件支持旧版系统，控制中心开关自 iOS 18 起注册。
@main
struct NodexControlBundle: WidgetBundle {
  var body: some Widget {
    NodexHomeConnectionWidget()
    if #available(iOS 18.0, *) { NodexConnectionControl() }
  }
}

@available(iOS 18.0, *)
struct NodexConnectionControl: ControlWidget {
  var body: some ControlWidgetConfiguration {
    StaticControlConfiguration(kind: NodexControlRefresh.kind, provider: Provider()) { connected in
      ControlWidgetToggle("Nodex", isOn: connected, action: SetNodexConnection()) { value in
        Label(value ? "已连接" : "未连接", systemImage: "power")
      }
    }
    .displayName("Nodex 连接")
    .description("连接或断开 Nodex。")
  }

  private struct Provider: ControlValueProvider {
    var previewValue: Bool { false }

    func currentValue() async throws -> Bool {
      try NodexControlPresence.active()
    }
  }
}
