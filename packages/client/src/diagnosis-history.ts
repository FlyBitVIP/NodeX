import type {NodeDiagnosis} from '@nodex/contracts';
import {nodeDiagnosis} from './management';
import {record} from './native';
import {unwrapPreferenceStorage} from './preferences';

type Call = (method: string, payload: Record<string, unknown>) => Promise<unknown>;

export interface DiagnosisSubject {
  profileId?: string;
  name: string;
}

/** 历史诊断报告只转换脱敏占位符，节点名和观测结果保持原值。 */
function fromSavedDiagnosis(report: NodeDiagnosis): NodeDiagnosis {
  const text = (value: string) => value.replace(/\/?\[已隐藏路径\]/gu, '（旧版未记录路径）')
    .replace(/\[已隐藏地址\]/gu, '（旧版未记录地址）').replace(/\[已隐藏\]/gu, '***');
  return {...report, ...(report.error && {error: text(report.error)}), steps: report.steps.map(step => ({
    ...step, message: text(step.message), ...(step.primaryError && {primaryError: text(step.primaryError)}),
    ...(step.events && {events: step.events.map(event => ({...event, message: text(event.message)}))}),
    ...(step.connectionAttempts && {connectionAttempts: step.connectionAttempts.map(row => row.error ? {...row, error: text(row.error)} : row)}),
  }))};
}

/** 报告使用独立的本机私有存储，无时间过期。仅保留每份订阅中每个节点的最后一份完整报告。 */
export function createDiagnosisHistory(call: Call, scope: string) {
  let writes: Promise<void> = Promise.resolve();
  function location({profileId, name}: DiagnosisSubject) {
    const identity = JSON.stringify([scope, profileId ?? null, name]);
    // 存储键仅用于寻找短文件名，读写还校验完整标识。即使散列相同也分别保存。
    let hash = 0x811c9dc5;
    for (let i = 0; i < identity.length; i++) hash = Math.imul(hash ^ identity.charCodeAt(i), 0x01000193);
    return {key: `nodex.diagnosis.v1.${(hash >>> 0).toString(16).padStart(8, '0')}`, identity};
  }
  async function entries(key: string) {
    const saved = record(unwrapPreferenceStorage(await call('storage.get', {key})));
    return saved.version === 1 ? record(saved.reports) : {};
  }
  return {
    async load(subject: DiagnosisSubject): Promise<NodeDiagnosis | undefined> {
      await writes.catch(() => {});
      const {key, identity} = location(subject);
      const saved = (await entries(key))[identity];
      if (!saved) return;
      try {
        const report = nodeDiagnosis(saved);
        return report.status !== 'running' && report.name === subject.name ? fromSavedDiagnosis(report) : undefined;
      } catch {return undefined;}
    },
    save(subject: DiagnosisSubject, report: NodeDiagnosis): Promise<void> {
      const {key, identity} = location(subject);
      const write = writes.catch(() => {}).then(async () => {
        const reports = await entries(key);
        await call('storage.set', {key, value: {version: 1, reports: {...reports, [identity]: report}}});
      });
      writes = write;
      return write;
    },
  };
}
