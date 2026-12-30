import assert from 'node:assert/strict';
import {test} from 'node:test';
import {trafficPeriod, trafficPlotSegment, trafficRanges} from '../src/traffic-statistics';

test('区间包含今天和完整保存期，不超过实际保存天数或重复提供相同天数', () => {
  assert.deepEqual(trafficRanges(1), [1]);
  for (let days = 2; days <= 7; days++) assert.deepEqual(trafficRanges(days), [1, days]);
  assert.deepEqual(trafficRanges(29), [1, 7, 29]);
  assert.deepEqual(trafficRanges(30), [1, 7, 30]);
  assert.deepEqual(trafficRanges(89), [1, 7, 30, 89]);
  assert.deepEqual(trafficRanges(90), [1, 7, 30, 90]);
  assert.deepEqual(trafficRanges(180), [1, 7, 30, 90, 180]);
});

test('折线图按当地日历跨月补零，列表和总览只使用区间内的实际记录', () => {
  const upload = 2 * 1024 ** 3;
  const download = 4 * 1024 ** 3;
  const rows = [
    {date: '2026-10-26', upload, download},
    {date: '2026-10-27', upload: 2, download: 3},
    {date: '2026-11-01', upload, download},
    {date: '2026-11-03', upload, download},
  ];
  const period = trafficPeriod(rows, '2026-11-02', 7);
  assert.equal(period.chart[0].date, '2026-10-27');
  assert.deepEqual(period.chart[5], {date: '2026-11-01', upload, download});
  assert.deepEqual(period.chart[6], {date: '2026-11-02', upload: 0, download: 0});
  assert.deepEqual(period.list, [rows[2], rows[1]]);
  assert.equal(period.upload, upload + 2);
  assert.equal(period.download, download + 3);
  assert.equal(period.total, upload + download + 5);
  assert.deepEqual(trafficPeriod(rows, '2026-11-02', 1), {
    chart: [{date: '2026-11-02', upload: 0, download: 0}], list: [], upload: 0, download: 0, total: 0,
  });
});

test('Windows 折线在水平、陡升和陡降的数据点处连续', () => {
  const points = [{x: 2, y: 258}, {x: 12, y: 258}, {x: 22, y: 2}, {x: 32, y: 160}];
  for (const [index, from] of points.slice(0, -1).entries()) {
    const to = points[index + 1];
    const {width, height, left, top, transform} = trafficPlotSegment(from, to, true);
    const [rotation] = transform;
    assert.ok('matrix' in rotation);
    const matrix = rotation.matrix;
    const y = height / 2;
    // 用 Windows Fabric 的左上角原点计算旋转后的两端坐标。
    for (const [x, point] of [[0.5, from], [width - 0.5, to]] as const) {
      assert.ok(Math.abs(left + x * matrix[0] + y * matrix[4] + matrix[12] - point.x) < 1e-9);
      assert.ok(Math.abs(top + x * matrix[1] + y * matrix[5] + matrix[13] - point.y) < 1e-9);
    }
  }
});
