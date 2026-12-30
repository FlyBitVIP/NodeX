import React, {useEffect, useRef, useState} from 'react';
import {AppState, Image, View} from 'react-native';
import {useUi} from '../context';
import {date, first, money, numeric, orderStatus, planPeriods, plainContent, text} from '../model';
import {Button, Card, Chip, Empty, Field, Label, PageHeading, Row} from '../primitives';
import {FBoardCenter} from './FBoardCenter';

export function Login() {
  const {state, run, notify} = useUi();
  const [baseUrl, setBaseUrl] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [captcha, setCaptcha] = useState('');
  const [code, setCode] = useState('');
  const provider = text(state.guestConfig?.captcha_provider, '');
  const image = text(state.captcha?.image_data, '');
  const submit = () => {
    if (!baseUrl.trim() || !identifier.trim() || !password) {notify('请填写站点网址、用户名或邮箱和密码。'); return;}
    void run('login', {baseUrl: baseUrl.trim(), identifier: identifier.trim(), password,
      challenge_id: state.captcha?.challenge_id, captcha_token: captcha.trim() || undefined});
  };
  return <Card style={{maxWidth: 620, width: '100%', alignSelf: 'center'}}>
    <Label size={23} weight="600">登录 FBoard</Label>
    <Label size={12} muted>账户功能可选，不影响通用订阅使用。</Label>
    {state.authChallenge ? <>
      <Label>请输入验证器中的两步验证码</Label>
      <Field label="两步验证码" placeholder="6 位验证码" value={code} onChangeText={setCode} keyboardType="number-pad" maxLength={8} />
      <Button title="验证并登录" busy={state.busy.twoFactor} onPress={() => {if (!code.trim()) notify('请输入验证码。'); else void run('twoFactor', {code: code.trim()});}} />
    </> : <>
      <Field label="FBoard 站点网址" placeholder="https://your-site.example" value={baseUrl} onChangeText={setBaseUrl} keyboardType="url" />
      <Button title="加载站点与验证码" secondary busy={state.busy.loadGuest || state.busy.loadCaptcha} onPress={() => {
        if (!baseUrl.trim()) {notify('请先填写站点网址。'); return;}
        void run('loadGuest', {baseUrl: baseUrl.trim()}).then(success => {
          if (success) return run('loadCaptcha', {baseUrl: baseUrl.trim()});
        });
      }} />
      <Field label="用户名或邮箱" placeholder="用户名 / 邮箱" value={identifier} onChangeText={setIdentifier} autoComplete="username" />
      <Field label="密码" placeholder="请输入密码" value={password} onChangeText={setPassword} secureTextEntry autoComplete="password" />
      {image && !image.startsWith('data:image/svg') && <Image accessibilityLabel="图形验证码" source={{uri: image}} style={{width: 200, height: 80, backgroundColor: '#FFFFFF', borderRadius: 8}} resizeMode="contain" />}
      {(state.captcha || provider === 'builtin') && <Field label="图形验证码" placeholder="输入图片中的字符" value={captcha} onChangeText={setCaptcha} />}
      {provider && provider !== 'builtin' && provider !== 'none' && <Label size={12} muted>该站点使用网页人机验证。若当前平台未提供挑战窗口，请先在网站完成操作。</Label>}
      <Button title="登录" busy={state.busy.login} onPress={submit} />
      <Button title="打开站点" secondary disabled={!baseUrl.trim()} onPress={() => {void run('openExternal', {url: baseUrl.trim()});}} />
    </>}
  </Card>;
}

export function AccountScreen() {
  const {accountProfileId} = useUi();
  return <FBoardCenter key={accountProfileId} />;
}

export function PlansScreen() {
  const {state, run, notify, navigate, confirm} = useUi();
  const [selected, setSelected] = useState<Record<string, unknown>>();
  const [period, setPeriod] = useState('');
  const [coupon, setCoupon] = useState('');
  const [balance, setBalance] = useState(false);
  const [quoteKey, setQuoteKey] = useState<string>();
  const [requestId, setRequestId] = useState(() => `nodex-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  if (!state.session) return <Login />;
  const payload = {plan_id: selected?.id, period, coupon_code: coupon.trim() || undefined, use_balance: balance, request_id: requestId};
  const currentQuoteKey = `${selected?.id}:${period}:${coupon.trim()}:${balance}`;
  const validQuote = quoteKey === currentQuoteKey && numeric(state.quote?.total_amount) !== undefined;
  return <View style={{gap: 16}}>
    <PageHeading title="购买 / 续费" subtitle="网页付款后返回应用刷新订单和套餐" action={<Button title="刷新" secondary compact busy={state.busy.loadCatalog} onPress={() => {void run('loadCatalog');}} />} />
    {!state.plans.length && <Empty title="暂无可购买套餐" action={<Button title="加载套餐" secondary onPress={() => {void run('loadCatalog');}} />} />}
    {state.plans.map((plan, index) => <Card key={text(plan.id, String(index))}>
      <Label size={18} weight="600">{first(plan, ['name'], '套餐')}</Label><Label size={12} muted>{plainContent(plan.description ?? plan.content)}</Label>
      <Row style={{flexWrap: 'wrap'}}>{planPeriods(plan).map(item => <Chip key={item.key} title={`${item.label} ${money(item.price)}`} selected={selected?.id === plan.id && period === item.key}
        onPress={() => {setSelected(plan); setPeriod(item.key); setRequestId(`nodex-${Date.now()}-${Math.random().toString(36).slice(2)}`);}} />)}</Row>
      {!planPeriods(plan).length && <Label size={12} muted>暂无可选周期</Label>}
    </Card>)}
    {selected && <Card>
      <Label weight="600">{first(selected, ['name'])} · 已选周期 {period}</Label>
      <Field label="优惠码（可选）" value={coupon} onChangeText={setCoupon} placeholder="请输入优惠码" />
      <Chip title={balance ? '使用余额：是' : '使用余额：否'} selected={balance} onPress={() => setBalance(!balance)} />
      <Row style={{flexWrap: 'wrap'}}><Button title="计算金额" secondary busy={state.busy.quoteOrder} onPress={() => {void run('quoteOrder', payload).then(success => {if (success) setQuoteKey(currentQuoteKey);});}} />
        <Button title="创建订单" disabled={!validQuote} busy={state.busy.createOrder} onPress={() => {
          if (!period || selected.id === undefined) {notify('请选择套餐与周期。'); return;}
          confirm('确认创建订单', `${first(selected, ['name'])}，应付 ${money(state.quote?.total_amount)}。${balance ? '本次将使用账户余额。' : ''}`, () => {
            void run('createOrder', payload).then(success => {if (success) {navigate('orders'); void run('loadOrders');}});
          });
        }} /></Row>
      {state.quote && validQuote ? <View style={{gap: 5}}><Label size={12} muted>原价 {money(state.quote.original_amount)} · 优惠 {money(state.quote.discount_amount)}</Label><Label weight="600">应付 {money(state.quote.total_amount)}</Label></View> : <Label size={11} muted>先计算金额，再确认创建订单。</Label>}
    </Card>}
    <Label size={11} muted>购买按钮将打开站点网页。浏览器可能需要单独登录；应用不会把登录令牌放进网址。</Label>
  </View>;
}

export function OrdersScreen() {
  const {state, run} = useUi();
  const waitingForBrowser = useRef(false);
  const appState = useRef(AppState.currentState);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', next => {
      const previous = appState.current;
      appState.current = next;
      // 只在本页确实发起网页支付且回到前台时刷新；不在后台持续轮询或凭回跳判定支付。
      if (next === 'active' && previous !== 'active' && waitingForBrowser.current && state.session) {
        waitingForBrowser.current = false;
        void run('loadOrders').then(success => {if (success) void run('loadAccount');});
      }
    });
    return () => subscription.remove();
  }, [run, state.session?.baseUrl]);
  if (!state.session) return <Login />;
  return <View style={{gap: 16}}>
    <PageHeading title="我的订单" action={<Button title="刷新" secondary compact busy={state.busy.loadOrders} onPress={() => {void run('loadOrders'); void run('loadAccount');}} />} />
    {!state.orders.length && <Empty title="暂无订单" />}
    {state.orders.map((order, index) => <Card key={first(order, ['id', 'trade_no'], String(index))}>
      <Row style={{justifyContent: 'space-between'}}><Label weight="600">{first(order, ['plan_name', 'name'], '套餐订单')}</Label><Label size={12} muted>{text(order.status_name, orderStatus(order.status))}</Label></Row>
      <Label size={12} muted>订单号 {first(order, ['order_no', 'trade_no', 'id'])}</Label>
      <Label size={20} weight="600">{money(order.total_amount ?? order.amount)}</Label>
      <Label size={11} muted>{date(order.created_at)}</Label>
      <Button title="在网页查看 / 支付" secondary busy={state.busy.payOrder} onPress={() => {
        waitingForBrowser.current = true;
        void run('payOrder', {id: order.id ?? order.trade_no}).then(success => {if (!success) waitingForBrowser.current = false;});
      }} />
    </Card>)}
    <Label size={11} muted>付款完成后点击刷新确认结果，不以网页回跳判定支付成功。</Label>
  </View>;
}
