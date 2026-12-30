import React, {useRef} from 'react';
import {StyleSheet, View} from 'react-native';
import {APPLICATION_OVERRIDE_DEFAULTS, CLIENT_LIMITS} from '@nodex/contracts';
import {OVERRIDE_FIELDS, type OverrideField} from '../override-settings';
import {ButtonGroup, Card, Interactive, Label, Row} from '../primitives';
import {Icon} from '../icons';
import {useUiActions, useVisualUi} from '../context';
import {measureMenuAnchor} from '../menu-position';
import {FieldLabel} from '../Tooltip';
import {SettingInput as Field} from './SettingInput';
import {StructuredOverride} from './StructuredOverrides';

/** 长枚举在窄屏上用单选列表，每个选项保留完整名称和触控区域。 */
function Choice({options, title, value, change}: {options: {value: string; label: string}[]; title: string; value: string; change: (next: string) => void}) {
  const {desktop, colors} = useVisualUi();
  const {openMenu} = useUiActions();
  const anchor = useRef<View>(null);
  if (desktop || (options.length <= 4 && options.every(item => item.label.length <= 8))) {
    return <ButtonGroup options={options} value={value} onChange={change} />;
  }
  const current = options.find(item => item.value === value)?.label ?? value;
  return <Interactive viewRef={anchor} accessibilityRole="button" accessibilityLabel={`选择${title}`} accessibilityValue={{text: current}}
    onPress={() => measureMenuAnchor(anchor.current, (x, y, frame) => {
      openMenu(x, y, options.map(item => ({
        id: item.value, title: item.label, selected: item.value === value, action: () => change(item.value),
      })), frame);
    })}
    style={{backgroundColor: colors.raised, borderRadius: 9, paddingHorizontal: 12, minHeight: 44, justifyContent: 'center'}}>
    <Row style={{justifyContent: 'space-between'}}>
      <Label lines={1} style={{flex: 1, minWidth: 0}}>{current}</Label>
      <Icon name="chevronDown" size={14} color={colors.muted} />
    </Row>
  </Interactive>;
}
export function OverrideFields({tab, form, change}: {tab: OverrideField['tab']; form: Record<string, string>; change: (key: string, text: string) => void}) {
  const {colors} = useVisualUi();
  return <Card style={{gap: 0}}>{OVERRIDE_FIELDS.filter(field => field.tab === tab).map((field, index) => {
    const row = {gap: 8, paddingVertical: 12, borderTopWidth: index ? StyleSheet.hairlineWidth : 0, borderColor: colors.border};
    const value = form[field.key] ?? '';
    const appDefault = APPLICATION_OVERRIDE_DEFAULTS[field.key as keyof typeof APPLICATION_OVERRIDE_DEFAULTS];
    if (field.kind === 'boolean' || field.kind === 'choice') return <View key={field.key} style={row}><FieldLabel title={field.title} description={field.description} /><Choice title={field.title}
      options={[{value: '', label: appDefault === undefined ? '不覆写' : '应用默认'}, ...(field.options ?? ['true', 'false']).map(option => ({value: option, label: field.kind === 'boolean' ? option === 'true' ? '开启' : '关闭' : option}))]}
      value={value} change={option => change(field.key, option)} /></View>;
    return <View key={field.key} style={row}><FieldLabel title={field.title} description={field.description} />{field.kind === 'map'
      ? <StructuredOverride name={field.key} value={value} change={text => change(field.key, text)} />
      : <Field accessibilityLabel={field.title} placeholder={appDefault === undefined ? field.coreDefault ?? '留空不覆写' : String(appDefault)} value={value} onChangeText={text => change(field.key, text)} multiline={field.kind === 'list'} keyboardType={field.kind === 'number' ? 'number-pad' : 'default'} maxLength={CLIENT_LIMITS.settingsSectionUnits} />}</View>;
  })}</Card>;
}
