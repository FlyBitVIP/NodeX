import type {EgressResult, IPQuality} from '@nodex/contracts';

const TYPES = {residential: '住宅', mobile: '移动', business: '商业', hosting: '机房'};
const SOURCES: Record<IPQuality['source'], string> = {identMe: 'ident.me', ipApiCom: 'ip-api.com', ipQuery: 'IPQuery', ipLocate: 'IPLocate', ipApiIs: 'ipapi.is', proxyCheck: 'ProxyCheck'};

/** 仅显示同一 IP 的已验证分类，riskScore 不参与质量计算。 */
export function egressQuality(result?: EgressResult) {
  const quality = result?.quality?.ip === result?.ip ? result?.quality : undefined;
  const level = quality?.level;
  const type = quality?.type ? TYPES[quality.type] : result?.ipType === 'hosting' ? TYPES.hosting : result?.ipType === 'mobile' ? TYPES.mobile : '类型未知';
  const flags = quality ? [quality.isProxy && '代理', quality.isVpn && 'VPN', quality.isTor && 'Tor', quality.isAbuser && '滥用记录'].filter(Boolean) : [];
  const details = quality ? [`来源：${SOURCES[quality.source]}`, `类型：${quality.type ? TYPES[quality.type] : '未知'}`, quality.organization && `组织：${quality.organization}`, quality.asn && `ASN：${quality.asn}`, flags.length > 0 && `标记：${flags.join('、')}`].filter(Boolean).join('\n')
    : '尚未取得该出口 IP 的明确分类，质量未知。';
  return {type, level, label: `质量 ${level === 'good' ? '优' : level === 'normal' ? '普通' : level === 'risky' ? '风险' : '未知'}`, details};
}
