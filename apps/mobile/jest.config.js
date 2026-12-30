module.exports = {
  preset: '@react-native/jest-preset',
  // 节点页测试挂载完整客户端，依赖从工作区加载，YAML 使用 Node 入口。
  moduleNameMapper: {
    '^yaml$': require.resolve('yaml'),
    '^@nodex/(client|contracts|ui)$': '<rootDir>/../../packages/$1/src/index.ts',
  },
};
