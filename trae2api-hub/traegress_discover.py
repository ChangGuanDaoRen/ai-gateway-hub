# -*- coding: utf-8 -*-
"""Discover and verify gateway-local independent CN egresses for Trae accounts."""
import argparse
import concurrent.futures
import json
import os
import socket
import ssl
import sys
import time
import urllib.request

import traegress

TARGET = "https://api5-normal.mchost.guru/"
SOURCES = (
    "https://proxylist.geonode.com/api/proxy-list?limit=100&page=1&sort_by=lastChecked&sort_type=desc&country=CN&protocols=http,socks5",
    "https://proxylist.geonode.com/api/proxy-list?limit=100&page=2&sort_by=lastChecked&sort_type=desc&country=CN&protocols=http,socks5",
    "http://pubproxy.com/api/proxy?limit=20&country=CN&type=http&format=json",
    "http://pubproxy.com/api/proxy?limit=20&country=CN&type=socks5&format=json",
    "https://www.proxy-list.download/api/v1/get?type=http&country=CN",
    "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
    "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt",
    "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
    "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt",
)


def fetch_candidates(timeout=8):
    rows = []
    for url in SOURCES:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                text = resp.read(2 * 1024 * 1024).decode("utf-8", "replace")
        except Exception:
            continue
        if text.lstrip().startswith("{") and '"data"' in text:
            try:
                data = json.loads(text).get("data") or []
            except Exception:
                continue
            for item in data:
                if not isinstance(item, dict):
                    continue
                entry = item.get("ipPort")
                if entry:
                    rows.append(str(entry).strip())
                elif item.get("ip") and item.get("port"):
                    rows.append("%s:%s" % (item["ip"], item["port"]))
        else:
            for line in text.splitlines():
                line = line.strip()
                if line and not line.startswith("#") and line.count(".") >= 3 and ":" in line:
                    rows.append(line)
    return list(dict.fromkeys(rows))


def probe(proxy_url, timeout=6):
    ok, status, detail = traegress.probe_proxy(proxy_url, TARGET, timeout=timeout)
    if not ok or status != 404 or detail != "TLB":
        return None
    return proxy_url


def proxy_info(proxy_url, timeout=6):
    """Return (ip, country) for the public egress seen through the proxy."""
    for url in ("https://ipinfo.io/json", "https://ipapi.co/json/"):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with traegress.open_url(req, account={"proxy": proxy_url}, timeout=timeout) as resp:
                data = json.loads(resp.read(2048).decode("utf-8", "replace"))
                ip = str(data.get("ip") or data.get("query") or "").strip()
                country = str(data.get("country") or data.get("country_code") or "").strip().upper()
                if ip and country == "CN":
                    socket.inet_ntop(socket.AF_INET, socket.inet_aton(ip))
                    if not ip.startswith(("10.", "127.", "172.16.", "192.168.", "169.254.")):
                        return ip, country
        except Exception:
            continue
    return None, None


def proxy_ip(proxy_url, timeout=6):
    ip, _country = proxy_info(proxy_url, timeout=timeout)
    return ip


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--count", type=int, default=6)
    parser.add_argument("--workers", type=int, default=24)
    parser.add_argument("--scan-limit", type=int, default=1200)
    parser.add_argument("--timeout", type=float, default=5)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--accounts-dir", default=os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "..", "data", "trae", "accounts"))
    args = parser.parse_args()

    candidates = fetch_candidates()[:args.scan_limit]
    probe_urls = []
    for entry in candidates:
        if "://" in entry:
            probe_urls.append(entry)
        else:
            probe_urls.append("http://" + entry)
            probe_urls.append("socks5://" + entry)
    probe_urls = list(dict.fromkeys(probe_urls))

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        working = [url for url in pool.map(lambda u: probe(u, args.timeout), probe_urls) if url]
        results = [(url, pool.submit(proxy_info, url, args.timeout)) for url in working]
        candidates = {}
        for url, future in results:
            try:
                ip, country = future.result()
            except Exception:
                ip, country = None, None
            if ip and country == "CN" and ip not in candidates:
                candidates[ip] = url
        time.sleep(0.5)
        confirmed = []
        for ip, url in list(candidates.items())[:max(args.count * 3, args.count)]:
            if probe(url, args.timeout) and proxy_info(url, args.timeout) == (ip, "CN"):
                confirmed.append({"ip": ip, "proxy": url})
                if len(confirmed) >= args.count:
                    break

    selected = confirmed[:args.count]
    output = {"found": len(selected), "requested": args.count, "selected": selected}
    if args.apply and len(selected) >= args.count:
        import trae_accounts
        pool_obj = trae_accounts.AccountPool(args.accounts_dir)
        pool_obj.load()
        cn_accounts = [a for a in pool_obj.by_realm("cn") if not a.uid.startswith("77209644")]
        cn_accounts.sort(key=lambda a: a.uid)
        if len(cn_accounts) < args.count:
            output["error"] = "not enough CN accounts"
        else:
            applied = []
            for account, item in zip(cn_accounts, selected):
                row = pool_obj.set_proxy(account.uid, item["proxy"])
                applied.append({"uid": account.uid, "ip": item["ip"],
                                "proxy": (row or {}).get("proxy")})
            output["applied"] = applied
    print(json.dumps(output, ensure_ascii=False, indent=2))
    return 0 if len(selected) >= args.count else 2


if __name__ == "__main__":
    sys.exit(main())
