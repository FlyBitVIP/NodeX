const path = require('node:path');

/** Metro 只需读取共享源码、内核公开配置与版本信息，以及工作区依赖。 */
module.exports = function workspaceFolders(root) {
  return [
    'packages',
    'apps/shared',
    'native/core-adapter/config',
    'native/core-adapter/release',
    'node_modules',
  ].map(folder => path.join(root, folder));
};
