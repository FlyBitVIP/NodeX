import Foundation
import NetworkExtension

/// NetworkExtension 有时只在底层错误中标明权限被拒。过期配置、断网、签名等问题仍按各自原因处理。
enum NodexVPNPermission {
  static func connectionError(_ error: Error) -> Error {
    if error is NodexNativeError { return error }
    var cause: NSError? = error as NSError
    for _ in 0..<6 {
      guard let item = cause else { break }
      let disabled = item.domain == NEVPNErrorDomain && item.code == NEVPNError.configurationDisabled.rawValue
      let permission = (item.domain == NSPOSIXErrorDomain && [Int(EPERM), Int(EACCES)].contains(item.code))
        || (item.domain == NSCocoaErrorDomain && item.code == NSUserCancelledError)
        || (item.domain == "NEConfigurationErrorDomain" && item.code == 10)
      // 部分系统仅回传 NEVPNError 5 和拒绝原因；同一错误码也可能是普通磁盘写入失败。
      let reason = [item.localizedDescription, item.localizedFailureReason ?? ""].joined(separator: " ").lowercased()
      let denied = item.domain == NEVPNErrorDomain && item.code == NEVPNError.configurationReadWriteFailed.rawValue &&
        ["permission denied", "not authorized", "user denied", "cancelled", "canceled", "不允许", "拒绝", "取消", "未获授权", "没有权限", "沒有權限", "拒絕"].contains(where: reason.contains)
      if disabled || permission || denied {
        #if os(iOS)
        return NodexNativeError(code: "VPN_PERMISSION_REQUIRED", message:
          "请点「重新请求授权」，在 iOS 的「添加 VPN 配置」提示中点「允许」，按提示验证身份。已有配置可在「设置 → 通用 → VPN 与设备管理 → VPN」中查看 Nodex。")
        #else
        return NodexNativeError(code: "VPN_PERMISSION_REQUIRED", message:
          "请在 macOS 的「添加 VPN 配置」提示中点「允许」。已有配置可在「系统设置 → VPN」中查看并启用 Nodex；若列表中没有 Nodex，请返回应用再点连接。")
        #endif
      }
      cause = item.userInfo[NSUnderlyingErrorKey] as? NSError
    }
    return error
  }
}
