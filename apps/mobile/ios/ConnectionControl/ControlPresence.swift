import Darwin
import Foundation

/// 控件不能以宿主身份读取 NETunnelProviderManager。只有已完成路由设置的隧道进程
/// 才持有这个地址，系统结束扩展时自动释放，避免崩溃后留下一条永久的“已连接”记录。
enum NodexControlPresence {
  static func address() throws -> String {
    guard let group = Bundle.main.object(forInfoDictionaryKey: "NodexAppGroup") as? String,
      let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else {
      throw NSError(domain: "Nodex.Control", code: 2, userInfo: [NSLocalizedDescriptionKey: "控制中心无法访问 Nodex 的共享容器"])
    }
    return container.appendingPathComponent("vpn-status").path
  }

  static func active() throws -> Bool {
    let result = NodexProbeTunnel(try address())
    if result < 0 { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
    return result == 1
  }
}
