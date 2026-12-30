# frozen_string_literal: true

# CocoaPods 通过 xcodeproj 幂等注册原生桥和 Packet Tunnel 目标。
require 'pathname'
require 'xcodeproj'

module NodexApple
  module_function

  def configure(project_path, macos: false, ios_version: '15.1')
    project = Xcodeproj::Project.open(project_path)
    project_root = Pathname.new(File.dirname(project_path)).expand_path
    shared = Pathname.new(File.join(__dir__, 'SharedApple')).expand_path
    packet = Pathname.new(File.join(__dir__, 'PacketTunnel')).expand_path
    host_name = macos ? 'Nodex-macOS' : 'Nodex'
    host = project.targets.find { |target| target.name == host_name }
    raise "没有找到宿主目标 #{host_name}" unless host

    # iOS 宿主位于 apps/mobile，macOS 工程无需 iOS 目标。
    project.targets.select { |target| macos && target.name == 'Nodex-iOS' }.each(&:remove_from_project)
    platform = macos ? :osx : :ios
    deployment = macos ? '14.0' : ios_version.to_s
    default_bundle = macos ? 'app.nodex.client.macos' : 'app.nodex.client'
    bundle = ENV.fetch(macos ? 'NODEX_MACOS_BUNDLE_ID' : 'NODEX_IOS_BUNDLE_ID', default_bundle)
    provider_bundle = bundle + '.PacketTunnel'
    app_group = ENV.fetch('NODEX_APP_GROUP', 'group.app.nodex.client')
    extension = project.targets.find { |target| target.name == 'NodexPacketTunnel' }
    extension ||= project.new_target(:app_extension, 'NodexPacketTunnel', platform, deployment)
    configure_system_extension_product(extension, provider_bundle) if macos
    group = project.main_group.find_subpath('NodexApple', true)

    common_files = %w[NodexShared.swift NodexRuntime.swift NodexGoCore.m]
    common_files << 'NodexSubscriptionHTTP.swift' unless macos
    host_files = common_files + %w[NodexVPN.swift NodexVPNPermission.swift NodexBridge.swift NodexBridge.m]
    host_files += %w[NodexPortalSite.swift NodexPortalView.swift NodexPortalManager.m]
    host_files += %w[NodexQRScanner.swift NodexMitmExport.swift] unless macos
    add_sources(project, host, group, host_files.map { |file| shared.join(file) }, project_root)
    if macos
      menu_files = %w[NodexMenuBarActions.swift NodexMacTray.m].map { |file| project_root.join('Nodex-macOS', file) }
      add_sources(project, host, group, menu_files, project_root)
    end
    extension_files = common_files.map { |file| shared.join(file) } + [packet.join('PacketTunnelProvider.swift')]
    extension_files << packet.join('macOS', 'main.swift') if macos
    add_sources(project, extension, group, extension_files, project_root)

    %w[NodexGoCore.h Nodex-Bridging-Header.h NodexPacket-Bridging-Header.h].each do |file|
      reference(project, group, shared.join(file), project_root)
    end
    privacy = Pathname.new(File.join(__dir__, 'Nodex', 'PrivacyInfo.xcprivacy')).expand_path
    privacy_reference = reference(project, group, privacy, project_root)
    [host, extension].each { |target| target.resources_build_phase.add_file_reference(privacy_reference, true) }
    # 文件夹引用保留 fonts/ 路径和同目录 OFL；编辑器字体仅装入主应用。
    fonts = Pathname.new(File.expand_path('../../../native/typography/fonts', __dir__))
    font_reference = reference(project, group, fonts, project_root)
    font_reference.last_known_file_type = 'folder'
    host.resources_build_phase.add_file_reference(font_reference, true)
    licenses = Pathname.new(File.expand_path('../../../THIRD_PARTY_LICENSES', __dir__))
    if licenses.directory?
      license_reference = reference(project, group, licenses, project_root)
      license_reference.last_known_file_type = 'folder'
      host.resources_build_phase.add_file_reference(license_reference, true)
    end

    configure_target(host, bundle, app_group, deployment, macos, project_root, shared, packet, extension: false)
    configure_target(extension, provider_bundle, app_group, deployment, macos, project_root, shared, packet, extension: true)

    # Info.plist 路径与目录大小写一致，以兼容区分大小写的文件系统。
    host.build_configurations.each do |config|
      config.build_settings['INFOPLIST_FILE'] = macos ? 'Nodex-macOS/Info.plist' : 'Nodex/Info.plist'
    end
    %w[NetworkExtension Security CryptoKit].each do |framework|
      [host, extension].each { |target| target.add_system_framework(framework) }
    end
    host.add_system_framework('WebKit')
    # macOS 隧道接管默认解析器后，两种进程都可能需要读取物理网络的 DNS。
    [host, extension].each { |target| target.add_system_framework('SystemConfiguration') } if macos
    if macos
      # 登录启动和系统扩展激活由 macOS 主应用负责。
      %w[ServiceManagement SystemExtensions].each { |framework| host.add_system_framework(framework) }
    else
      host.add_system_framework('AVFoundation')
    end
    framework_path = Pathname.new(File.expand_path('../../../native/core-adapter/build/NodexCore.xcframework', __dir__))
    # pod install 可先于内核构建，宿主和扩展链接同一份静态框架。
    framework = reference(project, project.frameworks_group, framework_path, project_root)
    framework.last_known_file_type = 'wrapper.xcframework'
    [host, extension].each do |target|
      target.frameworks_build_phase.add_file_reference(framework, true)
    end
    # 归档预操作构建内核，扩展编译阶段检查构建结果。
    name = 'Verify archived Nodex core'
    guard_phase = extension.shell_script_build_phases.find { |phase| phase.name == name }
    guard_phase ||= extension.new_shell_script_build_phase(name)
    guard_phase.shell_script = <<~'SHELL'
      if [ "$ACTION" = install ] && [ ! -f "$PROJECT_TEMP_DIR/NodexCoreArchive.ready" ]; then
        echo "error: 本次归档的 Nodex 内核尚未构建成功，请检查 Archive 预操作日志。" >&2
        exit 1
      fi
    SHELL
    guard_phase.always_out_of_date = '1'
    extension.build_phases.move(guard_phase, 0)
    extensions = [extension]
    unless macos
      control = configure_connection_control(project, group, host, extension, bundle, app_group, deployment, project_root, shared)
      control.resources_build_phase.add_file_reference(privacy_reference, true)
      extensions << control
    end
    phase = extension_embed_phase(host, extension, macos)
    extensions.each do |item|
      host.add_dependency(item) unless host.dependencies.any? { |dependency| dependency.target == item }
      build_file = phase.add_file_reference(item.product_reference, true)
      build_file.settings = {'ATTRIBUTES' => ['RemoveHeadersOnCopy']} if build_file
    end
    project.save
  end

  def configure_system_extension_product(target, bundle)
    # xcodeproj 缺少系统扩展目标模板。转换产品类型时保持目标 ID 和依赖关系不变。
    target.product_type = 'com.apple.product-type.system-extension'
    target.product_name = bundle
    product = target.product_reference
    product.path = bundle + '.systemextension'
    product.explicit_file_type = 'wrapper.system-extension'
    product.last_known_file_type = nil
  end

  def extension_embed_phase(host, extension, macos)
    app_phase = host.copy_files_build_phases.find { |item| item.name == 'Embed App Extensions' }
    unless macos
      app_phase ||= host.new_copy_files_build_phase('Embed App Extensions')
      app_phase.dst_subfolder_spec = '13'
      return app_phase
    end

    # 系统扩展由专用阶段嵌入，PlugIns 阶段排除 Packet Tunnel。
    if app_phase
      app_phase.files.select { |item| item.file_ref == extension.product_reference }.each(&:remove_from_project)
      app_phase.remove_from_project if app_phase.files.empty?
    end
    system_phase = host.copy_files_build_phases.find { |item| item.name == 'Embed System Extensions' }
    system_phase ||= host.new_copy_files_build_phase('Embed System Extensions')
    system_phase.dst_subfolder_spec = '16'
    system_phase.dst_path = '$(SYSTEM_EXTENSIONS_FOLDER_PATH)'
    system_phase
  end

  # 桌面组件沿用宿主支持的最低 iOS 版本，控制中心控件由 Swift 在 iOS 18 以上注册。
  # 该扩展只读取共享 App Group 内的显示数据和隧道状态，不需要 Go、RN 或 Keychain 权限。
  def configure_connection_control(project, group, host, packet_target, bundle, app_group, deployment, project_root, shared)
    directory = Pathname.new(File.join(__dir__, 'ConnectionControl')).expand_path
    target = project.targets.find { |item| item.name == 'NodexConnectionControl' }
    target ||= project.new_target(:app_extension, 'NodexConnectionControl', :ios, deployment)
    widget_shared = %w[WidgetData.swift ControlRefresh.swift]
    presence = %w[ControlPresence.swift ControlSocket.c]
    files = %w[ConnectionControl.swift HomeConnectionWidget.swift SetNodexConnection.swift] + widget_shared + presence
    add_sources(project, target, group, files.map { |file| directory.join(file) }, project_root)
    host_files = %w[SetNodexConnection.swift ControlRequests.swift ControlEvents.m] + widget_shared
    add_sources(project, host, group, host_files.map { |file| directory.join(file) }, project_root)
    add_sources(project, packet_target, group, (presence + widget_shared).map { |file| directory.join(file) }, project_root)
    [host, packet_target, target].each { |item| item.add_system_framework('WidgetKit') }
    target.add_system_framework('SwiftUI')
    # iOS 15 没有 AppIntents.framework，宿主和桌面组件均需弱链接。
    [host, target].each do |item|
      intent_framework = item.add_system_framework('AppIntents').first
      item.frameworks_build_phase.files.find { |f| f.file_ref == intent_framework }.settings = { 'ATTRIBUTES' => ['Weak'] }
    end
    target.build_configurations.each do |config|
      settings = config.build_settings
      settings['PRODUCT_BUNDLE_IDENTIFIER'] = bundle + '.ConnectionControl'
      # 扩展需独立的产物名，避免归档生成空名称的 .appex。
      settings['PRODUCT_NAME'] = 'NodexConnectionControl'
      settings['NODEX_APP_GROUP'] = app_group
      configure_signing(settings, false, :control, config.name)
      settings['CODE_SIGN_ENTITLEMENTS'] = directory.join('ConnectionControl.entitlements').relative_path_from(project_root).to_s
      settings['IPHONEOS_DEPLOYMENT_TARGET'] = deployment
      settings['APPLICATION_EXTENSION_API_ONLY'] = 'YES'
      settings['SWIFT_VERSION'] = '5.0'
      settings['SWIFT_OBJC_BRIDGING_HEADER'] = directory.join('ControlSocket.h').relative_path_from(project_root).to_s
      settings['TARGETED_DEVICE_FAMILY'] = '1,2'
      settings['SWIFT_ACTIVE_COMPILATION_CONDITIONS'] = ['$(inherited)', 'NODEX_CONTROL_EXTENSION']
      settings['INFOPLIST_FILE'] = directory.join('Info.plist').relative_path_from(project_root).to_s
      settings['INFOPLIST_PREPROCESS'] = 'YES'
      settings['INFOPLIST_PREFIX_HEADER'] = shared.join('NodexRelease.h').relative_path_from(project_root).to_s
      settings['SKIP_INSTALL'] = 'YES'
      settings['LD_RUNPATH_SEARCH_PATHS'] = ['$(inherited)', '@executable_path/Frameworks', '@executable_path/../../Frameworks']
    end
    target
  end

  def configure_target(target, bundle, app_group, deployment, macos, project_root, shared, packet, extension:)
    target.build_configurations.each do |config|
      settings = config.build_settings
      # 宿主的停核测速和隧道扩展共用静态 Go 内核，两者均需要 SDK 的系统 DNS 接口。
      flags = settings['OTHER_LDFLAGS'] || ['$(inherited)']
      flags = [flags] unless flags.is_a?(Array)
      settings['OTHER_LDFLAGS'] = flags | ['-lresolv']
      settings['PRODUCT_BUNDLE_IDENTIFIER'] = bundle
      settings['SWIFT_VERSION'] = '5.0'
      settings['CLANG_ENABLE_MODULES'] = 'YES'
      settings['NODEX_APP_GROUP'] = app_group
      configure_signing(settings, macos, extension ? :extension : :app, config.name)
      settings[macos ? 'MACOSX_DEPLOYMENT_TARGET' : 'IPHONEOS_DEPLOYMENT_TARGET'] = deployment
      settings['ENABLE_HARDENED_RUNTIME'] = 'YES' if macos
      # Xcode 可能在归档预操作前缓存构建设置，各 plist 直接从发布头文件读取版本。
      %w[MARKETING_VERSION CURRENT_PROJECT_VERSION VERSIONING_SYSTEM].each { |key| settings.delete(key) }
      settings['INFOPLIST_PREPROCESS'] = 'YES'
      settings['INFOPLIST_PREFIX_HEADER'] = shared.join('NodexRelease.h').relative_path_from(project_root).to_s
      header = shared.join(extension ? 'NodexPacket-Bridging-Header.h' : 'Nodex-Bridging-Header.h')
      settings['SWIFT_OBJC_BRIDGING_HEADER'] = header.relative_path_from(project_root).to_s
      settings['HEADER_SEARCH_PATHS'] = ['$(inherited)', '"' + shared.relative_path_from(project_root).to_s + '"']
      settings['CODE_SIGN_ENTITLEMENTS'] = (extension ? packet.join(macos ? 'PacketTunnel-macOS.entitlements' : 'PacketTunnel.entitlements') : shared.join(macos ? 'Host-macOS.entitlements' : 'Host.entitlements')).relative_path_from(project_root).to_s
      settings['ENABLE_USER_SCRIPT_SANDBOXING'] = 'NO' unless extension
      if extension
        settings['PRODUCT_NAME'] = macos ? bundle : 'NodexPacketTunnel'
        settings['PRODUCT_MODULE_NAME'] = 'NodexPacketTunnel' if macos
        plist = macos ? 'Info-macOS-SystemExtension.plist' : 'Info.plist'
        settings['INFOPLIST_FILE'] = packet.join(plist).relative_path_from(project_root).to_s
        settings['APPLICATION_EXTENSION_API_ONLY'] = 'YES'
        settings['SKIP_INSTALL'] = 'YES'
        settings['LD_RUNPATH_SEARCH_PATHS'] = ['$(inherited)', '@executable_path/Frameworks', '@executable_path/../../Frameworks']
      end
    end
  end

  def configure_signing(settings, macos, role, configuration)
    team = ENV['NODEX_TEAM_ID']
    settings['DEVELOPMENT_TEAM'] = team unless team.to_s.empty?
    settings['CODE_SIGN_STYLE'] = 'Automatic'
    # Debug 由 Xcode 管理签名，正式归档为宿主、隧道和控制组件分别指定描述文件。
    platform = macos ? 'MACOS' : 'IOS'
    identity = ENV["NODEX_#{platform}_SIGN_IDENTITY"]
    profile_key = "NODEX_#{platform}_#{role.to_s.upcase}_PROFILE"
    profile = ENV[profile_key]
    if configuration != 'Release' || (identity.to_s.empty? && profile.to_s.empty?)
      settings.delete('CODE_SIGN_IDENTITY') if settings.delete('PROVISIONING_PROFILE_SPECIFIER')
      return
    end
    if [team, identity, profile].any? { |value| value.to_s.empty? }
      raise "#{platform} 发布需要设置 NODEX_TEAM_ID、NODEX_#{platform}_SIGN_IDENTITY 与 #{profile_key}"
    end
    settings['CODE_SIGN_STYLE'] = 'Manual'
    settings['CODE_SIGN_IDENTITY'] = identity
    settings['PROVISIONING_PROFILE_SPECIFIER'] = profile
  end

  def reference(project, group, file, project_root)
    existing = project.files.find { |item| item.real_path.expand_path == file.expand_path }
    existing || group.new_file(file.relative_path_from(project_root).to_s)
  end

  def add_sources(project, target, group, files, project_root)
    files.each do |file|
      raise "缺少原生源文件 #{file.basename}" unless file.file?
      target.source_build_phase.add_file_reference(reference(project, group, file, project_root), true)
    end
  end
end

if $PROGRAM_NAME == __FILE__
  NodexApple.configure(File.join(__dir__, 'Nodex.xcodeproj'))
end
