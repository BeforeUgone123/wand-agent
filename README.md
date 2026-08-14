# wand-agent

> **Hardened fork** (`BeforeUgone123/wand-agent`) — security & correctness pass
> for use as the Emberline (formerly FusionTerm) VM backend (2026-07-03):
>
> - WebSocket frame type decides routing: **binary frames always go to the
>   PTY**, only text frames are parsed as JSON control messages (typing JSON
>   into the shell no longer triggers control paths).
> - All connection writes are serialized through a single writer
>   (gorilla/websocket allows at most one concurrent writer).
> - Auth accepts `Authorization: Bearer <token>` (query `?token=` kept for
>   legacy clients, disable with `--allow-query-token=false`), constant-time
>   compare, browser `Origin` rejected unless allowlisted via
>   `--allow-origins`. Default bind is `127.0.0.1`; expose explicitly with
>   `--host <bridge-ip>`.
> - Shell teardown signals the whole **process group** (SIGHUP, then SIGKILL
>   after 3s) and shell exit is reported to the client as
>   `{"type":"exit"}`.
> - `--host`, `--port`, `--max-sessions` are now real flags; the session
>   limit is enforced.
> - The agent no longer injects bracketed-paste markers around large writes —
>   paste encoding belongs to the client.
> - Protocol-level ping/pong heartbeat with read deadlines; JSON `ping` is
>   answered with `pong`.
> - `fork` is removed (it created orphan sessions); open one WebSocket per
>   terminal instead.
> - `upload-relay` copies a file staged in the HarmonyOS/VM shared folder to a
>   tailnet host over non-interactive `scp`. Sources are restricted to
>   `/mnt/linux_share/` and 64 MiB; targets and directories are validated.
>
> **2026-08-14** — durable sessions: a dropped WebSocket no longer kills the
> PTY. The session stays alive for a grace period (default 120 s, tune with
> `--session-grace-seconds`, `0` restores legacy immediate cleanup) while its
> output accumulates in a bounded replay buffer (512 KiB, oldest dropped). A
> new connection carrying `attach=1&sessionId=<id>` rebinds to the same shell
> and replays the missed output; only an expired grace timer SIGHUPs the
> process group. Fresh sessions announce `sessionId` in a `ready` frame.
>
> **2026-07-28** — npm/pnpm packaging: installing the package detects or
> downloads a Go toolchain, builds the agent, and can register the systemd
> service for you. `--shell` pins the session shell, and `WAND_AGENT_TOKEN`
> keeps the auth token out of `ps` output.

WebSocket PTY agent for [Emberline](https://github.com/BeforeUgone123/Emberline)
and [wand](https://github.com/ystyle/wand) — HarmonyOS terminal emulators.

Creates a PTY session for each WebSocket connection, forwarding terminal I/O
between the HarmonyOS app and a shell on the Linux VM.

## 安装 / Install

### 方式 A：npm / pnpm(推荐,自动处理 Go)

需要 VM 里有 Node 16 及以上。安装脚本会自动探测 Go、必要时下载官方工具链
(校验 sha256)、编译出二进制:

```bash
# npm
npm install -g github:BeforeUgone123/wand-agent

# pnpm(默认会跳过安装脚本,首次运行时会自动补编译;也可显式批准)
pnpm add -g github:BeforeUgone123/wand-agent
pnpm approve-builds -g          # 可选:让安装期就完成编译
```

装完直接跑:

```bash
wand-agent --host 172.16.100.2 --token 你的token
```

一条命令注册为开机常驻的 systemd 服务(自动探测桥接网卡地址、生成随机
token、把 token 写进 0600 的 EnvironmentFile 而不是命令行):

```bash
sudo wand-agent service install --host 172.16.100.2 --token 你的token
```

不确定它会写什么,先预览:

```bash
wand-agent service install --host 172.16.100.2 --dry-run
```

环境有问题时先看诊断:

```bash
wand-agent doctor
```

### 方式 B：预构建二进制

```bash
# ARM64（LOH / 轻量级鸿蒙）
curl -LO https://github.com/ystyle/wand-agent/releases/latest/download/wand-agent-linux-arm64
mv wand-agent-linux-arm64 wand-agent && chmod +x wand-agent

# x86_64
curl -LO https://github.com/ystyle/wand-agent/releases/latest/download/wand-agent-linux-amd64
mv wand-agent-linux-amd64 wand-agent && chmod +x wand-agent

./wand-agent --host 172.16.100.2 --token harmonyterm
```

上述 release 来自**上游** `ystyle/wand-agent`,不包含本 fork 的加固改动。
要本 fork 的二进制,用方式 A 或方式 C 自行构建。

### 方式 C：手动源码构建(需要 Go 1.21+)

```bash
git clone https://github.com/BeforeUgone123/wand-agent.git
cd wand-agent
go build -buildvcs=false -o wand-agent .
sudo install -m 755 wand-agent /usr/local/bin/
```

## 常驻运行

### systemd(有 systemd 的 VM)

```bash
sudo wand-agent service install --host 172.16.100.2 --token 你的token
wand-agent service status
wand-agent service logs --follow
sudo wand-agent service uninstall
```

`service install` 做四件事:把二进制装到 `/usr/local/lib/wand-agent/`(与 npm
包解耦,升级/卸载 npm 包不会打断服务)、把 token 写进
`/etc/wand-agent/wand-agent.env`(0600)、写 `/etc/systemd/system/wand-agent.service`、
`enable --now`。加 `--user` 可装成用户级单元(无需 root,但需要
`loginctl enable-linger` 才能在登出后存活)。

**shell 一定要固定**:systemd 启动时没有你的交互环境,`$SHELL` 往往不是你
平时用的那个。`service install` 默认把当前 `$SHELL` 写进单元,也可以显式
`--shell /usr/bin/fish`。

### zinit(openEuler 容器等没有 systemd 的环境)

```bash
mkdir -p ~/bin
curl -L https://github.com/threefoldtech/zinit/releases/latest/download/zinit-linux-arm64 -o ~/bin/zinit
chmod +x ~/bin/zinit

sudo ~/bin/zinit init 2>/dev/null || true
sudo tee /etc/zinit/wand-agent.yaml << 'EOF'
exec: /home/user/wand-agent --host 172.16.100.2 --token harmonyterm
after:
  - net-eth0
EOF
sudo zinit start wand-agent
```

`~/.zshrc` 快捷别名：

```zsh
alias wa-up='sudo zinit start wand-agent'
alias wa-down='sudo zinit stop wand-agent'
alias wa-restart='sudo zinit restart wand-agent'
alias wa-status='sudo zinit status wand-agent'
alias wa-log='sudo zinit log wand-agent'
```

## 连接客户端

1. 查看 VM 的桥接地址：

   ```bash
   ip addr show eth0
   ```

   融合开发引擎默认 IP `172.16.100.2` · 端口 `8765` · 路径 `/ws`

2. Emberline：右侧检查器「连接」页填入 `ws://172.16.100.2:8765/ws` 与 token,
   点「连接 Agent」。
3. wand：点连接状态圆点 → **连接管理...** → 填 IP/端口/Token → 「保存 & 重连」。

## 命令行参数

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `--host` | `127.0.0.1` | 监听地址；暴露给设备要显式填桥接网卡地址 |
| `--port` | `8765` | 监听端口 |
| `--addr` | 空 | `host:port` 形式，覆盖 `--host`/`--port` |
| `--token` | 空 | 认证 token；为空时读 `$WAND_AGENT_TOKEN`，再为空则随机生成并打印 |
| `--shell` | 空 | 新会话的登录 shell；为空时用 `$SHELL`，再为空用 `/bin/bash` |
| `--max-sessions` | `16` | 最大并发 PTY 会话数 |
| `--session-grace-seconds` | `120` | WebSocket 断开后会话保留等待重挂靠的宽限秒数；`0` 恢复旧的立即清理行为 |
| `--allow-query-token` | `true` | 是否接受 `?token=` 查询参数鉴权（Bearer 始终接受） |
| `--allow-origins` | 空 | 逗号分隔的 Origin 白名单；为空则不限制 Origin（token 是鉴权闸门） |

## 环境变量

| 变量 | 作用 |
|------|------|
| `WAND_AGENT_TOKEN` | agent 读取的认证 token（避免 token 出现在 `ps` 里） |
| `WAND_AGENT_GO_BIN` | 指定 go 可执行文件，跳过探测 |
| `WAND_AGENT_GO_MIRROR` | 逗号分隔的 Go 下载镜像，覆盖默认列表 |
| `WAND_AGENT_CACHE` | 工具链与构建产物的缓存根目录 |
| `WAND_AGENT_BIN` | 直接使用已有二进制，跳过编译 |
| `WAND_AGENT_SKIP_INSTALL_BUILD` | 安装期不编译（之后用 `wand-agent setup`） |
| `GOPROXY` | 模块代理，默认 `goproxy.cn,proxy.golang.org,direct` |

Go 下载默认依次尝试 `golang.google.cn`(国内可直连的官方镜像)、`go.dev`、
阿里云镜像,下载后按官方 sha256 校验。

## npm CLI

```
wand-agent [agent flags...]   需要时先编译，然后运行 agent
wand-agent setup              只探测/下载 Go 并编译
wand-agent doctor             打印工具链、二进制、systemd、桥接地址诊断
wand-agent where              打印二进制路径
wand-agent clean [--all]      清掉缓存的 Go 工具链（--all 连构建产物）
wand-agent version            包版本与构建信息
wand-agent selftest           离线单元自检
wand-agent service <action>   install / uninstall / status / start / stop /
                              restart / logs / token
```

完整选项见 `wand-agent help`。

## 协议

WebSocket 端点: `/ws?cols=80&rows=24&cwd=/path&shell=/bin/bash`
（鉴权用 `Authorization: Bearer <token>`；`?token=` 为兼容旧客户端保留）

会话重挂靠:断线后客户端可用 `/ws?attach=1&sessionId=<id>` 重连;会话仍在
宽限期内则重绑到同一个 PTY 并补发断线期间累积的输出(512 KiB 环形缓冲),
随后收到 `{"type":"attached","sessionId":"<id>"}`;会话已过期则自动退化为
新建会话(收到 `ready` 帧,`sessionId` 为全新值)。新会话首帧为
`{"type":"ready","sessionId":"<id>","cwd":"...","capabilities":["attach"]}`。

- **Binary frames** (client→server): 终端输入（键盘数据）
- **Binary frames** (server→client): PTY 输出（ANSI/VT 序列）
- **Text frames** (client→server): JSON 控制消息

### 控制消息

| Type | Direction | Description |
|------|-----------|-------------|
| `{"type":"resize","cols":80,"rows":24}` | client→server | Resize PTY |
| `{"type":"cwd"}` | client→server | Query working directory |
| `{"type":"cwd","dir":"/path"}` | server→client | Working directory response |
| `{"type":"shells"}` | client→server | Query `/etc/shells` |
| `{"type":"shells","list":[...]}` | server→client | Available shells |
| `{"type":"ping","ts":123}` | bidirectional | Heartbeat |
| `{"type":"ready","sessionId":"<id>","cwd":"/path","capabilities":["attach"]}` | server→client | New session announced (first frame) |
| `{"type":"attached","sessionId":"<id>","capabilities":["attach"]}` | server→client | Reattach to a grace-period session; replayed output precedes this frame |
| `{"type":"exit","message":"shell exited"}` | server→client | Shell exited |
| `{"type":"error","error":"..."}` | server→client | Error notification |
| `{"type":"upload-relay","relayId":1,"src":"/mnt/linux_share/…/x.png","target":"user@host","dir":"/tmp/emberline-paste"}` | client→server | Copy a shared-folder file to a tailnet host with `scp` |
| `{"type":"upload-relay-result","relayId":1,"ok":true,"path":"/tmp/emberline-paste/x.png"}` | server→client | Relay result; failures set `ok:false` and include `error` |

`fork` 已移除：它会产生孤儿会话。每个终端开一条独立 WebSocket。

`upload-relay` 要求 VM 已能对目标主机执行免交互 SSH（例如 Tailscale SSH
ACL 允许，或已配置公钥）。`BatchMode` 会让需要交互认证的请求直接失败，
不会阻塞终端会话。

## 构建与测试

```bash
go build -buildvcs=false -o wand-agent .
go test ./...
node bin/wand-agent.js selftest    # npm 层的离线自检
```

## License

上游 `ystyle/wand-agent` 仓库没有附带 LICENSE 文件，因此本 fork 的许可状态
未明确。发布到 npm registry 或对外分发前，需要先与上游作者确认许可条款。
