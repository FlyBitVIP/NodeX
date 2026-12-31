import Foundation

/// 原版内置规则集里适合展开为自定义规则的域名集合（来自原版 ROUTING_SERVICE_CATALOG）。
/// 新增规则时选择集合与目标策略，会把集合内域名按数量逐条添加为 DOMAIN-SUFFIX 自定义规则，便于单独编辑与开关。
struct BuiltInRuleSet: Identifiable {
  let id: String
  let title: String
  let category: String
  let domains: [String]
}

enum BuiltInRuleSets {
  static let all: [BuiltInRuleSet] = [
    BuiltInRuleSet(id: "openai", title: "OpenAI", category: "AI", domains: ["openai.com", "chatgpt.com", "oaistatic.com", "oaiusercontent.com"]),
    BuiltInRuleSet(id: "anthropic", title: "Claude", category: "AI", domains: ["anthropic.com", "claude.ai", "claude.com"]),
    BuiltInRuleSet(id: "gemini", title: "Google Gemini", category: "AI", domains: ["gemini.google.com", "generativelanguage.googleapis.com", "aistudio.google.com"]),
    BuiltInRuleSet(id: "copilot", title: "Microsoft Copilot", category: "AI", domains: ["copilot.microsoft.com"]),
    BuiltInRuleSet(id: "youtube", title: "YouTube", category: "视频与音乐", domains: ["youtube.com", "youtu.be", "googlevideo.com", "ytimg.com"]),
    BuiltInRuleSet(id: "netflix", title: "Netflix", category: "视频与音乐", domains: ["netflix.com", "nflxvideo.net", "nflximg.net", "nflxso.net", "nflxext.com"]),
    BuiltInRuleSet(id: "disney", title: "Disney+", category: "视频与音乐", domains: ["disneyplus.com", "bamgrid.com", "dssott.com"]),
    BuiltInRuleSet(id: "primevideo", title: "Prime Video", category: "视频与音乐", domains: ["primevideo.com", "aiv-cdn.net", "aiv-delivery.net"]),
    BuiltInRuleSet(id: "spotify", title: "Spotify", category: "视频与音乐", domains: ["spotify.com", "scdn.co", "spotifycdn.com"]),
    BuiltInRuleSet(id: "tiktok", title: "TikTok", category: "视频与音乐", domains: ["tiktok.com", "tiktokcdn.com", "tiktokv.com"]),
    BuiltInRuleSet(id: "github", title: "GitHub", category: "开发", domains: ["github.com", "githubusercontent.com", "githubassets.com", "github.io"]),
    BuiltInRuleSet(id: "npm", title: "npm", category: "开发", domains: ["npmjs.com", "npmjs.org"]),
    BuiltInRuleSet(id: "docker", title: "Docker", category: "开发", domains: ["docker.com", "docker.io"]),
    BuiltInRuleSet(id: "google", title: "Google", category: "网络服务", domains: ["google.com", "googleapis.com", "gstatic.com", "googleusercontent.com"]),
    BuiltInRuleSet(id: "telegram", title: "Telegram", category: "网络服务", domains: ["telegram.org", "t.me", "telegra.ph", "telegram.me"]),
    BuiltInRuleSet(id: "discord", title: "Discord", category: "网络服务", domains: ["discord.com", "discord.gg", "discordapp.com", "discordapp.net"]),
    BuiltInRuleSet(id: "bilibili", title: "哔哩哔哩", category: "国内服务", domains: ["bilibili.com", "bilivideo.com", "hdslb.com", "b23.tv"]),
    BuiltInRuleSet(id: "china", title: "国内域名", category: "国内服务", domains: ["cn"]),
  ]

  static func set(id: String) -> BuiltInRuleSet? { all.first { $0.id == id } }
}

extension NativeCustomRule {
  static let builtInRuleSetType = "__BUILTIN_RULESET__"
}
