import React, {useDeferredValue, useMemo, useState} from 'react';
import {FlatList, View} from 'react-native';
import {DEFAULT_ROUTING_GROUP_MODE, type CustomRoutingNodeGroup, type RoutingNodeGroup, type RoutingNodeGroupSelectionMode} from '@nodex/contracts';
import {useUiActions, useVisualUi} from '../context';
import {Icon} from '../icons';
import {Button, ButtonGroup, Card, Empty, Field, IconButton, Interactive, Label, Overlay, Row} from '../primitives';

const pageSize = 24;
const reserved = ['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'GLOBAL', 'COMPATIBLE'];
const selectionModes = [{value: 'manual', label: '手动选择'}, {value: 'auto', label: '自动选择'}] as const;

/** 编辑、删除和变更检测共用同一份可保存字段，保留其他自定义组的选择方式。 */
export function editableRoutingGroups(groups: readonly RoutingNodeGroup[]): CustomRoutingNodeGroup[] {
  return groups.flatMap(({id, name, nodes, source, selectionMode = DEFAULT_ROUTING_GROUP_MODE}) =>
    source === 'custom' && id ? [{id, name, nodes, selectionMode}] : []);
}

function GroupEditor({group, catalog, names, busy, error, close, save}: {
  group: CustomRoutingNodeGroup; catalog: readonly string[]; names: ReadonlySet<string>; busy: boolean; error?: string;
  close: () => void; save: (group: CustomRoutingNodeGroup) => Promise<boolean>;
}) {
  const {colors} = useVisualUi();
  const [value, setValue] = useState(group.name);
  const [selectionMode, setSelectionMode] = useState<RoutingNodeGroupSelectionMode>(group.selectionMode ?? DEFAULT_ROUTING_GROUP_MODE);
  const [selected, setSelected] = useState(() => new Set(group.nodes));
  const [search, setSearch] = useState('');
  const [onlySelected, setOnlySelected] = useState(false);
  const [page, setPage] = useState(0);
  const key = useDeferredValue(search.trim().toLowerCase());
  const available = useMemo(() => new Set(catalog), [catalog]);
  const unavailable = Array.from(selected).filter(node => !available.has(node));
  const filtered = useMemo(() => catalog.filter(node => (!onlySelected || selected.has(node)) && (!key || node.toLowerCase().includes(key))),
    [catalog, key, onlySelected, selected]);
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(page, pages - 1);
  const name = value.trim();
  const duplicate = names.has(name);
  const valid = name.length > 0 && !duplicate && !/[,\x00-\x1f\x7f]/u.test(name) && selected.size > 0 && !unavailable.length;
  const toggle = (node: string) => setSelected(previous => {
    const next = new Set(previous);
    if (!next.delete(node)) next.add(node);
    return next;
  });
  async function submit() {
    if (!valid || busy) return;
    if (await save({id: group.id, name, nodes: Array.from(selected), selectionMode})) close();
  }
  return <Overlay title={group.name ? '编辑节点组' : '新增节点组'} close={() => {if (!busy) close();}} footer={<>
    <Button title="取消" secondary disabled={busy} onPress={close} />
    <Button title="确定" disabled={!valid} busy={busy} onPress={() => {void submit();}} />
  </>}>
    <Field label="节点组名称" value={value} editable={!busy} onChangeText={setValue} maxLength={128} />
    {duplicate && <Label size={12} style={{color: colors.warning}}>名称已被节点或节点组使用。</Label>}
    {!!error && <Label size={12} style={{color: colors.negative}}>{error}</Label>}
    <View style={{gap: 6}}>
      <Label size={12} muted>节点选择方式</Label>
      <ButtonGroup stretch options={selectionModes} value={selectionMode} disabled={busy}
        onChange={mode => setSelectionMode(mode === 'auto' ? 'auto' : 'manual')} />
    </View>
    <Field label="搜索订阅节点" placeholder="输入节点名称" value={search} onChangeText={text => {setSearch(text); setPage(0);}} />
    <Row style={{justifyContent: 'space-between', flexWrap: 'wrap'}}>
      <Label size={12} muted>{`已选 ${selected.size} 个节点`}</Label>
      <Button title={onlySelected ? '显示全部' : '仅显示已选'} compact secondary onPress={() => {setOnlySelected(value => !value); setPage(0);}} />
    </Row>
    {!!unavailable.length && <View style={{gap: 4}}>
      <Label size={12} style={{color: colors.warning}}>以下节点已从订阅中移除，删除后可保存。</Label>
      {unavailable.map(node => <Row key={node} style={{justifyContent: 'space-between'}}>
        <Label size={12} lines={2} style={{flex: 1}}>{node}</Label>
        <IconButton icon="close" label={`移除 ${node}`} disabled={busy} onPress={() => toggle(node)} />
      </Row>)}
    </View>}
    {!filtered.length ? <Label size={12} muted>{catalog.length ? '没有匹配的订阅节点' : '订阅暂无可用节点'}</Label> :
      <View style={{gap: 3}}>{filtered.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map(node => {
        const checked = selected.has(node);
        return <Interactive key={node} accessibilityRole="checkbox" accessibilityLabel={node} accessibilityState={{checked, disabled: busy}}
          disabled={busy} onPress={() => toggle(node)} style={{minHeight: 44, flexDirection: 'row', alignItems: 'center',
            paddingHorizontal: 10, gap: 10, borderRadius: 8, backgroundColor: checked ? colors.raised : undefined}}>
          <View style={{width: 19, height: 19, borderWidth: 1, borderRadius: 4, borderColor: checked ? colors.accent : colors.controlBorder,
            alignItems: 'center', justifyContent: 'center'}}>
            {checked && <Icon name="check" size={14} color={colors.accentText} />}
          </View>
          <Label lines={2} style={{flex: 1}}>{node}</Label>
        </Interactive>;
      })}</View>}
    {pages > 1 && <Row style={{justifyContent: 'flex-end'}}>
      <IconButton icon="back" label="节点上一页" disabled={currentPage === 0} onPress={() => setPage(currentPage - 1)} />
      <Label size={12} muted>{`${currentPage + 1} / ${pages}`}</Label>
      <IconButton icon="chevron" label="节点下一页" disabled={currentPage + 1 >= pages} onPress={() => setPage(currentPage + 1)} />
    </Row>}
  </Overlay>;
}

function GroupCard({group, edit, remove, disabled}: {
  group: RoutingNodeGroup; edit?: () => void; remove?: () => void; disabled: boolean;
}) {
  const {colors} = useVisualUi();
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState(0);
  const unavailable = new Set(group.unavailable);
  const description = group.source === 'subscription' ? '订阅下发 · 只读'
    : group.selectionMode === 'auto' ? '自定义 · 自动选择' : '自定义 · 手动选择';
  const pages = Math.max(1, Math.ceil(group.nodes.length / pageSize));
  const currentPage = Math.min(page, pages - 1);
  return <Card style={{padding: 10, borderRadius: 12, gap: 4}}>
    <Row style={{gap: 4, justifyContent: 'space-between'}}>
      <Interactive accessibilityRole="button" accessibilityLabel={`查看 ${group.name} 的节点`} accessibilityState={{expanded}}
        onPress={() => setExpanded(value => !value)} style={{flex: 1, minHeight: 44, paddingLeft: 2, justifyContent: 'center', gap: 2}}>
        <Label weight="600" lines={2}>{group.name}</Label>
        <Label size={11} muted>{`${description} · ${group.nodes.length} 项`}</Label>
      </Interactive>
      {edit && <IconButton icon="edit" label={`编辑 ${group.name}`} disabled={disabled} onPress={edit} />}
      {remove && <IconButton icon="trash" label={`删除 ${group.name}`} disabled={disabled} color={colors.negative} onPress={remove} />}
      <IconButton icon={expanded ? 'chevronUp' : 'chevronDown'} label={expanded ? '收起节点' : '展开节点'} onPress={() => setExpanded(value => !value)} />
    </Row>
    {!!unavailable.size && <Label size={12} style={{color: colors.warning}}>{`${unavailable.size} 个节点已从订阅中移除`}</Label>}
    {expanded && <View style={{gap: 3}}>
      {group.nodes.length ? group.nodes.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map((node, index) =>
        <Label key={`${node}:${index}`} size={12} muted style={unavailable.has(node) ? {color: colors.warning} : undefined}>{node}</Label>)
        : <Label size={12} muted>暂无节点</Label>}
      {pages > 1 && <Row style={{justifyContent: 'flex-end'}}>
        <IconButton icon="back" label={`${group.name} 上一页`} disabled={currentPage === 0} onPress={() => setPage(currentPage - 1)} />
        <Label size={12} muted>{`${currentPage + 1} / ${pages}`}</Label>
        <IconButton icon="chevron" label={`${group.name} 下一页`} disabled={currentPage + 1 >= pages} onPress={() => setPage(currentPage + 1)} />
      </Row>}
    </View>}
  </Card>;
}

export function RoutingGroups({groups, catalog, busy, error, save}: {
  groups: readonly RoutingNodeGroup[]; catalog: readonly string[]; busy: boolean; error?: string;
  save?: (groups: CustomRoutingNodeGroup[]) => Promise<boolean>;
}) {
  const {confirm} = useUiActions();
  const [editing, setEditing] = useState<CustomRoutingNodeGroup>();
  const custom = useMemo(() => editableRoutingGroups(groups), [groups]);
  const names = useMemo(() => new Set([...reserved, ...catalog, ...groups.filter(group => !editing || group.id !== editing.id).map(group => group.name)]),
    [catalog, groups, editing]);
  return <>
    <Row style={{justifyContent: 'flex-end'}}><Button title="新增节点组" compact secondary disabled={busy || !save || !catalog.length}
      onPress={() => setEditing({id: `node-group-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`, name: '', nodes: []})} /></Row>
    <FlatList style={{flex: 1}} contentContainerStyle={{gap: 8, paddingBottom: 10}} data={groups}
      keyExtractor={group => group.source === 'custom' ? `custom:${group.id ?? group.name}` : `subscription:${group.name}`}
      ListEmptyComponent={<Empty title="暂无节点组" />}
      renderItem={({item}) => {
        const current = item.source === 'custom' ? custom.find(group => group.id === item.id) : undefined;
        return <GroupCard group={item} disabled={busy} edit={save && current ? () => setEditing(current) : undefined}
          remove={save && current ? () => confirm('删除节点组', `确定删除「${item.name}」？`, () => {
            void save(custom.filter(group => group.id !== current.id));
          }) : undefined} />;
      }} />
    {save && editing && <GroupEditor key={editing.id} group={editing} catalog={catalog} names={names} busy={busy} error={error} close={() => setEditing(undefined)}
      save={group => save(custom.some(item => item.id === group.id) ? custom.map(item => item.id === group.id ? group : item) : [...custom, group])} />}
  </>;
}
