// Per-worker admin panel URL adaptation: prefix shim, redirects, cookies.
export function buildAdminShim(prefix) {
  const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`;
  const base = normalized.slice(0, -1);
  const prefixJson = JSON.stringify(normalized);
  const baseJson = JSON.stringify(base);
  return `<script>(function(){
  var P=${prefixJson}, B=${baseJson};
  window.__AIGW_ADMIN_PREFIX__=P;
  function mapUrl(u){
    if(typeof u!=='string') return u;
    if(!u.startsWith('/')||u.startsWith('//')) return u;
    if(u===B||u.startsWith(P)) return u;
    return B+u;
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
      }catch(e){}
      return of(input,init);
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
})();</script>`;
}

export function injectAdminShim(html, prefix) {
  const shim = buildAdminShim(prefix);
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
