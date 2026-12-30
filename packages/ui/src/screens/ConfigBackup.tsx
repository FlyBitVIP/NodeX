import React from 'react';
import {View} from 'react-native';
import type {ClientState} from '@nodex/contracts';
import {useScopedUi} from '../context';
import {Button, Card, Label, Row} from '../primitives';
import {SettingSectionTitle} from './SettingsLayout';

const backupState = (state: ClientState) => ({
  connected: state.core.state === 'running',
  importing: !!state.busy.importConfig,
  exporting: !!state.busy.exportConfig,
});

export function ConfigBackupScreen() {
  const {state, confirm, run} = useScopedUi(backupState);
  return <View style={{gap: 12}}>
    <Card>
      <SettingSectionTitle icon="download" title="导出配置" />
      <Label size={13} muted>将设置和订阅保存为 config.nodex。文件包含订阅地址和节点凭据，请妥善保存。</Label>
      <Row style={{justifyContent: 'flex-end'}}>
        <Button title="导出配置" compact secondary busy={state.exporting} disabled={state.importing} onPress={() => {void run('exportConfig');}} />
      </Row>
    </Card>
    <Card>
      <SettingSectionTitle icon="upload" title="导入配置" />
      <Label size={13} muted>选择 config.nodex 文件恢复设置和订阅。现有日志留在本机。</Label>
      <Row style={{justifyContent: 'flex-end'}}>
        <Button title="选择配置文件" compact busy={state.importing} disabled={state.exporting} onPress={() => confirm(
          '导入配置',
          `导入将覆盖本机的设置和订阅。${state.connected ? '当前连接会断开。' : ''}`,
          () => {void run('importConfig');},
        )} />
      </Row>
    </Card>
  </View>;
}
