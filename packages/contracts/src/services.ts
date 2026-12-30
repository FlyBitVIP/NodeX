import {SERVICE_IDS} from '../../../native/core-adapter/config/defaults';

export {SERVICE_IDS};
export type ServiceID = typeof SERVICE_IDS[number];
export type ServiceCheckStatus = 'available' | 'unavailable' | 'restricted' | 'disallowed-isp' | 'blocked' | 'unsupported-region' | 'originals-only' | 'coming-soon' | 'timeout' | 'failed';
export interface ServiceCheck {
  name: ServiceID;
  status: ServiceCheckStatus;
  delay?: number;
  region?: string;
  chains?: string[];
  checkedAt: string;
  ip?: string;
  countryCode?: string;
  message?: string;
}
export interface ServiceSettings {order: ServiceID[]; disabled: ServiceID[]}
export function defaultServiceSettings(): ServiceSettings {return {order: [...SERVICE_IDS], disabled: []};}
