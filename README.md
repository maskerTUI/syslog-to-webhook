# Syslog 服务器（正则匹配 + 多 Webhook 分发）

一个轻量级、零外部依赖的 syslog 接收与转发系统。接收设备发来的 syslog 日志，
用**多条自定义正则**匹配内容，命中后把日志**分发到不同的 Webhook 渠道**（钉钉 / 飞书 /
企业微信 / Slack / 自定义接口等）。内置管理后台，可图形化维护渠道与规则、查看日志、配置留存策略。

- 接收日志仅**保留 24 小时**（可在设置中调整）
- 发送日志（投递记录）**保留 1 个月**（可在设置中调整）

> 技术栈：纯 Node.js 内置模块（`http` / `dgram` / `net` / `node:sqlite`），**无需 `npm install`，无需联网**。

---

## 一、系统架构

```
                         ┌──────────────────────────────────────────┐
   设备(syslog) ──UDP/TCP──► │  Syslog 接收层 (syslogd.js)              │
   (RFC3164/5424)            │  解析 PRI/facility/severity/host/app/msg│
                             └───────────────┬────────────────────────┘
                                             │ 解析后的日志对象
                                             ▼
                             ┌──────────────────────────────────────────┐
                             │  存储层 (storage.js / SQLite)              │
                             │  INSERT → received_logs (留存 24h)         │
                             └───────────────┬────────────────────────────┘
                                             │ 读取「启用规则」缓存
                                             ▼
                             ┌──────────────────────────────────────────┐
                             │  匹配引擎 (matcher.js)                     │
                             │  按优先级遍历规则，对字段应用正则          │
                             │  命中 → 产出 {rule, matchedText, groups}   │
                             └───────────────┬────────────────────────────┘
                                             │ 每条命中 → 入队
                                             ▼
                             ┌──────────────────────────────────────────┐
                             │  Webhook 投递层 (delivery.js)              │
                             │  异步队列 + 失败指数退避重试(3次)          │
                             │  结果 → INSERT sent_logs (留存 1个月)      │
                             └──────────────────────────────────────────┘

   ┌─────────────┐   周期清理    ┌──────────────────────────────────────┐
   │ 留存任务     │ ───────────► │ retention.js：定时删除超期 received/sent│
   │ (retention) │              └──────────────────────────────────────┘

   ┌─────────────┐   提供        ┌──────────────────────────────────────┐
   │ 管理后台     │ ───────────► │ server.js：HTTP API + 静态前端(public) │
   │ AdminServer │              └──────────────────────────────────────┘
```

### 分层职责
| 模块 | 文件 | 职责 |
|------|------|------|
| 接收层 | `src/syslogd.js` | UDP(514)/TCP(514) 监听，解析 RFC3164 与 RFC5424 |
| 存储层 | `src/storage.js` | SQLite 建表与 CRUD、留存清理 SQL |
| 匹配层 | `src/matcher.js` | 正则编译缓存、按字段匹配、实时测试 |
| 投递层 | `src/delivery.js` | Webhook 异步队列、重试、记录发送结果 |
| 留存层 | `src/retention.js` | 周期清理超期接收/发送日志 |
| 服务层 | `src/server.js` | HTTP API + 静态资源托管 |
| 入口   | `src/index.js` | 编排启动与优雅退出 |

---

## 二、目录结构

```
syslog-server/
├── package.json
├── README.md
├── src/
│   ├── index.js        # 主入口：编排各模块
│   ├── storage.js      # 存储层 (node:sqlite)
│   ├── syslogd.js      # syslog 接收 + 解析
│   ├── matcher.js      # 正则匹配引擎
│   ├── delivery.js     # webhook 投递（队列+重试）
│   ├── retention.js    # 留存清理
│   └── server.js       # HTTP 服务 + 管理 API
├── public/             # 管理后台前端（纯静态）
│   ├── index.html
│   ├── styles.css
│   └── app.js
├── test/
│   ├── e2e.js          # 端到端测试（自带假 webhook）
│   ├── smoke.js        # 静态托管/API 冒烟测试
│   └── send-udp.js     # 手动发送测试日志
└── data/               # 运行时生成的 SQLite 数据库（自动创建）
```

---

## 三、数据模型（SQLite）

- **channels**：Webhook 渠道。`name, url, method, headers(JSON), body_template, enabled`
- **rules**：匹配规则。`name, channel_id, match_field(message/whole/host/app/source_ip), regex, enabled, priority`
- **received_logs**：接收日志。`ts, received_at, facility, severity, host, app, message, raw, source_ip`（**留存 24h**）
- **sent_logs**：发送记录。`received_log_id, rule_id, channel_id, status, http_status, response, error, duration_ms, created_at`（**留存 1 个月**）
- **settings**：留存时长与端口等配置

> 一条日志可同时命中多条规则 → 分别发往各自绑定的渠道；每次发送都写入 `sent_logs`，可在「发送日志」中审计成功/失败。

---

## 四、快速开始

### 1. 启动
```bash
cd syslog-server
node src/index.js
```
默认：
- Syslog UDP/TCP 端口 `514`
- 管理后台 `http://0.0.0.0:3008`（监听所有网络接口；本机访问用 `http://localhost:3008`，局域网/服务器用 `http://<服务器IP>:3008`）
- 数据库 `data/syslog.db`

> 端口 `514` 在部分系统需要管理员/root 权限。若绑定失败，用环境变量改用高位端口：
> ```bash
> SYSLOG_UDP_PORT=5514 SYSLOG_TCP_PORT=5514 HTTP_PORT=3008 node src/index.js
> ```

### 2. 打开管理后台
浏览器访问 `http://localhost:3008`，依次：
1. **Webhook 渠道**：新建渠道，填入目标 Webhook URL（如钉钉机器人地址）、请求方法、自定义请求头。
2. **匹配规则**：新建规则，选择绑定渠道、选择匹配字段（默认 `message`）、填写正则（带「实时测试」）。
3. 设备向服务器发送 syslog，命中的日志会自动 POST 到对应渠道；在「接收日志 / 发送日志」中查看。

### 3. 发送一条测试日志
```bash
node test/send-udp.js "<34>Oct 13 09:35:21 myhost app[1]: TEST syslog error message"
# 自定义目标：
SYSLOG_UDP_PORT=5514 node test/send-udp.js "<34>...: CRITICAL disk full"
```

### 4. 运行测试
```bash
node test/e2e.js     # 端到端：接收→匹配→投递→记录（含负向用例）
node test/smoke.js   # 静态托管 + API 冒烟
```

---

## 五、正则说明
- 使用 JavaScript 正则语法。
- 支持内联标志 `(?i)` 忽略大小写、`(?m)` 多行、`(?s)` 点号匹配换行。
- 示例（忽略大小写匹配错误关键词）：
  ```
  (?i)\b(error|fail|critical|alert)\b
  ```
- 管理后台规则编辑页提供「实时测试」：粘贴样本即可看到是否命中与捕获组。

### 消息模板（可选）
默认情况下，webhook 发送的是**收到的原始报文全文**（即设备发来的原文，包含 PRI、时间戳、host、app、message，不附加任何额外字段），`Content-Type` 为 `text/plain`。

如需自定义格式，渠道可配置 `body_template`，支持占位符：`{{message}} {{host}} {{app}} {{severity}} {{facility}} {{raw}} {{rule_name}} {{matched}} {{source_ip}}`。
整段若能被解析为 JSON 则按 JSON 发送，否则按纯文本发送。留空则发送原始报文（上述默认行为）：
```json
{ "event":"syslog", "timestamp":"...", "host":"...", "severity":3,
  "message":"...", "rule":"错误日志告警", "matched":"error" }
```
> 例：只发原文可保持 `body_template` 留空；想发标准 JSON 则填 `{{raw}}` 之外的完整 JSON 模板，或在 `body_template` 中写 `{"message":"{{message}}"}` 之类。

---

## 六、管理 API 速查
| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/stats` | 概览统计 |
| GET/POST | `/api/channels` | 渠道列表 / 新建 |
| GET/PUT/DELETE | `/api/channels/:id` | 渠道详情 / 修改 / 删除 |
| GET/POST | `/api/rules` | 规则列表 / 新建 |
| GET/PUT/DELETE | `/api/rules/:id` | 规则详情 / 修改 / 删除 |
| POST | `/api/rules/test` | 正则实时测试 `{regex, field, sample}` |
| GET | `/api/logs/received?...` | 接收日志（支持 host/severity/facility/q/since/分页） |
| GET | `/api/logs/sent?...` | 发送日志（支持 status/channel_id/rule_id/since/分页） |
| GET/PUT | `/api/settings` | 读取 / 更新设置 |

---

## 七、留存策略
- 接收日志：每 60 秒检查一次，删除 `received_at` 早于「留存小时数」(默认 24h) 的记录。
- 发送日志：同上，删除 `created_at` 早于「留存天数」(默认 30d) 的记录。
- 两个阈值均可在「系统设置」中调整，立即生效（无需重启）。
- 端口类设置修改后需重启服务生效。

---

## 八、生产部署提示
- 用进程管理器 **pm2** 守护 `node src/index.js`（部署与开机自启详见第九章 9.11）。
- 若需公网访问管理后台，请加反向代理（Nginx）并配置鉴权/HTTPS。
- 高吞吐场景可调整 `src/index.js` 中投递并发数 `concurrency` 与规则缓存刷新间隔。

---

## 九、Linux 服务器部署教程

本章面向「把本系统部署到一台独立的 Linux 服务器」的场景，覆盖从装 Node、传文件、启动、守护、防火墙到升级/卸载的完整流程。系统**零外部依赖**（仅用 Node 内置模块 + `node:sqlite`），所以部署非常简单。

### 9.1 系统要求

| 项目 | 要求 |
| --- | --- |
| 操作系统 | 任意主流发行版（Debian / Ubuntu / RHEL / CentOS / Rocky / Alma / 麒麟 / 统信 等） |
| Node.js | **≥ 22.5.0**；推荐 **22.13+ LTS** 或 **24 LTS**（内置 `node:sqlite` 无需额外标志） |
| 端口 | Syslog 接收默认 **UDP/TCP 514**；管理后台 **TCP 3008** |
| 权限 | 绑定 514（<1024 特权端口）需 root 或 `CAP_NET_BIND_SERVICE`；3008 普通用户即可 |
| 磁盘 | SQLite 单文件，接收日志仅留 24h、发送日志留 1 个月，几 GB 足够 |

> **关于 `node:sqlite`**：Node 22.5~22.12 需用 `node --experimental-sqlite` 启动；**22.13+ / 23.4+ / 24+ 已默认开启**。装完 Node 后建议先验证：
> ```bash
> node -e "require('node:sqlite'); console.log('node:sqlite OK')"
> ```
> 若不报错即可正常使用；若报 experimental 警告，按提示加 `--experimental-sqlite` 标志，或直接升级到 22.13+。

### 9.2 第一步：在服务器上安装 Node.js

发行版自带的 `node` 往往过旧（如 Ubuntu 22.04 自带 v12、Debian 12 自带 v18），**务必安装新版**。

**方式 A：NodeSource（Debian / Ubuntu）**
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
```

**方式 B：NodeSource（RHEL / CentOS / Rocky / Alma）**
```bash
curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo -E bash -
sudo dnf install -y nodejs        # 旧版用 yum install -y nodejs
```

**方式 C：nvm（任意发行版，无需 root）**
```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
source ~/.nvm/nvm.sh
nvm install 22
```

安装后确认版本：
```bash
node --version     # 期望 v22.5.0 以上
```

### 9.3 第二步：把项目传到服务器

在本机（开发机）把整个项目目录打包/传过去。**无需 `npm install`**（零依赖）。

**方式 A：rsync（推荐，保留结构、排除本地数据）**
```bash
# 在开发机执行，把项目推到服务器的 /opt/syslog-server
rsync -avz --exclude='data/' --exclude='*.db' --exclude='*.db-wal' --exclude='*.db-shm' \
  /path/to/syslog-server/ user@服务器IP:/opt/syslog-server/
```

**方式 B：tar 打包后 scp**
```bash
# 开发机
tar czf syslog-server.tar.gz --exclude='data' --exclude='*.db*' syslog-server
scp syslog-server.tar.gz user@服务器IP:/tmp/
# 服务器
sudo mkdir -p /opt/syslog-server && sudo tar xzf /tmp/syslog-server.tar.gz -C /opt/
sudo mv /opt/syslog-server/syslog-server/* /opt/syslog-server/ && rmdir /opt/syslog-server/syslog-server
```

**方式 C：Git（若已托管）**
```bash
sudo git clone <你的仓库地址> /opt/syslog-server
```

> 注意：本项目**不需要** `npm install`，传完即可运行。

### 9.4 第三步：前台试运行（确认能起来）

```bash
cd /opt/syslog-server
node src/index.js
```
正常会看到类似日志：
```
[syslog] UDP listening on :514
[syslog] TCP listening on :514
[http]   admin UI on http://0.0.0.0:3008（监听所有网络接口）
```
按 `Ctrl+C` 退出。若要自定义端口（避开 514 特权端口或改后台端口）：
```bash
SYSLOG_UDP_PORT=5514 SYSLOG_TCP_PORT=5514 HTTP_PORT=3008 node src/index.js
```

### 9.5 第四步：开放防火墙端口

管理后台 3008（按需对管理员 IP 开放），Syslog 接收 514（通常仅内网）。

**UFW（Debian / Ubuntu）**
```bash
sudo ufw allow 3008/tcp
sudo ufw allow 514/udp
sudo ufw allow 514/tcp
```

**firewalld（RHEL / CentOS / Rocky）**
```bash
sudo firewall-cmd --permanent --add-port=3008/tcp
sudo firewall-cmd --permanent --add-port=514/udp
sudo firewall-cmd --permanent --add-port=514/tcp
sudo firewall-cmd --reload
```

### 9.6 第五步：验证部署

```bash
# 1) 管理后台 API 是否通
curl -s http://localhost:3008/api/stats
# 返回 JSON 即正常；浏览器访问 http://<服务器IP>:3008 打开后台

# 2) 发一条测试 syslog（UDP）
# 用本项目自带工具：
node /opt/syslog-server/test/send-udp.js "192.168.1.10" 514 "<30>Jul 13 10:00:00 testhost app[1]: hello from linux"
# 然后在后台「接收日志」里应能看到这条记录
```

在后台依次完成配置：建**渠道**（Webhook 地址）→ 建**规则**（选匹配字段、填正则，可实时测试）→ 设备开始发日志即自动分发。

### 9.7 （可选）用 Nginx 反代 + HTTPS + 鉴权

若管理后台需公网/跨网段访问，建议不要直接暴露 3008，而是用 Nginx 反代并加 HTTPS 与访问口令：

```nginx
server {
    listen 443 ssl;
    server_name syslog.example.com;

    ssl_certificate     /etc/nginx/ssl/syslog.crt;
    ssl_certificate_key /etc/nginx/ssl/syslog.key;

    location / {
        # 基础鉴权（先：htpasswd -c /etc/nginx/syslog.htpasswd admin）
        auth_basic "Syslog Admin";
        auth_basic_user_file /etc/nginx/syslog.htpasswd;

        proxy_pass http://127.0.0.1:3008;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
```
之后防火墙只需开放 443，关闭 3008 的公网暴露。

### 9.8 数据备份与迁移

数据全部在 SQLite 单文件 `data/syslog.db`，备份/迁移只需拷这个文件：
```bash
# 备份（建议先停服务或用 sqlite 在线备份，避免写入中损坏）
pm2 stop syslog-server
cp /opt/syslog-server/data/syslog.db /backup/syslog-$(date +%F).db
pm2 start ecosystem.config.js

# 迁移到新服务器：拷 db 文件到同路径，再 pm2 start 即可（schema 会自动补齐）
```

### 9.9 升级更新

```bash
cd /opt/syslog-server
pm2 stop syslog-server
# 拉新代码 / 重新 rsync 覆盖（保留 data/ 目录不被覆盖）
git pull                         # 或重新执行 9.3 的 rsync
pm2 start ecosystem.config.js
```
> 数据库 schema 兼容：每次启动会执行 `CREATE TABLE IF NOT EXISTS` 与 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`，升级不影响旧数据。

### 9.10 卸载

```bash
pm2 delete syslog-server             # 停止并移除进程（如需取消开机自启：pm2 unstartup）
sudo rm -rf /opt/syslog-server          # 含数据，卸载前请先备份 data/syslog.db

### 9.11 使用 pm2 持久化运行

本系统推荐使用 pm2 管理进程（跨发行版一致、自带日志/监控面板、开机自启简单），用它守护并开机自启。pm2 是**全局工具**（不是项目依赖），需单独安装一次，与项目「零依赖」不冲突。

**1) 安装 pm2（全局）**
```bash
sudo npm install -g pm2
pm2 --version
```
> 前提：已按 9.2 装好 Node（pm2 随 npm 一起可用）。

**2) 用配置文件固化环境变量**
项目已附带 `ecosystem.config.js`，部署后直接 `pm2 start ecosystem.config.js` 即可拉起。配置文件中的 `cwd` 与 `DB_PATH` 通过 `__dirname` **自动跟随本文件所在目录**，因此无论你把项目部署到 `/opt/syslog-server`、`/vol1/1000/syslog-server` 还是其它路径，都**无需修改**，开箱即用：
```js
const path = require('path');
const PROJECT_DIR = __dirname;          // 自动取本配置文件所在目录（即部署目录）
module.exports = {
  apps: [{
    name: 'syslog-server',
    script: 'src/index.js',
    cwd: PROJECT_DIR,                    // 自动跟随目录，部署到哪都不用改
    instances: 1,
    autorestart: true,
    max_memory_restart: '512M',
    env: {
      SYSLOG_UDP_PORT: 514, SYSLOG_TCP_PORT: 514,
      HTTP_PORT: 3008, HTTP_HOST: '0.0.0.0',
      DB_PATH: path.join(PROJECT_DIR, 'data', 'syslog.db')
    }
  }]
};
```
> ⚠️ **经典坑**：若你用的是旧版配置（把 `cwd`/`DB_PATH` 写死成 `/opt/syslog-server`），而实际部署在别的目录，pm2 会报 `Error: Script not found: /opt/syslog-server/src/index.js`。解决办法：把路径改成实际部署目录，或换成上面 `__dirname` 版本（推荐，改一次永久通用）。
>
> 监听 `514`（特权端口 <1024）需以 **root** 运行 pm2（见第 4 点）；否则把端口改成 `5514` 之类高位端口即可用普通用户运行。

**3) 启动**
```bash
cd /opt/syslog-server
pm2 start ecosystem.config.js
pm2 list                          # 确认状态为 online
```

**4) 持久化（开机自启）—— 这是「持久化运行」的核心**
```bash
# 生成并注册开机启动脚本：执行它打印出的那条命令（通常需要 sudo）
pm2 startup
pm2 save                          # 保存当前进程列表，服务器重启后自动恢复
```
- `pm2 startup` 会输出一条形如
  `sudo env PATH=$PATH:/usr/bin /usr/lib/node_modules/pm2/bin/pm2 startup systemd -u <user> --hp <home>`
  的命令，**请复制并执行它**完成注册。
- 绑定 `514`：用 `sudo pm2 startup`（root）并以 root 执行整套 `pm2 start ...`；普通用户无法绑 <1024 端口。
- 取消开机自启：`pm2 unstartup`。

**5) 日常运维**
```bash
pm2 logs syslog-server            # 实时日志
pm2 logs syslog-server --lines 200
pm2 monit                         # 进程/资源监控
pm2 restart syslog-server         # 改了代码或配置后重启
pm2 reload syslog-server          # 0 秒停机平滑重载
pm2 stop syslog-server
pm2 delete syslog-server
```

**6) 升级更新**
```bash
cd /opt/syslog-server
# 拉新代码 / 重新 rsync 覆盖（保留 data/）
pm2 restart syslog-server
pm2 save                          # 刷新保存的进程列表
```


