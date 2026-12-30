import assert from 'node:assert/strict';
import test from 'node:test';
import {SettingEdits} from '../src/setting-edits';

test('输入期间只预览；移焦或离开页面提交最后的完整值，重复失焦不重写', () => {
  const edits = new SettingEdits(), saved: string[] = [];
  const edit = (input: string, key: string, value: string) => edits.type(input, () => edits.submit(key, () => saved.push(value)));
  edit('server', 'overrides.ntp', 's'); edit('server', 'overrides.ntp', 'server');
  edit('dns', 'dns.nameserver', 'example'); assert.deepEqual(saved, []);
  edits.flush('server'); edits.flush('server'); assert.deepEqual(saved, ['server']);
  edits.flush(); assert.deepEqual(saved, ['server', 'example']);
});

test('删除正在编辑的行和清空 DNS 后，迟到的失焦不能写回旧草稿', () => {
  const edits = new SettingEdits(), saved: string[] = [];
  edits.type('row1', () => edits.submit('overrides.hosts', () => saved.push('old rows')));
  edits.submit('overrides.hosts', () => saved.push('deleted'));
  edits.flush('row1');
  edits.type('dns', () => edits.submit('dns.nameserver', () => saved.push('old dns')));
  edits.type('mtu', () => edits.submit('tun.mtu', () => saved.push('mtu')));
  edits.discardSection('dns'); edits.flush();
  assert.deepEqual(saved, ['deleted', 'mtu']);
});
