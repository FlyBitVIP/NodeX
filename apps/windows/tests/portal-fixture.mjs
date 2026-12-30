import http from 'node:http';
import {writeFileSync} from 'node:fs';
import {handleVueFixture} from './portal-vue-fixture.mjs';

// 仅原生夹具使用：环回 HTTP，不访问面板、用户账号或外部站点。
const server = http.createServer(async (request, response) => {
  if (handleVueFixture(request, response)) return;
  const path = new URL(request.url, 'http://fixture.invalid').pathname;
  if (['/portal', '/panel/portal', '/panel/next'].includes(path)) {
    const userAgent = JSON.stringify(request.headers['user-agent'] ?? '').replaceAll('<', '\\u003c');
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'});
    response.end(`<!doctype html><html><head><title>Nodex 用户中心夹具</title></head><body><main>真实 WebView2 页面</main>
      <script src="/assets/fixture.js?version=1"></script><script>
      window.fixtureDocumentUserAgent=${userAgent};
      window.fixtureInitialTheme=window.__NODEX_COLOR_SCHEME__;
      window.addEventListener('nodex-color-scheme', () => {window.fixtureUpdatedTheme=window.__NODEX_COLOR_SCHEME__;});
      fetch('/api/fixture?x=1', {method:'POST',headers:{'X-Nodex-Fixture':'unchanged'},body:'original-body'})
        .then(result=>result.json()).then(result=>window.fixtureApi=result);
      </script></body></html>`);
  } else if (['/assets/fixture.js', '/panel/assets/fixture.js'].includes(path)) {
    response.writeHead(200, {'content-type': 'application/javascript'}); response.end('window.absoluteScriptLoaded=true;');
  } else if ((path === '/panel/assets/fixture.bin' || path === '/panel/api/downloads/clients/fixture') && new URL(request.url, 'http://fixture.invalid').search === '?ticket=keep') {
    response.writeHead(200, {'content-type':'application/octet-stream','content-disposition':'attachment; filename="nodex-generic-fixture.bin"'}); response.end('generic HTTP attachment');
  } else if (['/api/fixture', '/panel/api/fixture'].includes(path)) {
    let body = ''; for await (const chunk of request) body += chunk;
    response.writeHead(200, {'content-type': 'application/json'});
    response.end(JSON.stringify({url:request.url, method:request.method, body,
      header:request.headers['x-nodex-fixture'], userAgent:request.headers['user-agent']}));
  } else if (path === '/json/portal') {
    response.writeHead(200, {'content-type': 'application/json'}); response.end('{"apiOnly":true}');
  } else {response.writeHead(404, {'content-type': 'text/html'}); response.end('<h1>Not found</h1>');}
});
server.listen(0, '127.0.0.1', () => {
  writeFileSync(process.argv[2], JSON.stringify({url: `http://127.0.0.1:${server.address().port}`, pid: process.pid}));
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
