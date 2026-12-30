import type {MitmCertificate, MitmCertificateInfo, MitmRecord, MitmStatus} from '@nodex/contracts';
import {ClientError, record} from './native';

type Call = (method: string, payload?: unknown) => Promise<unknown>;

function invalidResponse(): never {
  throw new ClientError('本机 HTTPS 调试服务返回了无效响应', 'NATIVE_RESPONSE');
}

function certificateInfo(value: unknown): MitmCertificateInfo {
  const {fingerprint, notAfter} = record(value);
  if (typeof fingerprint !== 'string' || !/^(?:[a-f0-9]{64}|(?:[a-f0-9]{2}:){31}[a-f0-9]{2})$/i.test(fingerprint)
    || typeof notAfter !== 'string' || !Number.isFinite(Date.parse(notAfter))) return invalidResponse();
  return {fingerprint, notAfter};
}

function mitmStatus(value: unknown): MitmStatus {
  const {supported, enabled, hosts, proxyAddress, proxyUser, proxyPassword, certificate} = record(value);
  if (typeof supported !== 'boolean' || typeof enabled !== 'boolean' || (!supported && enabled)
    || !Array.isArray(hosts) || !hosts.every(host => typeof host === 'string' && host.length <= 260)) {
    return invalidResponse();
  }
  const result: MitmStatus = {supported, enabled, hosts, ...(certificate ? {certificate: certificateInfo(certificate)} : {})};
  if (!enabled) return result;
  if (typeof proxyAddress !== 'string' || !/^127\.0\.0\.1:\d{1,5}$/.test(proxyAddress)
    || typeof proxyUser !== 'string' || !proxyUser || typeof proxyPassword !== 'string' || !proxyPassword) return invalidResponse();
  return {...result, proxyAddress, proxyUser, proxyPassword};
}

export function createMitmControl(call: Call) {
  return {
    async readMitm(): Promise<MitmStatus> {
      try {return mitmStatus(await call('mitm.get'));}
      catch (error) {
        if (error instanceof ClientError && ['UNKNOWN_METHOD', 'UNKNOWN_OPERATION', 'UNSUPPORTED_CAPABILITY', 'NOT_IMPLEMENTED'].includes(error.code)) {
          return {supported: false, enabled: false, hosts: []};
        }
        throw error;
      }
    },
    async configureMitm(hosts: readonly string[]): Promise<MitmStatus> {
      return mitmStatus(await call('mitm.configure', {hosts}));
    },
    async setMitmEnabled(enabled: boolean): Promise<MitmStatus> {
      return mitmStatus(await call('mitm.set', {enabled}));
    },
    async readMitmCertificate(renew = false): Promise<MitmCertificate> {
      const data = record(await call('mitm.certificate', {renew}));
      const {path, pem} = data;
      // 桥接层只能向界面提供公开证书，不接受或转交任何私钥内容。
      if (typeof path !== 'string' || !path || /[\r\n\0]/.test(path) || typeof pem !== 'string' || pem.length > 4096
        || !/^-----BEGIN CERTIFICATE-----[\r\n]+[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(pem)) return invalidResponse();
      return {path, pem, ...certificateInfo(data)};
    },
    async exportMitmCertificate(): Promise<boolean> {
      const {exported} = record(await call('mitm.export'));
      if (typeof exported !== 'boolean') return invalidResponse();
      return exported;
    },
    async readMitmRecords(): Promise<MitmRecord[]> {
      const data = await call('mitm.records');
      if (!Array.isArray(data) || data.length > 200) return invalidResponse();
      return data.map(item => {
        const {id, time, host, method, status, durationMs} = record(item);
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || typeof time !== 'string' || !Number.isFinite(Date.parse(time))
          || typeof host !== 'string' || !/^[\w.:-]{1,260}$/.test(host) || typeof method !== 'string' || !/^[A-Z]{1,16}$/.test(method)
          || typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599
          || typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return invalidResponse();
        return {id, time, host, method, status, durationMs};
      });
    },
    async clearMitmRecords(): Promise<void> {
      if (record(await call('mitm.clear')).cleared !== true) return invalidResponse();
    },
  };
}
