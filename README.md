# l2tp-web

LuCI 页面 + 后台守护脚本，用于在 OpenWrt 上管理多个 **L2TP/IPsec PSK** 客户端实例。

页面按“先看通不通，再按步骤排错”来设计：首页给出当前出口、连接状态和下一步建议；添加或修改 VPN 只需填写服务商提供的信息。

已在 ZTE F50 / MU300（OpenWrt 25.12.6，LuCI openwrt-25.12）上验证。

## 功能

- 首页直接显示 VPN 是否可用、当前上网出口、运行时长和实时速率
- 每个 VPN 用 5 个步骤展示进度：蜂窝网络 → 服务器 → 加密通道 → 账号拨号 → IPv6
- 失败时给出原因和建议，可一键重新连接、启用/停用、设为默认出口
- 添加/编辑使用简单表单，保存后自动应用并连接
- 技术细节和排错日志默认收起；日志会过滤频繁的 IPsec 保活心跳
- 指定一个“默认出口”实例：其 IPv6 前缀下发到 LAN，并作为默认 IPv6 出口
- 蜂窝 IPv6 保持开启，作为 fallback（默认路由 metric 512）
- 服务器 IP 变更处理：
  - IPsec 不通时定期重新解析域名并更新 strongSwan / UCI 配置
  - 校验 SA 对端 IP 是否仍等于当前配置服务器
  - 蜂窝地址变化、链路恢复、或旧 SA 本端地址失效时，拆除并重建 IPsec
  - L2TP 接口卡在 `pending` 超过 45 秒自动复位重拨；连续失败后升级为重建 IPsec，必要时重启 xl2tpd
  - L2TP 显示已连接但默认路由或探测失败时，自动判定为假连接并恢复
  - `swanctl --list-sas` 失败时不拆除现有连接；运行状态文件丢失时自动重新同步
- 不修改 APN，不关闭蜂窝 IPv6

## 仓库结构

`files/` 下的目录结构与设备根目录一一对应：

| 仓库路径 | 设备路径 | 权限 |
| --- | --- | --- |
| `files/etc/init.d/l2tp-over-ipsec` | `/etc/init.d/l2tp-over-ipsec` | 755 |
| `files/usr/share/l2tp-manager.sh` | `/usr/share/l2tp-manager.sh` | 755 |
| `files/usr/share/l2tp-over-ipsec.sh` | `/usr/share/l2tp-over-ipsec.sh` | 755 |
| `files/usr/share/l2tp-status.sh` | `/usr/share/l2tp-status.sh` | 755 |
| `files/usr/share/l2tp-ctl.sh` | `/usr/share/l2tp-ctl.sh` | 755 |
| `files/usr/share/luci/menu.d/luci-app-l2tp.json` | `/usr/share/luci/menu.d/luci-app-l2tp.json` | 644 |
| `files/usr/share/rpcd/acl.d/luci-app-l2tp.json` | `/usr/share/rpcd/acl.d/luci-app-l2tp.json` | 644 |
| `files/www/luci-static/resources/view/l2tp/instances.js` | `/www/luci-static/resources/view/l2tp/instances.js` | 644 |

`config.example` 是 `/etc/config/l2tp` 的示例，里面全部是占位符。

## 依赖

设备上需要：

- strongSwan（`swanctl`）
- xl2tpd、pppd 及 pppol2tp 插件
- netifd、firewall、odhcp6c、iproute2
- uci、jshn、jsonfilter、`resolveip`
- LuCI 与 rpcd

## 安装

先备份原有配置：

```sh
mkdir -p /root/etc-backup-l2tp-web
cp /etc/config/l2tp /root/etc-backup-l2tp-web/ 2>/dev/null || true
```

把 `files/` 下的文件复制到设备对应路径，并设置权限：

```sh
scp -r files/etc/init.d/l2tp-over-ipsec root@<router-ip>:/etc/init.d/
scp -r files/usr/share/* root@<router-ip>:/usr/share/
scp -r files/www/luci-static/resources/view/l2tp root@<router-ip>:/www/luci-static/resources/view/

ssh root@<router-ip> '
  chmod 755 /etc/init.d/l2tp-over-ipsec \
    /usr/share/l2tp-manager.sh \
    /usr/share/l2tp-over-ipsec.sh \
    /usr/share/l2tp-status.sh \
    /usr/share/l2tp-ctl.sh
  chmod 644 /usr/share/luci/menu.d/luci-app-l2tp.json \
    /usr/share/rpcd/acl.d/luci-app-l2tp.json \
    /www/luci-static/resources/view/l2tp/instances.js
'
```

按 `config.example` 创建 `/etc/config/l2tp`，填入真实服务器与凭据，并设置权限：

```sh
chmod 600 /etc/config/l2tp
```

启用服务并重启 rpcd（让 ACL 生效）：

```sh
/etc/init.d/l2tp-over-ipsec enable
/etc/init.d/l2tp-over-ipsec start
/etc/init.d/rpcd restart
```

浏览器打开 LuCI，菜单 **VPN → L2TP/IPsec**。

## 页面怎么用

1. 打开页面，先看顶部状态：正常、连接中或失败。
2. 失败时按“原因 / 建议”处理，必要时点 **重新连接**。
3. 添加 VPN 时填写名称、服务器、用户名、密码、预共享密钥，点 **保存并连接**。
4. 需要排查时再展开 **查看详情**、**技术详情** 或 **排错日志**。

## 配置说明

`/etc/config/l2tp` 中每个 `config instance` 是一个实例：

| 字段 | 说明 |
| --- | --- |
| `enabled` | 是否启用该实例 |
| `label` | 页面显示的备注名称 |
| `server` | 服务器域名或 IP；域名会被解析后写入 netifd 配置 |
| `username` / `password` | L2TP/PPP 认证凭据 |
| `psk` | IPsec 预共享密钥 |
| `mtu` | L2TP MTU，默认 1404 |
| `ipv6` | 是否启用 DHCPv6-PD |
| `reqprefix` | 请求的 IPv6 前缀长度，默认 60 |
| `default` | 是否作为默认出口；只有启用且开启 IPv6 的默认实例会把前缀下发给 LAN |

页面保存后会自动提交配置。UCI 提交会触发 `l2tp` 配置重载，自动同步 network、firewall、strongSwan 配置并重启守护逻辑。

## 工作原理

1. `l2tp-manager.sh sync`
   - 读取 `/etc/config/l2tp`
   - 解析服务器域名（IPv4 优先，失败时读取 `/etc/l2tp-resolved` 缓存，再尝试 IPv6）
   - 生成 `network.l2tp_<id>`、`network.l2tp6_<id>`
   - 把 L2TP 接口加入 firewall wan zone
   - 设置 `network.lan.ip6class` 为默认实例的 `l2tp6_<id>`
   - 生成 `/etc/swanctl/conf.d/l2tp-instances.conf`（权限 600）和 `/tmp/l2tp-manager.state`
2. `l2tp-over-ipsec.sh` 每 5 秒循环
   - 检查每个启用实例的 IPsec SA
   - SA 就绪后拉起 `l2tp_<id>`，随后拉起 `l2tp6_<id>`
   - SA 不通时定期重新解析 DNS，必要时更新配置并重新发起连接
   - 复位卡在 `pending` 的接口
   - 为主用实例维护 `metric 64` 的 IPv6 默认路由
3. `l2tp-status.sh` 采集状态并输出 JSON，LuCI 页面通过 rpcd `file.exec` 调用，每 5 秒刷新
4. `l2tp-ctl.sh reconnect <id>` 供页面一键重连：断开当前接口和 IKE，随后由守护进程自动拉起

## 诊断

页面已经按步骤给出常见原因。也可以在设备上手动检查：

```sh
/usr/share/l2tp-status.sh | jsonfilter -e '@.instances'
swanctl --list-sas
ifstatus l2tp_r1
ifstatus l2tp6_r1
logread | grep -iE 'ipsec|xl2tpd|pppd|l2tp'
```

常见提示含义：

- **蜂窝网络不可用**：先检查 SIM、信号和蜂窝数据
- **服务器地址解析失败**：检查域名，或改填服务器 IP
- **加密通道未建立**：检查服务器地址、预共享密钥，以及 UDP 500/4500
- **蜂窝网络地址已变化**：旧 IPsec 通道失效，守护进程会自动拆除并重连
- **拨号失败**：检查用户名和密码
- **IPv6 前缀还没拿到**：服务器未下发前缀，或 DHCPv6 尚未完成
- **正在拨号**：守护进程会在 45 秒后自动复位重拨

## 安全说明

- 仓库中**不包含任何真实凭据、密码、PSK 或设备专属 IP**；`config.example` 仅含占位符。
- `/etc/config/l2tp` 和生成的 `/etc/swanctl/conf.d/l2tp-instances.conf` 建议保持权限 600。
- rpcd ACL 只放行状态脚本 `/usr/share/l2tp-status.sh`、控制脚本 `/usr/share/l2tp-ctl.sh` 的执行，以及 `l2tp` 配置的读写。
- 不要把真实配置提交到 Git；`.gitignore` 已排除常见敏感文件名。

## 已知限制

- OpenWrt 的 `proto l2tp` 使用 `resolveip` 解析服务器，早期启动阶段 DNS 未就绪时依赖缓存；纯 IPv6 服务器地址可能不被 netifd 完全支持。
- 域名解析依赖运营商 DNS 的 TTL；IP 切换后可能需要一个刷新周期。
- 多实例同时工作时，重新加载 strongSwan 配置可能让其他已连接实例短暂重协商。
- 面板诊断依赖 `swanctl --list-sas` 的文本输出格式，不同 strongSwan 版本可能需要调整解析。

## 许可证

本项目采用 MIT + NO CLAUDE License（MITNC-1.0），见 [LICENSE](LICENSE)。
