import CryptoKit
import Foundation
import Security
import UIKit

/// 导出一个只含公开根证书的配置描述文件。安装及开启 SSL 信任均交给用户在系统中操作。
enum NodexMitmExport {
  @MainActor
  static func share(_ certificate: Any) async throws -> Bool {
    guard let host = AppDelegate.activePresenter() else {
      throw NodexNativeError(code: "NO_WINDOW", message: "请打开 Nodex 后再导出调试证书")
    }
    let data = try configurationProfile(certificate)
    let files = FileManager.default
    let directory = files.temporaryDirectory.appendingPathComponent("nodex-mitm-" + UUID().uuidString, isDirectory: true)
    try files.createDirectory(at: directory, withIntermediateDirectories: false)
    defer { try? files.removeItem(at: directory) }
    let file = directory.appendingPathComponent("Nodex-HTTPS-Debug-CA.mobileconfig")
    try data.write(to: file, options: [.atomic, .completeFileProtection])
    return try await withCheckedThrowingContinuation { continuation in
      let activity = UIActivityViewController(activityItems: [file], applicationActivities: nil)
      if let popover = activity.popoverPresentationController {
        popover.sourceView = host.view
        popover.sourceRect = CGRect(x: host.view.bounds.midX, y: host.view.bounds.midY, width: 1, height: 1)
        popover.permittedArrowDirections = []
      }
      activity.completionWithItemsHandler = { _, completed, _, error in
        if error != nil {
          continuation.resume(throwing: NodexNativeError(code: "MITM_EXPORT_FAILED", message: "系统未能导出 HTTPS 调试证书"))
        } else {
          continuation.resume(returning: completed)
        }
      }
      host.present(activity, animated: true)
    }
  }

  private static func configurationProfile(_ value: Any) throws -> Data {
    guard let certificate = value as? [String: Any], let pem = certificate["pem"] as? String,
      let fingerprint = certificate["fingerprint"] as? String, let bundle = Bundle.main.bundleIdentifier else {
      throw NodexNativeError(code: "MITM_CERTIFICATE", message: "未取得本机 HTTPS 调试证书")
    }
    let lines = pem.split(whereSeparator: \.isNewline)
    guard lines.count >= 3, lines.first == "-----BEGIN CERTIFICATE-----", lines.last == "-----END CERTIFICATE-----",
      let der = Data(base64Encoded: lines.dropFirst().dropLast().joined()),
      SecCertificateCreateWithData(nil, der as CFData) != nil,
      SHA256.hash(data: der).map({ String(format: "%02X", $0) }).joined() == fingerprint else {
      throw NodexNativeError(code: "MITM_CERTIFICATE", message: "本机 HTTPS 调试证书内容与指纹不匹配")
    }
    let identifier = bundle + ".https-debug"
    let name = "Nodex HTTPS 调试证书"
    let rootCertificate: [String: Any] = [
      "PayloadType": "com.apple.security.root",
      "PayloadVersion": 1,
      "PayloadIdentifier": identifier + ".root",
      "PayloadUUID": UUID().uuidString,
      "PayloadDisplayName": name,
      "PayloadCertificateFileName": "Nodex-HTTPS-Debug-CA.cer",
      "PayloadContent": der,
    ]
    let profile: [String: Any] = [
      "PayloadType": "Configuration",
      "PayloadVersion": 1,
      "PayloadIdentifier": identifier,
      "PayloadUUID": UUID().uuidString,
      "PayloadDisplayName": name,
      "PayloadDescription": "在本机 HTTPS 调试工具中使用的根证书。",
      "PayloadContent": [rootCertificate],
    ]
    return try PropertyListSerialization.data(fromPropertyList: profile, format: .xml, options: 0)
  }
}
