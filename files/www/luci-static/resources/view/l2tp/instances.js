'use strict';
'require view';
'require form';
'require uci';
'require fs';

function isYes(v) {
	return v === true || v === 1 || v === '1' || v === 'true';
}

function num(v) {
	var n = Number(v);
	return isFinite(n) ? n : 0;
}

function fmtBytes(n) {
	n = num(n);
	if (n < 1024) return n + ' B';
	var units = [ 'KiB', 'MiB', 'GiB', 'TiB' ];
	var i = -1;
	do {
		n = n / 1024;
		i++;
	} while (n >= 1024 && i < units.length - 1);
	return n.toFixed(n >= 10 ? 1 : 2) + ' ' + units[i];
}

function fmtBits(bytes) {
	var n = num(bytes);
	if (n < 0) return '\u2014';
	var bits = n * 8;
	if (bits < 1000) return bits.toFixed(0) + ' bps';
	var units = [ 'Kbps', 'Mbps', 'Gbps' ];
	var i = -1;
	do {
		bits = bits / 1000;
		i++;
	} while (bits >= 1000 && i < units.length - 1);
	return bits.toFixed(bits >= 10 ? 1 : 2) + ' ' + units[i];
}

function fmtUptime(sec) {
	sec = Math.max(0, Math.floor(num(sec)));
	if (!sec) return '\u2014';
	var d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600),
	    m = Math.floor((sec % 3600) / 60), s = sec % 60;
	var out = [];
	if (d) out.push(d + ' 天');
	if (h) out.push(h + ' 小时');
	if (m) out.push(m + ' 分');
	if (!d && !h) out.push(s + ' 秒');
	return out.join(' ');
}

function fmtSpan(sec) {
	sec = Math.max(0, Math.floor(num(sec)));
	if (!sec) return '\u2014';
	return fmtUptime(sec);
}

function badge(text, tone) {
	return E('span', { 'class': 'l2tp-badge l2tp-badge-' + (tone || 'muted') }, text);
}

function kv(k, v, mono) {
	var value = (v === undefined || v === null || v === '') ? '\u2014' : v;
	return E('div', { 'class': 'l2tp-kv' }, [
		E('span', { 'class': 'l2tp-k' }, k),
		E('span', { 'class': 'l2tp-v' + (mono ? ' l2tp-mono' : '') }, value)
	]);
}

function sub(title, kids) {
	return E('div', { 'class': 'l2tp-sub' }, [
		E('div', { 'class': 'l2tp-sub-title' }, title),
		E('div', { 'class': 'l2tp-sub-body' }, kids || [])
	]);
}

function trim(v) {
	return String(v == null ? '' : v).trim();
}

function fetchStatus() {
	return fs.exec('/usr/share/l2tp-status.sh', []).then(function(res) {
		var out = res;
		if (res && typeof res === 'object') {
			if (res.code !== undefined && res.code !== 0 && !res.stdout)
				throw new Error((res.stderr || ('exit code ' + res.code)).trim());
			out = res.stdout;
		}
		out = String(out || '').trim();
		if (!out)
			throw new Error('状态脚本没有返回数据');
		return JSON.parse(out);
	});
}

function devLabel(dev, instances) {
	if (!dev) return '无';
	var m = /^l2tp-l2tp_(.+)$/.exec(dev);
	if (m && instances && instances[m[1]])
		return (instances[m[1]].label || m[1]) + ' (' + m[1] + ')';
	if (dev === 'sipa_eth0') return '蜂窝 WAN (sipa_eth0)';
	return dev;
}

function routeMatchesActive(r, act) {
	if (!act || !act.dev) return false;
	if (r.dev !== act.dev) return false;
	if (r.via && act.via && r.via !== act.via) return false;
	if (r.metric && act.metric && String(r.metric) !== String(act.metric)) return false;
	return true;
}

function renderGlobalCard(g, instances) {
	var act4 = g.active_v4 || {}, act6 = g.active_v6 || {};
	var kids = [];

	kids.push(kv('默认 IPv4 路由', act4.dev
		? devLabel(act4.dev, instances) + '  via ' + (act4.via || '直连') + '  src ' + (act4.src || '\u2014')
		: '无可用默认路由（外网可能中断）', true));
	kids.push(kv('默认 IPv6 路由', act6.dev
		? devLabel(act6.dev, instances) + '  via ' + (act6.via || '\u2014') + '  src ' + (act6.src || '\u2014') + (act6.metric ? '  metric ' + act6.metric : '')
		: '无可用默认路由', true));
	kids.push(kv('LAN IPv6 前缀', (g.lan_v6 ? g.lan_v6 + '/' + (g.lan_v6_mask || '?') : '未分配'), true));
	kids.push(kv('蜂窝 WAN', 'IPv4 ' + (g.wan4 || '\u2014') + ' / IPv6 ' + (g.wan6 || '\u2014') + ' / IPv6 接口' + (String(g.wan6_flags) === '1' ? '已禁用' : '已启用'), true));

	var routes = [];
	(g.default_v4 || []).forEach(function(r) {
		routes.push(E('li', {}, [
			(routeMatchesActive(r, act4) ? badge('当前', 'ok') : ''),
			' IPv4: default',
			r.via ? ' via ' + r.via : '',
			' dev ' + r.dev,
			' metric ' + (r.metric || '0'),
			r.proto ? ' proto ' + r.proto : ''
		]));
	});
	(g.default_v6 || []).forEach(function(r) {
		routes.push(E('li', {}, [
			(routeMatchesActive(r, act6) ? badge('当前', 'ok') : ''),
			' IPv6: default',
			r.via ? ' via ' + r.via : '',
			' dev ' + r.dev,
			' metric ' + (r.metric || '0'),
			r.proto ? ' proto ' + r.proto : ''
		]));
	});
	if (!routes.length)
		routes.push(E('li', {}, '没有默认路由'));

	kids.push(E('div', { 'class': 'l2tp-routes' }, [
		E('div', { 'class': 'l2tp-k' }, '全部默认路由'),
		E('ul', { 'class': 'l2tp-route-list' }, routes)
	]));

	return E('div', { 'class': 'l2tp-card l2tp-global' }, [
		E('div', { 'class': 'l2tp-card-head' }, [
			E('strong', {}, '全局路由与出口'),
			E('span', { 'class': 'l2tp-muted' }, '更新于 ' + (g._time || ''))
		]),
		E('div', { 'class': 'l2tp-kv-grid' }, kids)
	]);
}

function renderInstanceCard(inst, glob, rates) {
	var ike = inst.ike || {}, child = inst.child || {}, l2 = inst.l2tp || {}, l6 = inst.l2tp6 || {};
	var enabled = isYes(inst.enabled), primary = isYes(inst.primary), ipv6 = isYes(inst.ipv6_enabled);
	var act4 = glob.active_v4 || {}, act6 = glob.active_v6 || {};
	var devName = 'l2tp-l2tp_' + inst.id;
	var isV4Default = enabled && act4.dev === devName;
	var isV6Default = enabled && ipv6 && act6.dev === devName;

	var stateTone = 'muted', stateText = '已禁用';
	if (enabled) {
		if (ike.state === 'ESTABLISHED' && child.state === 'INSTALLED' && l2.up) {
			stateTone = 'ok';
			stateText = '已连接';
		} else if (ike.state === 'ESTABLISHED' || l2.up || l6.up || inst.conn_loaded) {
			stateTone = 'warn';
			stateText = '连接中 / 部分连接';
		} else {
			stateTone = 'err';
			stateText = '未连接';
		}
	}

	var headBadges = [ badge(stateText, stateTone) ];
	if (primary) headBadges.push(badge('默认出口', 'info'));
	if (ipv6) headBadges.push(badge('IPv6', 'info'));
	if (isV4Default) headBadges.push(badge('当前 IPv4 默认出口', 'ok'));
	if (isV6Default) headBadges.push(badge('当前 IPv6 默认出口', 'ok'));

	var hints = [];
	if (!enabled) {
		hints.push('实例已禁用，不会建立 IPsec 连接。');
	} else {
		if (!inst.conn_loaded)
			hints.push('strongSwan 中未加载该连接：请检查服务器地址、PSK 后保存并应用。');
		if (ike.state !== 'ESTABLISHED') {
			hints.push('IPsec IKE 通道未建立：检查服务器地址/域名解析、PSK、蜂窝网络以及 UDP 500/4500 是否可达。');
		} else {
			if (child.state !== 'INSTALLED')
				hints.push('IKE 已建立但 ESP 子 SA 未安装：检查服务器是否支持 UDP 1701 的 transport 模式。');
			if (!l2.up)
				hints.push(l2.pending
					? 'L2TP 接口正在拨号（pending），守护进程会在超时后自动复位重拨；若持续失败再检查用户名/密码或服务器 L2TP 服务。'
					: 'IPsec 已连接但 L2TP 接口未拨通：检查用户名/密码以及服务器的 L2TP 服务。');
			else if (ipv6 && !l6.up)
				hints.push('L2TP 已连接但 IPv6 DHCPv6-PD 未就绪：检查服务器是否下发前缀，或稍候重试。');
			if (isV4Default === false && l2.up)
				hints.push('此实例已连接，但当前 IPv4 默认路由不是它（默认走 ' + devLabel(act4.dev, glob.instances) + '）。');
		}
	}

	var hintEl = hints.length ? E('div', { 'class': 'l2tp-hint' }, [
		E('strong', {}, '诊断提示：'),
		E('ul', {}, hints.map(function(h) { return E('li', {}, h); }))
	]) : null;

	var ipsecKids = [
		kv('配置服务器', inst.server_cfg + (inst.server_ip && inst.server_ip !== inst.server_cfg ? '  →  ' + inst.server_ip : ''), true),
		kv('已连接服务器', ike.remote_ip ? ike.remote_ip + ':' + (ike.remote_port || '500') : '未建立', true),
		kv('本端 IKE 地址', ike.local_ip ? ike.local_ip + ':' + (ike.local_port || '500') : '\u2014', true),
		kv('IKE 状态', (ike.state || '未建立') + (ike.id ? '  #' + ike.id : '') + (ike.version ? ' / ' + ike.version : '')),
		kv('IKE 提案', trim(ike.proposal), true),
		kv('IKE 建立时间', ike.established),
		kv('IKE 重协商', ike.rekey ? '还有 ' + ike.rekey : '\u2014'),
		kv('ESP 子 SA', (child.state || '未安装') + (child.id ? '  #' + child.id : '') + (child.mode ? ' / ' + child.mode : '')),
		kv('ESP 提案', child.proposal, true),
		kv('子 SA 时间', child.installed),
		kv('加密流量', child.local && child.remote ? child.local + '  ↔  ' + child.remote : '\u2014', true),
		kv('IPsec 流量', '↓ ' + fmtBytes(child.in_bytes) + ' (' + num(child.in_packets) + ' 包)' +
			' / ↑ ' + fmtBytes(child.out_bytes) + ' (' + num(child.out_packets) + ' 包)' +
			(rates && rates.ikein !== null && rates.ikein !== undefined
				? '  [' + fmtBits(rates.ikein) + ' ↓ / ' + fmtBits(rates.ikeout) + ' ↑]' : ''))
	];

	var l2Kids = [
		kv('接口 / 设备', l2.ifname + ' / ' + l2.device, true),
		kv('L2TP 状态', (l2.up ? 'UP' : (l2.pending ? '拨号中 (pending)' : 'DOWN')) + (l2.up ? '  已运行 ' + fmtUptime(l2.uptime) : '')),
		kv('本端 / 对端 IP', (l2.local_ip || '\u2014') + '  →  ' + (l2.peer_ip || '\u2014'), true),
		kv('MTU / IPv6 链路本地', 'MTU ' + (l2.mtu || '\u2014') + ' / ' + (l2.link_local6 || '\u2014'), true),
		kv('DNS', (l2.dns || []).join(', '), true),
		kv('L2TP 流量', '↓ ' + fmtBytes(l2.rx_bytes) + ' (' + num(l2.rx_packets) + ' 包)' +
			' / ↑ ' + fmtBytes(l2.tx_bytes) + ' (' + num(l2.tx_packets) + ' 包)' +
			(rates && rates.l2rx !== null && rates.l2rx !== undefined
				? '  [' + fmtBits(rates.l2rx) + ' ↓ / ' + fmtBits(rates.l2tx) + ' ↑]' : '')),
		kv('错误 / 丢弃', 'RX err ' + num(l2.rx_errors) + ', drop ' + num(l2.rx_dropped) +
			' / TX err ' + num(l2.tx_errors) + ', drop ' + num(l2.tx_dropped))
	];

	var v6Kids;
	if (!ipv6) {
		v6Kids = [ kv('IPv6', '此实例未启用 DHCPv6-PD') ];
	} else {
		v6Kids = [
			kv('接口', l6.ifname + ' / ' + (l6.up ? 'UP' : (l6.pending ? '获取中 (pending)' : 'DOWN')) + (l6.up ? '  已运行 ' + fmtUptime(l6.uptime) : ''), true),
			kv('下发前缀', l6.prefix ? l6.prefix + '/' + (l6.mask || '?') : '\u2014', true),
			kv('剩余有效期', 'preferred ' + fmtSpan(l6.preferred) + ' / valid ' + fmtSpan(l6.valid)),
			kv('分配给 LAN', l6.assigned_lan ? l6.assigned_lan + '/' + (l6.mask || '?') : '未分配', true),
			kv('L2TPv6 下一跳', l6.nexthop, true),
			kv('IPv6 DNS', (l6.dns || []).join(', '), true),
			kv('IPv6 默认出口', isV6Default ? '当前默认走此实例（metric 64）' : (l6.up ? '此实例未作为当前默认 IPv6 出口' : '未建立'))
		];
	}

	var cardKids = [
		E('div', { 'class': 'l2tp-card-head' }, [
			E('strong', {}, (inst.label || inst.id) + ' (' + inst.id + ')'),
			E('span', { 'class': 'l2tp-badges' }, headBadges)
		])
	];
	if (hintEl) cardKids.push(hintEl);
	cardKids.push(
		sub('IPsec / strongSwan', E('div', { 'class': 'l2tp-kv-grid' }, ipsecKids)),
		sub('L2TP 接口', E('div', { 'class': 'l2tp-kv-grid' }, l2Kids)),
		sub('IPv6 / DHCPv6-PD', E('div', { 'class': 'l2tp-kv-grid' }, v6Kids))
	);

	return E('div', { 'class': 'l2tp-card' }, cardKids);
}

function renderStatus(data, prev) {
	if (data.error) {
		return E('div', { id: 'l2tp-status-panel', 'class': 'l2tp-status' }, [
			E('div', { 'class': 'l2tp-card' }, [
				E('strong', {}, 'VPN 状态采集失败'),
				E('div', { 'class': 'l2tp-hint' }, data.error)
			])
		]);
	}

	var glob = data.global || {};
	glob._time = data.time || '';
	var instances = data.instances || {};

	var now = Date.now();
	var ids = Object.keys(instances);
	ids.forEach(function(id) {
		var it = instances[id], l2 = it.l2tp || {}, ch = it.child || {};
		var cur = {
			t: now,
			l2rx: num(l2.rx_bytes), l2tx: num(l2.tx_bytes),
			ikein: num(ch.in_bytes), ikeout: num(ch.out_bytes)
		};
		var rates = null;
		if (prev[id] && now > prev[id].t) {
			var dt = (now - prev[id].t) / 1000;
			function rate(a, b) {
				var d = a - b;
				return d >= 0 ? d / dt : null;
			}
			rates = {
				l2rx: rate(cur.l2rx, prev[id].l2rx),
				l2tx: rate(cur.l2tx, prev[id].l2tx),
				ikein: rate(cur.ikein, prev[id].ikein),
				ikeout: rate(cur.ikeout, prev[id].ikeout)
			};
		}
		it._rates = rates;
		prev[id] = cur;
	});

	glob.instances = instances;

	var cards = ids.map(function(id) {
		var it = instances[id];
		return renderInstanceCard(it, glob, it._rates);
	});
	if (!cards.length) {
		cards.push(E('div', { 'class': 'l2tp-card' }, [
			E('div', { 'class': 'l2tp-muted' }, '还没有配置任何 L2TP 实例，请在下方新增。')
		]));
	}

	var logs = (data.logs || []).slice(-40).join('\n');

	var style = E('style', {}, [
		'.l2tp-status{margin-bottom:16px}',
		'.l2tp-status .l2tp-card{border:1px solid rgba(128,128,128,.35);border-radius:6px;padding:10px 12px;margin-bottom:10px;background:rgba(128,128,128,.04)}',
		'.l2tp-status .l2tp-card-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px;margin-bottom:6px}',
		'.l2tp-status .l2tp-badges{display:inline-flex;flex-wrap:wrap;gap:4px}',
		'.l2tp-badge{display:inline-block;padding:1px 7px;border-radius:9px;font-size:11px;line-height:1.6;color:#fff;background:#777;white-space:nowrap}',
		'.l2tp-badge-ok{background:#2e7d32}',
		'.l2tp-badge-warn{background:#b26a00}',
		'.l2tp-badge-err{background:#b3261e}',
		'.l2tp-badge-info{background:#1565c0}',
		'.l2tp-badge-muted{background:#777}',
		'.l2tp-status .l2tp-muted{color:rgba(128,128,128,.95);font-size:12px}',
		'.l2tp-status .l2tp-kv-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:4px 14px}',
		'.l2tp-status .l2tp-kv{display:flex;gap:8px;align-items:baseline;min-width:0}',
		'.l2tp-status .l2tp-k{flex:0 0 126px;font-size:12px;color:rgba(128,128,128,.95)}',
		'.l2tp-status .l2tp-v{flex:1 1 auto;min-width:0;word-break:break-all;font-size:12px}',
		'.l2tp-status .l2tp-mono{font-family:monospace;font-size:11.5px}',
		'.l2tp-status .l2tp-sub{margin-top:8px;padding-top:7px;border-top:1px dashed rgba(128,128,128,.3)}',
		'.l2tp-status .l2tp-sub-title{font-weight:600;font-size:12px;margin-bottom:4px}',
		'.l2tp-status .l2tp-hint{margin:6px 0;padding:6px 9px;border-left:3px solid #b26a00;background:rgba(178,106,0,.1);font-size:12px}',
		'.l2tp-status .l2tp-hint ul{margin:3px 0 0 18px;padding:0}',
		'.l2tp-status .l2tp-routes{margin-top:4px}',
		'.l2tp-status .l2tp-route-list{margin:2px 0 0 18px;padding:0;font-size:11.5px;font-family:monospace}',
		'.l2tp-status .l2tp-logs pre{max-height:240px;overflow:auto;white-space:pre-wrap;font-size:11px;margin:4px 0 0;padding:6px;border:1px solid rgba(128,128,128,.25);border-radius:4px}'
	].join('\n'));

	var refreshBtn = E('button', {
		'type': 'button',
		'class': 'btn cbi-button cbi-button-action',
		'click': function() {
			if (renderStatus._refresh) renderStatus._refresh();
		}
	}, '刷新状态');

	return E('div', { id: 'l2tp-status-panel', 'class': 'l2tp-status' }, [
		style,
		E('div', { 'class': 'l2tp-card l2tp-global' }, [
			E('div', { 'class': 'l2tp-card-head' }, [
				E('strong', {}, 'VPN 实时状态'),
				E('span', { 'class': 'l2tp-badges' }, [
					E('span', { 'class': 'l2tp-muted' }, '更新于 ' + (data.time || '')),
					refreshBtn,
					E('span', { 'class': 'l2tp-muted' }, '每 5 秒自动刷新')
				])
			])
		]),
		renderGlobalCard(glob, instances)
	].concat(cards, [
		E('details', { 'class': 'l2tp-card l2tp-logs' }, [
			E('summary', {}, '最近 VPN 日志 (' + (data.logs || []).slice(-40).length + ' 条)'),
			E('pre', {}, logs || '暂无日志')
		])
	]));
}

return view.extend({
	load: function() {
		return Promise.all([
			uci.load('l2tp'),
			fetchStatus().catch(function(e) { return { error: e.message || String(e) }; })
		]);
	},

	render: function(data) {
		var self = this;
		this.prev = {};
		this.refreshing = false;

		function buildStatus() {
			return renderStatus(data[1], self.prev);
		}

		var statusEl = buildStatus();
		var statusHolder = E('div', {}, statusEl);

		function refresh() {
			if (self.refreshing) return Promise.resolve();
			self.refreshing = true;
			return fetchStatus().then(function(st) {
				data[1] = st;
			}).catch(function(e) {
				data[1] = { error: e.message || String(e) };
			}).then(function() {
				var old = document.getElementById('l2tp-status-panel');
				if (old) {
					var fresh = renderStatus(data[1], self.prev);
					old.parentNode.replaceChild(fresh, old);
				}
				self.refreshing = false;
			});
		}
		renderStatus._refresh = refresh;
		this.refreshStatus = refresh;

		if (this.timer) window.clearInterval(this.timer);
		this.timer = window.setInterval(function() {
			if (!document.getElementById('l2tp-status-panel')) {
				window.clearInterval(self.timer);
				self.timer = null;
				return;
			}
			refresh();
		}, 5000);

		var m, s, o;

		m = new form.Map('l2tp', 'L2TP/IPsec 多实例',
			'配置多个 L2TP/IPsec（预共享密钥）服务器实例。每个实例对应一个 L2TP 接口和一条 strongSwan 连接；' +
			'勾选“启用”并点击“保存并应用”后会自动建立 IPsec 通道并拨号。' +
			'“默认出口”用于指定主用实例，只有主用实例的 IPv6 前缀会下发到局域网。');

		s = m.section(form.GridSection, 'instance', 'L2TP 实例');
		s.anonymous = true;
		s.addremove = true;
		s.sortable = true;
		s.nodescriptions = true;
		s.addbtntitle = '新增实例';
		s.modaltitle = 'L2TP 实例设置';

		o = s.option(form.Flag, 'enabled', '启用');
		o.default = '1';
		o.rmempty = false;

		o = s.option(form.Value, 'label', '名称');
		o.placeholder = '例如：公司 VPN';
		o.rmempty = true;

		o = s.option(form.Value, 'server', '服务器地址');
		o.placeholder = 'vpn.example.com 或 IP 地址';
		o.rmempty = false;

		o = s.option(form.Flag, 'default', '默认出口');
		o.default = '0';
		o.rmempty = false;
		o.description = '主用实例：其 IPv6 前缀将下发到局域网，并作为默认 IPv6 出口';

		o = s.option(form.Flag, 'ipv6', 'IPv6 (DHCPv6-PD)');
		o.default = '1';
		o.rmempty = false;

		o = s.option(form.Value, 'username', '用户名');
		o.modalonly = true;
		o.rmempty = false;

		o = s.option(form.Value, 'password', '密码');
		o.modalonly = true;
		o.password = true;
		o.rmempty = false;

		o = s.option(form.Value, 'psk', 'IPsec 预共享密钥 (PSK)');
		o.modalonly = true;
		o.password = true;
		o.rmempty = false;

		o = s.option(form.Value, 'mtu', 'L2TP MTU');
		o.modalonly = true;
		o.datatype = 'range(576,1500)';
		o.default = '1404';
		o.placeholder = '1404';
		o.rmempty = true;

		o = s.option(form.Value, 'reqprefix', 'IPv6 前缀长度');
		o.modalonly = true;
		o.datatype = 'range(48,64)';
		o.default = '60';
		o.placeholder = '60';
		o.depends('ipv6', '1');
		o.rmempty = true;

		return m.render().then(function(mapEl) {
			return E([ statusHolder, mapEl ]);
		});
	}
});
