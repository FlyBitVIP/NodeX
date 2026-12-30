# Nodex 第三方许可与来源

可独立使用的 Nodex 原创部分按 [MITNC-1.0](LICENSE) 授权。包含 GPL 代码的完整客户端按 [GPL-3.0-only](THIRD_PARTY_LICENSES/GPL-3.0-only.txt) 分发。构成客户端及其对应源码的自有部分另提供独立的 GPLv3 授权，选择该授权时不附加 MITNC 的限制。第三方代码、移植内容、字体和图标保留各自适用的许可和版权声明。

## Microsoft Edge WebView2 SDK / Static Loader

- 固定版本：`Microsoft.Web.WebView2 1.0.3179.45`，用于 Windows 用户中心和本地订阅编辑器。
- 来源：https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3179.45
- SDK/Loader 原始许可：`THIRD_PARTY_LICENSES/WebView2-1.0.3179.45-LICENSE.txt`。
- 包内第三方原始声明：`THIRD_PARTY_LICENSES/WebView2-1.0.3179.45-NOTICE.txt`。
- 上述两个文件原样随安装器及完整运行目录分发。WebView2 Runtime 由系统提供，本安装包不包含浏览器 Runtime。

## Windows TUN 网络过滤

Windows 版使用 [Tailscale wf](https://github.com/tailscale/wf/tree/a7e78b7e3968) 管理 Windows Filtering Platform 动态会话。BSD 三条款许可见 `THIRD_PARTY_LICENSES/wf-BSD-3-Clause.txt`。

## Windows 订阅编辑器

各平台订阅编辑器内附原版 [JetBrains Mono 2.304 Regular](https://github.com/JetBrains/JetBrainsMono/tree/v2.304)，按 SIL Open Font License 1.1 分发。字体和完整许可分别位于 `native/typography/fonts/JetBrainsMono-Regular.ttf` 和 `native/typography/fonts/OFL.txt`。各平台安装资源均附此许可。

Windows 使用 Monaco Editor 0.52.2 和 monaco-yaml 5.5.1。安装包的 `resources/editor/licenses/` 包含随本地编辑器分发的许可和第三方声明。[Monaco Editor](https://github.com/microsoft/monaco-editor) · [monaco-yaml](https://github.com/remcohaszing/monaco-yaml)

## Mihomo 内核

- 上游项目：https://github.com/MetaCubeX/mihomo
- 本版源码：[MetaCubeX/mihomo v1.19.35](https://github.com/MetaCubeX/mihomo/tree/v1.19.35)
- 精确提交：`af0c8cd6fe314e01cad8bb6bfbe3df717262a1a0`
- Go 模块版本：`github.com/metacubex/mihomo v1.19.35`
- 许可：GPLv3；适配代码、固定依赖及构建脚本在 `native/core-adapter/`。
- 构建使用上述官方模块，依赖版本和校验值见 `go.mod` 与 `go.sum`。

各平台客户端随包分发 MetaCubeX 官方离线地理库，首装按需从本地补齐。固定的上游数据提交、文件名及 SHA-256 记录在 `native/core-adapter/geo-seed/source.json`，许可与数据来源见 `THIRD_PARTY_LICENSES/MetaCubeX-geodata-NOTICE.txt`。

## Bettbox 规则集目录

内置远程规则集名称、分类和标签取自 Bettbox v1.20.2 的分流目录，按 GPL-3.0 分发。Nodex 仅随包包含目录，按用户选择下载 MRS 文件。[Bettbox 原始目录](https://github.com/appshubcc/Bettbox/blob/2193159511eb02334697b4533fae5aabf5d25042/assets/scripts/routing.json) · [规则数据](https://github.com/appshubcc/bett-rules)

## 本地分流脚本解释器

Nodex 使用 QuickJS-NG 0.15.1 运行本地 JavaScript，Go 包 go-quickjs-wasi-reactor 0.15.1 内嵌上游发行版的 WASM。完整 MIT 许可见 `THIRD_PARTY_LICENSES/QuickJS-NG-MIT.txt`。[QuickJS-NG](https://github.com/quickjs-ng/quickjs/releases/tag/v0.15.1) · [Go 封装](https://github.com/aperturerobotics/go-quickjs-wasi-reactor/tree/v0.15.1)

WASM 解释器使用 MetaCubeX 的 wazero 版本，提交 `8380624ed325`。许可与原始声明位于 `THIRD_PARTY_LICENSES/wazero-LICENSE.txt` 和 `THIRD_PARTY_LICENSES/wazero-NOTICE.txt`。[wazero 源码](https://github.com/metacubex/wazero/tree/8380624ed325)

## 服务检测与图标

服务判定、地区转换及相关测试基于 [FlClash 的 be847366 版本](https://github.com/chen08209/FlClash/tree/be84736605527034689c95bf27828ff27d912c5e)，适用 [GPLv3](THIRD_PARTY_LICENSES/GPL-3.0-only.txt)。Nodex 将其接入本机 RPC 和独立的检测连接，修改记录见 [内核来源说明](native/core-adapter/SOURCES.md)。图标来源和授权见 [图标许可](packages/ui/src/assets/services/LICENSE.md)。

## React Native macOS 工程模板

Microsoft 原始模板位于 https://github.com/microsoft/react-native-macos ，固定提交 `19f618c`、版本 `0.83.0`。修改内容为产品名、共享UI入口、原生桥、系统VPN扩展、共享存储与构建配置。模板来源记录在 `apps/macos/模板来源.json`。

## 其他依赖及正式分发

本轮编辑器使用社区维护的 `meta-json-schema` 1.19.33（MIT），与 MetaCubeX 官方面板采用同一来源；不是 Mihomo 内核独立发布的 Schema。Ajv 8.20.0（MIT）在构建时生成静态校验代码，运行时包含 Unicode 长度及 `fast-deep-equal` 3.1.3（MIT）辅助函数，配置仅在本机检查。对应原始许可位于 `THIRD_PARTY_LICENSES/`；来源和版本记录在 `packages/ui/src/editor/generated/SOURCE.json`。

Windows 不能保证国旗 emoji 字形，因此国旗使用 Google Noto Emoji 固定提交的 259 张 PNG；其余 emoji 仍按原始节点名渲染。Noto 的字体和图片分别适用其原始许可，原文、固定提交及逐文件 SHA-256 保存在 `THIRD_PARTY_LICENSES/` 和 `packages/ui/src/assets/flags/SOURCE.json`，不随安装访问外部图片地址。

Go 间接依赖（包含 gVisor、sing-tun、x/mobile 等）由 `go.mod/go.sum` 固定，JavaScript/native 依赖由 `pnpm-lock.yaml` 固定。正式发布须根据最终二进制收集各项 LICENSE/NOTICE 和适用的源码；本清单不是对所有传递依赖的重新许可。

Windows App SDK、VC运行库及系统组件按各自的 Microsoft 分发许可使用。若复制运行库，需确认其属于可再分发内容并保留安装介质中的许可。Android/iOS/macOS SDK 与签名工具不属于 Nodex 的GPL授权范围。

Apple App Store 分发与具体 GPL 组合的兼容性仍需在提交前核对；现有源码和测试不等于已获商店审核或可免除对应源码义务。

以下为当前已安装 React 运行时的原始许可正文。


## react 19.2.3

来源：https://github.com/facebook/react.git

```text
MIT License

Copyright (c) Meta Platforms, Inc. and affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```


## react-native 0.85.3

来源：https://github.com/facebook/react-native.git

```text
MIT License

Copyright (c) Meta Platforms, Inc. and affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```


## react-native-windows 0.85.2

来源：git@github.com:microsoft/react-native-windows.git

```text
The MIT License (MIT)

Copyright (c) Microsoft Corporation and contributors. All rights reserved.

Portions derived from React Native:

Copyright (c) 2015-present, Facebook, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```


## react-native-macos 0.83.0

来源：https://github.com/microsoft/react-native-macos

```text
MIT License

Copyright (c) Meta Platforms, Inc. and affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 首版新增 JS 运行依赖

以下版本与许可来自本工作区实际安装的运行包。未包含 Jest、ESLint、Metro 等开发工具，也未扩大到 Go 传递依赖。

当前 `react-native-url-polyfill` 为 4.0.0，包内已自包含 URL 实现，`dependencies` 为空；实际锁文件中没有 `whatwg-url-without-unicode`。本节另补列 React Native 网络运行时实际导入的 `whatwg-fetch`。

### react-native-safe-area-context 5.11.1

来源：https://github.com/appandflow/react-native-safe-area-context.git

许可：MIT

原始文件：`react-native-safe-area-context/LICENSE`

```text
MIT License

Copyright (c) 2019 Th3rd Wave

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### yaml 2.9.1

来源：https://github.com/eemeli/yaml

许可：ISC

原始文件：`yaml/LICENSE`

```text
Copyright Eemeli Aro <eemeli@gmail.com>

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
```

### react-native-url-polyfill 4.0.0

来源：https://github.com/charpeni/react-native-url-polyfill.git

许可：MIT

原始文件：`react-native-url-polyfill/LICENSE`

```text
MIT License

Copyright (c) 2019 Nicolas Charpentier

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### whatwg-fetch 3.6.20

来源：https://github.com/github/fetch

许可：MIT

原始文件：`whatwg-fetch/LICENSE`

```text
Copyright (c) 2014-2023 GitHub, Inc.

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```
