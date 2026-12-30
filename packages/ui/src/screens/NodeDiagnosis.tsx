import React, {useEffect, useState} from 'react';
import {ActivityIndicator, Clipboard, ScrollView, View} from 'react-native';
import type {DiagnosisConnectionAttempt, DiagnosisEvent, NodeDiagnosis} from '@nodex/contracts';
import {useUi, useVisualUi} from '../context';
import {date} from '../model';
import {connectionAttemptTiming, CONNECTION_ATTEMPT_NAMES, diagnosisText, nodeTlsPeerText, packetTtlText, STATUS_NAMES, STEP_NAMES} from '../diagnosis-report';
import {nativeTimestamp} from '../device-time';
import {Button, Card, Empty, Label, Row} from '../primitives';
import {EntryDnsAnswers} from './EntryDnsAnswers';

type Step = NodeDiagnosis['steps'][number];

/** 相对时间用于比较并行拨号的先后。失败与耗时各自属于发生该事件的请求。 */
function TraceEvent({event, start}: {event: DiagnosisEvent; start: string}) {
  const {colors} = useVisualUi();
  const offset = nativeTimestamp(event.at) - nativeTimestamp(start);
  const ttl = packetTtlText(event);
  const tone = event.status === 'error' ? colors.negative : event.status === 'ok' ? colors.positive : event.status === 'running' ? colors.accent : colors.muted;
  return <View style={{flexDirection: 'row', alignItems: 'flex-start', gap: 9, paddingVertical: 7}}>
    <View style={{marginTop: 6, borderRadius: 4, width: 7, height: 7, backgroundColor: tone}} />
    <View style={{minWidth: 0, flex: 1, gap: 2}}>
      <Row style={{flexWrap: 'wrap', columnGap: 9, rowGap: 2}}>
        {Number.isFinite(offset) && <Label size={11} muted>+{Math.max(0, offset)} ms</Label>}
        {event.address && <Label size={12} weight="600">{event.address}</Label>}
        {event.delayMs !== undefined && <Label size={11} muted>耗时 {event.delayMs} ms</Label>}
        {ttl && <Label size={11} muted>{ttl}</Label>}
      </Row>
      <Label size={12} style={{color: event.status === 'error' ? colors.negative : colors.text}}>{event.message}</Label>
    </View>
  </View>;
}

function ConnectionResults({attempts}: {attempts: DiagnosisConnectionAttempt[]}) {
  const {colors} = useVisualUi();
  return <View style={{backgroundColor: colors.raised, borderRadius: 9, paddingHorizontal: 10, paddingTop: 9, paddingBottom: 3}}>
    <Label size={12} weight="600">各地址连接结果</Label>
    {attempts.map((attempt, index) => {
      const tone = attempt.status === 'failed' || attempt.status === 'protocol_failed' ? colors.negative : attempt.status === 'selected' || attempt.status === 'succeeded' ? colors.positive : colors.muted;
      const timing = connectionAttemptTiming(attempt);
      return <View key={`${attempt.address}:${index}`} style={{borderTopWidth: index > 0 ? .5 : 0, borderTopColor: colors.border, paddingVertical: 7, gap: 3}}>
        <Row style={{justifyContent: 'space-between', flexWrap: 'wrap', gap: 6}}>
          <Row style={{flexWrap: 'wrap', minWidth: 0, maxWidth: '100%', gap: 6}}>
            <Label size={12} weight="600" style={{flexShrink: 1}}>{attempt.address}</Label>
            {!!attempt.network && <Label size={11} muted>{attempt.network.toUpperCase()}</Label>}
            {timing && <Label size={11} muted>{timing}</Label>}
          </Row>
          <Row style={{flexWrap: 'wrap', gap: 6}}>
            {!!attempt.firstResponse && <Label size={11} weight="600" style={{color: colors.accentText}}>最先响应</Label>}
            <Label size={12} weight="500" style={{color: tone}}>{CONNECTION_ATTEMPT_NAMES[attempt.status]}</Label>
          </Row>
        </Row>
        {!!attempt.error && <Label size={11} style={{color: tone}}>{attempt.error}</Label>}
      </View>;
    })}
  </View>;
}

function StepCard({step, index, start}: {step: Step; index: number; start: string}) {
  const {colors} = useVisualUi();
  const tlsPeer = nodeTlsPeerText(step);
  const tone = step.status === 'ok' ? colors.positive : step.status === 'error' ? colors.negative : step.status === 'running' ? colors.accentText : colors.muted;
  return <Card style={{gap: 7}}>
    <Row style={{justifyContent: 'space-between', flexWrap: 'wrap'}}>
      <Label weight="600">{index + 1}. {STEP_NAMES[step.id]}</Label>
      <Label size={12} weight="500" style={{color: tone}}>{STATUS_NAMES[step.status]}</Label>
    </Row>
    {step.message ? <Label size={12}>{step.message}</Label> : null}
    {tlsPeer && <Label size={12} weight="600">{tlsPeer}</Label>}
    {step.id === 'entry_dns' && <EntryDnsAnswers answers={step.addresses} resolution={step.resolution} reference={step.reference}
      unavailable={step.entryAddressUnavailable} warning={step.addressWarning} source={step.source} />}
    {step.delayMs !== undefined && <Label size={11} muted>耗时 {step.delayMs} ms</Label>}
    {!!step.upstreams?.length && !step.resolution?.resolvers?.length && <Label size={11} muted>{step.source === 'configured_backup' ? '配置中的备用 DNS' : 'DNS 上游'}：{step.upstreams.join(' · ')}</Label>}
    {!!step.cached && <Label size={11} muted>命中解析缓存</Label>}
    {!!step.primaryUpstreams?.length && <Label size={11} muted>原节点 DNS：{step.primaryUpstreams.join(' · ')}</Label>}
    {step.primaryError && <Label size={11} style={{color: colors.warning}}>原节点 DNS 查询失败：{step.primaryError}</Label>}
    {step.id === 'entry_connect' && step.actualAddress && <Label size={12} weight="500">实际连接 {step.actualAddress}</Label>}
    {step.id === 'entry_connect' && step.observedAddress && step.observedAddress !== step.actualAddress && <Label size={12} weight="500">观测对端 {step.observedAddress}</Label>}
    {step.statusCode !== undefined && <Label size={12} muted>HTTP {step.statusCode}</Label>}
    {!!step.connectionAttempts?.length && <ConnectionResults attempts={step.connectionAttempts} />}
    {!!step.events?.length && <View style={{borderTopColor: colors.border, borderTopWidth: .5}}>
      {!!step.connectionAttempts?.length && <Label size={11} muted style={{marginTop: 6}}>拨号时间线</Label>}
      {step.events.map((event, position) => <TraceEvent key={position} event={event} start={start} />)}
    </View>}
  </Card>;
}

export function NodeDiagnosisScreen() {
  const {state, colors, run, navigate, notify} = useUi();
  const target = state.nodeDiagnosisTarget || state.nodeDiagnosis?.name;
  const loading = state.nodeDiagnosisLoading === true;
  const error = state.nodeDiagnosisError;
  const [copied, setCopied] = useState(false);
  useEffect(() => {setCopied(false);}, [target, loading, error]);
  const report = state.nodeDiagnosis?.name === target ? state.nodeDiagnosis : undefined;
  if (!target) return <Empty title="尚未开始诊断" message="请在节点页点击诊断按钮。" action={<Button title="返回节点" secondary onPress={() => navigate('nodes')} />} />;
  const steps = report?.steps.filter(step => step.connectionAttempts?.length || step.observedAddress || step.actualAddress ||
    step.addresses?.length || step.resolution || step.reference ||
    step.status !== 'not_applicable' && step.status !== 'not_executed') ?? [];
  const failed = steps.find(step => step.status === 'error');
  const summary = error || (loading ? steps.length ? '正在诊断' : '正在读取诊断结果' :
    report?.status === 'error' ? [failed && STEP_NAMES[failed.id], report.error].filter(Boolean).join(' · ') || '连接失败' :
    report?.status === 'success' ? '诊断完成' : '尚未完成诊断');
  const copy = () => {
    try {
      Clipboard.setString(diagnosisText(target, report, error, state.nodeDiagnosisErrorCode));
      setCopied(true);
    } catch {notify('无法将诊断结果写入系统剪贴板，请重试。', 'error');}
  };
  return <View style={{flex: 1, minHeight: 0, gap: 12}}>
    <Card style={{flexShrink: 0}}>
      <Row style={{justifyContent: 'space-between', flexWrap: 'wrap', gap: 12}}>
        <View style={{minWidth: 0, flex: 1, gap: 2}}><Label weight="600">{target}</Label>
          {report && <Label size={11} muted>{report.type} · {date(report.startedAt)}</Label>}
        </View>
        {loading ? <ActivityIndicator size="small" accessibilityLabel="正在诊断" color={colors.accent} /> :
          <Row style={{gap: 6, flexWrap: 'wrap'}}>
            {(report || error) && <Button title={copied ? '已复制' : '复制诊断结果'} secondary compact onPress={copy} />}
            <Button title="重新诊断" secondary compact onPress={() => {void run('diagnoseNode', {name: target, profileId: state.nodeDiagnosisProfileId});}} />
          </Row>}
      </Row>
      <Label size={12} style={{color: loading ? colors.muted : error || report?.status === 'error' ? colors.negative : report?.status === 'success' ? colors.positive : colors.muted}}>{summary}</Label>
      {!!state.nodeDiagnosisStorageError && <Label size={11} style={{color: colors.warning}}>{state.nodeDiagnosisStorageError}</Label>}
    </Card>
    <ScrollView style={{flex: 1, minHeight: 0}} contentContainerStyle={{gap: 12, paddingBottom: 12}}
      snapToStart={false} snapToEnd={false}>
      {report && steps.map((step, index) => <StepCard key={step.id} step={step} index={index} start={report.startedAt} />)}
    </ScrollView>
  </View>;
}
