import assert from 'node:assert/strict';
import test from 'node:test';
import {INITIAL_CORE, type ClientState, type ClientController} from '@nodex/contracts';
import {runTrayCommand, trayBits, trayFlags} from '../../../apps/shared/trayCommands';

const stopped = {ready: true, coreObserved: true, activeProfileId: 'sample', busy: {}, core: INITIAL_CORE} as ClientState;
const running: ClientState = {...stopped, core: {...INITIAL_CORE, state: 'running'}};

test('托盘仅使用已确认的模式、自启动和切换状态', () => {
  assert.equal(trayFlags({...stopped, ready: false}), 0);
  assert.equal(trayFlags({...stopped, coreObserved: false}), 0);
  assert.equal(trayFlags({...stopped, coreError: '失联'}), 0);
  assert.equal(trayFlags(stopped), trayBits.power | trayBits.mode | trayBits.rule);
  assert.equal(trayFlags({...stopped, activeProfileId: undefined}) & trayBits.power, 0);
  const started = {...running, startup: {supported: true, enabled: true}};
  assert.ok(trayFlags(started) & trayBits.running);
  assert.ok(trayFlags(started) & trayBits.startup);
  assert.ok(trayFlags(started) & trayBits.autoEnabled);
  const stopping = trayFlags({...started, busy: {stop: true}});
  assert.ok(stopping & trayBits.changingCore);
  assert.equal(stopping & (trayBits.power | trayBits.mode), 0);
});

test('托盘操作复用共享控制器，检查状态，保留用户选择的全局分组', async () => {
  let state: ClientState = {...running, startup: {supported: true, enabled: false}};
  const calls: Array<[string, Record<string, unknown>?]> = [];
  const client = {getState: () => state, command: async (name, data) => {calls.push([name, data]);}} as ClientController;
  const run = (action: string, group = '自动选择') => runTrayCommand(client, action, group);
  await run('start'); await run('stop'); await run('global'); await run('rule'); await run('autoOn'); await run('autoOff'); await run('copy');
  assert.equal(trayFlags(running) & 256, 0); // 托盘不提供复制操作，收到 copy 命令时不执行。
  state = {...stopped, core: {...stopped.core, groups: []}};
  await run('start'); await run('stop'); await run('global', 'GLOBAL');
  assert.deepEqual(calls, [['stop', undefined], ['setMode', {mode: 'global', group: '自动选择'}], ['setStartup', {enabled: true}],
    ['start', undefined], ['setMode', {mode: 'global'}]]);
});
