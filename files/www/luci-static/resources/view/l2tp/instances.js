'use strict';
'require view';
'require uci';
'require fs';
'require ui';

function isYes(v) {
	return v === true || v === 1 || v === '1' || v === 'true';
}

function num(v) {
	var n = Number(v);
	return isFinite(n) ? n : 0;
}

function trim(v) {
	return String(v == null ? '' : v).trim();
}

function dash(v) {
	return (v === undefined || v === null || v === '') ? '—' : v;
}

function fmtBytes(n) {
	n = num(n);
	if (n < 1024) return n + ' B';
	var units = [ 'KB', 'MB', 'GB', 'TB' ];
	var i = -1;
	do {
		n = n / 1024;
		i++;
	} while (n >= 1024 && i < units.length - 1);
	return n.toFixed(n >= 10 ? 1 : 2) + ' ' + units[i];
}

function fmtBits(bytesPerSec) {
	var n = num(bytesPerSec);
	if (n < 0) return '—';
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
	if (!sec) return '—';
	var d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600),
	    m = Math.floor((sec % 3600) / 60);
	if (d) return d + ' 天 ' + h + ' 小时';
	if (h) return h + ' 小时 ' + m + ' 分';
	if (m) return m + ' 分钟';
	return sec + ' 秒';
}

function execJson(cmd, args) {
	return fs.exec(cmd, args || []).then(function(res) {
		var out = res;
		if (res && typeof res === 'object') {
			if (res.code !== undefined && res.code !== 0 && !res.stdout)
				throw new Error((res.stderr || ('exit code ' + res.code)).trim());
			out = res.stdout;
		}
		out = String(out || '').trim();
		if (!out)
			throw new Error('设备没有返回数据');
		return JSON.parse(out);
	});
}

function fetchStatus() {
	return execJson('/usr/share/l2tp-status.sh', []);
}

function parseExec(res) {
	var out = res;
	if (res && typeof res === 'object') {
		if (res.code !== undefined && res.code !== 0 && !res.stdout)
			throw new Error((res.stderr || ('操作失败，错误码 ' + res.code)).trim());
		out = res.stdout;
	}
	out = String(out || '').trim();
	if (!out) return { ok: true };
	try {
		return JSON.parse(out);
	} catch (e) {
		return { ok: true, raw: out };
	}
}

function sleep(ms) {
	return new Promise(function(resolve) { window.setTimeout(resolve, ms); });
}

function uciInstances() {
	return uci.sections('l2tp', 'instance') || [];
}

function nextId() {
	var used = {};
	uciInstances().forEach(function(s) { used[s['.name']] = 1; });
	var i = 1;
	while (used['vpn' + i] || used['r' + i]) i++;
	return 'vpn' + i;
}

function looksLikeIp(v) {
	v = trim(v);
	return /^\d{1,3}(\.\d{1,3}){3}$/.test(v) || v.indexOf(':') >= 0;
}

function wanReady(glob) {
	return !!(glob && (glob.wan4 || glob.wan6));
}

function instanceView(inst, glob) {
	var ike = inst.ike || {}, child = inst.child || {}, l2 = inst.l2tp || {}, l6 = inst.l2tp6 || {};
	var enabled = isYes(inst.enabled);
	var ipv6 = isYes(inst.ipv6_enabled);
	var primary = isYes(inst.primary);
	var resolved = isYes(inst.resolved) || looksLikeIp(inst.server_ip) || looksLikeIp(inst.server_cfg);
	var ikeLocalOk = ike.local_valid === undefined || ike.local_valid === null || isYes(ike.local_valid);
	var ikeOk = ike.state === 'ESTABLISHED' && ikeLocalOk;
	var childOk = child.state === 'INSTALLED' && ikeLocalOk;
	var l2Ok = isYes(l2.up);
	var l2Pending = isYes(l2.pending);
	var v6Ok = !ipv6 || isYes(l6.up);
	var v6Pending = ipv6 && isYes(l6.pending);
	var wanOk = wanReady(glob);
	var connected = enabled && ikeOk && childOk && l2Ok;
	var healthy = connected && v6Ok;
	var act4 = (glob && glob.active_v4) || {};
	var act6 = (glob && glob.active_v6) || {};
	var devName = 'l2tp-l2tp_' + inst.id;
	var isV4Exit = enabled && act4.dev === devName;
	var isV6Exit = enabled && ipv6 && act6.dev === devName;

	var steps = [
		{ key: 'wan', label: '蜂窝网络', ok: wanOk, wait: false, fail: '路由器当前没有可用的蜂窝网络' },
		{ key: 'dns', label: '服务器', ok: resolved, wait: false, fail: '服务器地址解析失败，请检查域名或网络' },
		{ key: 'ipsec', label: '加密通道', ok: ikeOk && childOk, wait: enabled && resolved && wanOk && !(ikeOk && childOk), fail: !ikeLocalOk ? '加密通道还绑在旧的蜂窝地址上，系统会自动重建' : (ikeOk ? '加密通道未完成，服务器可能不支持当前 IPsec 模式' : '加密通道未建立，请检查服务器地址和预共享密钥') },
		{ key: 'l2tp', label: '账号拨号', ok: l2Ok, wait: l2Pending || (ikeOk && childOk && !l2Ok), fail: '拨号失败，请检查用户名和密码' },
		{ key: 'ipv6', label: 'IPv6', ok: v6Ok, wait: v6Pending || (ipv6 && l2Ok && !v6Ok), fail: 'IPv6 前缀还没拿到，可稍后再试或先关闭 IPv6', skip: !ipv6 }
	];

	var tone = 'muted', stateText = '已停用', problem = '', action = '';
	if (!enabled) {
		problem = '这个 VPN 已停用，不会自动连接。';
		action = '需要使用时，点“启用”即可。';
	} else if (healthy && primary && !isV4Exit) {
		tone = 'warn';
		stateText = '出口未切换';
		problem = 'VPN 已连通，但当前默认上网还没有走这个 VPN。';
		action = '系统会自动检查并恢复；若持续如此，请点“重新连接”。';
	} else if (healthy) {
		tone = 'ok';
		stateText = '已连接';
	} else if (!wanOk) {
		tone = 'err';
		stateText = '网络不可用';
		problem = '路由器当前没有蜂窝网络，VPN 无法建立。';
		action = '请先确认 SIM 卡、信号和蜂窝数据是否正常。';
	} else if (!resolved) {
		tone = 'err';
		stateText = '地址无效';
		problem = '无法解析服务器地址“' + (inst.server_cfg || '') + '”。';
		action = '请检查域名是否写对，或改填服务器 IP。';
	} else if (!inst.conn_loaded) {
		tone = 'err';
		stateText = '未加载';
		problem = '系统还没有加载这条 VPN 配置。';
		action = '请打开编辑页，确认服务器和预共享密钥后重新保存。';
	} else if (!ikeLocalOk) {
		tone = 'warn';
		stateText = '正在恢复';
		problem = '蜂窝网络地址已变化，旧的加密通道已经失效。';
		action = '系统会拆除旧通道并自动重连，请稍等。';
	} else if (!ikeOk) {
		tone = 'err';
		stateText = '连接失败';
		problem = '还没连上服务器的加密通道。';
		action = '请核对服务器地址和预共享密钥，然后点“重新连接”。';
	} else if (!childOk) {
		tone = 'warn';
		stateText = '连接中';
		problem = '加密通道已建立，但数据通道还没准备好。';
		action = '请稍等片刻；若一直如此，请确认服务器支持 L2TP/IPsec。';
	} else if (l2Pending) {
		tone = 'warn';
		stateText = '正在拨号';
		problem = '正在用账号拨号。若多次失败，系统会自动重建加密通道。';
		action = '请稍等。只有反复失败且通道重建后仍不通，再检查用户名和密码。';
	} else if (!l2Ok) {
		tone = 'err';
		stateText = '拨号失败';
		problem = '加密通道已通，但账号拨号没有成功。';
		action = '请核对用户名和密码，然后点“重新连接”。';
	} else if (ipv6 && !v6Ok) {
		tone = 'warn';
		stateText = '部分可用';
		problem = 'IPv4 已连通，但 IPv6 前缀还没就绪。';
		action = '可先正常使用 IPv4；若需要 IPv6，请稍后再看或重新连接。';
	} else {
		tone = 'warn';
		stateText = '连接中';
		problem = '正在建立连接。';
		action = '请稍等几秒，页面会自动刷新。';
	}

	return {
		enabled: enabled,
		ipv6: ipv6,
		primary: primary,
		connected: connected,
		healthy: healthy,
		tone: tone,
		stateText: stateText,
		problem: problem,
		action: action,
		steps: steps,
		isV4Exit: isV4Exit,
		isV6Exit: isV6Exit,
		l2: l2,
		l6: l6,
		ike: ike,
		child: child
	};
}

function overallView(data) {
	var glob = data.global || {};
	var instances = data.instances || {};
	var ids = Object.keys(instances);
	var views = ids.map(function(id) {
		return { id: id, inst: instances[id], view: instanceView(instances[id], glob) };
	});
	var enabled = views.filter(function(x) { return x.view.enabled; });
	var healthy = views.filter(function(x) { return x.view.healthy; });
	var connected = views.filter(function(x) { return x.view.connected; });
	var primary = views.filter(function(x) { return x.view.primary; })[0] || enabled[0] || views[0];
	var act4 = glob.active_v4 || {};
	var usingVpn = /^l2tp-l2tp_/.test(act4.dev || '');
	var wanOk = wanReady(glob);

	var tone = 'muted', title = '还没有 VPN', summary = '添加一个 VPN 后，路由器就可以通过它上网。';
	var problem = '', action = '';

	if (!ids.length) {
		tone = 'muted';
	} else if (!enabled.length) {
		tone = 'muted';
		title = 'VPN 已全部停用';
		summary = wanOk ? '当前通过蜂窝网络上网。' : '当前没有可用的上网出口。';
		problem = '所有 VPN 都处于停用状态。';
		action = '打开需要使用的 VPN，点“启用”。';
	} else if (healthy.length && usingVpn) {
		tone = 'ok';
		title = 'VPN 工作正常';
		summary = '当前通过“' + ((primary && (primary.inst.label || primary.id)) || 'VPN') + '”上网。';
	} else if (connected.length) {
		tone = 'warn';
		title = 'VPN 部分可用';
		summary = usingVpn ? '主连接已建立，但仍有项目需要处理。' : 'VPN 已连接，但默认上网还没切过去。';
		problem = (primary && primary.view.problem) || '连接尚未完全就绪。';
		action = (primary && primary.view.action) || '请查看下方步骤，或点“重新连接”。';
	} else if (enabled.some(function(x) { return x.view.tone === 'warn'; })) {
		tone = 'warn';
		title = '正在连接 VPN';
		summary = wanOk ? '蜂窝网络正常，正在建立 VPN。' : '正在尝试连接。';
		problem = (primary && primary.view.problem) || '';
		action = (primary && primary.view.action) || '请稍等，页面会自动刷新。';
	} else {
		tone = 'err';
		title = 'VPN 连接失败';
		summary = wanOk ? '蜂窝网络正常，但 VPN 没有连上。当前可能无法按预期上网。' : '蜂窝网络和 VPN 都不可用。';
		problem = (primary && primary.view.problem) || 'VPN 未能建立连接。';
		action = (primary && primary.view.action) || '请按下方提示检查后重新连接。';
	}

	return {
		tone: tone,
		title: title,
		summary: summary,
		problem: problem,
		action: action,
		primary: primary,
		views: views,
		usingVpn: usingVpn,
		wanOk: wanOk,
		glob: glob
	};
}

return view.extend({
	handleSaveApply: null,
	handleSave: null,
	handleReset: null,

	load: function() {
		return Promise.all([
			uci.load('l2tp'),
			fetchStatus().catch(function(e) { return { error: e.message || String(e) }; })
		]);
	},

	render: function(data) {
		this.status = data[1] || {};
		this.prev = {};
		this.rates = {};
		this.expanded = this.expanded || {};
		this.logsOpen = !!this.logsOpen;
		this.busy = false;
		this.notice = '';
		this.modalOpen = false;

		this.ensureCss();
		this.root = E('div', { 'class': 'l2tp-app', 'id': 'l2tp-app' });
		if (this.status && this.status.instances)
			this.computeRates(this.status.instances);
		this.paint();
		this.startTimer();
		return this.root;
	},

	startTimer: function() {
		var self = this;
		if (this.timer) window.clearInterval(this.timer);
		this.timer = window.setInterval(function() {
			if (!document.getElementById('l2tp-app')) {
				window.clearInterval(self.timer);
				self.timer = null;
				return;
			}
			if (self.busy || self.modalOpen) return;
			self.refreshStatus();
		}, 5000);
	},

	refreshStatus: function() {
		var self = this;
		return fetchStatus().then(function(st) {
			self.status = st;
			self.computeRates(st.instances || {});
			self.paint();
		}).catch(function(e) {
			self.status = { error: e.message || String(e) };
			self.paint();
		});
	},

	setBusy: function(text) {
		this.busy = true;
		this.notice = text || '正在处理…';
		this.paint();
	},

	clearBusy: function(text) {
		this.busy = false;
		this.notice = text || '';
		this.paint();
	},

	applyConfig: function(okText) {
		var self = this;
		self.setBusy('正在保存并应用，请稍候…');
		return uci.save().then(function() {
			return uci.apply(30);
		}).then(function() {
			return sleep(2500);
		}).then(function() {
			uci.unload('l2tp');
			return uci.load('l2tp');
		}).then(function() {
			return self.refreshStatus();
		}).then(function() {
			self.clearBusy(okText || '已保存');
			window.setTimeout(function() {
				if (self.notice === (okText || '已保存')) {
					self.notice = '';
					self.paint();
				}
			}, 2500);
		}).catch(function(e) {
			self.clearBusy('');
			ui.addNotification(null, E('p', {}, '保存失败：' + (e.message || e)), 'error');
		});
	},

	reconnect: function(id) {
		var self = this;
		self.setBusy('正在重新连接，请稍候…');
		return fs.exec('/usr/share/l2tp-ctl.sh', [ 'reconnect', id ]).then(function(res) {
			var out = parseExec(res);
			if (out && out.ok === false)
				throw new Error(out.error || '重新连接失败');
			return sleep(4000);
		}).then(function() {
			return self.refreshStatus();
		}).then(function() {
			self.clearBusy('已发起重新连接');
			window.setTimeout(function() {
				if (self.notice === '已发起重新连接') {
					self.notice = '';
					self.paint();
				}
			}, 2500);
		}).catch(function(e) {
			self.clearBusy('');
			ui.addNotification(null, E('p', {}, e.message || String(e)), 'error');
		});
	},

	setEnabled: function(id, enabled) {
		uci.set('l2tp', id, 'enabled', enabled ? '1' : '0');
		return this.applyConfig(enabled ? '已启用' : '已停用');
	},

	setDefault: function(id) {
		uciInstances().forEach(function(s) {
			uci.set('l2tp', s['.name'], 'default', s['.name'] === id ? '1' : '0');
		});
		return this.applyConfig('已设为默认出口');
	},

	deleteInstance: function(id, label) {
		var self = this;
		self.modalOpen = true;
		ui.showModal('删除 VPN', [
			E('p', {}, '确定删除“' + (label || id) + '”吗？删除后需要重新填写服务器和账号。'),
			E('div', { 'class': 'right' }, [
				E('button', {
					'class': 'btn',
					'click': function() {
						self.modalOpen = false;
						ui.hideModal();
					}
				}, '取消'),
				' ',
				E('button', {
					'class': 'btn cbi-button-negative',
					'click': function() {
						ui.hideModal();
						self.modalOpen = false;
						var remain = uciInstances().filter(function(s) { return s['.name'] !== id; });
						var wasDefault = uci.get('l2tp', id, 'default') === '1';
						uci.remove('l2tp', id);
						if (wasDefault && remain.length)
							uci.set('l2tp', remain[0]['.name'], 'default', '1');
						self.applyConfig('已删除');
					}
				}, '删除')
			])
		]);
	},

	openEditor: function(id) {
		var self = this;
		var isNew = !id;
		var sid = id || nextId();
		var first = uciInstances().length === 0;
		var vals = {
			label: isNew ? '' : (uci.get('l2tp', sid, 'label') || ''),
			server: isNew ? '' : (uci.get('l2tp', sid, 'server') || ''),
			username: isNew ? '' : (uci.get('l2tp', sid, 'username') || ''),
			password: isNew ? '' : (uci.get('l2tp', sid, 'password') || ''),
			psk: isNew ? '' : (uci.get('l2tp', sid, 'psk') || ''),
			enabled: isNew ? '1' : (uci.get('l2tp', sid, 'enabled') || '1'),
			'default': isNew ? (first ? '1' : '0') : (uci.get('l2tp', sid, 'default') || '0'),
			ipv6: isNew ? '1' : (uci.get('l2tp', sid, 'ipv6') || '1'),
			mtu: isNew ? '1404' : (uci.get('l2tp', sid, 'mtu') || '1404'),
			reqprefix: isNew ? '60' : (uci.get('l2tp', sid, 'reqprefix') || '60')
		};

		function field(label, key, attrs) {
			attrs = attrs || {};
			return E('label', { 'class': 'l2tp-field' }, [
				E('span', {}, label),
				E('input', Object.assign({
					'type': attrs.type || 'text',
					'value': vals[key],
					'placeholder': attrs.placeholder || '',
					'data-key': key
				}, attrs.extra || {}))
			]);
		}

		function check(label, key, hint) {
			return E('label', { 'class': 'l2tp-check' }, [
				E('input', {
					'type': 'checkbox',
					'data-key': key,
					'checked': vals[key] === '1' ? 'checked' : null
				}),
				E('span', {}, [
					E('strong', {}, label),
					hint ? E('small', {}, hint) : ''
				])
			]);
		}

		var body = E('div', { 'class': 'l2tp-form' }, [
			E('p', { 'class': 'l2tp-form-lead' }, isNew
				? '填写服务商提供的 4 项信息即可。保存后会自动连接。'
				: '修改后保存，系统会自动重新连接。'),
			field('名称', 'label', { placeholder: '例如：公司 VPN' }),
			field('服务器地址', 'server', { placeholder: 'vpn.example.com 或 IP' }),
			field('用户名', 'username', { placeholder: 'VPN 用户名' }),
			field('密码', 'password', { type: 'password', placeholder: 'VPN 密码' }),
			field('预共享密钥', 'psk', { type: 'password', placeholder: 'IPsec PSK' }),
			check('启用这个 VPN', 'enabled', '关闭后不会自动连接'),
			check('作为默认出口', 'default', '上网优先走这个 VPN，IPv6 也会发给局域网'),
			E('details', { 'class': 'l2tp-advanced' }, [
				E('summary', {}, '高级选项'),
				check('启用 IPv6', 'ipv6', '向服务器申请 IPv6 前缀'),
				field('MTU', 'mtu', { placeholder: '1404' }),
				field('IPv6 前缀长度', 'reqprefix', { placeholder: '60' })
			]),
			E('div', { 'class': 'l2tp-form-error', 'id': 'l2tp-form-error' }),
			E('div', { 'class': 'right' }, [
				E('button', {
					'class': 'btn',
					'click': function() {
						self.modalOpen = false;
						ui.hideModal();
					}
				}, '取消'),
				' ',
				E('button', {
					'class': 'btn cbi-button-positive important',
					'click': function() { self.saveEditor(sid, isNew); }
				}, '保存并连接')
			])
		]);

		self.modalOpen = true;
		ui.showModal(isNew ? '添加 VPN' : '编辑 VPN', [ body ]);
	},

	saveEditor: function(sid, isNew) {
		var modal = document.querySelector('#modal_overlay .modal');
		if (!modal) return;
		var get = function(key) {
			var el = modal.querySelector('[data-key="' + key + '"]');
			if (!el) return '';
			if (el.type === 'checkbox') return el.checked ? '1' : '0';
			return trim(el.value);
		};
		var errEl = modal.querySelector('#l2tp-form-error');
		var vals = {
			label: get('label'),
			server: get('server'),
			username: get('username'),
			password: get('password'),
			psk: get('psk'),
			enabled: get('enabled'),
			'default': get('default'),
			ipv6: get('ipv6'),
			mtu: get('mtu') || '1404',
			reqprefix: get('reqprefix') || '60'
		};

		if (!vals.server) return errEl.textContent = '请填写服务器地址';
		if (!vals.username) return errEl.textContent = '请填写用户名';
		if (!vals.password) return errEl.textContent = '请填写密码';
		if (!vals.psk) return errEl.textContent = '请填写预共享密钥';
		if (!/^\d+$/.test(vals.mtu) || num(vals.mtu) < 576 || num(vals.mtu) > 1500)
			return errEl.textContent = 'MTU 请填写 576 到 1500 之间的数字';
		if (!/^\d+$/.test(vals.reqprefix) || num(vals.reqprefix) < 48 || num(vals.reqprefix) > 64)
			return errEl.textContent = 'IPv6 前缀长度请填写 48 到 64 之间的数字';

		if (isNew)
			uci.add('l2tp', 'instance', sid);

		uci.set('l2tp', sid, 'label', vals.label || sid);
		uci.set('l2tp', sid, 'server', vals.server);
		uci.set('l2tp', sid, 'username', vals.username);
		uci.set('l2tp', sid, 'password', vals.password);
		uci.set('l2tp', sid, 'psk', vals.psk);
		uci.set('l2tp', sid, 'enabled', vals.enabled);
		uci.set('l2tp', sid, 'ipv6', vals.ipv6);
		uci.set('l2tp', sid, 'mtu', vals.mtu);
		uci.set('l2tp', sid, 'reqprefix', vals.reqprefix);
		uci.set('l2tp', sid, 'default', vals['default']);

		if (vals['default'] === '1') {
			uciInstances().forEach(function(s) {
				if (s['.name'] !== sid)
					uci.set('l2tp', s['.name'], 'default', '0');
			});
		} else if (!uciInstances().some(function(s) {
			return s['.name'] !== sid && uci.get('l2tp', s['.name'], 'default') === '1';
		})) {
			uci.set('l2tp', sid, 'default', '1');
		}

		this.modalOpen = false;
		ui.hideModal();
		this.applyConfig(isNew ? '已添加并开始连接' : '已保存并重新连接');
	},

	computeRates: function(instances) {
		var now = Date.now();
		var prev = this.prev;
		var stored = this.rates || (this.rates = {});
		Object.keys(instances || {}).forEach(function(id) {
			var it = instances[id], l2 = it.l2tp || {};
			var cur = {
				t: now,
				l2rx: num(l2.rx_bytes), l2tx: num(l2.tx_bytes)
			};
			if (prev[id] && now > prev[id].t) {
				var dt = (now - prev[id].t) / 1000;
				stored[id] = {
					rx: cur.l2rx >= prev[id].l2rx ? (cur.l2rx - prev[id].l2rx) / dt : null,
					tx: cur.l2tx >= prev[id].l2tx ? (cur.l2tx - prev[id].l2tx) / dt : null
				};
			}
			prev[id] = cur;
		});
	},

	paint: function() {
		var self = this;
		var root = this.root;
		if (!root) return;

		var keepLogs = this.logsOpen;
		while (root.firstChild) root.removeChild(root.firstChild);

		if (this.status && this.status.error) {
			root.appendChild(E('div', { 'class': 'l2tp-hero l2tp-hero-err' }, [
				E('div', { 'class': 'l2tp-hero-kicker' }, 'VPN'),
				E('h2', {}, '状态读取失败'),
				E('p', {}, this.status.error),
				E('button', {
					'class': 'btn cbi-button-action',
					'click': function() { self.refreshStatus(); }
				}, '重试')
			]));
			return;
		}

		var data = this.status || {};
		var instances = data.instances || {};
		var ov = overallView(data);
		var primary = ov.primary;
		var rates = primary && this.rates[primary.id];
		var uptime = primary && primary.view.l2 && primary.view.l2.uptime;

		root.appendChild(E('div', { 'class': 'l2tp-top' }, [
			E('div', {}, [
				E('div', { 'class': 'l2tp-kicker' }, 'VPN'),
				E('h2', {}, 'L2TP / IPsec'),
				E('p', {}, '看状态、查原因、一键处理。添加 VPN 只需填写服务商给的信息。')
			]),
			E('div', { 'class': 'l2tp-top-actions' }, [
				E('button', {
					'class': 'btn',
					'disabled': this.busy ? 'disabled' : null,
					'click': function() { self.refreshStatus(); }
				}, '刷新'),
				E('button', {
					'class': 'btn cbi-button-positive important',
					'disabled': this.busy ? 'disabled' : null,
					'click': function() { self.openEditor(null); }
				}, '添加 VPN')
			])
		]));

		if (this.notice) {
			root.appendChild(E('div', { 'class': 'l2tp-notice' }, this.notice));
		}

		root.appendChild(E('div', { 'class': 'l2tp-hero l2tp-hero-' + ov.tone }, [
			E('div', { 'class': 'l2tp-hero-main' }, [
				E('div', { 'class': 'l2tp-hero-status' }, [
					E('span', { 'class': 'l2tp-dot' }),
					E('strong', {}, ov.title)
				]),
				E('p', {}, ov.summary),
				ov.problem ? E('div', { 'class': 'l2tp-hero-help' }, [
					E('div', {}, [ E('strong', {}, '原因：'), ov.problem ]),
					ov.action ? E('div', {}, [ E('strong', {}, '建议：'), ov.action ]) : ''
				]) : ''
			]),
			E('div', { 'class': 'l2tp-metrics' }, [
				E('div', {}, [ E('span', {}, '当前出口'), E('strong', {}, ov.usingVpn ? ((primary && (primary.inst.label || primary.id)) || 'VPN') : (ov.wanOk ? '蜂窝网络' : '无')) ]),
				E('div', {}, [ E('span', {}, '已运行'), E('strong', {}, primary && primary.view.connected ? fmtUptime(uptime) : '—') ]),
				E('div', {}, [ E('span', {}, '下载'), E('strong', {}, rates && rates.rx != null ? fmtBits(rates.rx) : '—') ]),
				E('div', {}, [ E('span', {}, '上传'), E('strong', {}, rates && rates.tx != null ? fmtBits(rates.tx) : '—') ])
			]),
			ov.tone !== 'ok' && primary && primary.view.enabled ? E('div', { 'class': 'l2tp-hero-actions' }, [
				E('button', {
					'class': 'btn cbi-button-action important',
					'disabled': this.busy ? 'disabled' : null,
					'click': function() { self.reconnect(primary.id); }
				}, '重新连接'),
				E('button', {
					'class': 'btn',
					'disabled': this.busy ? 'disabled' : null,
					'click': function() { self.openEditor(primary.id); }
				}, '检查配置')
			]) : ''
		]));

		if (!ov.views.length) {
			root.appendChild(E('div', { 'class': 'l2tp-empty' }, [
				E('h3', {}, '还没有添加 VPN'),
				E('p', {}, '准备好服务器地址、用户名、密码和预共享密钥，就可以开始。'),
				E('button', {
					'class': 'btn cbi-button-positive important',
					'click': function() { self.openEditor(null); }
				}, '添加第一个 VPN')
			]));
		} else {
			ov.views.forEach(function(item) {
				root.appendChild(self.renderCard(item, data.global || {}));
			});
		}

		var logs = data.logs || [];
		root.appendChild(E('details', {
			'class': 'l2tp-logs',
			'open': keepLogs ? 'open' : null,
			'toggle': function(ev) { self.logsOpen = !!ev.target.open; }
		}, [
			E('summary', {}, '排错日志' + (logs.length ? '（' + logs.length + '）' : '')),
			E('p', { 'class': 'l2tp-muted' }, '这里只保留连接、拨号和失败相关记录，已隐藏频繁的保活心跳。'),
			E('pre', {}, logs.length ? logs.join('\n') : '暂无相关日志')
		]));

		root.appendChild(E('p', { 'class': 'l2tp-footnote' }, '状态每 5 秒自动刷新' + (data.time ? ' · 最近更新 ' + data.time : '')));
	},

	renderCard: function(item, glob) {
		var self = this;
		var inst = item.inst, view = item.view, id = item.id;
		var open = !!this.expanded[id];
		var rates = this.rates[id];
		var steps = E('ol', { 'class': 'l2tp-steps' }, view.steps.filter(function(s) { return !s.skip; }).map(function(step) {
			var cls = 'wait';
			if (!view.enabled) cls = 'off';
			else if (step.ok) cls = 'ok';
			else if (step.wait) cls = 'wait';
			else cls = 'err';
			return E('li', { 'class': 'l2tp-step l2tp-step-' + cls }, [
				E('span', { 'class': 'l2tp-step-mark' }, cls === 'ok' ? '✓' : (cls === 'err' ? '!' : (cls === 'off' ? '–' : '…'))),
				E('span', {}, step.label)
			]);
		}));

		var facts = [
			[ '服务器', inst.server_cfg || '未填写' ],
			[ '本机地址', view.l2.local_ip || '尚未获得' ],
			[ '流量', '↓ ' + fmtBytes(view.l2.rx_bytes) + '  ↑ ' + fmtBytes(view.l2.tx_bytes) ]
		];
		if (inst.server_ip && inst.server_ip !== inst.server_cfg)
			facts.splice(1, 0, [ '解析地址', inst.server_ip ]);
		if (view.ipv6)
			facts.push([ 'IPv6 前缀', view.l6.prefix ? view.l6.prefix + '/' + (view.l6.mask || '') : '尚未获得' ]);

		var actions = [];
		if (view.enabled) {
			actions.push(E('button', {
				'class': 'btn cbi-button-action',
				'disabled': this.busy ? 'disabled' : null,
				'click': function() { self.reconnect(id); }
			}, '重新连接'));
		} else {
			actions.push(E('button', {
				'class': 'btn cbi-button-positive',
				'disabled': this.busy ? 'disabled' : null,
				'click': function() { self.setEnabled(id, true); }
			}, '启用'));
		}
		if (!view.primary) {
			actions.push(E('button', {
				'class': 'btn',
				'disabled': this.busy ? 'disabled' : null,
				'click': function() { self.setDefault(id); }
			}, '设为默认出口'));
		}
		actions.push(E('button', {
			'class': 'btn',
			'disabled': this.busy ? 'disabled' : null,
			'click': function() { self.openEditor(id); }
		}, '编辑'));
		if (view.enabled) {
			actions.push(E('button', {
				'class': 'btn',
				'disabled': this.busy ? 'disabled' : null,
				'click': function() { self.setEnabled(id, false); }
			}, '停用'));
		}
		actions.push(E('button', {
			'class': 'btn cbi-button-negative',
			'disabled': this.busy ? 'disabled' : null,
			'click': function() { self.deleteInstance(id, inst.label); }
		}, '删除'));

		var details = E('div', { 'class': 'l2tp-details' }, [
			E('div', { 'class': 'l2tp-detail-grid' }, [
				E('div', {}, [ E('span', {}, '加密通道'), E('strong', {}, view.ike.state === 'ESTABLISHED' ? '已建立' : '未建立') ]),
				E('div', {}, [ E('span', {}, '拨号状态'), E('strong', {}, view.l2.up ? '已连通' : (view.l2.pending ? '拨号中' : '未连通')) ]),
				E('div', {}, [ E('span', {}, '对端地址'), E('strong', {}, dash(view.l2.peer_ip)) ]),
				E('div', {}, [ E('span', {}, '实时速率'), E('strong', {}, rates && rates.rx != null ? ('↓ ' + fmtBits(rates.rx) + '  ↑ ' + fmtBits(rates.tx)) : '—') ]),
				E('div', {}, [ E('span', {}, 'DNS'), E('strong', {}, (view.l2.dns || []).join(', ') || '—') ]),
				E('div', {}, [ E('span', {}, 'MTU'), E('strong', {}, dash(view.l2.mtu)) ]),
				E('div', {}, [ E('span', {}, 'IPv4 默认出口'), E('strong', {}, view.isV4Exit ? '是' : '否') ]),
				E('div', {}, [ E('span', {}, 'IPv6 默认出口'), E('strong', {}, view.isV6Exit ? '是' : '否') ]),
				E('div', {}, [ E('span', {}, '局域网 IPv6'), E('strong', {}, glob.lan_v6 ? glob.lan_v6 + '/' + (glob.lan_v6_mask || '') : '未分配') ]),
				E('div', {}, [ E('span', {}, '蜂窝地址'), E('strong', {}, dash(glob.wan4)) ])
			]),
			E('details', { 'class': 'l2tp-tech' }, [
				E('summary', {}, '技术详情'),
				E('div', { 'class': 'l2tp-detail-grid' }, [
					E('div', {}, [ E('span', {}, 'IKE'), E('strong', {}, dash(view.ike.state) + (view.ike.version ? ' / ' + view.ike.version : '')) ]),
					E('div', {}, [ E('span', {}, 'IKE 提案'), E('strong', {}, dash(trim(view.ike.proposal))) ]),
					E('div', {}, [ E('span', {}, 'ESP'), E('strong', {}, dash(view.child.state) + (view.child.mode ? ' / ' + view.child.mode : '')) ]),
					E('div', {}, [ E('span', {}, 'ESP 提案'), E('strong', {}, dash(view.child.proposal)) ]),
					E('div', {}, [ E('span', {}, '接口'), E('strong', {}, dash(view.l2.ifname) + ' / ' + dash(view.l2.device)) ]),
					E('div', {}, [ E('span', {}, '丢包'), E('strong', {}, 'RX ' + num(view.l2.rx_dropped) + ' / TX ' + num(view.l2.tx_dropped)) ])
				])
			])
		]);

		return E('section', { 'class': 'l2tp-card l2tp-card-' + view.tone }, [
			E('div', { 'class': 'l2tp-card-head' }, [
				E('div', {}, [
					E('h3', {}, inst.label || id),
					E('div', { 'class': 'l2tp-card-sub' }, inst.server_cfg || '未填写服务器')
				]),
				E('div', { 'class': 'l2tp-pills' }, [
					E('span', { 'class': 'l2tp-pill l2tp-pill-' + view.tone }, view.stateText),
					view.primary ? E('span', { 'class': 'l2tp-pill l2tp-pill-info' }, '默认出口') : '',
					view.isV4Exit ? E('span', { 'class': 'l2tp-pill l2tp-pill-ok' }, '正在使用') : ''
				])
			]),
			steps,
			view.problem && view.tone !== 'ok' ? E('div', { 'class': 'l2tp-help' }, [
				E('div', {}, [ E('strong', {}, '原因：'), view.problem ]),
				view.action ? E('div', {}, [ E('strong', {}, '建议：'), view.action ]) : ''
			]) : '',
			E('div', { 'class': 'l2tp-facts' }, facts.map(function(pair) {
				return E('div', {}, [ E('span', {}, pair[0]), E('strong', {}, pair[1]) ]);
			})),
			E('div', { 'class': 'l2tp-actions' }, actions),
			E('button', {
				'class': 'l2tp-more',
				'type': 'button',
				'click': function() {
					self.expanded[id] = !self.expanded[id];
					self.paint();
				}
			}, open ? '收起详情' : '查看详情'),
			open ? details : ''
		]);
	},

	ensureCss: function() {
		if (document.getElementById('l2tp-app-css')) return;
		document.head.appendChild(E('style', { 'id': 'l2tp-app-css' }, this.css()));
	},

	css: function() {
		return [
			'.l2tp-app{max-width:980px;margin:0 0 24px;color:inherit;font-size:14px;line-height:1.5}',
			'.l2tp-app h2,.l2tp-app h3{margin:0;font-weight:650}',
			'.l2tp-top{display:flex;justify-content:space-between;gap:16px;align-items:flex-start;margin-bottom:16px}',
			'.l2tp-kicker{font-size:12px;letter-spacing:.08em;text-transform:uppercase;opacity:.65;margin-bottom:4px}',
			'.l2tp-top h2{font-size:26px}',
			'.l2tp-top p,.l2tp-muted,.l2tp-footnote,.l2tp-card-sub{opacity:.72}',
			'.l2tp-top-actions,.l2tp-actions,.l2tp-hero-actions{display:flex;flex-wrap:wrap;gap:8px}',
			'.l2tp-notice{margin:0 0 12px;padding:10px 12px;border-radius:10px;background:rgba(37,99,235,.14)}',
			'.l2tp-hero,.l2tp-card,.l2tp-empty,.l2tp-logs{border:1px solid rgba(127,127,127,.28);border-radius:16px;padding:18px;margin-bottom:14px;background:rgba(127,127,127,.06)}',
			'.l2tp-hero-ok{border-color:rgba(34,197,94,.45)}',
			'.l2tp-hero-warn{border-color:rgba(245,158,11,.5)}',
			'.l2tp-hero-err{border-color:rgba(239,68,68,.5)}',
			'.l2tp-hero-status{display:flex;align-items:center;gap:10px;font-size:22px;margin-bottom:6px}',
			'.l2tp-dot{width:12px;height:12px;border-radius:50%;background:#9ca3af;display:inline-block}',
			'.l2tp-hero-ok .l2tp-dot{background:#22c55e}',
			'.l2tp-hero-warn .l2tp-dot{background:#f59e0b}',
			'.l2tp-hero-err .l2tp-dot{background:#ef4444}',
			'.l2tp-hero p{margin:0 0 12px;font-size:15px}',
			'.l2tp-hero-help,.l2tp-help{margin:10px 0 14px;padding:12px;border-radius:12px;background:rgba(245,158,11,.12)}',
			'.l2tp-hero-err .l2tp-hero-help,.l2tp-card-err .l2tp-help{background:rgba(239,68,68,.12)}',
			'.l2tp-metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}',
			'.l2tp-facts,.l2tp-detail-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px}',
			'.l2tp-metrics>div,.l2tp-facts>div,.l2tp-detail-grid>div{padding:10px 12px;border-radius:12px;background:rgba(127,127,127,.08)}',
			'.l2tp-metrics span,.l2tp-facts span,.l2tp-detail-grid span{display:block;font-size:12px;opacity:.68;margin-bottom:4px}',
			'.l2tp-metrics strong,.l2tp-facts strong,.l2tp-detail-grid strong{display:block;font-size:15px;overflow-wrap:anywhere;word-break:break-word}',
			'.l2tp-hero-actions{margin-top:14px}',
			'.l2tp-card-head{display:flex;justify-content:space-between;gap:12px;align-items:flex-start;margin-bottom:12px}',
			'.l2tp-card h3{font-size:20px}',
			'.l2tp-pills{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end}',
			'.l2tp-pill{display:inline-flex;align-items:center;padding:3px 10px;border-radius:999px;font-size:12px;background:rgba(127,127,127,.18)}',
			'.l2tp-pill-ok{background:rgba(34,197,94,.2);color:#16a34a}',
			'.l2tp-pill-warn{background:rgba(245,158,11,.2);color:#d97706}',
			'.l2tp-pill-err{background:rgba(239,68,68,.2);color:#dc2626}',
			'.l2tp-pill-info{background:rgba(37,99,235,.18);color:#3b82f6}',
			'.l2tp-steps{display:flex;flex-wrap:wrap;gap:8px;list-style:none;margin:0 0 14px;padding:0}',
			'.l2tp-step{display:flex;align-items:center;gap:6px;padding:6px 10px;border-radius:999px;background:rgba(127,127,127,.1);font-size:13px}',
			'.l2tp-step-ok{background:rgba(34,197,94,.14)}',
			'.l2tp-step-err{background:rgba(239,68,68,.14)}',
			'.l2tp-step-wait{background:rgba(245,158,11,.14)}',
			'.l2tp-step-mark{font-weight:700}',
			'.l2tp-facts{margin-bottom:14px}',
			'.l2tp-more{margin-top:10px;border:0;background:transparent;color:inherit;opacity:.75;cursor:pointer;padding:0;font-size:13px}',
			'.l2tp-details{margin-top:12px}',
			'.l2tp-tech{margin-top:10px}',
			'.l2tp-empty{text-align:center;padding:36px 18px}',
			'.l2tp-empty h3{font-size:20px;margin-bottom:8px}',
			'.l2tp-logs pre{max-height:240px;overflow:auto;white-space:pre-wrap;font-size:12px;margin:8px 0 0;padding:10px;border-radius:10px;background:rgba(0,0,0,.18)}',
			'.l2tp-footnote{margin:4px 2px 0;font-size:12px}',
			'.l2tp-form{display:flex;flex-direction:column;gap:10px;min-width:min(520px,80vw)}',
			'.l2tp-form-lead{margin:0 0 4px;opacity:.8}',
			'.l2tp-field{display:flex;flex-direction:column;gap:4px}',
			'.l2tp-field span{font-size:13px;opacity:.8}',
			'.l2tp-field input{width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px}',
			'.l2tp-check{display:flex;gap:8px;align-items:flex-start}',
			'.l2tp-check small{display:block;opacity:.7}',
			'.l2tp-advanced{padding:8px 0}',
			'.l2tp-form-error{color:#dc2626;min-height:1.2em}',
			'@media (max-width:720px){.l2tp-top,.l2tp-card-head{flex-direction:column}.l2tp-top h2{font-size:22px}.l2tp-hero-status{font-size:20px}.l2tp-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}}'
		].join('\n');
	}
});
