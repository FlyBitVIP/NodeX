import Dispatch
import Foundation
import NetworkExtension

// 官网分发的 macOS 扩展是独立的系统进程，启动后由 NetworkExtension 分发隧道请求。
autoreleasepool {
    NEProvider.startSystemExtensionMode()
}
dispatchMain()
