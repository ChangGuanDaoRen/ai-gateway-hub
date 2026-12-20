// Admin panel URL adaptation: prefix-aware fetch/XHR/EventSource, SSO login
// gate suppression and cookie/location rewriting for embedded kernel panels.
function safeJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

export function buildAdminShim(prefix, { returnUrl = '/' } = {}) {
  const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`;
  const base = normalized.slice(0, -1);
  const prefixJson = safeJson(normalized);
  const baseJson = safeJson(base);
  const returnJson = safeJson(returnUrl);
  return `<style id="aigw-sso-style">
#panelGate,#loginView,#loginGate,#login-gate,button[onclick*="panelLogout"],#btnLogout,#btn-panel-logout{display:none!important}
#aigw-return-home{position:fixed;left:12px;bottom:12px;z-index:2147483000;display:inline-flex;align-items:center;gap:6px;padding:6px 11px;border:1px solid #3b4d5e;border-radius:8px;background:#101c26;color:#d8ebf8;font:12px/1.4 "Segoe UI","Microsoft YaHei",sans-serif;text-decoration:none;box-shadow:0 3px 12px rgba(0,0,0,.35);opacity:.9}
#aigw-return-home:hover{opacity:1;border-color:#5f8fb5}
html.aigw-embed #aigw-return-home{display:none!important}
</style><script>(function(){
  var P=${prefixJson}, B=${baseJson};
  try{ if(window.top!==window.self) document.documentElement.classList.add('aigw-embed'); }catch(e){ document.documentElement.classList.add('aigw-embed'); }
  window.__AIGW_ADMIN_PREFIX__=P;
  window.__AIGW_SSO__=true;
  window.__AIGW_RETURN_URL__=${returnJson};
  try{
    for(var li=localStorage.length-1; li>=0; li--){
      var lk=localStorage.key(li);
      if(lk && /(_panel_api_key|panel_token|panel_store)$/i.test(lk)) localStorage.removeItem(lk);
    }
    if(window.Storage && !Storage.prototype.__aigwKeyBlocked){
      var _setItem=Storage.prototype.setItem;
      Storage.prototype.setItem=function(k,v){
        if(/(_panel_api_key|panel_token|panel_store)$/i.test(String(k))) return;
        return _setItem.apply(this, arguments);
      };
      Storage.prototype.__aigwKeyBlocked=true;
    }
  }catch(e){}
  function mapUrl(u){
    if(typeof u!=='string'||!u) return u;
    try{
      if(u.startsWith('//')) return u;
      if(u.startsWith('/')){
        if(u===B||u.startsWith(P)) return u;
        return B+u;
      }
      if(/^[a-z][a-z0-9+.-]*:/i.test(u)){
        var parsed=new URL(u);
        var p=parsed.pathname;
        if(parsed.origin===location.origin&&p.startsWith('/')&&p!==B&&!p.startsWith(P)&&!p.startsWith('/api/gateway/')){
          return parsed.origin+B+p+parsed.search+parsed.hash;
        }
      }
    }catch(e){}
    return u;
  }
  window.__AIGW_MAP_URL__=mapUrl;
  if(window.fetch){
    var of=window.fetch.bind(window);
    window.fetch=function(input,init){
      try{
        if(typeof input==='string') input=mapUrl(input);
        else if(window.Request&&input instanceof Request){
          var mapped=mapUrl(input.url);
          if(mapped!==input.url) input=new Request(mapped,input);
        }
        return of(input,init);
      }catch(e){ return of(input,init); }
    };
  }
  if(window.XMLHttpRequest){
    var oo=XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open=function(method,url){
      var args=Array.prototype.slice.call(arguments);
      if(typeof url==='string') args[1]=mapUrl(url);
      return oo.apply(this,args);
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
  if (!html.includes('__AIGW_ADMIN_PREFIX__')) {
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
  return html;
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
    if (lower === 'domain') continue;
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
    const h = parsed.hostname.toLowerCase();
    if (h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]') {
      const pathPart = parsed.pathname.startsWith(prefix) ? parsed.pathname : `${base}${parsed.pathname.startsWith('/') ? '' : '/'}${parsed.pathname}`;
      return `http://${gatewayHost}${pathPart}${parsed.search}${parsed.hash}`;
    }
    return location;
  } catch {
    // relative/absolute path below
  }
  if (location.startsWith('/') && !location.startsWith('//')) {
    if (location === base || location.startsWith(prefix)) return location;
    return `${base}${location}`;
  }
  return location;
}
