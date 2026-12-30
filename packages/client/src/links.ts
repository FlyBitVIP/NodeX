import {CLIENT_LIMITS} from '@nodex/contracts';
import {ClientError, requiredText, safeWebUrl} from './native';

/** 外部链接只能导入 HTTP(S) 订阅，不能调用核心、执行路径或打开任意 URI。 */
export function parseInstallLink(value: unknown, allowHttp = false): {url: string; name?: string} {
  const source = requiredText(value, '导入链接');
  if (source.length > 16384 || /[\u0000-\u0020\u007f]/.test(source)) throw new ClientError('导入链接格式无效', 'INVALID_INSTALL_LINK');
  let link: URL;
  try {link = new URL(source);} catch {throw new ClientError('导入链接格式无效', 'INVALID_INSTALL_LINK');}
  if (!['nodex:', 'clash:'].includes(link.protocol) || link.hostname !== 'install-config' || (link.pathname !== '' && link.pathname !== '/') || link.username || link.password || link.port || link.hash) throw new ClientError('仅支持 install-config 订阅导入链接', 'INVALID_INSTALL_LINK');
  if (link.searchParams.getAll('url').length !== 1 || link.searchParams.getAll('name').length > 1 || [...link.searchParams.keys()].some(key => key !== 'url' && key !== 'name')) throw new ClientError('导入链接需包含唯一的 url 参数及可选的 name', 'INVALID_INSTALL_LINK');
  // FBoard 用户中心及 Clash 导入协议会附带名称，只作为显示信息，不能解释为操作。
  const name = link.searchParams.get('name');
  if (name !== null && (name.length > CLIENT_LIMITS.profileNameLength || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name))) throw new ClientError('订阅名称过长或包含控制字符', 'INVALID_INSTALL_LINK');
  // URLSearchParams 只解码一遍；嵌套命令、文件路径和二次编码地址均会被 safeWebUrl 拒绝。
  return {url: safeWebUrl(link.searchParams.get('url'), allowHttp), ...(name?.trim() ? {name: name.trim()} : {})};
}
