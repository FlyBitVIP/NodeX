import AVFoundation
import UIKit

/// 用系统相机识别二维码。启动、停止会话在同一串行队列，取消、权限拒绝或相机失败均结束本次请求。
final class NodexQRScanner: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
  private let session = AVCaptureSession()
  private let cameraQueue = DispatchQueue(label: "nodex.qr.camera")
  private var preview: AVCaptureVideoPreviewLayer?
  private var completion: ((Result<[String: Any], Error>) -> Void)?

  @MainActor static func scan() async throws -> [String: Any] {
    let allowed: Bool
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized: allowed = true
    case .notDetermined: allowed = await AVCaptureDevice.requestAccess(for: .video)
    default: allowed = false
    }
    guard allowed else { throw NodexNativeError(code: "CAMERA_DENIED", message: "请在系统设置中允许 Nodex 使用相机") }
    guard let host = AppDelegate.activePresenter() else {
      throw NodexNativeError(code: "NO_WINDOW", message: "请先打开 Nodex 窗口")
    }
    let scanner = NodexQRScanner()
    try scanner.configure()
    scanner.modalPresentationStyle = .fullScreen
    return try await withCheckedThrowingContinuation { continuation in
      scanner.completion = { continuation.resume(with: $0) }
      host.present(scanner, animated: true)
    }
  }

  private func configure() throws {
    let error = NodexNativeError(code: "CAMERA_UNAVAILABLE", message: "当前设备无法使用相机扫描二维码")
    guard let camera = AVCaptureDevice.default(for: .video) else { throw error }
    let input = try AVCaptureDeviceInput(device: camera), output = AVCaptureMetadataOutput()
    guard session.canAddInput(input) else { throw error }
    session.addInput(input)
    guard session.canAddOutput(output) else { throw error }
    session.addOutput(output)
    guard output.availableMetadataObjectTypes.contains(.qr) else { throw error }
    output.setMetadataObjectsDelegate(self, queue: .main)
    output.metadataObjectTypes = [.qr]
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .black
    let layer = AVCaptureVideoPreviewLayer(session: session)
    layer.videoGravity = .resizeAspectFill
    view.layer.addSublayer(layer); preview = layer
    let cancel = UIButton(type: .system)
    // 此按钮位于原生相机界面，单独启用 iPad 鼠标与触控板的系统悬停反馈。
    cancel.isPointerInteractionEnabled = true
    cancel.setTitle("取消", for: .normal)
    cancel.setTitleColor(.white, for: .normal)
    cancel.backgroundColor = UIColor.black.withAlphaComponent(0.65)
    cancel.layer.cornerRadius = 12
    cancel.addTarget(self, action: #selector(cancelScan), for: .touchUpInside)
    cancel.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(cancel)
    NSLayoutConstraint.activate([
      cancel.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -16),
      cancel.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
      cancel.widthAnchor.constraint(equalToConstant: 72), cancel.heightAnchor.constraint(equalToConstant: 44)
    ])
    NotificationCenter.default.addObserver(self, selector: #selector(cameraFailed(_:)),
      name: .AVCaptureSessionRuntimeError, object: session)
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    let capture = session
    cameraQueue.async { capture.startRunning() }
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    preview?.frame = view.bounds
    guard let connection = preview?.connection, connection.isVideoOrientationSupported else { return }
    switch view.window?.windowScene?.interfaceOrientation {
    case .landscapeLeft: connection.videoOrientation = .landscapeLeft
    case .landscapeRight: connection.videoOrientation = .landscapeRight
    case .portraitUpsideDown: connection.videoOrientation = .portraitUpsideDown
    default: connection.videoOrientation = .portrait
    }
  }

  func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
    guard let text = objects.compactMap({ ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }).first else { return }
    finish(.success(["text": text]))
  }

  @objc private func cancelScan() { finish(.success(["cancelled": true])) }
  @objc private func cameraFailed(_ notification: Notification) {
    DispatchQueue.main.async { [weak self] in
      self?.finish(.failure(NodexNativeError(code: "CAMERA_UNAVAILABLE", message: "相机暂时无法使用，请重试")))
    }
  }

  private func finish(_ result: Result<[String: Any], Error>) {
    guard let complete = completion else { return }
    completion = nil
    let capture = session
    cameraQueue.async { if capture.isRunning { capture.stopRunning() } }
    dismiss(animated: true) { complete(result) }
  }
}
