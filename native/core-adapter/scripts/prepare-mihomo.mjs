import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {addRuntimePatches} from './mihomo-runtime.mjs';

const adapter = fileURLToPath(new URL('../', import.meta.url));
const cache = resolve(adapter, '../../.cache');
// 直接引用上游包内类型的片段以 .go.in 保存，仅在校验后的模块副本中作为 Go 源码编译。
async function loadAdditions(module, files) {
  return Promise.all(files.map(async file => [
    file.replace(/\.go\.in$/, '.go'),
    (await readFile(join(adapter, 'patches', module, file), 'utf8')).replaceAll('\r\n', '\n'),
  ]));
}
const additions = await loadAdditions('mihomo', [
  'adapter/nodex_group_connections.go',
  'adapter/outbound/nodex_direct_ip.go.in',
  'adapter/provider/nodex_health.go.in',
  'component/resolver/nodex_runtime.go.in',
  'dns/nodex_system.go.in',
  'dns/nodex_hosts.go.in',
  'transport/anytls/session/nodex_reuse.go.in',
  'transport/anytls/session/nodex_recovery.go.in',
  'transport/anytls/session/nodex_reuse_test.go.in',
  'tunnel/nodex_hosts.go.in',
  'tunnel/nodex_udp_routes.go.in',
  'tunnel/nodex_runtime.go.in',
  'tunnel/statistic/nodex_udp_release.go',
  'tunnel/statistic/nodex_traffic.go.in',
]);

// 单次替换的匹配位置必须唯一，缺失或重复时中止。
const patches = [
  // 在最终命中 DIRECT 后核对字面量，不提前截断可经远端代理访问的 IPv6 目标。
  ['adapter/outbound/direct.go', 'f91eaec0e507227a88bdab1de05dd4f2ef0b9f92d5c0f3949897c65dee912ea3', [
    ['opts := d.DialOptions()', 'prefer, err := d.nodexDirectFamily(metadata)\n\tif err != nil {\n\t\treturn nil, err\n\t}\n\topts := d.DialOptions()\n\tif prefer == C.IPv4Only && d.prefer != C.IPv4Only {\n\t\topts = append(opts, dialer.WithOnlySingleStack(true))\n\t}'],
    // UDP 已解析的地址可能来自旧的双栈配置。有域名时仍交给原直连解析器重新选择 IPv4。
    ['if (!metadata.Resolved() || resolver.DirectHostResolver != resolver.DefaultResolver)',
      'prefer, err := d.nodexDirectFamily(metadata)\n\tif err != nil {\n\t\treturn err\n\t}\n\tstaleIPv6 := prefer == C.IPv4Only && metadata.DstIP.Unmap().Is6()\n\tif (staleIPv6 || !metadata.Resolved() || resolver.DirectHostResolver != resolver.DefaultResolver)'],
    ['resolveIPWithResolver(ctx, metadata.Host, d.prefer,', 'resolveIPWithResolver(ctx, metadata.Host, prefer,'],
  ]],
  ['listener/sing_tun/server_windows.go', '9e4604f9691915bb7968097b73c945f64136398c92e0c34c12bbd4c43f17863c', [
    ['maxRetry := 3', 'if log.Level() == log.DEBUG {\n\t\toptions.Logger = log.SingLogger\n\t}\n\tmaxRetry := 3'],
  ]],
  // 手动 DNS 请求可跨越订阅热更新，配置预解析也会临时写入 IPv6 开关。
  // IPv6 开关使用原子读写，网络请求期间不持有配置锁。
  ['component/resolver/resolver.go', 'b3c418fa65fce62a71a73bad7544831d0ca6b7b470a7b809825124a84f8bc9f3', [
    ['"github.com/metacubex/mihomo/common/utils"', '"github.com/metacubex/mihomo/common/atomic"\n\t"github.com/metacubex/mihomo/common/utils"'],
    ['DisableIPv6 = true', 'DisableIPv6 = atomic.NewBool(true)'],
    ...['\n\tif ', '\n\t\tif ', '} else if '].map(prefix => [prefix + 'DisableIPv6 {', prefix + 'DisableIPv6.Load() {']),
  ]],
  ['hub/route/configs.go', '3883b84b729ec0e864ecff724f1059d6f81ba58e78d0b944e7e647851244a222', [
    ['resolver.DisableIPv6 = !*general.IPv6', 'resolver.DisableIPv6.Store(!*general.IPv6)'],
  ]],
  // system 查询和日志共用宿主按物理链路发布的快照，避免重复读取系统文件。
  ['dns/system.go', 'edf5b728fd6e427c72a93807d5670ff6c26c20bf79d85c58cfdc42e42cfe9f2b', [
    ['dnsClients, err := c.getDnsClients()', `if s := nodexSystem.Load(); s != nil {
		if s.reason != nil {
			return nil, s.reason
		}
		msg, _, err = batchExchange(ctx, s.clients, m)
		return
	}
	dnsClients, err := c.getDnsClients()`],
    ['dnsClients, _ := c.getDnsClients()', `if nodexSystem.Load() != nil {
		return "system"
	}
	dnsClients, _ := c.getDnsClients()`],
  ]],
  ['dns/system_windows.go', '0bf3b5c786e62c409d16e4df0ce3876df7fe7600d5401b87dadd0ef12050f56f', [
    ['func dnsReadConfig()', 'func NodexWindowsDNSServers() ([]string, error) { return dnsReadConfig() }\n\nfunc dnsReadConfig()'],
  ]],
  // 保留动态反查表和 Fake IP 池，只在使用静态反查时核对当前 hosts。
  ['dns/enhancer.go', '98c694b037a8d62605f79a417e406b55d372aa7cf331a68892298df1a8fdfb79', [
    ['"github.com/metacubex/mihomo/component/fakeip"', '"github.com/metacubex/mihomo/component/fakeip"\n\t"github.com/metacubex/mihomo/component/resolver"'],
    ['*lru.LruCache[netip.Addr, string]', '*lru.LruCache[netip.Addr, nodexMappedHost]\n\tnodexHosts           resolver.Hosts'],
    ['useHosts: cfg.UseHosts,', 'useHosts: cfg.UseHosts,\n\t\tnodexHosts: resolver.DefaultHosts,'],
    ['lru.WithSize[netip.Addr, string](4096)', 'lru.WithSize[netip.Addr, nodexMappedHost](4096)'],
    ['h.mapping.Set(ip, host)', 'h.mapping.Set(ip, nodexMappedHost{name: host})'],
    ['if host, existed := h.mapping.Get(ip); existed {\n\t\t\treturn host, true', 'if host, existed := h.mapping.Get(ip); existed {\n\t\t\treturn h.nodexMappedName(ip, host)'],
  ]],
  // hosts 在普通 resolver 之前应答，需遵循与普通查询相同的 AAAA 开关。
  ['dns/middleware.go', '1a5441041b42f7298fe75267839d3979e85ebd9c418adfc75b4e83d29565afff', [
    ['func withHosts(mapping *lru.LruCache[netip.Addr, string]) middleware {', 'func withHosts(mapper *ResolverEnhancer) middleware {\n\tmapping := mapper.mapping'],
    ['resolver.DefaultHosts.Search(host,', 'mapper.nodexHosts.Search(host,'],
    ['withHosts(mapper.mapping)', 'withHosts(mapper)'],
    ['handleIPs := func() {', 'handleIPs := func() {\n\t\t\t\thost := nodexMappedHost{name: host, static: true}'],
    ['case D.TypeAAAA:\n\t\t\t\thandleIPs()', 'case D.TypeAAAA:\n\t\t\t\tif mapper.ipv6 {\n\t\t\t\t\thandleIPs()\n\t\t\t\t}'],
    ['func withMapping(mapping *lru.LruCache[netip.Addr, string])', 'func withMapping(mapping *lru.LruCache[netip.Addr, nodexMappedHost])'],
    ['mapping.SetWithExpire(ip, host,', 'mapping.SetWithExpire(ip, nodexMappedHost{name: host},'],
  ]],
  ['dns/util.go', '24831a2b5e10fe3b8d074d537a1512025adc298968b3afa6bdef0ac3e10bae6e', [
    ['c.GetWithExpire(q.String())', 'c.GetWithExpire(nodexDNSKey(q.String()))'],
    ['func putMsgToCache(c dnsCache,', 'func putMsgToCache(c dnsCache, key string,'],
    ['c.SetWithExpire(q.String(), msg,', 'c.SetWithExpire(key, msg,'],
    // 固定应答优先检查完再启动并发请求，避免旁路发包。上游模块的 Go 语言版本
    // 仍使用共享循环变量，因此 i 和 client 都要为每个 goroutine 单独捕获。
    ['\t\tclient := client // shadow define client to ensure the value captured by the closure will not be changed in the next loop',
      '\t}\n\tfailures := make([]error, len(clients))\n\tfor i, client := range clients {\n\t\ti, client := i, client'],
    ['fast.Go(func() (*D.Msg, error) {', 'fast.Go(func() (answer *D.Msg, failure error) {\n\t\t\tdefer func() { failures[i] = failure }()'],
    // rcode 在循环中已经单独返回，异步任务不能读取正在被赋值的具名返回值 cache。
    ['else if cache && (m.Rcode == D.RcodeServerFailure || m.Rcode == D.RcodeRefused)', 'else if m.Rcode == D.RcodeServerFailure || m.Rcode == D.RcodeRefused'],
    [`err = errors.New("all DNS requests failed")
		if fErr := fast.Error(); fErr != nil {
			err = fmt.Errorf("%w, first error: %w", err, fErr)
		}`, 'err = nodexDNSFailures(clients, failures)'],
  ]],
  ['dns/resolver.go', '0c220bd20dd760abe2586ec79e9cc6d0af1949e263b0c5d205fafbd50ae24912', [
    ['if !open && err != nil {\n\t\t\treturn nil, resolver.ErrIPNotFound', 'if !open && err != nil {\n\t\t\treturn nil, errors.Join(resolver.ErrIPNotFound, err)'],
    ['retryNum := 0', 'key := nodexDNSKey(q.String())\n\tretryNum := 0'],
    ['putMsgToCache(r.cache, q, result)', 'putMsgToCache(r.cache, key, q, result)'],
    ...['ch := ', '\n\t\t\t\t\t', '\n\t\t'].map(prefix => [prefix + 'r.group.DoChan(q.String(), fn)', prefix + 'r.group.DoChan(key, fn)']),
    ['res = <-fallbackMsg\n\tmsg, err = res.Msg, res.Error', 'primaryErr := res.Error\n\tres = <-fallbackMsg\n\tmsg, err = res.Msg, res.Error\n\tif err != nil && primaryErr != nil {\n\t\terr = errors.Join(primaryErr, err)\n\t}'],
  ]],
  // tracker 内的 manager 保留原接口，仅对开启流量统计的 TCP/UDP 连接同步汇总明细。
  ['tunnel/statistic/tracker.go', '80e8cc0df115c35a62baea5aec4c3ad4a28c1cf9c47c52a78e76523520c83a6f', [
    ...['tcpTracker', 'udpTracker'].flatMap((kind, i) => {
      const field = i ? 'C.PacketConn' : 'C.Conn';
      const declaration = `type ${kind} struct {\n\t${field} \`json:"-"\`\n\t*TrackerInfo\n\tmanager `;
      const signature = `pushToManager bool) *${kind} {`;
      const assign = i ? 'manager:    manager,' : 'manager: manager,';
      const receiver = i ? 'ut' : 't';
      const initial = `\tif pushToManager {
		if uploadTotal > 0 {
			manager.PushUploaded(uploadTotal)
		}
		if downloadTotal > 0 {
			manager.PushDownloaded(downloadTotal)
		}
	}

	if rule != nil {
		${receiver}.TrackerInfo.Rule`;
      return [
        [declaration + '*Manager', declaration + 'nodexManager'],
        [signature, `pushToManager bool, counters ...NodexCount) *${kind} {`],
        [assign, assign.replace('manager,', 'nodexMeter(manager, counters),')],
        [initial, initial.replaceAll('manager.Push', `${receiver}.manager.Push`)],
      ];
    }),
  ]],
  // net.Conn 允许读、写与关闭并行。sync.Once 只串行化关闭者，读取错误原因
  // 也必须同步。不能用同一把锁包住阻塞的网络读写，否则 Close 无法解除阻塞。
  ['transport/anytls/session/stream.go', 'afdb9642846ca669c584b9b317bf4210074cce933db8ed74f02373933630c6e3', [
    ['\t"github.com/metacubex/mihomo/transport/anytls/pipe"', '\t"github.com/metacubex/mihomo/common/atomic"\n\t"github.com/metacubex/mihomo/transport/anytls/pipe"'],
    ['dieErr  error', 'dieErr  atomic.TypedValue[error]\n\twatch   nodexStreamWatch'],
    ['n, err = s.pipeR.Read(b)', 'n, err = s.pipeR.Read(b)\n\tif err == os.ErrDeadlineExceeded {\n\t\ts.watch.readTimeout.Store(true)\n\t} else if n > 0 && s.watch.readTimeout.Load() {\n\t\ts.watch.readTimeout.Store(false)\n\t}'],
    // 底层帧可能只写出了一部分，继续在同一会话上发包会破坏帧边界。
    ['n, err = s.sess.writeDataFrame(s.id, b)', 'n, err = s.sess.writeDataFrame(s.id, b)\n\tif err != nil && s.sess.isClient {\n\t\t_ = s.sess.Close()\n\t}'],
    ['if once {\n\t\tif s.dieHook', 'if once {\n\t\ts.nodexFinishStream(false)\n\t\tif s.dieHook'],
    ['err := s.sess.streamClosed(s.id)', 's.nodexFinishStream(true)\n\t\terr := s.sess.streamClosed(s.id)'],
    // dieOnce 确保流只关闭一次。并发 Close 可能在 FIN 写入完成或会话归还连接池前到达。
    // 仅公开的 Close 等待 FIN。Session.Close 持有 streamLock，内部关闭流程不等待 FIN。
    ['dieHook func()', 'dieHook func()\n\trecycleDone chan struct{}'],
    ['return s.closeWithError(io.ErrClosedPipe)', `err := s.closeWithError(io.ErrClosedPipe)
	if s.recycleDone != nil {
		select {
		case <-s.recycleDone:
		case <-s.sess.die:
			// 整个会话已终止，不能复用，无需再等写操作退出。
		}
	}
	return err`],
    ['s.dieHook()\n\t\t\ts.dieHook = nil', 'defer close(s.recycleDone)\n\t\t\ts.dieHook()\n\t\t\ts.dieHook = nil', 2],
    ['if n == 0 && s.dieErr != nil {\n\t\terr = s.dieErr', 'if closed := s.dieErr.Load(); n == 0 && closed != nil {\n\t\terr = closed'],
    ['if s.dieErr != nil {\n\t\treturn 0, s.dieErr', 'if closed := s.dieErr.Load(); closed != nil {\n\t\treturn 0, closed'],
    ['s.dieErr = net.ErrClosed', 's.dieErr.Store(net.ErrClosed)'],
    ['s.dieErr = err', 's.dieErr.Store(err)'],
    ['return s.dieErr', 'return s.dieErr.Load()'],
    ['if once && err != nil && s.sess.peerVersion >= 2', 'if once && err != nil && s.sess.peerVersion.Load() >= 2'],
    ['if once && s.sess.peerVersion >= 2', 'if once && s.sess.peerVersion.Load() >= 2'],
  ]],
  // 旧流关闭后会立即复用同一会话。先注册回收钩子再向接收协程发布流，
  // 避免远端 FIN 与发送端补写钩子并发。握手状态同样在收发协程间原子传递。
  ['transport/anytls/session/session.go', '8ccb363bbce8f0a1d6411ee77b63e89b15eebca350835e3ec98de6392f1e842c', [
    ['func (s *Session) OpenStream() (*Stream, error) {', `func (s *Session) OpenStream() (*Stream, error) {
	return s.openStream(nil)
}

func (s *Session) openStream(onClose func()) (*Stream, error) {`],
    ['\t\ts.streams[sid] = stream\n\t\treturn stream, nil', `		if onClose != nil {
			stream.recycleDone = make(chan struct{})
			stream.dieHook = onClose
		}
		s.streams[sid] = stream
		return stream, nil`],
    ['peerVersion byte', 'peerVersion atomic.Uint32'],
    // 确认和超时归属于流。旧流已关闭后，迟到的确认不会解除新流的保护。
    ['synDone     func()\n\tsynDoneLock sync.Mutex', 'reuse nodexSessionHealth'],
    [`	if sid >= 2 && s.peerVersion >= 2 {
		s.synDoneLock.Lock()
		if s.synDone != nil {
			s.synDone()
		}
		s.synDone = util.NewDeadlineWatcher(time.Second*3, func() {
			s.Close()
		})
		s.synDoneLock.Unlock()
	}

	if _, err := s.writeControlFrame(newFrame(cmdSYN, sid)); err != nil {`, '\tif _, err := s.writeControlFrame(newFrame(cmdSYN, sid)); err != nil {'],
    ['s.streams[sid] = stream\n\t\treturn stream, nil', 'stream.nodexWatchStream()\n\t\ts.streams[sid] = stream\n\t\treturn stream, nil'],
    [`				s.synDoneLock.Lock()
				if s.synDone != nil {
					s.synDone()
					s.synDone = nil
				}
				s.synDoneLock.Unlock()`, '\t\t\t\tif hdr.Length() == 0 {\n\t\t\t\t\ts.nodexConfirmStream(sid)\n\t\t\t\t}'],
    ['stream.closeWithError(fmt.Errorf("remote: %s", string(buffer)))', 'stream.nodexConfirm(nodexConfirmed)\n\t\t\t\t\t\tstream.closeWithError(fmt.Errorf("remote: %s", string(buffer)))'],
    ['stream.pipeW.Write(buffer)', 'stream.nodexReceivedData()\n\t\t\t\t\t\t\tstream.pipeW.Write(buffer)'],
    ['// Active keepalive checking is not implemented yet\n\t\t\t\tbreak', 's.nodexHeartResponse(sid)'],
    ['s.peerVersion = byte(v)\n\t\t\t\t\t\t\t// send cmdServerSettings', 's.peerVersion.Store(uint32(byte(v)))\n\t\t\t\t\t\t\t// send cmdServerSettings'],
    ['s.peerVersion = byte(v)\n\t\t\t\t\t\t}', 's.peerVersion.Store(uint32(byte(v)))\n\t\t\t\t\t\t}'],
    ['buffering      bool', 'buffering      atomic.Bool'],
    ['s.buffering = true', 's.buffering.Store(true)'],
    ['s.buffering = false', 's.buffering.Store(false)'],
    ['if s.buffering {', 'if s.buffering.Load() {'],
  ]],
  ['transport/anytls/session/client.go', '36a5762bcd3359c7795afca06a777126d0bc5decde3f686f1ee62be404ed1b31', [
    ['sessionCounter atomic.Uint64', 'sessionCounter atomic.Uint64\n\trecovery nodexRecovery'],
    // 未确认流与普通空闲会话分别排序。保留最小空闲数时更新的 idleSince 不作为最近通信时间。
    ['"math"\n\t"net"', '"net"'],
    [`				c.idleSessionLock.Lock()
				session.idleSince = time.Now()
				c.idleSession.Insert(math.MaxUint64-session.seq, session)
				c.idleSessionLock.Unlock()`, '\t\t\t\tc.nodexPark(session, time.Now())'],
    ['c.idleSession.Remove(math.MaxUint64 - session.seq)', 'c.idleSession.Remove(session.reuse.key)'],
    // 关闭与建连并发时，停机快照之外的晚到连接不能重新登记。
    ['c.sessions[session.seq] = session', 'if c.die.Err() != nil || ctx.Err() != nil {\n\t\tc.sessionsLock.Unlock()\n\t\t_ = underlying.Close()\n\t\treturn nil, io.ErrClosedPipe\n\t}\n\tc.sessions[session.seq] = session'],
    [`	select {
	case <-c.die.Done():
		return nil, io.ErrClosedPipe
	default:
	}

	var session *Session
	var stream *Stream
	var err error

	if !c.disableReuse {
		session = c.getIdleSession()
	}
	if session == nil {
		session, err = c.createSession(ctx)
	}
	if session == nil {
		return nil, fmt.Errorf("failed to create session: %w", err)
	}`, `	return c.NodexCreateStream(ctx, nil)
}

func (c *Client) nodexAttach(session *Session, stop func() bool) (*Stream, error) {
	var stream *Stream
	var err error`],
    ['if !c.idleSession.IsEmpty() {', 'for !c.idleSession.IsEmpty() {'],
    ['c.idleSession.Remove(it.Key())', `c.idleSession.Remove(it.Key())
		if !idle.IsClosed() {
			break
		}
		idle = nil`],
    [`	stream, err = session.OpenStream()
	if err != nil {
		session.Close()
		return nil, fmt.Errorf("failed to create stream: %w", err)
	}

	stream.dieHook = func() {`, '\tonStreamClosed := func() {\n\t\tif !stop() {\n\t\t\treturn\n\t\t}'],
    ['\treturn stream, nil', `	stream, err = session.openStream(onStreamClosed)
	if err != nil {
		session.Close()
		return nil, fmt.Errorf("failed to create stream: %w", err)
	}
	return stream, nil`],
  ]],
  ['transport/anytls/client.go', 'd072ac3bfb395558bb60d6d40ca836fb218ae88a09f32101888489c0d8d3b35f', [
    ['_, err = b.WriteTo(tlsConn)', `stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	_, err = b.WriteTo(tlsConn)
	if !stop() {
		return nil, ctx.Err()
	}`],
    [`	conn, err := c.sessionClient.CreateStream(ctx)
	if err != nil {
		return nil, err
	}
	err = M.SocksaddrSerializer.WriteAddrPort(conn, destination)
	if err != nil {
		conn.Close()
		return nil, err
	}
	return conn, nil`, `	return c.sessionClient.NodexCreateStream(ctx, func(conn net.Conn) error {
		return M.SocksaddrSerializer.WriteAddrPort(conn, destination)
	})`],
  ]],
  // 上游先读 len 再加锁，健康检查写历史时会与快照、自动选路竞争。
  ['common/queue/queue.go', 'dce56d5c8e57c4a5df35c2960ced52ee19b4441864e9908692c3321be84e71de', [
    ['\tif len(q.items) == 0 {\n\t\treturn\n\t}\n\n\tq.lock.Lock()', '\tq.lock.Lock()\n\tif len(q.items) == 0 {\n\t\tq.lock.Unlock()\n\t\treturn\n\t}'],
    ['\tif len(q.items) == 0 {\n\t\treturn\n\t}\n\n\tq.lock.RLock()', '\tq.lock.RLock()\n\tif len(q.items) == 0 {\n\t\tq.lock.RUnlock()\n\t\treturn\n\t}'],
  ]],
  // 重载配置写日志级别时，旧代理的关闭回调可能仍在打印日志。
  ['log/log.go', '5ed821bf17536b7a012506baa1fe00550451c81b7f36e291799234ccdd7940df', [
    ['\t"github.com/metacubex/mihomo/common/observable"', '\t"github.com/metacubex/mihomo/common/atomic"\n\t"github.com/metacubex/mihomo/common/observable"'],
    ['level  = INFO', 'level  = atomic.NewTypedValue(INFO)'],
    ['return level', 'return level.Load()'],
    ['level = newLevel', 'level.Store(newLevel)'],
    ['if data.LogLevel < level {', 'if data.LogLevel < Level() {'],
  ]],
  ['dns/patch_android.go', '415e4721fa87e6066e302777ce95def3df04aad3e45fb072291b0327b614a6ba', [
    ['import (', 'import (\n\t"strings"\n\t"sync/atomic"\n'],
    ['var systemResolver []dnsClient', `// 运行中只交换不可变上游列表，避免物理链路改变时和正在查询的解析器竞争。
var systemResolver atomic.Pointer[[]dnsClient]

func nodexPhysicalDNS() []dnsClient {
	if active := systemResolver.Load(); active != nil {
		return *active
	}
	return nil
}`],
    ['\tif len(addr) == 0 {\n\t\tsystemResolver = nil\n\t}\n\n', '\t// 无可用 DNS 时发布空列表，不先清空旧切片。\n'],
    ['\t\tns = append(ns, NameServer{Addr: d})', `\t\tupstream := NameServer{Addr: d}
		if strings.HasPrefix(d, "[") {
			upstream.ProxyName = "DIRECT"
		}
		ns = append(ns, upstream)`],
    ['systemResolver = transform(ns, nil)', 'clients := transform(ns, nil)\n\tsystemResolver.Store(&clients)'],
    ['return systemResolver, nil', 'return nodexPhysicalDNS(), nil'],
    ['range systemResolver {', 'range nodexPhysicalDNS() {'],
  ]],
  ['adapter/adapter.go', 'fcd940ca12b7167705b79ebac10dc6027fd259b0a49caf95ce76eb9d56c2d338', [
    ['type Proxy struct {\n\tC.ProxyAdapter', 'type Proxy struct {\n\tC.ProxyAdapter\n\t*nodexGroupConnections\n\tnodexDelayRevision atomic.Uint64\n\tNodexNewDelayProbe func() (C.Proxy, func(), error)'],
    ['// DelayHistory implements C.Proxy', `// NodexDelayRevision 在两份延迟历史都写入后递增，包含失败和相同耗时的复测。
func (p *Proxy) NodexDelayRevision() uint64 { return p.nodexDelayRevision.Load() }

// DelayHistory implements C.Proxy`],
    ['\t\t\tstate.history.Pop()\n\t\t}', '\t\t\tstate.history.Pop()\n\t\t}\n\t\tp.nodexDelayRevision.Add(1)'],
    // 手动测速和停核测速共用测量逻辑，活动节点负责写入一次健康记录。
    // 自动组使用配置的 URL、状态码条件和普通连接池执行健康检查。
    ['\tvar satisfied bool\n\n\tdefer func() {', '\treturn p.nodexURLTest(ctx, url, expectedStatus, nil)\n}\n\n' +
      'func (p *Proxy) NodexMeasureDelay(url string, measure func() (uint16, error)) (uint16, error) {\n' +
      '\treturn p.nodexURLTest(context.Background(), url, nil, measure)\n}\n\n' +
      'func (p *Proxy) nodexURLTest(ctx context.Context, url string, expectedStatus utils.IntRanges[uint16], measure func() (uint16, error)) (t uint16, err error) {\n' +
      '\tvar satisfied bool\n\n\tdefer func() {'],
    ['\tunifiedDelay := UnifiedDelay.Load()', '\tif measure != nil {\n\t\tt, err = measure()\n\t\tsatisfied = err == nil\n\t\treturn\n\t}\n\n\tunifiedDelay := UnifiedDelay.Load()'],
    ['\t\tProxyAdapter: adapter,', '\t\tProxyAdapter: adapter,\n\t\tnodexGroupConnections: newNodexGroupConnections(adapter),'],
    ['\tconn, err := p.ProxyAdapter.DialContext(ctx, metadata)\n\treturn conn, err', `	if p.nodexGroupConnections != nil {
		return p.dialTCP(ctx, metadata, p.ProxyAdapter)
	}
	return p.ProxyAdapter.DialContext(ctx, metadata)`],
    ['\tpc, err := p.ProxyAdapter.ListenPacketContext(ctx, metadata)\n\treturn pc, err', `	if p.nodexGroupConnections != nil {
		return p.dialUDP(ctx, metadata, p.ProxyAdapter)
	}
	return p.ProxyAdapter.ListenPacketContext(ctx, metadata)`],
  ]],
  ['adapter/provider/healthcheck.go', 'b3108ef1530c2bb28ff75928c64dc7150e68e2bb38f4f82e110ebdaff1801c64', [
    ['_, _ = p.URLTest(ctx, url, expectedStatus)', 'nodexHealthTest(ctx, p, url, expectedStatus, hc.timeout)'],
  ]],
  ['adapter/provider/provider.go', '69cb24313f68cc457c5f4e45ecab0d1355c1f5d22e3e2ec0559a7d753ee1672f', [
  ['type ProxySchema struct {', `// NodexPrepareProviderProxy 在成员正式发布前接入宿主的入口拨号与协议重试。
var NodexPrepareProviderProxy func(C.Proxy, map[string]any, C.Tunnel) error

type ProxySchema struct {`],
  ['\t\t\t\tproxiesSet[name] = struct{}{}', `\t\t\t\tif NodexPrepareProviderProxy != nil {
\t\t\t\t\tif err := NodexPrepareProviderProxy(proxy, mapping, tunnel); err != nil {
\t\t\t\t\t\t_ = proxy.Close()
\t\t\t\t\t\treturn nil, fmt.Errorf("proxy %d entry dialer: %w", idx, err)
\t\t\t\t\t}
\t\t\t\t}
\t\t\t\tproxiesSet[name] = struct{}{}`],
  ]],
  ['adapter/outboundgroup/groupbase.go', '4f073f75e1deaff8468458adecaaf674e720200f5c056967e5ee7f9dee25fc38', [
    ['func (gb *GroupBase) GetProxies(touch bool) []C.Proxy {', `func (gb *GroupBase) GetProxies(touch bool) []C.Proxy {
	if proxies := gb.groupMembers(touch); len(proxies) != 0 {
		return proxies
	}
	return []C.Proxy{gb.EmptyFallback()}
}

// NodexMembers returns the direct members without the empty group's dial fallback.
func (gb *GroupBase) NodexMembers() []C.Proxy { return gb.groupMembers(false) }

func (gb *GroupBase) groupMembers(touch bool) []C.Proxy {`],
    ['if slices.Equal(providerVersions, gb.providerVersions) {', 'if gb.providerProxies != nil && slices.Equal(providerVersions, gb.providerVersions) {'],
    ['if len(proxies) == 0 {\n\t\treturn []C.Proxy{gb.EmptyFallback()}\n\t}', 'if len(proxies) == 0 {\n\t\treturn nil\n\t}'],
  ]],
  ['adapter/outboundgroup/parser.go', 'd1e2b899250b7e2fe28895e8e95e5e463e77ba04e876a7cd3b37c8db348ca759', [
    ['\t\tif len(groupOption.Proxies) == 0 && len(groupOption.Use) == 0 {\n\t\t\tgroupOption.Proxies = []string{groupOption.EmptyFallback}\n\t\t}\n', '\t\t// GroupBase will dial EmptyFallback when expansion yields no member.\n'],
    ['if len(groupOption.Proxies) == 0 && len(groupOption.Use) == 0 {', 'if len(groupOption.Proxies) == 0 && len(groupOption.Use) == 0 && !groupOption.IncludeAllProxies {'],
  ]],
  ['adapter/outboundgroup/selector.go', 'db50ca838305e1fef4cad4b1d2a070b7043af6a61ef1192bf5516cb9553b6019', [
    ['\tC "github.com/metacubex/mihomo/constant"', '\t"github.com/metacubex/mihomo/common/atomic"\n\tC "github.com/metacubex/mihomo/constant"'],
    ['selected   string', 'selected   atomic.TypedValue[string]'],
    ['\t\t\ts.selected = name', '\t\t\ts.selected.Store(name)'],
    ['\n\ts.selected = name', '\n\ts.selected.Store(name)'],
    ['\tproxies := s.GetProxies(touch)\n\tfor', '\tproxies := s.GetProxies(touch)\n\tselected := s.selected.Load()\n\tfor'],
    ['proxy.Name() == s.selected {', 'proxy.Name() == selected {'],
    ['selected:   selectorOption.DefaultSelected,', 'selected:   atomic.NewTypedValue(selectorOption.DefaultSelected),'],
    ['func (s *Selector) Set(name string) error {', `// NodexSelected exposes the explicit choice, without resolving an empty or stale choice.
func (s *Selector) NodexSelected() string { return s.selected.Load() }

func (s *Selector) Set(name string) error {`],
  ]],
  ['adapter/outboundgroup/fallback.go', '3e9861bdcce02cdc1bfa923c4a402dafce3401542c3d76071c3cfb54b725d7ee', [
    ['\t"github.com/metacubex/mihomo/common/callback"', '\t"github.com/metacubex/mihomo/common/atomic"\n\t"github.com/metacubex/mihomo/common/callback"'],
    ['selected       string', 'selected       atomic.TypedValue[string]'],
    ['func (f *Fallback) Now() string {', `// NodexFixed 读取手动选择，供客户端区分固定出口和当前可用出口。
func (f *Fallback) NodexFixed() string { return f.selected.Load() }

func (f *Fallback) Now() string {`],
    ['"fixed":          f.selected,', '"fixed":          f.NodexFixed(),'],
    [`	for _, proxy := range proxies {
		if len(f.selected) == 0 {
			if proxy.AliveForTestUrl(f.testUrl) {
				return proxy
			}
		} else {
			if proxy.Name() == f.selected {
				if proxy.AliveForTestUrl(f.testUrl) {
					return proxy
				} else {
					f.selected = ""
				}
			}
		}
	}`, `	if selected := f.selected.Load(); selected != "" {
		for _, proxy := range proxies {
			if proxy.Name() == selected && proxy.AliveForTestUrl(f.testUrl) {
				return proxy
			}
		}
		// 失效后从第一项重新找可用出口，避免跳过排在固定项前面的节点。
		// 拨号可并发，清除旧固定项时不能覆盖用户刚选的出口。
		f.selected.CompareAndSwap(selected, "")
	}
	for _, proxy := range proxies {
		if proxy.AliveForTestUrl(f.testUrl) {
			return proxy
		}
	}`],
    ['\tf.selected = name\n\tif !p.AliveForTestUrl', `	f.NodexRetest(p)
	f.selected.Store(name)
	return nil
}

// NodexRetest 仅复测，不切换。宿主在网络请求结束后重新校验配置、组和目标对象。
func (f *Fallback) NodexRetest(p C.Proxy) {
	if !p.AliveForTestUrl`],
    ['\t\t_, _ = p.URLTest(ctx, f.testUrl, expectedStatus)\n\t}\n\n\treturn nil\n}', '\t\t_, _ = p.URLTest(ctx, f.testUrl, expectedStatus)\n\t}\n}'],
    ['\tf.selected = name\n}', '\tf.selected.Store(name)\n}'],
  ]],
  ['adapter/outboundgroup/urltest.go', '6d58af720ff6bcb368b2d43253a784865fd040d6871598cd2cc7eb8237083565', [
    ['\t"github.com/metacubex/mihomo/common/callback"', '\t"github.com/metacubex/mihomo/common/atomic"\n\t"github.com/metacubex/mihomo/common/callback"'],
    ['selected       string', 'selected       atomic.TypedValue[string]'],
    ['func (u *URLTest) Now() string {', `// NodexFixed 读取手动选择，供客户端区分固定出口和当前可用出口。
func (u *URLTest) NodexFixed() string { return u.selected.Load() }

func (u *URLTest) Now() string {`],
    ['\tu.selected = name', '\tu.selected.Store(name)'],
    ['if u.selected != "" {', 'if selected := u.selected.Load(); selected != "" {'],
    ['proxy.Name() == u.selected {', 'proxy.Name() == selected {'],
    ['"fixed":          u.selected,', '"fixed":          u.NodexFixed(),'],
  ]],
  ['config/config.go', '2695ca786a26d939082d28b1aa96b287f90fc3172fb0060561ab7811452c722b', [
    ['\tslices.Sort(AllProxies)\n', '\t// Keep the subscription declaration order for include-all-proxies.\n'],
  ]],
  ['hub/executor/executor.go', 'a5a19f24a2d163c2ac0887b13077eadfc0328c51427fa7f809c2301733326c7d', [
    ['!resolver.DisableIPv6,', '!resolver.DisableIPv6.Load(),'],
    ['resolver.DisableIPv6 = !general.IPv6', 'resolver.DisableIPv6.Store(!general.IPv6)'],
    ['func ApplyConfig(cfg *config.Config, force bool) {', `func ApplyConfig(cfg *config.Config, force bool) {
	_ = applyConfig(cfg, force, nil)
}

// NodexApplyConfig 在开放业务流量前允许宿主核验 provider 与完成选择，且保留宿主持有的监听。
// 校验失败时保持 Inner 状态，调用方用同一执行器恢复原配置。
func NodexApplyConfig(cfg *config.Config, beforeResume func() error) error {
	return applyConfig(cfg, false, beforeResume)
}

func applyConfig(cfg *config.Config, force bool, beforeResume func() error) error {`],
    ['\truntime.GC()\n\ttunnel.OnRunning()', `	if beforeResume != nil {
		if err := beforeResume(); err != nil {
			return err
		}
	}
	runtime.GC()
	tunnel.OnRunning()`],
    ['\tresolver.ResetConnection()\n}', '\tresolver.ResetConnection()\n\treturn nil\n}'],
  ]],
  ['component/sniffer/dispatcher.go', '578d85345e733aa2863de588570f913cf63cba5e48ace54723e0640785b680b7', [
    ['// UDPSniff is called', `// NodexMaySniffUDP 只判断是否需要隔离嗅探上下文，不消费报文。
func (sd *Dispatcher) NodexMaySniffUDP(metadata *C.Metadata) bool {
	if sd.Enable() && sd.shouldOverride(metadata) {
		for _, current := range sd.sniffers {
			if current.supportsNetwork(C.UDP) && current.SupportPort(metadata.DstPort) {
				return true
			}
		}
	}
	return false
}

// UDPSniff is called`],
  ]],
  ['tunnel/tunnel.go', '9248f1e12b2db0abd17babcaf82a0b8333d76f44021ecabc62a41bd3c0b87771', [
    ['func shouldStopRetry(err error) bool {', `func shouldStopRetry(err error) bool {
	var exhausted interface{ NodexAnyTLSRetryExhausted() }
	if errors.As(err, &exhausted) {
		return true
	}`],
    ['// redir-host should lookup the hosts\n\t\t\t\tmetadata.DstIP, _ = node.RandIP()', '// redir-host should lookup the hosts\n\t\t\t\tmetadata.DstIP = nodexHostIP(node, metadata.DstIP)'],
    ['metadata.DstIP, _ = node.RandIP()\n\t\tresolved = true', 'metadata.DstIP = nodexHostIP(node, metadata.DstIP)\n\t\tresolved = true'],
    ['if dstIp, _ := node.RandIP();', 'if dstIp := nodexHostIP(node, metadata.DstIP);'],
    ["\tmode = Rule", `	mode        = atomic.NewPointer(newOutboundMode(Rule))
	modeMux     sync.RWMutex // 同步模式发布、UDP 映射创建和连接登记。
	modeUDPDone sync.Map     // 记录已登记 UDP 的 NAT 释放状态。`],
    [`// Mode return current mode
func Mode() TunnelMode {
	return mode
}

// SetMode change the mode of tunnel
func SetMode(m TunnelMode) {
	mode = m
}`, `type outboundMode struct {
	value      TunnelMode
	ctx        context.Context
	cancel     context.CancelFunc
	pendingUDP sync.Map // 尚在嗅探、解析或拨号的 UDP 映射。
}

type udpModeSetup struct {
	sender C.PacketSender
	done   chan struct{}
	ctx    context.Context
	cancel context.CancelFunc
}

func newOutboundMode(value TunnelMode) *outboundMode {
	ctx, cancel := context.WithCancel(context.Background())
	return &outboundMode{value: value, ctx: ctx, cancel: cancel}
}

func (mode *outboundMode) contextFor(metadata *C.Metadata) context.Context {
	if followsRouteMode(metadata) {
		return mode.ctx
	}
	return context.Background()
}

// Mode return current mode.
func Mode() TunnelMode {
	return mode.Load().value
}

// SetMode is used during initial configuration and ordinary reloads.
func SetMode(m TunnelMode) {
	modeMux.Lock()
	defer modeMux.Unlock()
	setModeLocked(m)
}

func setModeLocked(m TunnelMode) *outboundMode {
	previous := mode.Load()
	if previous.value == m {
		return nil
	}
	// 每次模式变化创建新的身份，快速切换后回到相同模式也能识别旧拨号。
	nodexUDPEpoch.Add(1)
	mode.Store(newOutboundMode(m))
	previous.cancel()
	return previous
}

func followsRouteMode(metadata *C.Metadata) bool {
	return metadata != nil && metadata.Type != C.INNER && metadata.SpecialProxy == ""
}

// NodexBeginSwitchMode 先发布新模式，再由调用方在控制锁外关闭旧连接并等待 UDP 映射释放。
// 在同一锁内发布新模式并取得旧连接，不能误关闭已按新模式登记的连接。
func NodexBeginSwitchMode(m TunnelMode, onRetire func(*statistic.TrackerInfo)) func() {
	modeMux.Lock()
	previous := setModeLocked(m)
	if previous == nil {
		modeMux.Unlock()
		return nil
	}
	var connections []statistic.Tracker
	statistic.DefaultManager.Range(func(tracker statistic.Tracker) bool {
		if info := tracker.Info(); info != nil && followsRouteMode(info.Metadata) {
			connections = append(connections, tracker)
		}
		return true
	})
	var setups []*udpModeSetup
	previous.pendingUDP.Range(func(key, _ any) bool {
		setups = append(setups, key.(*udpModeSetup))
		return true
	})
	modeMux.Unlock()

	return func() { retireModeConnections(setups, connections, onRetire) }
}

func retireModeConnections(setups []*udpModeSetup, connections []statistic.Tracker, onRetire func(*statistic.TrackerInfo)) {
	var waitForNAT []<-chan struct{}
	for _, setup := range setups {
		// 取消拨号的同时唤醒等待 QUIC 分片的嗅探器。
		setup.cancel()
		setup.sender.Close()
		waitForNAT = append(waitForNAT, setup.done)
	}
	for _, tracker := range connections {
		onRetire(tracker.Info())
		_ = tracker.Close()
		if done, ok := modeUDPDone.Load(tracker); ok {
			waitForNAT = append(waitForNAT, done.(chan struct{}))
		}
	}
	statistic.NodexWaitForUDPRelease(waitForNAT)
}`],
    // 只有命中需要解析的 IP 规则时才建立连接级 DNS 上下文，调用方继续使用原模式的取消信号。
    ["func resolveMetadata(metadata *C.Metadata) (proxy C.Proxy, rule C.Rule, err error) {", `func resolveMetadata(metadata *C.Metadata) (C.Proxy, C.Rule, error) {
	proxy, rule, _, err := resolveMetadataAtMode(context.Background(), metadata, Mode())
	return proxy, rule, err
}

func resolveMetadataAtMode(ctx context.Context, metadata *C.Metadata, selectedMode TunnelMode) (proxy C.Proxy, rule C.Rule, dialCtx context.Context, err error) {
	dialCtx = ctx`],
    [`ctx, cancel := context.WithTimeout(context.Background(), resolver.DefaultDNSTimeout)
				defer cancel()
				ip, err := resolver.ResolveIP(ctx, metadata.Host)`, `if r, ok := resolver.DefaultResolver.(interface {
					NodexWithRuleDNS(context.Context, string) context.Context
				}); ok {
					dialCtx = r.NodexWithRuleDNS(ctx, metadata.Host)
				}
				lookup, cancel := context.WithTimeout(dialCtx, resolver.DefaultDNSTimeout)
				defer cancel()
				ip, err := resolver.ResolveIP(lookup, metadata.Host)`],
    ["\tswitch mode {", "\tswitch selectedMode {"],
    ['for conn := range queue {\n\t\thandleUDPConn(conn)', 'var routes nodexUDPCache\n\tfor conn := range queue {\n\t\thandleUDPConn(conn, &routes)'],
    ['func handleUDPConn(packet C.PacketAdapter) {', 'func handleUDPConn(packet C.PacketAdapter, routes *nodexUDPCache) {\n\tepoch := nodexUDPEpoch.Load()\n\tselectedMode := mode.Load()'],
    ['if err := preHandleMetadata(metadata.Clone());', 'checked := metadata.Clone()\n\tif err := preHandleMetadata(checked);'],
    [`	key := packet.Key()
	sender, loaded := natTable.GetOrCreate`, `	configMux.RLock()
	sd := snifferDispatcher
	if !sniffingEnable {
		sd = nil
	}
	configMux.RUnlock()
	route, err := routes.prepare(packet.Key(), metadata, checked, selectedMode, sd, epoch)
	if err != nil {
		packet.Drop()
		log.Warnln("[UDP] Parse metadata failed: %s", err.Error())
		return
	}
	key := route.key
	modeMux.RLock()
	if followsRouteMode(metadata) && (mode.Load() != selectedMode || nodexUDPEpoch.Load() != epoch) {
		modeMux.RUnlock()
		packet.Drop()
		return
	}
	sender, loaded := natTable.GetOrCreate`],
    ['if sniffingEnable && snifferDispatcher.Enable() {\n\t\t\treturn snifferDispatcher.UDPSniff(packet, sender)', 'if sd.Enable() {\n\t\t\treturn sd.UDPSniff(packet, sender)'],
    [`	})
	if !loaded {
		dial := func() (C.PacketConn, C.WriteBackProxy, error) {`, `	})
	route.remember(sender)
	var pending *udpModeSetup
	var released chan struct{}
	if !loaded {
		released = make(chan struct{})
		if followsRouteMode(metadata) {
			ctx, cancel := context.WithCancel(selectedMode.ctx)
			pending = &udpModeSetup{sender: sender, done: released, ctx: ctx, cancel: cancel}
			selectedMode.pendingUDP.Store(pending, struct{}{})
		}
	}
	modeMux.RUnlock()
	if !loaded {
		dial := func() (C.PacketConn, C.WriteBackProxy, error) {
			routeCtx := context.Background()
			if pending != nil {
				defer pending.cancel()
				routeCtx = pending.ctx
			}`],
    ["\t\t\tproxy, rule, err := resolveMetadata(metadata)", `			if !isHandle(metadata.Type) {
				return nil, nil, context.Canceled
			}
			if err := routeCtx.Err(); err != nil {
				return nil, nil, err
			}
			proxy, rule, routeCtx, err := route.resolve(routeCtx, metadata, checked, selectedMode.value)`],
    ["context.WithTimeout(context.Background(), C.DefaultUDPTimeout)", "context.WithTimeout(statistic.NodexWithUDPRelease(routeCtx, released), C.DefaultUDPTimeout)"],
    [`			logMetadata(metadata, rule, rawPc)

			pc := statistic.NewUDPTracker(rawPc, statistic.DefaultManager, metadata, rule, 0, 0, true)`, `			countTraffic := statistic.NodexPrepareTraffic(metadata)
			modeMux.RLock()
			if pending != nil && (mode.Load() != selectedMode || nodexUDPEpoch.Load() != epoch) {
				modeMux.RUnlock()
				_ = rawPc.Close()
				return nil, nil, errors.New("outbound route changed during UDP dial")
			}
			pc := statistic.NewUDPTracker(rawPc, statistic.DefaultManager, metadata, rule, 0, 0, true, countTraffic)
			if pending != nil {
				modeUDPDone.Store(pc, pending.done)
				selectedMode.pendingUDP.Delete(pending)
			}
			modeMux.RUnlock()
			logMetadata(metadata, rule, rawPc)`],
    ["\t\t\tgo handleUDPToLocal(writeBackProxy, pc, sender, key, oAddrPort)", `			go func() {
				defer close(released)
				if pending != nil {
					defer modeUDPDone.Delete(pc)
				}
				handleUDPToLocal(writeBackProxy, pc, sender, key, oAddrPort)
			}()`],
    [`				sender.Close()
				natTable.Delete(key)
				return`, `				sender.Close()
				natTable.Delete(key)
				close(released)
				if pending != nil {
					selectedMode.pendingUDP.Delete(pending)
				}
				return`],
    ["\tproxy, rule, err := resolveMetadata(metadata)", `	selectedMode := mode.Load()
	routeCtx := selectedMode.contextFor(metadata)
	proxy, rule, routeCtx, err := resolveMetadataAtMode(routeCtx, metadata, selectedMode.value)`],
    ["context.WithTimeout(context.Background(), C.DefaultTCPTimeout)", "context.WithTimeout(routeCtx, C.DefaultTCPTimeout)"],
    [`		remoteConn, err = proxy.DialContext(ctx, dialMetadata)
		if err != nil {
			return
		}`, `		if err = ctx.Err(); err != nil {
			return
		}
		remoteConn, err = proxy.DialContext(ctx, dialMetadata)
		if err != nil {
			return
		}
		if err = ctx.Err(); err != nil {
			_ = remoteConn.Close()
			return nil, err
		}`],
    [`	logMetadata(metadata, rule, remoteConn)

	remoteConn = statistic.NewTCPTracker(remoteConn, statistic.DefaultManager, metadata, rule, int64(peekLen), 0, true)`, `	countTraffic := statistic.NodexPrepareTraffic(metadata)
	modeMux.RLock()
	if followsRouteMode(metadata) && mode.Load() != selectedMode {
		modeMux.RUnlock()
		_ = remoteConn.Close()
		return
	}
	remoteConn = statistic.NewTCPTracker(remoteConn, statistic.DefaultManager, metadata, rule, int64(peekLen), 0, true, countTraffic)
	modeMux.RUnlock()
	logMetadata(metadata, rule, remoteConn)`],
    ["case mode == Global:", "case Mode() == Global:"],
    ["case mode == Direct:", "case Mode() == Direct:"],
  ]],
];

// 在 sing-tun 关闭 Wintun 前采集 Windows 接口状态，以便诊断设备配置失败。
const tunPatches = [
  ['tun_windows.go', '5d906f4dca50b7aa537ee8014d05eaa21dd2c090da6c3ab33bf2c30249c2c88e', [
    ['session, err := adapter.StartSession(0x800000)\n\tif err != nil {\n\t\treturn nil, err',
      `if options.Logger != nil {
		options.Logger.Debug("[TUN] Wintun opened time_ms=", time.Now().UnixMilli(), " ", nativeTun.nodexAdapterInfo())
	}
	session, err := adapter.StartSession(0x800000)
	if err != nil {
		err = nativeTun.nodexSetupError(err)
		nativeTun.nodexCloseAdapter()
		return nil, err`],
    ['session.End()\n\t\tadapter.Close()', 'err = nativeTun.nodexSetupError(err)\n\t\tsession.End()\n\t\tnativeTun.nodexCloseAdapter()'],
    ['luid.SetIPAddressesForFamily(winipcfg.AddressFamily(windows.AF_INET6), t.options.Inet6Address)', 't.nodexSetIPv6(luid)'],
    ['t.adapter.Close()', 't.nodexCloseAdapter()'],
  ]],
];

// sing-tun 的 Linux/Android TUN 使用 readv。停止信号属于读协程，不能在
// Stop 写入后立即关闭，否则尚未退出 poll 的线程可能拿到已复用的 fd。
const gvisorPatches = [
  ['pkg/tcpip/link/fdbased/packet_dispatchers.go', 'ae3d42b25774148658759ff32f2e5d10a0d93f28db13791656835ad4417412f0', [
    ['import (', 'import (\n\t"sync"\n'],
    ['type readVDispatcher struct {\n\tstopfd.StopFD', 'type readVDispatcher struct {\n\tstopfd.StopFD\n\tstopMu sync.Mutex `state:"nosave"`\n'],
    ['func (d *readVDispatcher) release() {', `// 设备可能先于 Attach(nil) 断开。把停止信号和最终关闭串行化，
// 避免迟到的 Stop 写入已被其他连接复用的句柄。正常收包不加锁。
func (d *readVDispatcher) Stop() {
	d.stopMu.Lock()
	defer d.stopMu.Unlock()
	if d.EFD >= 0 {
		d.StopFD.Stop()
	}
}

func (d *readVDispatcher) release() {
	// 只有读循环退出后才能关闭 eventfd。TUN 本身仍由宿主负责关闭。
	d.stopMu.Lock()
	if d.EFD >= 0 {
		_ = unix.Close(d.EFD)
		d.EFD = -1
	}
	d.stopMu.Unlock()
`],
  ]],
];

addRuntimePatches(patches);
const sha256 = data => createHash('sha256').update(data).digest('hex');
function patchSource(file, code, changes, reverse = false) {
  for (const pair of reverse ? [...changes].reverse() : changes) {
    const [before, after] = reverse ? [pair[1], pair[0]] : pair;
    if (before.length === 0) throw new Error(`${file} 补丁缺少校验锚点`);
    if (code.split(before).length !== (pair[2] ?? 1) + 1) throw new Error(`${file} 补丁位置不匹配: ${before.slice(0, 72)}`);
    code = code.replaceAll(before, () => after);
  }
  return code;
}

async function ready({moduleName, target, additions, patches}, expectedSum) {
  try {
    const [sum, mod, added, ...patched] = await Promise.all([
      readFile(join(target, '.nodex-upstream-sum'), 'utf8'),
      readFile(join(target, 'go.mod'), 'utf8'),
      Promise.all(additions.map(([file]) => readFile(join(target, file), 'utf8'))),
      ...patches.map(([file]) => readFile(join(target, file), 'utf8')),
    ]);
    return sum.trim() === expectedSum && mod.startsWith(`module ${moduleName}\n`) && additions.every(([, source], i) => added[i] === source)
      && patches.every(([file, hash, changes], i) => sha256(patchSource(file, patched[i], changes, true)) === hash);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function readSource(dir, relative, files) {
  for (const item of await readdir(join(dir, relative), {withFileTypes: true})) {
    const name = relative ? `${relative}/${item.name}` : item.name;
    if (item.isDirectory()) await readSource(dir, name, files);
    else if (item.isFile() && !name.includes('\n')) files.set(name, await readFile(join(dir, name)));
    else throw new Error(`Mihomo 模块包含无法校验的文件 ${name}`);
  }
}

async function prepare(spec) {
  const {moduleName, version, target, additions, patches} = spec;
  const moduleID = `${moduleName}@${version}`;
  const goSum = await readFile(join(adapter, 'go.sum'), 'utf8');
  const prefix = `${moduleName} ${version} `;
  const expectedSum = goSum.split(/\r?\n/).find(line => line.startsWith(prefix))?.slice(prefix.length);
  if (!expectedSum?.startsWith('h1:')) throw new Error(`go.sum 缺少 ${moduleID} 源码校验和`);
  if (await ready(spec, expectedSum)) return;
  await mkdir(cache, {recursive: true});
  const staging = await mkdtemp(`${target}.stage-`);
  try {
    // 独立引导模块避免当前项目的 replace 指回尚未生成的缓存目录。
    await writeFile(join(staging, 'go.mod'), 'module nodex.local/prepare\n\ngo 1.27.0\n');
    const src = JSON.parse(execFileSync('go', ['mod', 'download', '-json', moduleID], {
      cwd: staging, encoding: 'utf8', windowsHide: true, env: {...process.env, GOWORK: 'off', GOFLAGS: ''},
    }));
    if (src.Path !== moduleName || src.Version !== version || src.Sum !== expectedSum || !src.Dir) {
      throw new Error(`Go 返回的 ${moduleID} 与 go.sum 不一致`);
    }
    // 按 Go 的 dirhash.Hash1 校验实际文件字节。校验通过才写入任何源码；额外文件也会导致失败。
    const files = new Map();
    await readSource(src.Dir, '', files);
    const sum = createHash('sha256');
    for (const name of [...files.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
      sum.update(`${sha256(files.get(name))}  ${moduleID}/${name}\n`);
    }
    if (`h1:${sum.digest('base64')}` !== expectedSum || !patches.every(([file, hash]) => sha256(files.get(file)) === hash)) {
      throw new Error(`本机 ${moduleID} 源码校验失败`);
    }
    for (const [file, , changes] of patches) {
      files.set(file, Buffer.from(patchSource(file, files.get(file).toString('utf8'), changes)));
    }
    for (const [file, source] of additions) files.set(file, Buffer.from(source));
    // 引导模块与官方副本隔离，不把引导阶段可能生成的 go.sum 等文件带入产物。
    const prepared = join(staging, 'source');
    for (const [name, bytes] of files) {
      await mkdir(dirname(join(prepared, name)), {recursive: true});
      await writeFile(join(prepared, name), bytes);
    }
    await writeFile(join(prepared, '.nodex-upstream-sum'), `${expectedSum}\n`);
    try {
      await rename(prepared, target);
    } catch (error) {
      // 不同端在同一工作树同时启动时，先完成者发布，其余进程复用已验证的完整副本。
      if (!(await ready(spec, expectedSum))) throw error;
    }
  } finally {
    await rm(staging, {recursive: true, force: true});
  }
}

await prepare({
  moduleName: 'github.com/metacubex/mihomo', version: 'v1.19.35',
  target: join(cache, 'mihomo-v1.19.35-nodex.27'), additions, patches,
});
await prepare({
  moduleName: 'github.com/metacubex/sing-tun', version: 'v0.4.30',
  target: join(cache, 'sing-tun-v0.4.30-nodex.2'), patches: tunPatches,
  additions: await loadAdditions('sing-tun', ['nodex_windows.go.in', 'nodex_windows_test.go.in', 'nodex_darwin.go.in']),
});
await prepare({
  moduleName: 'github.com/metacubex/gvisor', version: 'v0.0.0-20260922041103-e2cbcd6e7400',
  target: join(cache, 'gvisor-e2cbcd6e7400-nodex.1'), patches: gvisorPatches, additions: [],
});
