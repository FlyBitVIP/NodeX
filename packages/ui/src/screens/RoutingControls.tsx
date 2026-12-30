import React, {useId, useMemo, useRef, useState} from 'react';
import {FlatList, StyleSheet, View} from 'react-native';
import {useUiActions, useVisualUi} from '../context';
import {Icon} from '../icons';
import {measureMenuAnchor, type MenuFrame} from '../menu-position';
import {Field, Interactive, Label, useDialogMenu} from '../primitives';

type Choice = {value: string; label: string; tag?: string};
const choiceHeight = 42;

export function SelectButton({label, value, onPress, disabled, viewRef, expanded}: {
  label: string; value: string; onPress: () => void; disabled?: boolean; viewRef?: React.Ref<View>; expanded?: boolean;
}) {
  const {colors} = useVisualUi();
  return <Interactive viewRef={viewRef} accessibilityRole="button" accessibilityLabel={label} accessibilityValue={{text: value}}
    accessibilityState={{disabled, expanded}} disabled={disabled} onPress={onPress}
    style={({pressed}) => ({flexDirection: 'row', alignItems: 'center', minHeight: 44, gap: 10, paddingHorizontal: 12,
      borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, backgroundColor: colors.raised,
      opacity: disabled ? .55 : pressed ? .8 : 1})}>
    <Label lines={1} style={{flex: 1, minWidth: 0}}>{value}</Label>
    <Icon name={expanded ? 'chevronUp' : 'chevronDown'} size={14} color={colors.muted} />
  </Interactive>;
}

/** 长节点列表复用窗口限位的下拉菜单，全部选项可滚动访问。 */
export function DropdownChoice({label, value, items, change, disabled = false}: {
  label: string; value: string; items: readonly {value: string; label: string}[]; change: (value: string) => void; disabled?: boolean;
}) {
  const {openMenu} = useUiActions();
  const anchor = useRef<View>(null);
  return <View style={{gap: 6}}>
    <Label size={12} muted>{label}</Label>
    <SelectButton label={label} value={items.find(item => item.value === value)?.label || value || (items.length ? '请选择' : '暂无选项')}
      viewRef={anchor} disabled={disabled || !items.length}
      onPress={() => measureMenuAnchor(anchor.current, (x, y, frame) => {
        openMenu(x, y, items.map(item => ({title: item.label, selected: item.value === value, action: () => change(item.value)})), frame);
      })} />
  </View>;
}

export function FormChoice({label, value, items, change, searchable = false}: {
  label: string; value: string; items: readonly Choice[]; change: (value: string) => void; searchable?: boolean;
}) {
  const id = useId();
  const anchor = useRef<MenuFrame>(undefined);
  const menu = useDialogMenu();
  const expanded = menu?.activeId === id;
  const selected = items.find(item => item.value === value);
  const showSearch = searchable && items.length > 8;
  return <View testID={`dialog-choice-${label}`} onLayout={event => {anchor.current = event.nativeEvent.layout;}} style={{gap: 6}}>
    <Label size={12} muted>{label}</Label>
    <SelectButton label={label} value={selected?.label || value || '请选择'} disabled={!items.length} expanded={expanded}
      onPress={() => {
        if (!menu || !anchor.current) return;
        if (expanded) {menu.dismiss(); return;}
        menu.open(id, anchor.current, Math.min(items.length, 6) * choiceHeight + (showSearch ? 54 : 0) + 12,
          <FormChoices key={id} label={label} value={value} items={items} searchable={showSearch}
            select={next => {menu.dismiss(); change(next);}} />);
      }} />
  </View>;
}

function FormChoices({label, value, items, select, searchable}: {
  label: string; value: string; items: readonly Choice[]; select: (value: string) => void; searchable: boolean;
}) {
  const {colors} = useVisualUi();
  const [search, setSearch] = useState('');
  const keyword = search.trim().toLowerCase();
  const choices = useMemo(() => keyword ? items.filter(item =>
    item.label.toLowerCase().includes(keyword) || item.value.toLowerCase().includes(keyword) || item.tag?.toLowerCase().includes(keyword)) : items, [items, keyword]);
  return <View style={{flex: 1, padding: 5, gap: 4}}>
    {searchable && <Field placeholder={`搜索${label}`} value={search} onChangeText={setSearch} />}
    <FlatList data={choices} keyExtractor={item => item.value} keyboardShouldPersistTaps="always" initialNumToRender={8}
      getItemLayout={(_data, index) => ({length: choiceHeight, offset: choiceHeight * index, index})}
      ListEmptyComponent={<Label size={12} muted>未找到匹配项</Label>}
      renderItem={({item}) => <Interactive accessibilityRole="button" accessibilityLabel={item.label}
        accessibilityState={{selected: item.value === value}} onPress={() => select(item.value)}
        style={({pressed}) => ({height: choiceHeight, gap: 6, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 9, borderRadius: 8,
          backgroundColor: pressed || item.value === value ? colors.card : undefined})}>
        <Label lines={1} style={{flex: 1}}>{item.label}</Label>
        {item.value === value && <Icon name="check" size={16} color={colors.accentText} />}
      </Interactive>} />
  </View>;
}
