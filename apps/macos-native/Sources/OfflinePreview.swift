import Foundation

/// 离线节点预览：在未连接内核时从已保存的订阅/配置中提取节点与策略组结构。
/// 仅覆盖 Mihomo 配置的常用子集（proxies / proxy-groups / inline proxy-providers）；
/// 结果只用于界面展示与预选，不执行规则脚本、不展开外置 provider，也不保存节点凭据。
struct OfflineNode {
  let name: String
  let type: String
  let providerName: String?
}

struct OfflinePreview {
  let nodes: [OfflineNode]
  let groups: [NativeProxyGroup]
  let providerPending: Bool
}

enum OfflinePreviewParser {
  private struct Line {
    let indent: Int
    let text: String
  }

  private struct RawNode {
    var name: String
    var type: String
    var providerName: String?
  }

  private struct RawGroup {
    var name: String
    var type: String
    var proxies: [String] = []
    var use: [String] = []
    var includeAll = false
    var includeAllProviders = false
  }

  private static let groupTypeNames: [String: String] = [
    "select": "Selector", "url-test": "URLTest", "fallback": "Fallback",
    "load-balance": "LoadBalance", "relay": "Relay",
  ]

  private static let builtInTypes: [String: String] = [
    "DIRECT": "Direct", "REJECT": "Reject", "REJECT-DROP": "RejectDrop",
    "COMPATIBLE": "Compatible", "PASS": "Pass", "PASS-RULE": "PassRule",
  ]

  /// 返回 nil 表示配置中未找到可识别的节点/策略组结构。
  static func parse(config: String) -> OfflinePreview? {
    let lines = lex(config)
    guard !lines.isEmpty else { return nil }

    let proxyRange = sectionRange(lines, "proxies")
    let providerRange = sectionRange(lines, "proxy-providers")
    let groupRange = sectionRange(lines, "proxy-groups")

    // 1. 静态 proxies 列表（阻塞映射或单行 flow map）
    var rawNodes: [RawNode] = []
    var staticProxyNames: [String] = []
    if let range = proxyRange {
      for item in blockItems(Array(lines[range])) {
        guard let node = parseNodeItem(item) else { continue }
        rawNodes.append(RawNode(name: node.name, type: node.type, providerName: nil))
        staticProxyNames.append(node.name)
      }
    }

    // 2. 内联 proxy-providers 的 payload 节点；外置 provider 标记待连接获取
    var providerMembers: [String: [String]] = [:]
    var providerPending = false
    if let range = providerRange {
      let slice = Array(lines[range])
      let base = slice.first?.indent ?? 2
      var currentProvider: String?
      var currentHasInlineNodes = false
      func finishProvider() {
        guard let provider = currentProvider else { return }
        if !currentHasInlineNodes { providerPending = true }
        if providerMembers[provider] == nil { providerMembers[provider] = [] }
      }
      for line in slice {
        if line.indent == base, !line.text.hasPrefix("-"), let pair = splitKeyValue(line.text) {
          finishProvider()
          currentProvider = scalar(pair.value.isEmpty ? pair.key : pair.key)
          currentHasInlineNodes = false
          if providerMembers[currentProvider ?? ""] == nil { providerMembers[currentProvider ?? ""] = [] }
          // 行内 flow map 形式的 provider 很少见，跳过其 payload 也足以标记 pending。
          continue
        }
        guard let provider = currentProvider else { continue }
        if line.text.hasPrefix("-") {
          let content = dropDash(line.text)
          if content.hasPrefix("{") {
            let map = parseFlowMap(content)
            let name = scalar(map["name"] ?? "")
            let type = scalar(map["type"] ?? "")
            if !name.isEmpty, !type.isEmpty {
              rawNodes.append(RawNode(name: name, type: type, providerName: provider))
              providerMembers[provider, default: []].append(name)
              currentHasInlineNodes = true
            }
          }
        } else if let pair = splitKeyValue(line.text), pair.key == "payload", pair.value.hasPrefix("[") {
          // 行内 payload: [{name: ..., type: ...}, ...]（少见，简单拆对象）
          for object in splitFlowObjects(pair.value) {
            let map = parseFlowMap(object)
            if let name = map["name"].map(scalar), !name.isEmpty, let type = map["type"].map(scalar), !type.isEmpty {
              rawNodes.append(RawNode(name: name, type: type, providerName: provider))
              providerMembers[provider, default: []].append(name)
              currentHasInlineNodes = true
            }
          }
        }
      }
      finishProvider()
    } else if providerRange == nil {
      providerPending = false
    }

    // 3. proxy-groups
    var rawGroups: [RawGroup] = []
    if let range = groupRange {
      for item in blockItems(Array(lines[range])) {
        if let group = parseGroupItem(item) { rawGroups.append(group) }
        // 解析失败则继续下一个组；空名称不会进入结果
      }
    }

    guard !rawGroups.isEmpty || !rawNodes.isEmpty else { return nil }

    var nodeByName: [String: RawNode] = [:]
    for node in rawNodes where nodeByName[node.name] == nil { nodeByName[node.name] = node }
    let groupTypes: [String: String] = Dictionary(rawGroups.map { ($0.name, groupTypeNames[$0.type] ?? $0.type) }, uniquingKeysWith: { first, _ in first })

    var groups: [NativeProxyGroup] = []
    for raw in rawGroups {
      var names: [String] = []
      var seen = Set<String>()
      func add(_ name: String) {
        guard !name.isEmpty, !seen.contains(name) else { return }
        seen.insert(name)
        names.append(name)
      }
      for name in raw.proxies { add(name) }
      if raw.includeAll { for name in staticProxyNames { add(name) } }
      let providers = raw.includeAllProviders ? Array(providerMembers.keys).sorted() : raw.use
      for provider in providers {
        for name in providerMembers[provider] ?? [] { add(name) }
      }
      var members: [NativeGroupMember] = []
      for name in names {
        if let groupType = groupTypes[name] {
          members.append(NativeGroupMember(name: name, type: groupType, kind: "group"))
        } else if let node = nodeByName[name] {
          members.append(NativeGroupMember(name: name, type: node.type, kind: "node"))
        } else if let builtin = builtInTypes[name] {
          members.append(NativeGroupMember(name: name, type: builtin, kind: "builtin"))
        }
      }
      let mappedType = groupTypes[raw.name] ?? raw.type
      let selectable = mappedType == "Selector" || mappedType == "URLTest" || mappedType == "Fallback"
      groups.append(NativeProxyGroup(
        name: raw.name, type: mappedType, now: "", all: members.map(\.name),
        source: raw.name == "GLOBAL" ? "internal" : "subscription",
        selectable: selectable, fixed: nil, members: members
      ))
    }

    var seenNodes = Set<String>()
    let nodes: [OfflineNode] = rawNodes.compactMap { node in
      guard !node.name.isEmpty, seenNodes.insert(node.name).inserted else { return nil }
      return OfflineNode(name: node.name, type: node.type, providerName: node.providerName)
    }
    return OfflinePreview(nodes: nodes, groups: groups, providerPending: providerPending)
  }

  // MARK: - 词法预处理

  private static func lex(_ source: String) -> [Line] {
    let normalized = source.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    var result: [Line] = []
    for rawLine in normalized.split(separator: "\n", omittingEmptySubsequences: false) {
      let raw = String(rawLine)
      var indent = 0
      var index = raw.startIndex
      while index < raw.endIndex {
        let ch = raw[index]
        if ch == " " { indent += 1; index = raw.index(after: index) }
        else if ch == "\t" { indent += 2; index = raw.index(after: index) }
        else { break }
      }
      let text = stripComment(String(raw[index...])).trimmingCharacters(in: .whitespaces)
      guard !text.isEmpty, text != "---", text != "..." else { continue }
      result.append(Line(indent: indent, text: text))
    }
    return result
  }

  private static func stripComment(_ text: String) -> String {
    var inSingle = false
    var inDouble = false
    var escaped = false
    var previous: Character = " "
    var output = ""
    for ch in text {
      if inDouble {
        output.append(ch)
        if escaped { escaped = false }
        else if ch == "\\" { escaped = true }
        else if ch == "\"" { inDouble = false }
        previous = ch
        continue
      }
      if inSingle {
        output.append(ch)
        if ch == "'" { inSingle = false }
        previous = ch
        continue
      }
      if ch == "\"" { inDouble = true; output.append(ch) }
      else if ch == "'" { inSingle = true; output.append(ch) }
      else if ch == "#", previous == " " || previous == "\t" { break }
      else { output.append(ch) }
      previous = ch
    }
    return output
  }

  private static func sectionRange(_ lines: [Line], _ key: String) -> Range<Int>? {
    for (index, line) in lines.enumerated() where line.indent == 0 {
      guard line.text.hasPrefix(key + ":") else { continue }
      let rest = String(line.text.dropFirst(key.count + 1)).trimmingCharacters(in: .whitespaces)
      guard rest.isEmpty else { return (index + 1)..<(index + 1) }
      var end = index + 1
      while end < lines.count, lines[end].indent > 0 { end += 1 }
      return (index + 1)..<end
    }
    return nil
  }

  private static func blockItems(_ slice: [Line]) -> [[Line]] {
    guard let base = slice.first?.indent else { return [] }
    var items: [[Line]] = []
    for line in slice {
      if line.indent == base, line.text.hasPrefix("-") {
        let content = dropDash(line.text)
        items.append([Line(indent: base + 2, text: content)])
      } else if !items.isEmpty {
        items[items.count - 1].append(line)
      }
    }
    return items
  }

  private static func dropDash(_ text: String) -> String {
    var value = text
    if value.hasPrefix("-") { value.removeFirst() }
    return value.trimmingCharacters(in: .whitespaces)
  }

  // MARK: - 节点与策略组字段

  private static func parseNodeItem(_ item: [Line]) -> OfflineNode? {
    guard let first = item.first else { return nil }
    var name = ""
    var type = ""
    if first.text.hasPrefix("{") {
      let map = parseFlowMap(first.text)
      name = scalar(map["name"] ?? "")
      type = scalar(map["type"] ?? "")
    } else if let pair = splitKeyValue(first.text) {
      if pair.key == "name" { name = scalar(pair.value) }
      if pair.key == "type" { type = scalar(pair.value) }
    }
    if item.count > 1 {
      for line in item.dropFirst() {
        guard let pair = splitKeyValue(line.text) else { continue }
        if pair.key == "name", name.isEmpty { name = scalar(pair.value) }
        if pair.key == "type", type.isEmpty { type = scalar(pair.value) }
      }
    }
    guard !name.isEmpty, !type.isEmpty else { return nil }
    return OfflineNode(name: name, type: type, providerName: nil)
  }

  private static func parseGroupItem(_ item: [Line]) -> RawGroup? {
    guard let first = item.first else { return nil }
    var group = RawGroup(name: "", type: "")
    if first.text.hasPrefix("{") {
      let map = parseFlowMap(first.text)
      group.name = scalar(map["name"] ?? "")
      group.type = scalar(map["type"] ?? "")
      group.proxies = parseFlowList(map["proxies"] ?? "")
      group.use = parseFlowList(map["use"] ?? "")
      group.includeAll = boolValue(map["include-all"] ?? "") || boolValue(map["include-all-proxies"] ?? "")
      group.includeAllProviders = boolValue(map["include-all-providers"] ?? "")
    } else {
      if let pair = splitKeyValue(first.text) {
        if pair.key == "name" { group.name = scalar(pair.value) }
        if pair.key == "type" { group.type = scalar(pair.value) }
      }
      var listKey: String?
      let baseIndent = first.indent
      for line in item.dropFirst() {
        if listKey != nil, line.text.hasPrefix("-"), line.indent >= baseIndent {
          let value = scalar(dropDash(line.text))
          if listKey == "proxies" { group.proxies.append(value) }
          else if listKey == "use" { group.use.append(value) }
          continue
        }
        // 非列表行结束当前的 proxies/use 列表。
        if listKey != nil { listKey = nil }
        guard line.indent <= baseIndent, !line.text.hasPrefix("-"), let pair = splitKeyValue(line.text) else { continue }
        switch pair.key {
        case "name": if group.name.isEmpty { group.name = scalar(pair.value) }
        case "type": if group.type.isEmpty { group.type = scalar(pair.value) }
        case "proxies":
          if pair.value.hasPrefix("[") { group.proxies.append(contentsOf: parseFlowList(pair.value)) }
          else if pair.value.isEmpty { listKey = "proxies" }
        case "use":
          if pair.value.hasPrefix("[") { group.use.append(contentsOf: parseFlowList(pair.value)) }
          else if pair.value.isEmpty { listKey = "use" }
        case "include-all", "include-all-proxies": group.includeAll = boolValue(pair.value)
        case "include-all-providers": group.includeAllProviders = boolValue(pair.value)
        default: break
        }
      }
    }
    guard !group.name.isEmpty, !group.type.isEmpty else { return nil }
    return group
  }

  private static func boolValue(_ value: String) -> Bool {
    let normalized = scalar(value).lowercased()
    return normalized == "true" || normalized == "yes" || normalized == "on"
  }

  // MARK: - 标量与 flow 解析

  private static func scalar(_ raw: String) -> String {
    let value = raw.trimmingCharacters(in: .whitespaces)
    guard value.count >= 2 else { return value }
    if value.hasPrefix("\""), value.hasSuffix("\"") {
      let inner = String(value.dropFirst().dropLast())
      return inner.replacingOccurrences(of: "\\\"", with: "\"").replacingOccurrences(of: "\\\\", with: "\\")
    }
    if value.hasPrefix("'"), value.hasSuffix("'") {
      return String(value.dropFirst().dropLast()).replacingOccurrences(of: "''", with: "'")
    }
    return value
  }

  /// 在引号与嵌套括号之外找第一个冒号，拆出 key/value。
  private static func splitKeyValue(_ text: String) -> (key: String, value: String)? {
    var inSingle = false, inDouble = false, escaped = false
    var depth = 0
    var index = text.startIndex
    while index < text.endIndex {
      let ch = text[index]
      if inDouble {
        if escaped { escaped = false } else if ch == "\\" { escaped = true } else if ch == "\"" { inDouble = false }
      } else if inSingle {
        if ch == "'" { inSingle = false }
      } else if ch == "\"" { inDouble = true }
      else if ch == "'" { inSingle = true }
      else if ch == "[" || ch == "{" { depth += 1 }
      else if ch == "]" || ch == "}" { depth -= 1 }
      else if ch == ":", depth == 0 {
        let key = String(text[..<index]).trimmingCharacters(in: .whitespaces)
        let value = String(text[text.index(after: index)...]).trimmingCharacters(in: .whitespaces)
        guard !key.isEmpty else { return nil }
        return (scalar(key), value)
      }
      index = text.index(after: index)
    }
    return nil
  }

  private static func splitTopLevel(_ text: String) -> [String] {
    var parts: [String] = []
    var current = ""
    var inSingle = false, inDouble = false, escaped = false
    var depth = 0
    for ch in text {
      if inDouble {
        current.append(ch)
        if escaped { escaped = false } else if ch == "\\" { escaped = true } else if ch == "\"" { inDouble = false }
        continue
      }
      if inSingle { current.append(ch); if ch == "'" { inSingle = false }; continue }
      if ch == "\"" { inDouble = true; current.append(ch); continue }
      if ch == "'" { inSingle = true; current.append(ch); continue }
      if ch == "[" || ch == "{" { depth += 1; current.append(ch); continue }
      if ch == "]" || ch == "}" { depth -= 1; current.append(ch); continue }
      if ch == ",", depth == 0 { parts.append(current); current = ""; continue }
      current.append(ch)
    }
    if !current.trimmingCharacters(in: .whitespaces).isEmpty { parts.append(current) }
    return parts
  }

  private static func parseFlowMap(_ text: String) -> [String: String] {
    var content = text.trimmingCharacters(in: .whitespaces)
    if content.hasPrefix("{") { content.removeFirst() }
    if content.hasSuffix("}") { content.removeLast() }
    var map: [String: String] = [:]
    for part in splitTopLevel(content) {
      guard let pair = splitKeyValue(part) else { continue }
      map[pair.key] = pair.value
    }
    return map
  }

  private static func parseFlowList(_ text: String) -> [String] {
    var content = text.trimmingCharacters(in: .whitespaces)
    guard content.hasPrefix("[") else { return [] }
    content.removeFirst()
    if content.hasSuffix("]") { content.removeLast() }
    return splitTopLevel(content).map { scalar($0.trimmingCharacters(in: .whitespaces)) }.filter { !$0.isEmpty }
  }

  private static func splitFlowObjects(_ text: String) -> [String] {
    var content = text.trimmingCharacters(in: .whitespaces)
    guard content.hasPrefix("[") else { return [] }
    content.removeFirst()
    if content.hasSuffix("]") { content.removeLast() }
    return splitTopLevel(content).map { $0.trimmingCharacters(in: .whitespaces) }.filter { $0.hasPrefix("{") }
  }
}
