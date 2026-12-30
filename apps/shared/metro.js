const path = require('node:path');
const {getDefaultConfig, mergeConfig} = require('@react-native/metro-config');
const workspaceFolders = require('./metro-folders');

module.exports = function configureMetro(projectRoot, platform) {
  const root = path.resolve(projectRoot, '../..');
  const nodeModules = path.join(root, 'node_modules');
  return mergeConfig(getDefaultConfig(projectRoot), {
    watchFolders: workspaceFolders(root),
    resolver: {
      nodeModulesPaths: [path.join(projectRoot, 'node_modules'), nodeModules],
      disableHierarchicalLookup: true,
      resolveRequest(context, name, target) {
        if (target === 'windows' && (name === 'react-native' || name.startsWith('react-native/'))) {
          name = name.replace(/^react-native/, 'react-native-windows');
        }
        return context.resolveRequest(context, name, target);
      },
      blockList: [/[/\\]\.references[/\\]/, /[/\\](build|obj|bin|\.gradle)[/\\]/, /.*\.ProjectImports\.zip$/],
    },
    transformer: {getTransformOptions: async () => ({transform:{experimentalImportSupport:false,inlineRequires:true}})},
  });
};
