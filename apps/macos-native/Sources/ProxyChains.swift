import Foundation

// MARK: - 模型

struct NativeProxyChainCustomHop: Codable, Equatable {
  var type: String // http / socks5
  var server: String
  var port: Int
  var username: String?
  var password: String?
}

struct NativeProxyChain: Codable, Equatable, Identifiable {
  var id: String
  var name: String
  var firstHop: String
  var firstHopProfileId: String?
  var customFirstHop: NativeProxyChainCustomHop?
  var exit: String
  var exitProfileId: String?
  var customExit: NativeProxyChainCustomHop?
  var enabled: Bool
}

// MARK: - 可读的代理配置模型（仅用于生成链式节点配置）

struct NativeRawProxy: Equatable {
  let name: String
  let type: String
  let lines: [String]
  let flowStyle: Bool
  let baseIndent: Int
}

struct NativeChainProfileCatalog: Identifiable {
  let id: String
  let name: String
  let nodes: [String]
  let groups: [String]
  let chains: [String]
  let proxies: [String: NativeRawProxy]
}

struct NativeProxyChainCompileResult {
  let config: String
  let applied: [String]
  let failures: [String: String]
}

enum NativeProxyChainError: Error { case unsupportedProxiesFormat, unsupportedGroupsFormat }

/// 纯 Swift 的链式节点编译器：只在原生生成的生效配置里增加辅助/出口节点，并合入 select 策略组；不修改订阅原文。
enum NativeProxyChainCompiler {
  static func catalog(for profiles: [NativeStoredProfile], chainsByProfile: [String: [NativeProxyChain]]) -> [NativeChainProfileCatalog] {
    profiles.map { profile in
      let parsed = NativeProxyBlockDocument.parseProxies(config: profile.config)
      let usable = parsed.filter { isUsableProxy($0, profileName: profile.name) }
      let groups = OfflinePreviewParser.parse(config: profile.config)?.groups.map(\.name) ?? []
      return NativeChainProfileCatalog(
        id: profile.id, name: profile.name,
        nodes: usable.map(\.name), groups: groups,
        chains: (chainsByProfile[profile.id] ?? []).filter(\.enabled).map(\.name),
        proxies: Dictionary(usable.map { ($0.name, $0) }, uniquingKeysWith: { first, _ in first })
      )
    }
  }

  static let maxNestingDepth = 128
  private static let nonProxyTypes: Set<String> = ["direct", "reject", "reject-drop", "pass", "pass-rule", "compatible", "dns", "relay"]
  private static let infoNodeMarkers = ["到期时间", "已用", "总共", "剩余流量", "套餐", "过期时间", "流量重置", "官网地址", "剩余", "重置时间"]

  /// 过滤机场常见的“到期时间/已用流量”信息伪节点，以及非实际代理的类型。
  private static func isUsableProxy(_ proxy: NativeRawProxy, profileName: String) -> Bool {
    let type = proxy.type.lowercased()
    if nonProxyTypes.contains(type) || type.isEmpty { return false }
    if proxy.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return false }
    if infoNodeMarkers.contains(where: { proxy.name.contains($0) }) { return false }
    if !profileName.isEmpty, proxy.name == profileName { return false }
    return true
  }

  static func compile(chains: [NativeProxyChain], ownerProfileId: String, profiles: [NativeStoredProfile], chainsByProfile: [String: [NativeProxyChain]], config: String) -> NativeProxyChainCompileResult {
    let catalogList = catalog(for: profiles, chainsByProfile: chainsByProfile)
    guard let home = catalogList.first(where: { $0.id == ownerProfileId }) else {
      return NativeProxyChainCompileResult(config: config, applied: [], failures: [:])
    }
    let byId = Dictionary(uniqueKeysWithValues: catalogList.map { ($0.id, $0) })
    let active = chains.filter(\.enabled)
    var failures: [String: String] = [:]
    var applied: [String] = []
    var additions: [String] = []

    // 名称不能与订阅原有节点、策略组、其他链式节点冲突。
    var seenNames = Set<String>()
    for chain in active {
      let name = chain.name.trimmingCharacters(in: .whitespacesAndNewlines)
      if name.isEmpty { failures[chain.id] = "链式节点名称不能为空"; continue }
      if home.proxies[name] != nil || home.groups.contains(name) || !seenNames.insert(name).inserted {
        failures[chain.id] = "名称「\(name)」已被节点、策略组或其他链式节点使用"
      }
    }

    func findChain(_ name: String) -> NativeProxyChain? {
      active.first { $0.name == name }
    }
    /// 返回 (是否存在循环, 嵌套层数)；只有同订阅的链式节点可作为前置继续展开。
    func chainGraph(_ chain: NativeProxyChain) -> (cycle: Bool, depth: Int) {
      var visited = Set<String>()
      var current: NativeProxyChain? = chain
      var depth = 0
      while let c = current {
        if !visited.insert(c.id).inserted { return (true, depth) }
        depth += 1
        if depth > maxNestingDepth { return (false, depth) }
        if c.customFirstHop != nil { return (false, depth) }
        let profile = c.firstHopProfileId ?? ownerProfileId
        guard profile == ownerProfileId, let next = findChain(c.firstHop) else { return (false, depth) }
        current = next
      }
      return (false, depth)
    }
    for chain in active where failures[chain.id] == nil {
      if !chain.name.isEmpty, chain.customFirstHop == nil, chain.exitProfileId == nil || chain.exitProfileId == ownerProfileId,
         catalogList.first(where: { $0.id == ownerProfileId })?.chains.contains(chain.exit) == true {
        failures[chain.id] = "出口代理不能选择链式节点"
        continue
      }
      let graph = chainGraph(chain)
      if graph.cycle { failures[chain.id] = "链式代理存在循环依赖" }
      else if graph.depth > maxNestingDepth { failures[chain.id] = "链式代理嵌套层级过深（最多 \(maxNestingDepth) 层）" }
    }

    let usableChainNames = Set(active.filter { failures[$0.id] == nil }.map { $0.name.trimmingCharacters(in: .whitespacesAndNewlines) })
    for chain in active where failures[chain.id] == nil {
      let chainName = chain.name.trimmingCharacters(in: .whitespacesAndNewlines)
      guard let entryRef = resolveEntry(chain, ownerProfileId: ownerProfileId, home: home, catalogs: byId, usableChainNames: usableChainNames, additions: &additions) else {
        failures[chain.id] = failures[chain.id] ?? "前置代理不可用或配置无效"
        continue
      }
      guard let exitLines = resolveExit(chain, chainName: chainName, entryRef: entryRef, ownerProfileId: ownerProfileId, catalogs: byId) else {
        failures[chain.id] = failures[chain.id] ?? "出口代理不可用或配置无效"
        continue
      }
      additions.append(contentsOf: exitLines)
      applied.append(chainName)
    }

    guard !applied.isEmpty else {
      return NativeProxyChainCompileResult(config: config, applied: [], failures: failures)
    }
    do {
      var working = try NativeProxyBlockDocument.appendProxies(additions, to: config)
      working = NativeProxyBlockDocument.addingChainNames(applied, toSelectGroupsIn: working)
      return NativeProxyChainCompileResult(config: working, applied: applied, failures: failures)
    } catch {
      let message = "订阅代理配置格式不支持自动注入链式节点"
      for name in applied { failures[name] = message }
      return NativeProxyChainCompileResult(config: config, applied: [], failures: failures)
    }
  }

  // MARK: 前置 / 出口解析

  private static func resolveEntry(_ chain: NativeProxyChain, ownerProfileId: String, home: NativeChainProfileCatalog, catalogs: [String: NativeChainProfileCatalog], usableChainNames: Set<String>, additions: inout [String]) -> String? {
    if let custom = chain.customFirstHop {
      guard validateCustom(custom) else { return nil }
      let helper = "__nodex_chain_hop_\(safeIdentifier(chain.id))"
      additions.append(contentsOf: NativeProxyBlockDocument.manualProxyLines(name: helper, hop: custom, dialerProxy: nil))
      return helper
    }
    let profileId = chain.firstHopProfileId ?? ownerProfileId
    guard let catalog = catalogs[profileId] else { return nil }
    if profileId == ownerProfileId {
      if chain.firstHop == chain.exit, chain.customExit == nil { return nil }
      if usableChainNames.contains(chain.firstHop) { return chain.firstHop }
      if catalog.groups.contains(chain.firstHop) { return chain.firstHop }
      if catalog.proxies[chain.firstHop] != nil { return chain.firstHop }
      return nil
    }
    // 跨订阅前置只允许普通静态节点：复制为辅助节点，不改动原订阅。
    guard let proxy = catalog.proxies[chain.firstHop] else { return nil }
    if proxyHasDialer(proxy) { return nil }
    let helper = "__nodex_chain_hop_\(safeIdentifier(chain.id))"
    additions.append(contentsOf: NativeProxyBlockDocument.rewrittenProxyLines(proxy, newName: helper, dialerProxy: nil))
    return helper
  }

  private static func resolveExit(_ chain: NativeProxyChain, chainName: String, entryRef: String, ownerProfileId: String, catalogs: [String: NativeChainProfileCatalog]) -> [String]? {
    if let custom = chain.customExit {
      guard validateCustom(custom) else { return nil }
      return NativeProxyBlockDocument.manualProxyLines(name: chainName, hop: custom, dialerProxy: entryRef)
    }
    let profileId = chain.exitProfileId ?? ownerProfileId
    guard let catalog = catalogs[profileId], let proxy = catalog.proxies[chain.exit] else { return nil }
    return NativeProxyBlockDocument.rewrittenProxyLines(proxy, newName: chainName, dialerProxy: entryRef)
  }

  private static func validateCustom(_ hop: NativeProxyChainCustomHop) -> Bool {
    let type = hop.type.lowercased()
    guard type == "http" || type == "socks5" else { return false }
    guard !hop.server.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, (1...65535).contains(hop.port) else { return false }
    let hasUser = !(hop.username ?? "").isEmpty
    let hasPass = !(hop.password ?? "").isEmpty
    return hasUser == hasPass
  }

  private static func proxyHasDialer(_ proxy: NativeRawProxy) -> Bool {
    proxy.lines.dropFirst().contains { $0.trimmingCharacters(in: .whitespaces).hasPrefix("dialer-proxy:") }
  }

  private static func safeIdentifier(_ raw: String) -> String {
    raw.lowercased().map { $0.isLetter || $0.isNumber ? $0 : "_" }.reduce(into: "") { $0.append($1) }
  }
}

// MARK: - 受控的 YAML 行编辑（仅处理 proxies 与 select 组）

enum NativeProxyBlockDocument {
  private struct Line {
    let raw: String
    let indent: Int
    var trimmed: String { raw.trimmingCharacters(in: .whitespaces) }
  }

  static func parseProxies(config: String) -> [NativeRawProxy] {
    let lines = split(config)
    guard let range = sectionRange(lines, "proxies:"), let base = firstContentIndent(lines, range) else { return [] }
    var proxies: [NativeRawProxy] = []
    for item in items(lines, range: range, baseIndent: base) {
      guard let first = item.first else { continue }
      let content = dropDash(first.trimmed)
      if content.hasPrefix("{") {
        let rest = item.dropFirst().map(\.trimmed).joined(separator: " ")
        let flow = content + (rest.isEmpty ? "" : " " + rest)
        let name = scalar(flowValue(flow, key: "name"))
        let type = scalar(flowValue(flow, key: "type"))
        guard !name.isEmpty, !type.isEmpty else { continue }
        proxies.append(NativeRawProxy(name: name, type: type, lines: [String(repeating: " ", count: base) + "- " + flow], flowStyle: true, baseIndent: base))
        continue
      }
      var name = ""
      var type = ""
      for line in item {
        let trimmed = line.trimmed
        let content = trimmed.hasPrefix("- ") ? dropDash(trimmed) : trimmed
        if let value = fieldValue(content, "name"), name.isEmpty { name = scalar(value) }
        if let value = fieldValue(content, "type"), type.isEmpty { type = scalar(value) }
      }
      if !name.isEmpty, !type.isEmpty {
        proxies.append(NativeRawProxy(name: name, type: type, lines: item.map(\.raw), flowStyle: false, baseIndent: base))
      }
    }
    return proxies
  }

  static func rewrittenProxyLines(_ proxy: NativeRawProxy, newName: String, dialerProxy: String?) -> [String] {
    if proxy.flowStyle, var flow = proxy.lines.first.map({ dropDash($0.trimmingCharacters(in: .whitespaces)) }) {
      flow = replaceFlowValue(flow, key: "name", value: newName)
      if let dialerProxy { flow = replaceFlowValue(flow, key: "dialer-proxy", value: dialerProxy) }
      return [String(repeating: " ", count: proxy.baseIndent) + "- " + flow]
    }
    var lines = proxy.lines
    var replacedName = false
    var replacedDialer = false
    for index in lines.indices {
      guard let line = parsedLine(lines[index]) else { continue }
      let direct = proxy.baseIndent + 2
      let isFirst = line.trimmed.hasPrefix("- ")
      if (line.indent == direct && !isFirst) || (line.indent == proxy.baseIndent && isFirst) {
        let content = isFirst ? dropDash(line.trimmed) : line.trimmed
        if fieldValue(content, "name") != nil, !replacedName {
          let prefix = isFirst ? String(repeating: " ", count: proxy.baseIndent) + "- name: " : String(repeating: " ", count: direct) + "name: "
          lines[index] = prefix + yamlScalar(newName)
          replacedName = true
          continue
        }
        if line.indent == direct, fieldValue(content, "dialer-proxy") != nil, let dialerProxy {
          lines[index] = String(repeating: " ", count: direct) + "dialer-proxy: " + yamlScalar(dialerProxy)
          replacedDialer = true
          continue
        }
      }
    }
    if !replacedName, let first = lines.first, let line = parsedLine(first) {
      // 极端情况：首行没有 name；在首个直接键前插入。
      lines.insert(String(repeating: " ", count: proxy.baseIndent + 2) + "name: " + yamlScalar(newName), at: 1)
      _ = line
    }
    if let dialerProxy, !replacedDialer {
      lines.append(String(repeating: " ", count: proxy.baseIndent + 2) + "dialer-proxy: " + yamlScalar(dialerProxy))
    }
    return lines
  }

  static func manualProxyLines(name: String, hop: NativeProxyChainCustomHop, dialerProxy: String?) -> [String] {
    var lines: [String] = []
    lines.append("  - name: " + yamlScalar(name))
    lines.append("    type: " + hop.type.lowercased())
    lines.append("    server: " + yamlScalar(hop.server.trimmingCharacters(in: .whitespacesAndNewlines)))
    lines.append("    port: \(hop.port)")
    if let username = hop.username, !username.isEmpty { lines.append("    username: " + yamlScalar(username)) }
    if let password = hop.password, !password.isEmpty { lines.append("    password: " + yamlScalar(password)) }
    if let dialerProxy { lines.append("    dialer-proxy: " + yamlScalar(dialerProxy)) }
    return lines
  }

  static func appendProxies(_ additions: [String], to config: String) throws -> String {
    guard !additions.isEmpty else { return config }
    let normalized = config.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    var lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
    guard let range = sectionRange(parsed(lines), "proxies:") else {
      while lines.last?.trimmingCharacters(in: .whitespaces).isEmpty == true { lines.removeLast() }
      lines.append("proxies:")
      lines.append(contentsOf: additions)
      return lines.joined(separator: "\n") + "\n"
    }
    let header = range.lowerBound - 1
    let rest = lines[header].dropFirst("proxies:".count).trimmingCharacters(in: .whitespaces)
    if !rest.isEmpty && rest != "[]" { throw NativeProxyChainError.unsupportedProxiesFormat }
    if rest == "[]" { lines[header] = "proxies:" }
    lines.insert(contentsOf: additions, at: range.upperBound)
    return lines.joined(separator: "\n") + (normalized.hasSuffix("\n") ? "\n" : "")
  }

  static func addingChainNames(_ names: [String], toSelectGroupsIn config: String) -> String {
    guard !names.isEmpty else { return config }
    let normalized = config.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    var lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
    let parsedLines = parsed(lines)
    var addedToAny = false
    var actions: [(start: Int, end: Int, replacement: [String])] = []

    if let range = sectionRange(parsedLines, "proxy-groups:"), let base = firstContentIndent(parsedLines, range) {
      let starts = range.filter { parsedLines[$0].indent == base && parsedLines[$0].trimmed.hasPrefix("-") }
      for (position, itemStart) in starts.enumerated() {
        let itemEnd = position + 1 < starts.count ? starts[position + 1] : range.upperBound
        let item = Array(parsedLines[itemStart..<itemEnd])
        guard let first = item.first else { continue }
        let firstContent = dropDash(first.trimmed)
        if firstContent.hasPrefix("{") {
          let rest = item.dropFirst().map(\.trimmed).joined(separator: " ")
          let flow = firstContent + (rest.isEmpty ? "" : " " + rest)
          guard scalar(flowValue(flow, key: "type")).lowercased() == "select",
                scalar(flowValue(flow, key: "name")) != "GLOBAL",
                let list = flowValue(flow, key: "proxies"), list.hasPrefix("[") else { continue }
          var modified = flow
          for name in names where !flowListContains(flowValue(modified, key: "proxies") ?? "", name) {
            modified = appendFlowListValue(modified, key: "proxies", value: name)
          }
          addedToAny = true
          if modified != flow { actions.append((itemStart, itemEnd, [String(repeating: " ", count: base) + "- " + modified])) }
          continue
        }
        let texts = item.map(\.trimmed)
        guard texts.contains("type: select"), !texts.contains(where: {
          $0.hasPrefix("filter:") || $0.hasPrefix("exclude-filter:") || $0.hasPrefix("include-all") || $0.hasPrefix("use:")
        }) else { continue }
        guard let nameLine = item.first(where: { line in
          let isDashLine = line.indent == base && line.trimmed.hasPrefix("- ")
          guard isDashLine || line.indent == base + 2 else { return false }
          let content = isDashLine ? dropDash(line.trimmed) : line.trimmed
          return content.hasPrefix("name:")
        }), scalar(fieldValue(nameLine.trimmed.hasPrefix("- ") ? dropDash(nameLine.trimmed) : nameLine.trimmed, "name")) != "GLOBAL",
              let proxiesRelative = item.firstIndex(where: { $0.indent == base + 2 && $0.trimmed.hasPrefix("proxies:") }) else { continue }
        let proxiesLine = item[proxiesRelative]
        let proxiesGlobalIndex = itemStart + proxiesRelative
        let inlineValue = fieldValue(proxiesLine.trimmed, "proxies") ?? ""
        if inlineValue.hasPrefix("[") {
          var updated = proxiesLine.raw
          var changed = false
          for name in names where !flowListContains(inlineValue, name) {
            guard let closing = updated.lastIndex(of: "]") else { continue }
            let before = updated[..<closing].trimmingCharacters(in: .whitespaces)
            updated = String(updated[..<closing]) + (before.hasSuffix("[") ? "" : ", ") + yamlScalar(name) + "]"
            changed = true
          }
          addedToAny = true
          if changed { actions.append((proxiesGlobalIndex, proxiesGlobalIndex + 1, [updated])) }
          continue
        }
        guard inlineValue.isEmpty else { continue }
        // 块列表：查找 proxies: 之后属于它的连续子行，在其末尾追加尚未存在的链式节点。
        var lastListRelative = proxiesRelative
        var cursor = proxiesRelative + 1
        while cursor < item.count, item[cursor].indent > proxiesLine.indent {
          lastListRelative = cursor
          cursor += 1
        }
        let existing = Set(item[(proxiesRelative + 1)...max(proxiesRelative, lastListRelative)].compactMap { line -> String? in
          guard line.trimmed.hasPrefix("-") else { return nil }
          return scalar(dropDash(line.trimmed))
        })
        let missing = names.filter { !existing.contains($0) }
        let listIndent = (proxiesRelative + 1 < item.count && item[proxiesRelative + 1].indent > proxiesLine.indent) ? item[proxiesRelative + 1].indent : proxiesLine.indent + 2
        addedToAny = true
        if !missing.isEmpty {
          let insertAt = itemStart + lastListRelative + 1
          actions.append((insertAt, insertAt, missing.map { String(repeating: " ", count: listIndent) + "- " + yamlScalar($0) }))
        }
      }
    }

    if addedToAny {
      for action in actions.sorted(by: { $0.start > $1.start }) {
        lines.replaceSubrange(action.start..<action.end, with: action.replacement)
      }
    } else {
      // 没有可用显式 select 组：创建专用选择组，保证链式节点可在节点页选到。
      var groupLines = ["  - name: " + yamlScalar("链式代理"), "    type: select", "    proxies:", "      - " + yamlScalar("DIRECT")]
      groupLines.append(contentsOf: names.map { "      - " + yamlScalar($0) })
      if let range = sectionRange(parsed(lines), "proxy-groups:") {
        lines.insert(contentsOf: groupLines, at: range.upperBound)
      } else {
        while lines.last?.trimmingCharacters(in: .whitespaces).isEmpty == true { lines.removeLast() }
        lines.append("proxy-groups:")
        lines.append(contentsOf: groupLines)
      }
    }
    return lines.joined(separator: "\n") + (normalized.hasSuffix("\n") ? "\n" : "")
  }

  // MARK: 基础词法辅助

  private static func split(_ config: String) -> [Line] {
    config.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
      .split(separator: "\n", omittingEmptySubsequences: false).map { parsedLine(String($0))! }
  }
  private static func parsed(_ lines: [String]) -> [Line] { lines.map { parsedLine($0) ?? Line(raw: $0, indent: 0) } }
  private static func parsedLine(_ raw: String) -> Line? {
    var indent = 0
    for ch in raw { if ch == " " { indent += 1 } else if ch == "\t" { indent += 2 } else { break } }
    return Line(raw: raw, indent: indent)
  }
  private static func firstContentIndent(_ lines: [Line], _ range: Range<Int>) -> Int? {
    for index in range { let t = lines[index].trimmed; if !t.isEmpty && !t.hasPrefix("#") { return lines[index].indent } }
    return nil
  }
  private static func sectionRange(_ lines: [Line], _ key: String) -> Range<Int>? {
    for (index, line) in lines.enumerated() where line.indent == 0 {
      guard line.trimmed.hasPrefix(key) else { continue }
      let rest = line.trimmed.dropFirst(key.count).trimmingCharacters(in: .whitespaces)
      if !rest.isEmpty { return (index + 1)..<(index + 1) }
      var end = index + 1
      while end < lines.count, lines[end].trimmed.isEmpty || lines[end].indent > 0 { end += 1 }
      return (index + 1)..<end
    }
    return nil
  }
  private static func items(_ lines: [Line], range: Range<Int>, baseIndent: Int) -> [[Line]] {
    var result: [[Line]] = []
    for index in range {
      let line = lines[index]
      if line.indent == baseIndent, line.trimmed.hasPrefix("-") {
        result.append([line])
      } else if !result.isEmpty {
        result[result.count - 1].append(line)
      }
    }
    return result
  }
  private static func dropDash(_ text: String) -> String {
    var t = text; if t.hasPrefix("-") { t.removeFirst() }; return t.trimmingCharacters(in: .whitespaces)
  }
  private static func fieldValue(_ text: String, _ key: String) -> String? {
    guard text.hasPrefix(key + ":") else { return nil }
    return String(text.dropFirst(key.count + 1)).trimmingCharacters(in: .whitespaces)
  }
  private static func scalar(_ raw: String?) -> String {
    guard let raw else { return "" }
    let value = raw.trimmingCharacters(in: .whitespaces)
    guard value.count >= 2 else { return value }
    if value.hasPrefix("'"), value.hasSuffix("'") { return String(value.dropFirst().dropLast()).replacingOccurrences(of: "''", with: "'") }
    if value.hasPrefix("\""), value.hasSuffix("\"") { return String(value.dropFirst().dropLast()).replacingOccurrences(of: "\\\"", with: "\"") }
    return value
  }
  private static func yamlScalar(_ value: String) -> String { "'" + value.replacingOccurrences(of: "'", with: "''") + "'" }

  private static func flowValue(_ flow: String, key: String) -> String? {
    for segment in splitTopLevel(flowContent(flow)) {
      let trimmed = segment.trimmingCharacters(in: .whitespaces)
      if trimmed.hasPrefix(key + ":") { return String(trimmed.dropFirst(key.count + 1)).trimmingCharacters(in: .whitespaces) }
    }
    return nil
  }
  private static func replaceFlowValue(_ flow: String, key: String, value: String) -> String {
    let trimmed = flow.trimmingCharacters(in: .whitespaces)
    guard trimmed.hasPrefix("{"), trimmed.hasSuffix("}") else { return flow }
    let inner = String(trimmed.dropFirst().dropLast())
    var parts = splitTopLevel(inner)
    var found = false
    for i in parts.indices {
      let part = parts[i]
      let keyPart = part.trimmingCharacters(in: .whitespaces)
      if keyPart.hasPrefix(key + ":") { parts[i] = " \(key): \(yamlScalar(value))"; found = true; break }
    }
    if !found { parts.append(" \(key): \(yamlScalar(value))") }
    return "{" + parts.joined(separator: ",") + "}"
  }
  private static func flowContent(_ flow: String) -> String {
    let t = flow.trimmingCharacters(in: .whitespaces)
    guard t.hasPrefix("{") else { return t }
    return String(t.dropFirst().dropLast(t.hasSuffix("}") ? 1 : 0))
  }
  private static func flowListContains(_ raw: String, _ name: String) -> Bool {
    let t = raw.trimmingCharacters(in: .whitespaces)
    guard t.hasPrefix("["), t.hasSuffix("]") else { return false }
    let inner = String(t.dropFirst().dropLast())
    return splitTopLevel(inner).contains { scalar($0) == name }
  }
  private static func appendFlowListValue(_ flow: String, key: String, value: String) -> String {
    // 仅用于 flow 风格组的 proxies 列表：精准替换该键对应数组。
    let t = flow.trimmingCharacters(in: .whitespaces)
    guard t.hasPrefix("{"), t.hasSuffix("}") else { return flow }
    var parts = splitTopLevel(String(t.dropFirst().dropLast()))
    for i in parts.indices {
      let part = parts[i].trimmingCharacters(in: .whitespaces)
      guard part.hasPrefix(key + ":") else { continue }
      let arrayText = String(part.dropFirst(key.count + 1)).trimmingCharacters(in: .whitespaces)
      guard arrayText.hasPrefix("["), arrayText.hasSuffix("]") else { continue }
      let before = String(arrayText.dropLast())
      let needsComma = before.trimmingCharacters(in: .whitespaces) != "["
      parts[i] = " \(key): " + before + (needsComma ? ", " : "") + yamlScalar(value) + "]"
    }
    return "{" + parts.joined(separator: ",") + "}"
  }
  private static func splitTopLevel(_ text: String) -> [String] {
    var parts: [String] = []; var current = ""; var depth = 0; var single = false; var double = false; var escaped = false
    for ch in text {
      if double { current.append(ch); if escaped { escaped = false } else if ch == "\\" { escaped = true } else if ch == "\"" { double = false }; continue }
      if single { current.append(ch); if ch == "'" { single = false }; continue }
      if ch == "\"" { double = true; current.append(ch); continue }
      if ch == "'" { single = true; current.append(ch); continue }
      if ch == "{" || ch == "[" { depth += 1 } else if ch == "}" || ch == "]" { depth -= 1 }
      if ch == ",", depth == 0 { parts.append(current); current = ""; continue }
      current.append(ch)
    }
    if !current.isEmpty { parts.append(current) }
    return parts
  }
}
