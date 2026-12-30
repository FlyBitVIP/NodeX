import {createReadStream, existsSync, statSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

// Vue 资源来自前端构建目录，公开 API 由内存夹具响应。
// 默认读取同级 FBoard 的前端产物，NODEX_FBOARD_DIST 可覆盖资源目录。
const frontendRoot = process.env.NODEX_FBOARD_DIST
  ? path.resolve(process.env.NODEX_FBOARD_DIST)
  : fileURLToPath(new URL('../../../../FBoard/frontend/dist/', import.meta.url));
const requests = [];
const types = {'.html':'text/html; charset=utf-8','.js':'application/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.svg':'image/svg+xml','.ico':'image/x-icon','.woff':'font/woff','.woff2':'font/woff2'};
function json(response, data, status = 200) {
  response.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
  response.end(JSON.stringify({code:status >= 400 ? status : 0,data,message:status >= 400 ? 'fixture request unavailable' : ''}));
}

/** 仅处理 /app 路径，其他请求交给原生测试服务。 */
export function handleVueFixture(request, response) {
  const parsed = new URL(request.url, 'http://fixture.invalid');
  if (parsed.pathname !== '/app' && !parsed.pathname.startsWith('/app/')) return false;
  requests.push({url:request.url,method:request.method});
  if (requests.length > 500) requests.shift();
  const pathname = parsed.pathname.slice('/app'.length) || '/';
  if (pathname.startsWith('/api/')) {
    if (pathname === '/api/__fixture/requests') {json(response,{requests});return true;}
    if (pathname === '/api/guest/config') {
      json(response,{site_name:'Nodex 完整用户中心夹具',allow_registration:true,email_required:true,email_verification:false,captcha_provider:'builtin',turnstile_site_key:'',homepage_enabled:false,online_support:{guest_enabled:false,user_enabled:false}});
    } else if (pathname === '/api/guest/site-config') {
      // 通信地址不在推荐域列表中时，客户端仍应使用指定的通信地址。
      json(response,{website_url:'https://recommended.invalid',recommended_url:'https://recommended.invalid',domain_whitelist:['recommended.invalid'],purchase_enabled:true});
    } else if (pathname === '/api/guest/captcha') {
      const svg='<svg xmlns="http://www.w3.org/2000/svg" width="160" height="50"><text x="10" y="30">FIXTURE</text></svg>';
      json(response,{challenge_id:'memory-only-fixture',image_data:'data:image/svg+xml;base64,'+Buffer.from(svg).toString('base64'),expires_in:300});
    } else json(response,{},404);
    return true;
  }
  let relative;
  try {relative=decodeURIComponent(pathname).replace(/^\/+/, '');} catch {response.writeHead(400);response.end();return true;}
  let file=path.resolve(frontendRoot,relative);
  const allowed=file===path.resolve(frontendRoot)||file.startsWith(path.resolve(frontendRoot)+path.sep);
  if (!allowed) {response.writeHead(403);response.end();return true;}
  // SPA 的真实路由统一回到同一份构建 HTML；资源缺失不能误返回 HTML 掩盖问题。
  if (!path.extname(relative)) file=path.join(frontendRoot,'index.html');
  if (!existsSync(file)||!statSync(file).isFile()) {response.writeHead(404);response.end('fixture asset missing');return true;}
  response.writeHead(200,{'content-type':types[path.extname(file)]||'application/octet-stream','cache-control':'no-store'});
  createReadStream(file).pipe(response);
  return true;
}
