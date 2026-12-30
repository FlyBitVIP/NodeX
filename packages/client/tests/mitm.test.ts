import assert from 'node:assert/strict';
import test from 'node:test';
import {createMitmControl} from '../src/mitm';

test('移动端导出证书只调用原生导出操作，并区分完成、取消与无效响应', async () => {
  for (const exported of [true, false, undefined]) {
    const control = createMitmControl(async (method, payload) => {
      assert.equal(method, 'mitm.export');
      assert.equal(payload, undefined);
      return {exported};
    });
    if (exported === undefined) {
      await assert.rejects(control.exportMitmCertificate(), {code: 'NATIVE_RESPONSE'});
    } else {
      assert.equal(await control.exportMitmCertificate(), exported);
    }
  }
});
