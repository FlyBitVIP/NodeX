const path = require('node:path');
const {getDefaultConfig, mergeConfig} = require('@react-native/metro-config');
const workspaceFolders = require('../shared/metro-folders');
const root = path.resolve(__dirname, '../..');
const defaults = getDefaultConfig(__dirname);

// macOS 固定使用自己的 RN 分支，避免工作区的 Windows/Android RN 0.85 混入。
module.exports = mergeConfig(defaults, {
  watchFolders: workspaceFolders(root),
  resolver: {
    // Xcode 的独立 bundle 入口可能从另一个 Metro 实例加载，显式声明 macOS 平台。
    platforms: [...new Set([...defaults.resolver.platforms, 'macos'])],
    nodeModulesPaths: [path.join(__dirname, 'node_modules'), path.join(root, 'node_modules')],
    disableHierarchicalLookup: true,
    resolveRequest(context, name, platform) {
      if (name === 'react-native' || name.startsWith('react-native/')) name = name.replace(/^react-native/, 'react-native-macos');
      if (name === '@react-native/virtualized-lists') name = '@react-native-macos/virtualized-lists';
      return context.resolveRequest(context, name, platform);
    },
    blockList: [/[/\\]\.references[/\\]/, /[/\\](build|Pods|\.gradle)[/\\]/],
  },
  serializer: {
    // 启动模块通过绝对路径插入，普通模块别名不会改写它。
    getModulesRunBeforeMainModule: () => [require.resolve('react-native-macos/Libraries/Core/InitializeCore')],
  },
  transformer: {getTransformOptions: async () => ({transform: {experimentalImportSupport: false, inlineRequires: true}})},
});
