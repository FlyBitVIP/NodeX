const config = {
  // Jest 在 Node 中运行，使用 YAML 的 CommonJS 入口加载与客户端相同的解析器。
  moduleNameMapper: {
    '^yaml$': require.resolve('yaml'),
    '^@nodex/(client|contracts|ui)$': '<rootDir>/../../packages/$1/src/index.ts',
  },
};

module.exports = require('@rnx-kit/jest-preset')('windows', config);
