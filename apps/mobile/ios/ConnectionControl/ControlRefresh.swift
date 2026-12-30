import WidgetKit

/// 宿主操作、系统设置中的启停、扩展启动失败都需要触发重新读取真实状态。
enum NodexControlRefresh {
  static let kind = "Nodex.Connection"

  static func reloadHomeWidget() {
    WidgetCenter.shared.reloadTimelines(ofKind: NodexWidgetData.kind)
  }

  static func reload() {
    reloadHomeWidget()
    if #available(iOS 18.0, *) {
      ControlCenter.shared.reloadControls(ofKind: kind)
    }
  }
}
