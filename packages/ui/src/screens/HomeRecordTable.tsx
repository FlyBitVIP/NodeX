import React, {useState} from 'react';
import {FlatList, ScrollView, View} from 'react-native';
import {useVisualUi} from '../context';
import {Button, Empty, Label, Row} from '../primitives';

export interface RecordColumn {
  title: string;
  width?: number;
  flex?: number;
  align?: 'right';
}

export function RecordCell({column, children}: {column: RecordColumn; children?: React.ReactNode}) {
  return <View style={[column.width === undefined ? {flex: column.flex ?? 1, minWidth: 0} : {width: column.width},
    column.align === 'right' && {alignItems: 'flex-end'}]}>{children}</View>;
}

export function RecordLine({children}: {children: React.ReactNode}) {
  return <View style={{flexDirection: 'row', alignItems: 'center', columnGap: 8}}>{children}</View>;
}

/** 表头与明细共用列宽。窄窗口可横向滚动，纵向只挂载可见记录。 */
export function HomeRecordTable<T>({columns, items, minWidth, renderRow, keyExtractor, emptyTitle}: {
  columns: readonly RecordColumn[];
  items: readonly T[];
  minWidth: number;
  renderRow: (item: T, index: number) => React.ReactNode;
  keyExtractor: (item: T, index: number) => string;
  emptyTitle: string;
}) {
  const {colors, desktop} = useVisualUi();
  const [viewport, setViewport] = useState(0);
  const [requestedPage, setPage] = useState(0);
  const pageCount = Math.ceil(items.length / 5);
  const page = Math.min(requestedPage, Math.max(0, pageCount - 1));
  const renderItem = ({item, index}: {item: T; index: number}) => <View key={keyExtractor(item, index)}
    style={{minHeight: 34, justifyContent: 'center', paddingHorizontal: 8, paddingVertical: 5,
      borderRadius: 9, backgroundColor: index % 2 ? colors.raised : colors.card}}>{renderRow(item, index)}</View>;
  return <View style={{flex: desktop ? 1 : undefined, minHeight: 0, minWidth: 0}} onLayout={event => setViewport(Math.floor(event.nativeEvent.layout.width))}>
    <ScrollView horizontal nestedScrollEnabled style={{flex: desktop ? 1 : undefined}} contentContainerStyle={{alignItems: 'stretch'}}>
      <View style={{width: Math.max(minWidth, viewport), paddingRight: desktop ? 6 : 0}}>
        <View style={{paddingHorizontal: 8, minHeight: 32, justifyContent: 'center', borderRadius: 9, backgroundColor: colors.raised}}>
          <RecordLine>{columns.map(column => <RecordCell key={column.title} column={column}><Label size={11} muted weight="600">{column.title}</Label></RecordCell>)}</RecordLine>
        </View>
        {desktop ? <FlatList data={items} keyExtractor={keyExtractor} nestedScrollEnabled style={{flex: 1, minHeight: 0}}
          contentContainerStyle={{paddingBottom: 6}} initialNumToRender={16} maxToRenderPerBatch={20} windowSize={5}
          renderItem={renderItem} ListEmptyComponent={<Empty title={emptyTitle} />} />
          : items.slice(page * 5, page * 5 + 5).map((item, offset) => renderItem({item, index: page * 5 + offset}))}
      </View>
    </ScrollView>
    {/* 手机首页整体纵向滚动；明细分页，保留全部列，避免内外两个列表争抢纵向手势。 */}
    {!desktop && !items.length && <Empty title={emptyTitle} />}
    {!desktop && pageCount > 1 && <Row style={{justifyContent: 'space-between', marginTop: 8}}>
      <Button title="上一页" secondary compact disabled={!page} onPress={() => setPage(page - 1)} />
      <Label size={11} muted>{page + 1} / {pageCount}</Label>
      <Button title="下一页" secondary compact disabled={page + 1 === pageCount} onPress={() => setPage(page + 1)} />
    </Row>}
  </View>;
}
