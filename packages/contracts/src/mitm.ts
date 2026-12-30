export interface MitmCertificateInfo {
  fingerprint: string;
  notAfter: string;
}

export interface MitmCertificate extends MitmCertificateInfo {
  pem: string;
  path: string;
}

export interface MitmStatus {
  supported: boolean;
  enabled: boolean;
  hosts: string[];
  proxyAddress?: string;
  proxyUser?: string;
  proxyPassword?: string;
  certificate?: MitmCertificateInfo;
}

export interface MitmRecord {
  id: number;
  time: string;
  host: string;
  method: string;
  status: number;
  durationMs: number;
}
