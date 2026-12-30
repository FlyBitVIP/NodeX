import React, {useState} from 'react';
import {View} from 'react-native';
import {useUi} from '../context';
import {date, first, plainContent, record, rows, text, ticketStatus} from '../model';
import {Interactive as Pressable, Button, Card, Chip, Empty, Field, Label, PageHeading, Row} from '../primitives';
import {Login} from './Account';

export function ContentScreen({kind}: {kind: 'announcements' | 'tutorials'}) {
  const {state, run} = useUi();
  const [selected, setSelected] = useState<string>();
  const list = kind === 'announcements' ? state.announcements : state.tutorials;
  const title = kind === 'announcements' ? '公告' : '知识库';
  if (!state.session) return <Login />;
  return <View style={{gap: 16}}>
    <PageHeading title={title} action={<Button title="刷新" secondary compact busy={state.busy.loadContent} onPress={() => {void run('loadContent', {kind, id: selected});}} />} />
    {selected ? <>
      <Button title="返回列表" secondary onPress={() => setSelected(undefined)} />
      {state.busy.loadContent ? <Empty title="正在加载内容" /> : <Card><Label size={20} weight="600">{first(state.contentDetail ?? {}, ['title', 'name'])}</Label>
        <Label size={11} muted>{date(state.contentDetail?.created_at ?? state.contentDetail?.updated_at)}</Label>
        <Label size={14}>{plainContent(state.contentDetail?.content ?? state.contentDetail?.body) || '暂无正文'}</Label>
      </Card>}
    </> : <>
      {!list.length && <Empty title={`暂无${title}`} />}
      {list.map((item, index) => <Pressable key={first(item, ['id'], String(index))} accessibilityRole="button" onPress={() => {
        const id = text(item.id, ''); if (id) {setSelected(id); void run('loadContent', {kind, id});}
      }}><Card><Label size={17} weight="600">{first(item, ['title', 'name'])}</Label>
        <Label size={12} muted lines={3}>{plainContent(item.summary ?? item.description ?? item.content)}</Label>
        <Label size={11} muted>{date(item.created_at ?? item.updated_at)}</Label>
      </Card></Pressable>)}
    </>}
  </View>;
}

export function TicketsScreen() {
  const {state, run, notify} = useUi();
  const [selected, setSelected] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [orderId, setOrderId] = useState('');
  const [level, setLevel] = useState(0);
  if (!state.session) return <Login />;
  const response = state.ticketDetail ?? {};
  const detail = Object.keys(record(response.ticket)).length ? record(response.ticket) : response;
  const messages = rows(response.messages ?? response.replies);
  const submit = async () => {
    if (!message.trim() || (creating && !subject.trim())) {notify('请填写工单主题与内容。'); return;}
    if (creating) {
      const success = await run('createTicket', {subject: subject.trim(), message: message.trim(), level, order_id: orderId.trim() || undefined});
      if (success) {setCreating(false); setSubject(''); setMessage(''); await run('loadTickets');}
    } else if (selected) {
      const success = await run('sendTicket', {id: selected, message: message.trim()});
      if (success) {setMessage(''); await run('loadTicket', {id: selected});}
    }
  };
  return <View style={{gap: 16}}>
    <PageHeading title="客服工单" action={<Row><Button title="刷新" compact secondary busy={state.busy.loadTickets || state.busy.loadTicket} onPress={() => {void run(selected ? 'loadTicket' : 'loadTickets', selected ? {id: selected} : {});}} />
      <Button title="新建工单" compact onPress={() => {setCreating(true); setSelected(undefined); setMessage('');}} /></Row>} />
    {(creating || selected) && <Button title="返回列表" secondary onPress={() => {setCreating(false); setSelected(undefined); setMessage('');}} />}
    {creating ? <Card>
      <Field label="工单主题" value={subject} onChangeText={setSubject} maxLength={200} placeholder="请输入工单主题" />
      <Field label="关联订单 ID（可选）" value={orderId} onChangeText={setOrderId} placeholder="订单 ID" />
      <Row>{[0, 1, 2].map((value, index) => <Chip key={value} title={['一般', '较急', '紧急'][index]} selected={level === value} onPress={() => setLevel(value)} />)}</Row>
      <Field label="内容" value={message} onChangeText={setMessage} multiline placeholder="请描述遇到的问题" />
      <Button title="提交工单" busy={state.busy.createTicket} onPress={() => {void submit();}} />
    </Card> : selected ? <>
      {state.busy.loadTicket ? <Empty title="正在加载工单" /> : <>
        <Card><Label size={20} weight="600">{first(detail, ['subject', 'title'])}</Label><Label size={12} muted>{text(detail.status_name, ticketStatus(detail.status))}</Label>
          {detail.message !== undefined && <Label>{plainContent(detail.message)}</Label>}
        </Card>
        {messages.map((item, index) => <Card key={first(item, ['id'], String(index))}><Label size={11} muted>{first(item, ['author_name', 'sender_name', 'username', 'role'], item.is_staff === true ? '客服' : '回复')} · {date(item.created_at)}</Label><Label>{plainContent(item.message ?? item.content)}</Label></Card>)}
        {String(detail.status) === '2' ? <Label size={12} muted>该工单已关闭。</Label> : <Card><Field label="回复" value={message} onChangeText={setMessage} multiline placeholder="输入回复内容" /><Button title="发送回复" busy={state.busy.sendTicket} onPress={() => {void submit();}} /></Card>}
      </>}
    </> : <>
      {!state.tickets.length && <Empty title="暂无工单" />}
      {state.tickets.map((ticket, index) => <Pressable key={first(ticket, ['id'], String(index))} accessibilityRole="button" onPress={() => {
        const id = text(ticket.id, ''); if (id) {setSelected(id); void run('loadTicket', {id});}
      }}><Card><Row style={{justifyContent: 'space-between'}}><Label size={16} weight="600" lines={2} style={{flex: 1}}>{first(ticket, ['subject', 'title'])}</Label><Label size={11} muted>{text(ticket.status_name, ticketStatus(ticket.status))}</Label></Row><Label size={11} muted>#{text(ticket.id)} · {date(ticket.updated_at ?? ticket.created_at)}</Label></Card></Pressable>)}
    </>}
  </View>;
}
