import React, {createContext, useContext, useEffect, useId, useRef, useState} from 'react';
import {View} from 'react-native';
import {Button, Field} from '../primitives';
import type {SettingEdits} from '../setting-edits';

export const SettingEditsContext = createContext<SettingEdits | null>(null);

type SettingInputProps = React.ComponentProps<typeof Field> & {fillDefault?: string; sanitize?: (value: string) => string};

/** 输入法组合和逐字输入只更新草稿，失焦或离页时统一提交最新值。 */
export function SettingInput({value = '', onChangeText, fillDefault, sanitize, ...props}: SettingInputProps) {
  const scope = useContext(SettingEditsContext);
  if (scope) return <GroupInput {...props} value={value} onChangeText={onChangeText} scope={scope} />;
  return <SingleInput {...props} value={value} onChangeText={onChangeText} fillDefault={fillDefault} sanitize={sanitize} />;
}

function GroupInput({scope, onChangeText, ...props}: React.ComponentProps<typeof Field> & {scope: SettingEdits}) {
  const id = useId();
  useEffect(() => () => scope.flush(id), [scope, id]);
  return <Field {...props} onChangeText={text => scope.type(id, () => onChangeText?.(text))}
    onBlur={event => {scope.flush(id); props.onBlur?.(event);}} />;
}

function SingleInput({value = '', onChangeText, fillDefault, sanitize, ...props}: SettingInputProps) {
  const [text, setText] = useState(value);
  const draft = useRef({text: value, dirty: false});
  const submit = useRef(onChangeText);
  submit.current = onChangeText;
  const flush = () => {
    if (!draft.current.dirty) return;
    draft.current.dirty = false;
    submit.current?.(draft.current.text);
  };
  useEffect(() => {
    if (!draft.current.dirty) {draft.current.text = value; setText(value);}
  }, [value]);
  useEffect(() => flush, []);
  const field = <Field {...props} value={text} onChangeText={input => {
    const next = sanitize ? sanitize(input) : input;
    draft.current = {text: next, dirty: true}; setText(next);
  }} onBlur={event => {flush(); props.onBlur?.(event);}} />;
  if (fillDefault === undefined) return field;
  return <View style={{gap: 6}}>
    {field}
    <Button title="使用默认值" secondary compact style={{alignSelf: 'flex-end'}} onPress={() => {
      // 替换正在输入的草稿后立即保存，稍后的失焦不会提交按钮点击前的值。
      draft.current = {text: fillDefault, dirty: false};
      setText(fillDefault);
      submit.current?.(fillDefault);
    }} />
  </View>;
}
