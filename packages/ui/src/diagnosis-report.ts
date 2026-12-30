import type {DiagnosisConnectionAttempt, DiagnosisEvent, EntryDnsResolution, NodeDiagnosis} from '@nodex/contracts';

import {date, nativeTimestamp} from './device-time';
import {entryDnsAddressLists} from './dns-records';

type Step = NodeDiagnosis['steps'][number];
export const STEP_NAMES: Record<Step['id'], string> = {
  entry_dns: '入口 DNS', entry_connect: '入口连接', chain: '链式代理', node_tls: '节点 TLS 握手', protocol: '协议协商',
  authentication: '身份验证', target_tls: '目标站 TLS 握手', url_test: '测试请求',
};
export const STATUS_NAMES: Record<Step['status'], string> = {
  running: '进行中', ok: '成功', error: '失败', not_observable: '无独立观测', not_applicable: '不适用',
  not_executed: '未执行', proven_by_request: '后续协议应答已证实',
};
export const CONNECTION_ATTEMPT_NAMES: Record<DiagnosisConnectionAttempt['status'], string> = {
  running: '正在连接', selected: '已采用', discarded: '已弃用', failed: '连接失败', succeeded: '已响应',
  protocol_failed: 'TCP 已接通，协议建连失败', unconfirmed: '结果未确认', not_observed: '未观察到拨号',
};
const SOURCE_NAMES = {literal: '配置入口 IP', hosts: 'Hosts', resolver: '解析器', configured_backup: '配置的备用 DNS'} as const;
const EVENT_NAMES = {running: '进行中', ok: '成功', error: '失败', info: '信息'} as const;

export function entryDnsAnswerHeading(source?: Step['source']) {
  if (source === 'literal') return '配置入口 IP';
  if (source === 'hosts') return 'Hosts 返回 IP';
  return 'DNS 返回 IP';
}

export function resolverAnswerText(answer: NonNullable<EntryDnsResolution['resolvers']>[number]['answers'][number]): string {
  return `${answer.address}（TTL：${answer.ttl === undefined ? '未提供' : `${answer.ttl} s`}）`;
}

export function connectionAttemptTiming(attempt: DiagnosisConnectionAttempt): string | undefined {
  if (attempt.waitUs !== undefined) {
    const wait = `${attempt.waitUs / 1000} ms`;
    if (attempt.status === 'discarded') return `未收到响应，弃用前等待 ${wait}`;
    if (attempt.status === 'failed') return `未收到响应，超时前等待 ${wait}`;
    return `未收到响应，已等待 ${wait}`;
  }
  const ms = attempt.delayUs === undefined ? attempt.delayMs : attempt.delayUs / 1000;
  if (ms === undefined) return undefined;
  if (attempt.status === 'failed') return `返回错误用时 ${ms} ms`;
  if (attempt.network?.startsWith('tcp')) return `TCP 建连耗时 ${ms} ms`;
  if (attempt.network?.startsWith('udp')) return `首个数据报往返 ${ms} ms`;
  return `耗时 ${ms} ms`;
}

export function packetTtlText(event: DiagnosisEvent): string | undefined {
  if (event.packetTtl !== undefined) return `IP TTL / Hop Limit：${event.packetTtl}`;
  if (event.packetTtlUnavailable) return 'IP TTL / Hop Limit：无法观测';
}

/** 优先显示握手对端，缺失时仅使用握手事件记录的地址，不从 DNS 或入口连接推断。 */
export function nodeTlsPeerText(step: Step): string | undefined {
  if (step.id !== 'node_tls' || step.status === 'not_applicable' || step.status === 'not_executed') return;
  const peer = step.handshakeAddress ?? [...new Set(step.events?.map(event => event.address).filter(Boolean))].join('、');
  return peer ? `握手对端 IP：${peer}` : '本次未观测到握手对端 IP';
}

/** 只使用本次报告中的观测。包括界面折叠/省略的步骤、同一名称的多次拨号及部分失败时已取得的数据。 */
export function diagnosisText(target: string, report?: NodeDiagnosis, error?: string, errorCode?: string): string {
  const lines = [`节点诊断 · ${target}`];
  if (error) lines.push(`诊断错误：${error}${errorCode ? `（${errorCode}）` : ''}`);
  if (!report) return lines.join('\n');
  const status = {running: '进行中', success: '成功', error: '失败'}[report.status];
  lines.push(`协议：${report.type}`, `状态：${status}`, `开始：${date(report.startedAt)}`);
  if (report.requestId) lines.push(`诊断编号：${report.requestId}`);
  if (report.finishedAt) lines.push(`结束：${date(report.finishedAt)}`);
  if (report.delay !== undefined) lines.push(`测试延迟：${report.delay} ms`);
  if (report.error && report.error !== error) lines.push(`错误：${report.error}`);
  report.steps.forEach((step, index) => {
    lines.push('', `${index + 1}. ${STEP_NAMES[step.id]}［${STATUS_NAMES[step.status]}］`);
    if (step.message) lines.push(step.message);
    const tlsPeer = nodeTlsPeerText(step);
    if (tlsPeer) lines.push(tlsPeer);
    if (step.delayMs !== undefined) lines.push(`耗时：${step.delayMs} ms`);
    if (step.source) lines.push(`解析来源：${SOURCE_NAMES[step.source]}`);
    if (step.id === 'entry_dns') {
      if (step.resolution?.domain) lines.push(`入口域名：${step.resolution.domain}`);
      const {addresses, dialAnswers} = entryDnsAddressLists(step.addresses ?? [], step.resolution?.addresses);
      const byResolver = step.resolution?.resolvers ?? [];
      if (addresses.length) lines.push(`${byResolver.length ? '去重后的解析地址' : entryDnsAnswerHeading(step.resolution?.source ?? step.source)} · ${addresses.length} 个：${addresses.join('、')}`);
      else if (step.entryAddressUnavailable || step.resolution || step.reference) lines.push('暂未取得节点 DNS 应答地址');
      for (const {upstream, answers} of byResolver) {
        lines.push(`DNS：${upstream}`, `解析结果：${answers.length ? answers.map(resolverAnswerText).join('、') : '无地址应答'}`);
      }
      if (dialAnswers.length) lines.push(`本次拨号 DNS 应答：${dialAnswers.join('、')}`);
    } else if (step.addresses?.length) lines.push(`应答地址：${step.addresses.join('、')}`);
    if (step.upstreams?.length && !step.resolution?.resolvers?.length) lines.push(`DNS 上游：${step.upstreams.join('、')}`);
    if (step.cached !== undefined) lines.push(`命中缓存：${step.cached ? '是' : '否'}`);
    if (step.resolution) {
      for (const [ip, servers] of Object.entries(step.resolution.resolvers?.length ? {} : step.resolution.upstreams ?? {})) {
        const ttl = step.resolution.ttl?.[ip];
        lines.push(`${ip} · ${servers.join('、')}${ttl === undefined ? '' : ` · TTL ${ttl} s`}`);
      }
      if (step.resolution.addresses.length) lines.push(`查询来源：${step.resolution.source === 'hosts' ? 'Hosts' : '当前节点 DNS 策略'}`);
      if (step.resolution.failedTypes?.length) lines.push(`查询未完成：${step.resolution.failedTypes.join('、')}`);
    }
    if (step.reference?.addresses.length) {
      lines.push(`入口核对时间：${date(step.reference.checkedAt)}`);
      for (const address of new Set(step.reference.addresses)) {
        const upstream = step.reference.upstreams?.[address];
        lines.push(`入口核对地址：${address}${upstream ? `（${upstream}）` : ''}`);
      }
    }
    if (step.id !== 'entry_dns' && step.entryAddressUnavailable) lines.push('未取得入口 IP');
    if (step.addressWarning) lines.push(step.addressWarning);
    if (step.primaryUpstreams?.length) lines.push(`原节点 DNS：${step.primaryUpstreams.join('、')}`);
    if (step.primaryError) lines.push(`原节点 DNS 查询失败：${step.primaryError}`);
    if (step.actualAddress) lines.push(`连接地址：${step.actualAddress}`);
    if (step.observedAddress && step.observedAddress !== step.actualAddress) lines.push(`观测对端：${step.observedAddress}`);
    if (step.connectionAttempts?.length) lines.push('各地址连接结果');
    for (const attempt of step.connectionAttempts ?? []) {
      const parts = [attempt.address, attempt.network?.toUpperCase(), CONNECTION_ATTEMPT_NAMES[attempt.status],
        attempt.firstResponse ? '最先响应' : undefined, connectionAttemptTiming(attempt), attempt.error];
      lines.push(`  ${parts.filter(Boolean).join(' · ')}`);
    }
    if (step.statusCode !== undefined) lines.push(`HTTP ${step.statusCode}`);
    for (const event of step.events ?? []) {
      const elapsed = event.delayMs !== undefined ? `（${event.delayMs} ms）` : '';
      const offset = nativeTimestamp(event.at) - nativeTimestamp(report.startedAt);
      const sinceStart = Number.isFinite(offset) ? ` (+${Math.max(0, offset)} ms)` : '';
      const ttl = packetTtlText(event);
      lines.push(`  ${date(event.at)}${sinceStart} [${EVENT_NAMES[event.status]}] ${event.address ? event.address + ' ' : ''}${event.message}${elapsed}${ttl ? ` · ${ttl}` : ''}`);
    }
  });
  return lines.join('\n');
}
