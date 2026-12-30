import React from 'react';
import {View} from 'react-native';
import {Card, Label} from '../primitives';

const directExample = `function main(config) {
  const rule = "DOMAIN-SUFFIX,example.com,DIRECT";
  if (!config.rules.includes(rule)) {
    config.rules.unshift(rule);
  }
  return config;
}`;

const optionExample = `function main(config, options) {
  const rule = "DOMAIN,ads.example.com,REJECT";
  if (options.blockExample && !config.rules.includes(rule)) {
    config.rules.unshift(rule);
  }
  return config;
}`;

function Code({children}: {children: string}) {
  return <Label size={13} style={{fontFamily: 'JetBrainsMono-Regular'}}>{children}</Label>;
}

export function RoutingScriptHelpScreen() {
  return <View style={{width: '100%', maxWidth: 900, alignSelf: 'center', gap: 12}}>
    <Card>
      <Label weight="600">让一个域名直连</Label>
      <Label>在脚本列表点「新增脚本」，填入名称后点「创建并编辑」。将下面的代码粘贴到编辑器，把 example.com 换成你的域名。</Label>
      <Code>{directExample}</Code>
      <Label>点「校验」检查语法，保存后打开列表中该脚本的开关。在「规则 → 最终规则」中查看结果。该规则会匹配这个域名及其子域名。</Label>
    </Card>
    <Card>
      <Label weight="600">给脚本添加可选功能</Label>
      <Label>例如想用一个开关控制广告域名是否被拦截，可以使用下面的脚本。在该脚本的设置里点「添加开关」，输入 blockExample，点「添加到脚本」，打开它并保存。</Label>
      <Code>{optionExample}</Code>
      <Label>options.blockExample 读取这个脚本自己的开关。开关打开时，脚本插入拦截规则。关闭时，Nodex 从订阅重新计算配置，这条由脚本插入的规则就会消失。</Label>
    </Card>
    <Card>
      <Label weight="600">可以读写哪些内容</Label>
      <Label>config.rules 是按匹配顺序排列的规则数组。unshift 把规则插到开头，适合放在 MATCH 兜底规则之前。</Label>
      <Label>config["proxy-groups"] 是策略组数组，config["rule-providers"] 是按名称索引的规则集对象。config.proxies 提供节点名称和类型，供脚本挑选组成员。</Label>
      <Label>用 JavaScript 定义同步函数 main(config, options)，返回修改后的 config。脚本在客户端本地执行，只写回规则、策略组和规则集。</Label>
    </Card>
    <Card>
      <Label weight="600">多个脚本如何生效</Label>
      <Label>启用的脚本按列表顺序应用到每个订阅，后一个脚本收到前一个脚本的结果。之后还会应用本地规则和配置覆写，请以对应订阅的「最终规则」为准。</Label>
    </Card>
  </View>;
}
