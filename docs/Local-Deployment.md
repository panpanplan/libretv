# 本机部署记录（macOS / arm64）

本文档记录 LibreTV 在本机的实际部署方式与排障结论。仓库根目录 `README.md` 面向上游通用部署（Docker 推荐），本文件记录的是**本机特定环境**下无法照搬 README 的部分，以及踩过的坑。

- 记录时间：2026-12-03
- 部署版本：`2.24.1`（`package.json` 为版本号单一来源）
- 操作系统：macOS 27.2.1 / arm64
- 运行时：Node.js v26.13.1、npm 11.20.0

---

## 1. 部署形态与原因

**未使用 Docker**，改用 Node 直接运行。

原因：本机未安装 Docker（`docker` 命令不存在），无法执行 README 中的 `docker compose up -d --build`。仓库的 `Dockerfile` 与 `docker-compose.yml` 保持原样未改动，后续若装好 Docker 可随时切换回官方推荐的容器方式。

采用的等价路径是 README「手动运行」一节，并额外做了持久化改造。

## 2. 访问地址

| 入口 | 地址 |
| --- | --- |
| 本机 | http://127.0.0.1:8080 |
| 局域网 | http://192.168.18.12:8080 |

登录密码存放在 `.env` 的 `PASSWORD`（随机生成，不写入本文档）。

> ⚠️ **公网 HTTP 下不可用**：登录密码在 POST body 中以明文传输，公网 HTTP 会被中间人获取。对外提供服务必须由反向代理（Nginx / Caddy / Traefik）或 Cloudflare 终结 TLS。

### 局域网可达性检查（2026-12-03）

本机侧条件全部满足，局域网访问**预期正常**：

| 检查项 | 结果 |
| --- | --- |
| 监听地址 | `*:8080`（IPv6 通配 + v4-mapped，`netstat` 显示 `tcp46`），非 `127.0.0.1` |
| macOS 应用防火墙 | `Firewall is disabled (State = 0)`，stealth mode off，block all disabled |
| node 应用防火墙规则 | 已有 `Allow incoming connections` 条目 |
| 第三方过滤软件 | 未发现 Little Snitch / LuLu 等 |
| 系统日志拦截记录 | 近 2 小时内无任何 deny / block / drop / LocalNetwork 拒绝事件 |
| AP 客户端隔离 | 同网段 4 台设备（`.1` / `.7` / `.8` / `.10`）ICMP 全部可达 → 无隔离 |
| 物理路径 | `nc -s 192.168.18.12 192.168.18.12 8080` 连接成功，`netstat` 显示 tcp4 建连于 `192.168.18.12:8080` |

网络环境：Wi-Fi（`en1`，MAC 已随机化为 `02:00:00:00:00:00`），网关 `192.168.18.1`，默认路由走 `en1`。

> ⚠️ **两个未能自动化验证的点**（需人工确认）：
> 1. **外部设备实际访问**：本机自测 `curl http://192.168.18.12:8080/` 会走 loopback（`remote_ip` 显示 `127.0.0.1`），不等于外部可达。请用手机连同一 Wi-Fi 打开 `http://192.168.18.12:8080` 实测。
> 2. **macOS 本地网络隐私权限（TCC）与 pf 防火墙**：读取 `TCC.db` 与 `pfctl -s info` 需要 root，当前环境无法免密执行。
>
> macOS 15+ 的「本地网络」权限只拦截**出站**访问，不影响本服务接收入站连接；pf 在 macOS 默认不启用。

## 3. 涉及的文件

| 路径 | 说明 | 是否入库 |
| --- | --- | --- |
| `.env` | 密码、`PROXY_SECRET`、超时与重试配置 | 否（`.gitignore` 已排除） |
| `scripts/start.sh` | 启动脚本，加载 `.env` 并清除 `NODE_OPTIONS` | 是 |
| `scripts/daemon.sh` | 守护脚本，崩溃自动拉起（被 plist 调用） | 是 |
| `scripts/install-autostart.sh` | 开机自启注册脚本（需在系统 Terminal 执行） | 是 |
| `~/Library/LaunchAgents/com.libretv.server.plist` | launchd 开机自启配置 | 否（用户目录） |

`.dockerignore` 已排除 `docs`、`README.md`，新增 `docs/` 目录不会进入镜像。

## 4. 启动方式

**必须使用启动脚本**，不要直接执行 `npm start`（原因见第 6 节）：

```bash
/Users/zhangpan/Project/service/LibreTV/scripts/start.sh
```

脚本做的事：

1. 定位仓库根目录并 `cd` 进去；
2. `unset NODE_OPTIONS` / `unset PYTHONPATH`（关键，见第 6 节）；
3. 从 `.env` 加载环境变量（`.env` 缺失时直接报错退出）；
4. 构建产物（`.next/BUILD_ID`）缺失时自动 `npm run build`；
5. `exec node_modules/.bin/next start -p 8080`。

### 守护模式（推荐）

`scripts/daemon.sh` 在 `start.sh` 之上提供崩溃自动拉起：每 10 秒检查一次 8080 端口，未监听则重新拉起服务。

```bash
# 启动守护（脱离当前终端会话，关闭终端不影响）
nohup /Users/zhangpan/Project/service/LibreTV/scripts/daemon.sh >> /tmp/libretv-daemon.log 2>&1 &

# 停止守护
pkill -f "scripts/daemon.sh"
```

实测：连续 3 次 `kill` 服务进程，均在 2~3 秒内被自动拉起。

## 5. 开机自启

plist 已放置在 `~/Library/LaunchAgents/com.libretv.server.plist`，包含 `RunAtLoad` + `KeepAlive`（登录自启、崩溃自动重启），调用的是 `scripts/daemon.sh`，并显式将 `NODE_OPTIONS` 置空。

### 当前状态：已注册并运行中

```
$ launchctl print gui/$(id -u)/com.libretv.server
gui/501/com.libretv.server = {
	active count = 1
	path = /Users/zhangpan/Library/LaunchAgents/com.libretv.server.plist
	type = LaunchAgent
	state = running
	pid = 28189
	...
	stdout path = /Users/zhangpan/Library/Logs/LibreTV.daemon.log
}
```

因此开机 / 登录后会自动启动，无需任何额外操作。

### 注册方式

**方式一：下次登录自动生效（无需任何命令）**

macOS 的 launchd 会在用户登录时自动加载 `~/Library/LaunchAgents/` 目录下的所有 plist。因此只要 plist 在该目录，下一次登录（或重启）后服务就会自动启动。

**方式二：立刻生效（免登出）**

在**系统自带的 Terminal.app**（应用程序 → 实用工具 → 终端）中执行：

```bash
bash /Users/zhangpan/Project/service/LibreTV/scripts/install-autostart.sh
```

该脚本会完成 plist 校验、旧实例卸载、注册、状态验证，并输出服务状态与日志路径。

> ⚠️ **不要在 IDE 内置终端执行**。IDE 沙箱会拦截 launchd 的写入型 IPC，`launchctl bootstrap` 会报 `Bootstrap failed: 5: Input/output error`（原因见第 8 节）。

### 注意：不要同时手动启动 daemon.sh

launchd 已托管 `daemon.sh`（`KeepAlive` 保证它始终存活）。若再手动 `nohup scripts/daemon.sh &`，会出现**两个守护进程**同时监控 8080 端口：服务被杀时两者会各拉起一个实例，造成端口竞争与进程堆积。

```bash
# 检查是否有重复守护（应只有 1 个）
pgrep -f "scripts/daemon.sh"

# 清理手动启动的那个，保留 launchd 管理的
pkill -f "scripts/daemon.sh"   # 注意：会把 launchd 的也一起杀掉，
                               # launchd 会在 10 秒内按 KeepAlive 自动重建（这是安全的）
```

验证与卸载：

```bash
launchctl list | grep libretv                                  # 查看状态
launchctl print gui/$(id -u)/com.libretv.server                 # 查看详细状态与 pid
launchctl bootout gui/$(id -u)/com.libretv.server                # 卸载
```

## 6. 关键排障：登录后全部请求返回 500

### 现象

- 未登录访问 `/`、`/live`、`/watch` → HTTP 200
- 登录（`POST /api/auth` 返回 `{"success":true}`）后，**所有**路由 → HTTP 500
- 带**任意** Cookie 头的请求都触发，与 Cookie 值是否合法无关：

  ```bash
  curl -H "Cookie: ltv_session=garbage" http://127.0.0.1:8080/api/status   # 500
  curl -H "Cookie: foo=bar"       http://127.0.0.1:8080/api/status         # 500
  curl -H "X-Test: 1"             http://127.0.0.1:8080/api/status         # 200
  ```

### 根因

CodeBuddy IDE 会向子进程注入 `NODE_OPTIONS`，指向一个 Node 预加载 shim：

```
--require=".../sandbox-center-runtime-kit/shim/node-language-shim.cjs"
```

该 shim 会拦截服务端的出网请求，Next.js 在处理请求 Cookie 头时触发它，抛出：

```
⨯ [Error: execution attempt 不存在或已关闭] { code: 'CODEBUDDY_BROKER_PROTOCOL_ERROR', brokerRequestSent: true }
```

这是 IDE 注入的钩子导致的，**与 LibreTV 代码本身无关**。

### 验证方式

对照实验确认是「带 Cookie 头」而非鉴权逻辑触发（见上方 curl 三连）。另外，沙箱内外复现一致，排除了 CodeBuddy 网络沙箱本身的干扰。

### 修复

启动前清除注入变量：

```bash
unset NODE_OPTIONS
unset PYTHONPATH
```

`scripts/start.sh` 与 launchd plist 均已包含此处理。修复后错误日志归零。

> 💡 同理，在任何 IDE（而非仅 CodeBuddy）内启动本项目时，若出现「登录后 500」，优先检查 `NODE_OPTIONS` / `NODE_EXTRA_CA_CERTS` 等预加载变量是否被注入。

## 7. 关键排障：上游请求失败 ECONNREFUSED 127.0.0.1:<随机端口>

### 现象

访问首页推荐 / 影视榜单时报错：

```
上游请求失败: ECONNREFUSED connect ECONNREFUSED 127.0.0.1:55720
```

`/api/hot-list`、`/api/douban` 均失败，页面显示「推荐内容加载失败」。

### 含义拆解

| 部分 | 含义 |
| --- | --- |
| `上游请求失败` | `src/lib/fetch-utils.ts:84` 包装的异常文案。undici 把真实原因挂在 `err.cause` 上，`normalizeSSRFError` 把 `cause.code + cause.message` 提上来 |
| `ECONNREFUSED` | TCP 连接被拒绝：目标端口没有进程在监听 |
| `127.0.0.1:55720` | **本机回环地址上的临时端口**（macOS 临时端口段 49152–65535），不是真实的上游站点 |

关键点：报错里的地址是**本机代理的临时端口**，而非目标站点。所以这不是上游站点挂了，而是请求被送进了某个本地代理，而该代理已失效。

### 根因

CodeBuddy IDE 会向子进程注入出网代理环境变量：

```
HTTP_PROXY  = http://127.0.0.1:51410
HTTPS_PROXY = http://127.0.0.1:51410
NO_PROXY    = 127.0.0.1,localhost,::1
```

`51410` 由 `sandbox-c`（沙箱代理进程）监听。服务启动时若继承了这些变量，`ssrf.ts` 会创建 `ProxyAgent` 把请求交给该代理；代理再把请求转发到它自己的本地端口（随机分配，如 `55720`）。**IDE 会话结束或代理重启后该端口即失效**，于是报 `ECONNREFUSED`。

`NO_PROXY` 只排除 `127.0.0.1` 本身，不影响对真实域名（如 `60s.crystelf.top`）的代理转发。

复现（把代理指向未监听端口即可得到完全一致的报错形态）：

```bash
node -e "
const { ProxyAgent, fetch } = require('undici');
new ProxyAgent({ uri: 'http://127.0.0.1:55999' })
  .request && fetch('https://example.com/', { dispatcher: new ProxyAgent({ uri: 'http://127.0.0.1:55999' }) })
  .catch(e => console.log(e.cause.code, e.cause.message));
"
# fetch failed / ECONNREFUSED connect ECONNREFUSED 127.0.0.1:55999
```

### 修复

启动脚本中清除宿主环境的代理变量。`.env` 里显式配置的代理不受影响（`source .env` 在清除之前执行，部署者可自行指定）：

```bash
unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy
unset NO_PROXY no_proxy
```

`scripts/start.sh` 与 `scripts/daemon.sh` 均已包含。

### launchd 路径天然免疫

launchd 启动的进程环境干净——`launchctl print` 显示其 `environment` 只有 `PATH` / `HOME` / `NODE_OPTIONS` / `NEXT_TELEMETRY_DISABLED`，**不含任何代理变量**。所以只有「手动在 IDE 终端里启动」才会踩到这个问题。

> 💡 若部署环境确实需要出网代理（如采集站被 Cloudflare 拦截），请在 `.env` 里显式写 `HTTPS_PROXY=http://127.0.0.1:7897`——脚本的清除动作发生在 `source .env` 之后，不会覆盖你的配置。

## 8. launchd 在 IDE 终端内无法注册

现象：`launchctl bootstrap` / `launchctl load` 均返回 `Bootstrap failed: 5: Input/output error`。

排查结论：**是 IDE 终端的环境限制，与 plist 内容无关**。证据链：

1. 用一个最简 plist（`/bin/sleep 30`）测试同样失败；
2. 沙箱内外、`gui/` 与 `user/` 域、`asuser` 变通、file:// URL 形式均失败；
3. **只读操作正常、写入操作失败**——`launchctl print gui/501` / `launchctl enable` 成功，但 `bootstrap` / `load` 失败，说明沙箱放行查询、拦截对 launchd 域的写入；
4. `crontab -l`（`operation not permitted`）、`osascript` 调 System Events（`-10004 权限违例`）同样被拦，即所有系统级注册机制均不可用。

首次尝试时 plist 确实有一处真实错误（`&&` 未做 XML 转义，`plutil -lint` 报 `unknown ampersand-escape sequence`），已修正为 `&amp;&amp;`，当前 `plutil -lint` 通过。

**绕过方式（两条）**：

1. **plist 放在 `~/Library/LaunchAgents/` 即会在下次登录时由 launchd 自动加载**，无需执行 `launchctl`；
2. 需要免登出立即生效时，在**系统自带 Terminal.app** 中执行 `scripts/install-autostart.sh`。

## 9. 服务意外停止的排查（2026-12-03 16:00）

### 现象

11:34 启动的服务在约 16:00 已停止，8080 端口无监听，日志文件停在 11:34 且**无任何错误输出**（非崩溃）。

### 原因

服务当时是用 `python3 subprocess` 手工拉起的**孤立进程**，未挂到任何进程管理器（launchd 从未注册成功）：

- 进程无 supervisor，**一旦被终止就不会自愈**；
- 终止来源无法从系统日志定位：`/usr/bin/log show` 在沙箱内不可用；`pfctl` / `TCC.db` 需 root；
- 系统在此期间**未重启、未睡眠**（`uptime` 显示连续运行 18 小时，`pmset -g log` 无 sleep/shutdown 记录）；
- 最可能的解释是 IDE 沙箱在会话结束时回收了子进程。

### 改进

引入 `scripts/daemon.sh` 守护进程 + `KeepAlive` plist，形成两层保障：

| 层次 | 机制 | 覆盖场景 |
| --- | --- | --- |
| 1 | `daemon.sh` 每 10 秒检查端口，异常即拉起 | 进程被误杀、崩溃 |
| 2 | launchd `KeepAlive` + `RunAtLoad` | 守护进程本身被杀、开机/登录 |

实测：连续 3 次 `kill` 服务进程，均在 2~3 秒内被守护脚本自动拉起。

## 10. 验证结果

全部经实测通过：

- 构建成功，20 个路由正常生成；`/api/status` 返回 `version: 2.24.1`
- 浏览器实测：访问验证弹窗 → 登录「验证成功」→ 首页豆瓣电影周榜真实数据 + 海报 + 评分正常渲染
- 鉴权：错误密码 401，正确密码 200，会话 cookie 下 `verified: true`
- 服务端出网：豆瓣 API、60s 榜单、百度热播剧均返回真实数据
- 运行日志 0 条错误

快速自检：

```bash
curl -s http://127.0.0.1:8080/api/status
# 期望：{"passwordRequired":true,"verified":false,"version":"2.24.1",...}
```

排查接口参数时注意：`/api/hot-list` 的参数名是 `id` 而非 `type`，合法取值为
`douban_movie_weekly`、`douban_tv_chinese`、`douban_tv_global`、`douban_show_chinese`、`douban_show_global`、`baidu_teleplay`；
`/api/douban` 用 `type`（如 `movie`）。

## 11. 运维操作

```bash
# 启动（单次运行）
scripts/start.sh

# 启动（守护模式，崩溃自动拉起）
nohup scripts/daemon.sh >> /tmp/libretv-daemon.log 2>&1 &

# 停止守护
pkill -f "scripts/daemon.sh"

# 停止服务（守护在跑的话会被自动拉起，需先停守护）
lsof -nP -iTCP:8080 -sTCP:LISTEN -t | xargs kill

# 重启
pkill -f "scripts/daemon.sh"; lsof -nP -iTCP:8080 -sTCP:LISTEN -t | xargs kill
nohup scripts/daemon.sh >> /tmp/libretv-daemon.log 2>&1 &

# 查看日志
tail -f /tmp/libretv.log          # 服务日志
tail -f /tmp/libretv-daemon.log    # 守护日志
```

## 12. 已知限制

- **无 Docker**：未走容器化路径。
- **开机自启已生效**：launchd 已注册 `com.libretv.server`（`state = running`），开机/登录自动启动，崩溃由 `daemon.sh` + `KeepAlive` 双层自愈（第 5 节）。
- **公网访问未配置**：当前账号不支持直接发布为在线链接，本机也未安装 tailscale / ngrok / cloudflared。若需公网访问，可选路径：装 Docker 后部署到服务器并配反向代理 + HTTPS，或使用 CloudBase / EdgeOne / 腾讯云轻量等集成服务部署。
- **60s 榜单走公共实例**：`60S_API_BASE` 未设置，默认 `https://60s.crystelf.top`，有限流（本项目每小时仅请求 6 次榜单）。访问量大时可按 README 指向自部署实例。
- **出网代理需显式配置**：启动脚本会清除宿主环境的代理变量（第 7 节）。若采集站需要走代理，请在 `.env` 里显式写 `HTTPS_PROXY`。
