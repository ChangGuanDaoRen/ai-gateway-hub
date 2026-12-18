// Per-worker admin panel URL adaptation: prefix shim, redirects, cookies,
// unified Gateway SSO front-end hints and CSRF header propagation.
function safeJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

export function buildAdminShim(prefix, { csrfToken = '', sso = true } = {}) {
  const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`;
  const base = normalized.slice(0, -1);
  const prefixJson = safeJson(normalized);
  const baseJson = safeJson(base);
  const csrfJson = safeJson(csrfToken || '');
  const ssoJson = safeJson(Boolean(sso));
  return `<style id="aigw-sso-style">
#panelGate,#loginView,#loginGate,#login-gate,button[onclick*="panelLogout"],#btnLogout,#btn-panel-logout{display:none!important}
#aigw-return-home{position:fixed;left:10px;bottom:10px;z-index:2147483000;display:inline-flex;align-items:center;gap:4px;padding:5px 9px;border:1px solid #3b4d5e;border-radius:6px;background:#181c21;color:#cfe3f7;font:12px/1.4 "Segoe UI","Microsoft YaHei",sans-serif;text-decoration:none;box-shadow:0 2px 8px rgba(0,0,0,.35);opacity:.86}
#aigw-return-home:hover{opacity:1;border-color:#5f7f9e}
</style><script>(function(){
  var P=${prefixJson}, B=${baseJson};
  window.__AIGW_ADMIN_PREFIX__=P;
  window.__AIGW_SSO__=${ssoJson};
  window.__AIGW_CSRF__=${csrfJson};
  window.__AIGW_RETURN_URL__='/';
  try{
    // SSO mode never needs the legacy CodeArts per-panel API key in browser storage.
    for(var li=localStorage.length-1; li>=0; li--){
      var lk=localStorage.key(li);
      if(lk && /_panel_api_key$/.test(lk)) localStorage.removeItem(lk);
    }
    if(window.Storage && !Storage.prototype.__aigwKeyBlocked){
      var _setItem=Storage.prototype.setItem;
      Storage.prototype.setItem=function(k,v){
        if(/_panel_api_key$/.test(String(k))) return;
        return _setItem.apply(this, arguments);
      };
      Storage.prototype.__aigwKeyBlocked=true;
    }
  }catch(e){}
  function mapUrl(u){
    if(typeof u!=='string') return u;
    if(!u.startsWith('/')||u.startsWith('//')) return u;
    if(u===B||u.startsWith(P)) return u;
    return B+u;
  }
  window.__AIGW_MAP_URL__=mapUrl;
  function withCsrf(headers, method){
    try{
      var m=String(method||'GET').toUpperCase();
      if(m==='GET'||m==='HEAD'||m==='OPTIONS'||!window.__AIGW_CSRF__) return headers;
      var h=new Headers(headers||{});
      if(!h.has('X-AIGW-CSRF')) h.set('X-AIGW-CSRF', window.__AIGW_CSRF__);
      return h;
    }catch(e){ return headers; }
  }
  if(window.fetch){
    var of=window.fetch.bind(window);
    window.fetch=function(input,init){
      try{
        var method=init&&init.method ? init.method : (input&&input.method ? input.method : 'GET');
        var opts=init ? Object.assign({}, init) : {};
        opts.headers=withCsrf(opts.headers || (input&&input.headers) || undefined, method);
        if(typeof input==='string') input=mapUrl(input);
        else if(window.Request&&input instanceof Request){
          var mapped=mapUrl(input.url);
          if(mapped!==input.url) input=new Request(mapped,input);
        }
        return of(input,opts);
      }catch(e){ return of(input,init); }
    };
  }
  if(window.XMLHttpRequest){
    var oo=XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open=function(method,url){
      var args=Array.prototype.slice.call(arguments);
      if(typeof url==='string') args[1]=mapUrl(url);
      this.__aigwMethod=method;
      return oo.apply(this,args);
    };
    var os=XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send=function(body){
      try{
        var m=String(this.__aigwMethod||'GET').toUpperCase();
        if(m!=='GET'&&m!=='HEAD'&&m!=='OPTIONS'&&window.__AIGW_CSRF__) this.setRequestHeader('X-AIGW-CSRF', window.__AIGW_CSRF__);
      }catch(e){}
      return os.call(this,body);
    };
  }
  if(window.EventSource){
    var OE=window.EventSource;
    window.EventSource=function(url,cfg){ return new OE(mapUrl(url),cfg); };
    window.EventSource.prototype=OE.prototype;
  }
  if(window.open){
    var ow=window.open;
    window.open=function(url,name,features){
      if(typeof url==='string') url=mapUrl(url);
      return ow.call(window,url,name,features);
    };
  }
  function addHome(){
    try{
      if(!document.body||document.getElementById('aigw-return-home')) return;
      var a=document.createElement('a');
      a.id='aigw-return-home';
      a.href=window.__AIGW_RETURN_URL__||'/';
      a.textContent='← 返回 AI Gateway Hub';
      document.body.appendChild(a);
    }catch(e){}
  }
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded', addHome);
  else addHome();
})();</script>`;
}

export function injectAdminShim(html, prefix, opts = {}) {
  const shim = buildAdminShim(prefix, opts);
  const idx = html.search(/<\/head\s*>/i);
  if (idx >= 0) return html.slice(0, idx) + shim + html.slice(idx);
  const headOpen = html.search(/<head[^>]*>/i);
  if (headOpen >= 0) {
    const end = html.indexOf('>', headOpen) + 1;
    return html.slice(0, end) + shim + html.slice(end);
  }
  return shim + html;
}

export function rewriteSetCookie(cookie, prefix) {
  if (typeof cookie !== 'string') return cookie;
  const parts = cookie.split(';');
  const first = parts.shift();
  const attrs = [];
  let hasPath = false;
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) continue;
    const eq = part.indexOf('=');
    const name = (eq >= 0 ? part.slice(0, eq) : part).trim();
    const value = eq >= 0 ? part.slice(eq + 1).trim() : '';
    const lower = name.toLowerCase();
    if (lower === 'domain') continue; // never keep upstream Domain
    if (lower === 'path') {
      hasPath = true;
      if (value === '/' || value === '') attrs.push(`Path=${prefix}`);
      else if (value === prefix || value.startsWith(prefix)) attrs.push(`Path=${value}`);
      else attrs.push(`Path=${prefix.replace(/\/$/, '')}${value.startsWith('/') ? value : `/${value}`}`);
      continue;
    }
    attrs.push(part);
  }
  if (!hasPath) attrs.push(`Path=${prefix}`);
  return [first, ...attrs].join('; ');
}

export function rewriteLocation(location, prefix, gatewayHost) {
  if (typeof location !== 'string' || !location) return location;
  const base = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  try {
    const parsed = new URL(location);
    if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]' || parsed.hostname === '::1') {
      const pathPart = parsed.pathname.startsWith(prefix) ? parsed.pathname : `${base}${parsed.pathname.startsWith('/') ? '' : '/'}${parsed.pathname}`;
      return `${gatewayHost}${pathPart}${parsed.search}${parsed.hash}`;
    }
    return location;
  } catch {
    // relative/absolute-path URL
  }
  if (location.startsWith('/') && !location.startsWith('//')) {
    if (location === base || location.startsWith(prefix)) return location;
    return `${base}${location}`;
  }
  return location;
}
