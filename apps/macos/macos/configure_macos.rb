# frozen_string_literal: true

# macOS 和 iOS 共用 Xcode 文件引用工具，签名和扩展配置相互独立。
require_relative '../../mobile/ios/configure_apple'

module NodexMac
  module_function

  def configure(project_path)
    project = Xcodeproj::Project.open(project_path)
    root = Pathname.new(File.dirname(project_path)).expand_path
    workspace = root.join('../../..').cleanpath
    shared = workspace.join('apps/mobile/ios/SharedApple')
    host = project.targets.find { |target| target.name == 'Nodex-macOS' }
    raise '没有找到 Nodex-macOS 目标' unless host

    # 独立版通过 utun 接管隧道，工程无需嵌入 Packet Tunnel 扩展或 iOS 目标。
    host.dependencies.select { |dep| dep.target&.name == 'NodexPacketTunnel' }.each(&:remove_from_project)
    host.copy_files_build_phases.select { |phase| phase.name == 'Embed System Extensions' }.each(&:remove_from_project)
    project.targets.select { |target| %w[Nodex-iOS NodexPacketTunnel].include?(target.name) }.each(&:remove_from_project)
    # 按完整路径过滤跨平台框架，避免误删同名的 macOS 专用框架。
    legacy_core = workspace.join('native/core-adapter/build/NodexCore.xcframework')
    [host.source_build_phase, host.frameworks_build_phase].each do |phase|
      phase.files.select do |entry|
        ref = entry.file_ref
        ref && (%w[NodexVPNPermission.swift NetworkExtension.framework SystemExtensions.framework].include?(ref.display_name) ||
          (ref.display_name == 'NodexCore.xcframework' && ref.real_path.expand_path == legacy_core))
      end.each(&:remove_from_project)
    end

    group = project.main_group.find_subpath('NodexApple', true)
    files = %w[NodexShared.swift NodexRuntime.swift NodexGoCore.m NodexVPN.swift NodexBridge.swift
               NodexBridge.m NodexPortalSite.swift NodexPortalView.swift NodexPortalManager.m].map { |name| shared.join(name) }
    %w[NodexMenuBarActions.swift NodexMacTray.m NodexDesktopController.swift NodexMacUpdater.swift].each do |name|
      files << root.join('Nodex-macOS', name)
    end
    NodexApple.add_sources(project, host, group, files, root)
    %w[NodexGoCore.h Nodex-Bridging-Header.h].each do |name|
      NodexApple.reference(project, group, shared.join(name), root)
    end
    %w[apps/mobile/ios/Nodex/PrivacyInfo.xcprivacy native/typography/fonts THIRD_PARTY_LICENSES].each do |path|
      file = workspace.join(path)
      next unless file.exist?

      ref = NodexApple.reference(project, group, file, root)
      ref.last_known_file_type = 'folder' if file.directory?
      host.resources_build_phase.add_file_reference(ref, true)
    end
    %w[Security CryptoKit WebKit SystemConfiguration ServiceManagement].each { |name| host.add_system_framework(name) }
    framework = workspace.join('native/core-adapter/build/macos/NodexCore.xcframework')
    reference = NodexApple.reference(project, project.frameworks_group, framework, root)
    reference.last_known_file_type = 'wrapper.xcframework'
    host.frameworks_build_phase.add_file_reference(reference, true)

    host.build_configurations.each do |config|
      settings = config.build_settings
      %w[CODE_SIGN_ENTITLEMENTS DEVELOPMENT_TEAM PROVISIONING_PROFILE PROVISIONING_PROFILE_SPECIFIER
         NODEX_APP_GROUP MARKETING_VERSION CURRENT_PROJECT_VERSION VERSIONING_SYSTEM].each { |key| settings.delete(key) }
      settings['CODE_SIGN_STYLE'] = 'Manual'
      settings['CODE_SIGN_IDENTITY'] = '-'
      settings['PRODUCT_BUNDLE_IDENTIFIER'] = ENV.fetch('NODEX_MACOS_BUNDLE_ID', 'app.nodex.client.macos')
      settings['MACOSX_DEPLOYMENT_TARGET'] = '14.0'
      settings['SWIFT_VERSION'] = '5.0'
      settings['SWIFT_ACTIVE_COMPILATION_CONDITIONS'] = '$(inherited) NODEX_STANDALONE_TUN'
      settings['CLANG_ENABLE_MODULES'] = 'YES'
      settings['ENABLE_USER_SCRIPT_SANDBOXING'] = 'NO'
      settings['OTHER_LDFLAGS'] = Array(settings['OTHER_LDFLAGS'] || '$(inherited)') | ['-lresolv']
      settings['INFOPLIST_FILE'] = 'Nodex-macOS/Info.plist'
      settings['INFOPLIST_PREPROCESS'] = 'YES'
      settings['INFOPLIST_PREFIX_HEADER'] = shared.join('NodexRelease.h').relative_path_from(root).to_s
      settings['SWIFT_OBJC_BRIDGING_HEADER'] = shared.join('Nodex-Bridging-Header.h').relative_path_from(root).to_s
      settings['HEADER_SEARCH_PATHS'] = ['$(inherited)', '"' + shared.relative_path_from(root).to_s + '"']
    end

    name = 'Build Nodex standalone TUN helper'
    phase = host.shell_script_build_phases.find { |item| item.name == name } || host.new_shell_script_build_phase(name)
    phase.shell_script = '/bin/bash "$SRCROOT/build-tun-helper.sh"'
    phase.always_out_of_date = '1'
    project.save
  end
end
