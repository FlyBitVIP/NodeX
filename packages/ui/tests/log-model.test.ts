import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import {date} from '../src/device-time';
import {formatLogLevel, selectLogRows, selectLogs} from '../src/log-model';

test('日志追加后保留已有行标识，同一时刻的两条记录均可显示', () => {
  const logs = Array.from({length: 200}, (_, index) => ({time: String(1700000000000 + index), level: 'info', message: String(index)}));
  const before = selectLogRows(logs, 'debug');
  const after = selectLogRows([...logs, {...logs[199], message: '同时刻另一条'}], 'debug');
  assert.equal(after.length, 201);
  assert.deepEqual(after.slice(1).map(row => row.key), before.map(row => row.key));
  assert.equal(after.at(0)?.record.message, '同时刻另一条');
  assert.notEqual(after[0].key, after[1].key);
});

test('客户端日期和时间遵循设备区域、时区及夏令时，兼容纳秒、Unix秒和毫秒', () => {
  const moduleUrl = new URL('../src/device-time.ts', import.meta.url).href;
  for (const [zone, lang] of [['Asia/Shanghai', 'zh_CN.UTF-8'], ['America/New_York', 'en_US.UTF-8'], ['Europe/Paris', 'fr_FR.UTF-8']]) {
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval',
      `import assert from 'node:assert/strict';
       import {date, recordTime} from ${JSON.stringify(moduleUrl)};
       for (const iso of ['1990-01-05T11:15:34.123Z', '1990-07-05T12:05:06.000Z']) {
         const d = new Date(iso);
         for (const v of [iso.replace('Z', '123456Z'), d.getTime(), Math.floor(d.getTime()/1000)]) {
           assert.equal(date(v), d.toLocaleString());
           assert.equal(date(v, false), d.toLocaleDateString());
           assert.equal(recordTime(v), d.toLocaleTimeString());
         }
       }`], {env: {...process.env, TZ: zone, LANG: lang, LC_ALL: lang}, encoding: 'utf8', timeout: 10000, windowsHide: true});
    assert.equal(child.status, 0, child.stderr);
  }
});

test('合并乱序和不同时区的日志，时间倒序，同毫秒保留后写入优先，原数组不变', () => {
  const logs = ['2026-01-01T10:00:00+08:00', 'invalid', '2026-01-01T03:00:00Z', '2026-01-01T02:00:00Z']
    .map((time, index) => ({time, message: String(index), level: 'info'}));
  assert.deepEqual(selectLogRows(logs, 'debug').map(row => row.record.message), ['2', '3', '0', '1']);
  assert.deepEqual(logs.map(row => row.message), ['0', '1', '2', '3']);
});

test('同一毫秒内按纳秒倒序，不依赖传输先后', () => {
  const logs = ['123999999', '1231', '1237'].map(fraction => ({
    time: `2026-01-01T00:00:00.${fraction}Z`, message: fraction, level: 'info',
  }));
  assert.deepEqual(selectLogRows(logs, 'debug').map(row => row.record.message), ['123999999', '1237', '1231']);
});

test('无效或缺少的日志时间显示占位，不产生Invalid Date', () => {
  for (const value of [undefined, null, '', 'not-a-date']) assert.equal(date(value), '—');
});

test('日志等级显示中文方括号，warn及大小写兼容，未知等级可筛选且原文不改', () => {
  assert.deepEqual(['debug', ' INFO ', 'warn', 'WARNING', 'error', 'future'].map(formatLogLevel), ['[调试]', '[信息]', '[警告]', '[警告]', '[错误]', '[未知]']);
  const logs = [
    {time: '1990-01-05T11:15:34Z', level: 'info', message: '已启动'},
    {time: '1990-01-05T11:15:34Z', level: 'WARN', message: '第一条警告'},
    {time: '1990-01-05T11:15:35Z', level: 'warning', message: '第二条警告'},
    {time: '1990-01-05T11:15:36Z', level: 'future', message: '未来等级'},
  ];
  const before = structuredClone(logs);
  assert.deepEqual(selectLogs(logs, 'warning'), logs.slice(1));
  assert.deepEqual(selectLogs(logs, 'unknown'), logs.slice(3));
  assert.deepEqual(selectLogs(logs, 'all'), logs);
  assert.deepEqual(selectLogs(logs, 'error'), logs.slice(3));
  assert.deepEqual(logs, before);
});

test('日志按阈值保留更高级别及未知记录，调试包含全部', () => {
  const logs = ['debug', 'info', 'warn', 'error', 'future'].map(level => ({time: '', level, message: level}));
  assert.deepEqual(selectLogs(logs, 'debug'), logs);
  assert.deepEqual(selectLogs(logs, 'info'), logs.slice(1));
  assert.deepEqual(selectLogs(logs, 'warning'), logs.slice(2));
  assert.deepEqual(selectLogs(logs, 'error'), logs.slice(3));
});

test('超过200条仍展示完整保留窗口，筛选保留到达顺序，清空后无残留', () => {
  const logs = Array.from({length: 300}, (_, index) => ({time: `entry-${index}`, level: index < 10 ? 'error' : 'info', message: String(index)}));
  assert.deepEqual(selectLogs(logs, 'all').map(item => item.message), logs.map(item => item.message));
  assert.deepEqual(selectLogs(logs, 'error'), logs.slice(0, 10));
  assert.equal(selectLogs([], 'all').length, 0);
});

test('分级淘汰同一时刻的记录后，其他行的原生序号保持稳定', () => {
  const logs = [4, 5, 6].map(id => ({id, time: 'same', level: 'warn', message: '重复内容'}));
  assert.deepEqual(selectLogRows(logs, 'warning').map(row => row.key), ['6', '5', '4']);
  assert.deepEqual(selectLogRows(logs.slice(1), 'warning').map(row => row.key), ['6', '5']);
});
