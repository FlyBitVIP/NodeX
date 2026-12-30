import type {ClientAlert} from '@nodex/contracts';
import {ClientError, requiredText} from './native';

/** 只有明确标为错误或警告的消息才显示弹窗。 */
export function alertInput(input: Record<string, unknown>) {
  if (input.level !== 'error' && input.level !== 'warning') throw new ClientError('提示等级必须是 error 或 warning', 'INVALID_INPUT');
  const message = requiredText(input.message, '提示内容');
  if (message.length > 6000) throw new ClientError('提示内容超过长度限制', 'INVALID_INPUT');
  return {level: input.level, message} as const;
}

// 系统报错可能附在中文业务提示之后。翻译仅作用于可识别的系统错误，
// 端口、配置项、协议名和诊断日志均保留原文。
const systemReasons: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:^|: )(?:address already in use|only one usage of each socket address \(protocol\/network address\/port\) is normally permitted)\.?$/i, '端口已被占用，请更换端口或关闭占用它的程序'],
  [/(?:^|: )(?:permission denied|access is denied|an attempt was made to access a socket in a way forbidden by its access permissions)\.?$/i, '系统拒绝访问，请检查权限'],
  [/(?:^|: )(?:cannot assign requested address|the requested address is not valid in its context)\.?$/i, '指定的本地地址不可用'],
  [/(?:^|: )(?:i\/o timeout|context deadline exceeded)\.?$/i, '连接超时，请稍后重试'],
  [/(?:^|: )(?:connection refused|no connection could be made because the target machine actively refused it)\.?$/i, '目标拒绝了连接'],
];

function alertMessage(message: string): string {
  return message.replace(/(^|：)\s*([^：；。\r\n]+)/g, (original, separator: string, detail: string, offset: number) => {
    if (/[\u3400-\u9fff]/.test(detail)) return original;
    const reason = systemReasons.find(([pattern]) => pattern.test(detail.trim()));
    if (!reason) return original;
    // 英文错误包含端口且中文提示缺少该端口时，补充套接字地址。
    const socket = /^(?:listen|dial) (?:tcp|udp)[46]? (\S+:(\d+)): /i.exec(detail);
    const portsInContext = message.slice(0, offset).match(/\d+/g);
    const address = socket && !portsInContext?.includes(socket[2]) ? socket[1] + '，' : '';
    return separator + address + reason[1];
  });
}

/** 同一提示在确认前去重，确认后再次发生时分配新的 ID。 */
export function appendAlert(current: ClientAlert[] | undefined, next: Omit<ClientAlert, 'id'>, id: () => number): ClientAlert[] {
  const queue = current || [];
  const message = alertMessage(next.message);
  if (queue.some(item => item.level === next.level && item.message === message)) return queue;
  return [...queue, {...next, message, id: id()}];
}
