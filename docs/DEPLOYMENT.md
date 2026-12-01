# 部署与恢复

> **专为 Web 版设计，仅支持 Web profile，不支持 Electron Desktop。** Windows 支持仅指 Windows Web，不能安装到 Desktop profile。误装可能破坏桌面端口及原生认证握手，导致启动或重启失败；请从 Desktop profile 移除插件后恢复桌面版，不要通过重置密码处理该崩溃。

## 安装后的首次访问

只有未初始化的数据目录才展示随机初始密码。已有密码保存在 `$DSH_HOME/auth-gateway/password.json`，重装插件、切换 profile 不会清空该记录；已有个人密码时直接进入登录是正常行为，不会重新公开密码。忘记密码时先停止共享此数据目录的实例，再使用下文的备份重置流程。

**安装后先刷新页面。** 旧页面的连接提示及 HTTP 401 是登录验证切换后的预期现象，请访问 `/login` 进入首次设置或登录，不要误判为服务无法连接。客户端会在检测到尚未登录时显示醒目的刷新提示；如果旧页面尚未加载到插件客户端，请手动刷新。

随机初始密码直接显示在首次设置页，终端不再输出密码。为支持刷新及服务重启后的首次设置，只有带 `initial` 标记的临时凭据会暂存在密码记录中；改为个人密码时删除临时明文，只保留个人密码的散列。旧版本尚未完成初始化、只有散列的初始凭据会在启动时重新随机生成，已完成改密的账户不受影响。

**首次设置页不是身份验证边界：可访问者都能看到临时初始密码。** 请在本机或受控网络完成初始化后再对公网开放，避免其他访客抢先设置密码。页面展示不代表 Electron Desktop 已完成适配，当前仍仅支持 Web profile。

本文面向管理员。示例假设 Harness 由 `deepseek-harness` 账户运行，systemd 服务为 `deepseek-harness.service`，安装在 `/opt/deepseek-harness`。请按实际环境替换，操作前备份 profile 和数据目录。

## 反向代理

当前面向 Web 根路径部署。在 `$DSH_HOME/profiles/web/cordis.patch.yml` 中设置：

```yaml
- id: dsh-lifecycle
  config:
    listenHost: 127.0.0.1
    listenPort: 3080
    upstreamHost: 127.0.0.1
    upstreamPort: 3081
    cookieSecure: true
```

插件会把真实 Harness Web 服务移到内部端口（CLI 端口 + 1）。HTTPS 反向代理指向网关 3080，不能直接转发到 3081。

Nginx 的 HTTPS `server` 内可使用以下位置配置；域名、证书与自动续期需另行配置：

```nginx
location / {
    proxy_pass http://127.0.0.1:3080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_buffering off;
    proxy_read_timeout 3600s;
    client_max_body_size 6m;
}
```

启动 DSH 时设置实际的 `--public-url https://dsh.example.com/` 和 `--trusted-host dsh.example.com`。

## Linux 电源服务

电源操作由本仓库提供的 root systemd 服务执行，DSH 重启时它会继续运行。控制端仅使用 Unix socket，不开放公网端口。它可以停止、启动或升级配置中的固定服务；仅应让可信用户访问这个单用户 Harness。

安装插件后，在服务器执行。`lifecycle_dir` 指向当前 web profile 中的插件安装目录，以下为示例路径：

```bash
lifecycle_dir=/var/lib/deepseek-harness/.dsh/profiles/web/node_modules/dsh-lifecycle
sudo node "$lifecycle_dir/scripts/install-systemd.mjs" \
  --service deepseek-harness.service \
  --user deepseek-harness \
  --home /var/lib/deepseek-harness \
  --install-root /opt/deepseek-harness \
  --node /usr/local/bin/node \
  --npm /usr/local/bin/npm \
  --health-url http://127.0.0.1:3080/login \
  --channel latest
sudo systemctl restart deepseek-harness.service

# 页面关机后，手动重新启动
sudo systemctl start deepseek-harness.service
```

路径必须已存在。`--install-root` 指包含 `node_modules/@deepseek-ai/dsh` 的目录，不是本插件源码目录。该安装方式针对 npm 管理的 Harness 安装；其他包管理器、只读镜像或自定义启动方式需先验证兼容性。

| 位置 | 用途 |
| --- | --- |
| `/opt/dsh-lifecycle/supervisor.js` | 独立控制服务 |
| `/etc/dsh-lifecycle/config.json` | 固定目标服务与路径配置 |
| `/run/dsh-lifecycle/control.sock` | 本地控制 socket，服务所属组可访问 |

默认检查 npm `latest`，也支持 `next`、`alpha`。检测到更高版本才显示更新操作。更新先暂存安装、验证 CLI，再切换并重启；启动失败会尝试恢复旧安装。管理员应保留可用备份，并定期清理暂存与旧安装目录。

## macOS 电源服务

以当前桌面用户运行，不使用 sudo。安装器创建两个用户 LaunchAgent：一个运行 Harness，另一个独立处理电源请求。关机只停止 Harness，控制服务继续运行；不关闭 Mac。服务随桌面用户登录启动，退出该用户后停止。

先在原终端停止正在运行的 Harness，再安装。源码构建示例，在 Harness 仓库根目录执行：

```bash
lifecycle_dir="$HOME/.dsh/profiles/web/node_modules/dsh-lifecycle"
node "$lifecycle_dir/scripts/install-launchd.mjs" \
  --cwd "$PWD" \
  --source-manifest "$PWD/package.json" \
  --node "$(command -v node)" \
  -- "$(command -v node)" --import tsx/esm apps/cli/src/bin.ts web --no-open
```

这会托管原来的启动命令，之后从页面重启，无需保持终端打开。请勿再同时执行 `pnpm dsh web` 占用相同端口。网关仅监听特定本机 IP 时，可用 `--health-host` 指定该地址（例如 `::1`）。自定义端口时，安装器的 `--port` 和启动命令中的 `--port` 必须一致；使用自定义 `DSH_HOME` 时，在运行安装器前设置该变量。

源码构建显示当前版本，保留重启与停止，隐藏更新操作；不会自动拉取 Git、更改分支或覆盖源码。更新源码后可从页面重新启动。npm 管理的独立 Harness 安装可以用 `--install-root /绝对安装目录 --npm /绝对路径/npm` 替代 `--source-manifest`，启动命令需指向该安装目录中的 CLI；此模式支持更新及失败回滚。不要把全局共享的 npm 前缀作为安装目录。

配置、独立控制程序和日志位于 `~/Library/Application Support/dsh-lifecycle/`，目录仅当前用户可访问。认证数据仍在原来的 `DSH_HOME`，不会迁移或重置。

```bash
# 查看日志
tail -n 60 "$HOME/Library/Application Support/dsh-lifecycle/controller.log"
tail -n 60 "$HOME/Library/Application Support/dsh-lifecycle/harness.log"
# 页面关机后，手动重新启动
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/net.deepseek.dsh-lifecycle.harness.plist"
```

升级插件不会自动替换已复制的独立控制程序。升级控制程序或修改启动参数时，先按下面的卸载步骤停用两个 LaunchAgent，备份并移走原来的配置目录，再运行安装器；保留认证数据目录。

## Windows 电源服务

### 页面一键启用（推荐）

**先刷新页面进入登录或首次设置，再打开「电源 → 启用电源控制 → 启用并重启」。** 不需要在终端配置服务。插件从正在运行的 Windows Web CLI 读取启动方式、工作目录、端口与 `DSH_HOME`，注册当前用户的两个后台任务；确认后先让原 CLI 自行退出，再启动托管实例。不会结束你的终端或其他实例，也不会关闭 Windows。进行中的任务会中断，已完成的登录保持有效。

任务在该用户登录 Windows 后自动启动，退出 Windows 登录后不保证运行。控制程序、配置和日志保存在 `$DSH_HOME/lifecycle/windows-<端口>/`（未设 `DSH_HOME` 时为 `~/.dsh/lifecycle/windows-<端口>/`），不依赖可能被打包应用重定向的 AppData。已有自动安装可以从相同页面恢复停止的控制服务，不重复创建任务；如果组织策略拒绝注册或启动任务，页面会显示失败，原 CLI 不会主动退出。

页面自动配置仅启用重启和停止。源码、全局 npm、pnpm 工作区及其他共享安装仍由原包管理器更新，插件不会擅自替换目录。需要「更新并重启」时，使用下述独立 npm 部署。Electron Desktop 不适用本流程。

### 手动部署（高级）

Windows 11 已完成真实任务注册、命名管道鉴权、首次设置、登录、锁屏、重启、停止、npm 更新及失败回滚验证；具体版本、检查命令及限制见 [Windows 验证记录](WINDOWS-VALIDATION.md)。Windows 10 未单独实测。

安装器为当前登录用户注册两个任务，分别运行 Harness 和独立控制服务。任务使用当前用户的交互式登录权限，不保存 Windows 密码、不要求提升到管理员；组织策略若拒绝注册任务，安装器会直接报错。退出该 Windows 用户后，服务不可继续保证运行。

先停止原来的 DSH，再在普通 PowerShell 中操作。源码构建示例，在 Harness 仓库根目录执行：

```powershell
$node = (Get-Command node.exe).Source
$plugin = Join-Path $HOME '.dsh\profiles\web\node_modules\dsh-lifecycle'
& $node "$plugin\scripts\install-windows.mjs" `
  --cwd "$PWD" `
  --source-manifest "$PWD\package.json" `
  --node "$node" `
  -- "$node" --import tsx/esm apps/cli/src/bin.ts web --no-open
```

传给安装器的启动命令必须以 `node.exe` 开头，不接受 `pnpm.cmd`、`npm.cmd` 或自定义 shell 包装。任务内部使用 Windows 自带的 PowerShell 隐藏启动器，通过 Win32 `CreateProcess` 直接启动 Node，不把用户参数当作 PowerShell 表达式执行；进程恢复运行前先加入 kill-on-close Job Object，结束任务时连同子孙进程一起停止。组织策略必须允许该本地脚本及 `Add-Type`，否则安装会明确失败，不会降级为无托管进程。

需要自定义端口时，同时修改安装器的 `--port` 和 CLI 的 `--port`；使用自定义 `DSH_HOME` 时，在运行安装器前设置 `$env:DSH_HOME`。CLI 的 `--patch` 参数放在 `web` 后、`--no-open` 等应用参数之前。

npm 管理的独立安装用 `--install-root 'C:\DSH\harness' --npm-cli 'C:\Program Files\nodejs\node_modules\npm\bin\npm-cli.js'` 替代 `--source-manifest`，并让启动命令指向该安装目录内的 CLI。以上路径需要按本机实际安装替换。更新通过 Node 调用 `npm-cli.js`，不经过 `cmd.exe`；不要使用全局共享 npm 前缀作为安装目录。

控制文件与控制台日志默认位于 `%LOCALAPPDATA%\dsh-lifecycle\`。安装器先将目录 ACL 限制为当前用户，再写入配置；控制链路使用随机命名管道与独立令牌。`config.json` 含本地控制凭据，不要上传或粘贴到公开场合。认证数据仍使用原来的 `DSH_HOME`，应放在当前用户独享的目录。Windows 文件访问控制依赖 ACL，而不是 Unix 的 `chmod 0600`。

在 Codex 等打包应用的终端中，AppData 写入可能被重定向到应用私有目录，导致任务计划程序看不到文件。此时给安装器增加 `--controller-root 'D:\DSH\lifecycle-controller'`，指定未被重定向的本地绝对路径，目录必须尚不存在。启动器从自己的相邻位置读取配置，不依赖任务环境重新猜测 AppData。不同自定义控制目录使用不同任务名；多个实例还必须使用不同 `DSH_HOME` 和端口。安装器会等待控制服务及 Harness 就绪，注册成功但启动失败不会再被报告为安装成功。

电源面板会提醒停止整个托管进程树会中断运行中的任务。关机只停止 Harness，不关闭 Windows，独立控制服务继续运行。Windows 停止属于强制结束，不等同于 Unix 的优雅退出；已完成登录会持久保存，但正在运行的模型请求、工具和未提交写入可能中断。源码构建不会自动更新或覆盖仓库。

```powershell
# 查看启动诊断；初始密码在首次设置页展示，不在日志输出
Get-Content "$env:LOCALAPPDATA\dsh-lifecycle\harness.log" -Tail 60 -Encoding utf8
# 页面关机后手动启动
$config = Get-Content "$env:LOCALAPPDATA\dsh-lifecycle\config.json" -Raw -Encoding utf8 | ConvertFrom-Json
schtasks.exe /Run /TN $config.service
```

从 0.1.6 升级时必须重装独立控制服务，才能使用隐藏启动器及进程树清理；仅更新 profile 中的 npm 包不会替换已复制的控制程序。先按卸载步骤停用两个任务并备份控制目录，再运行新安装器，保留原 `DSH_HOME`。安装器不会覆盖同名任务或现有配置。使用自定义控制目录时，日志及卸载命令中的配置路径也要对应修改。

## 数据和登录恢复

| `$DSH_HOME` 下的路径 | 内容 |
| --- | --- |
| `auth-gateway/password.json` | scrypt 密码散列 |
| `auth-gateway/otp.json`、`otp-master.key` | 加密 OTP、备份代码记录与主密钥 |
| `auth-gateway/log/audit.log` | 认证审计 |
| `lifecycle/policy.json` | 验证方式与 Passkey 域名 |
| `lifecycle/passkeys.json` | Passkey 公钥、标识与计数器 |
| `lifecycle/sessions.json` | 会话令牌摘要、到期时间与凭据指纹 |
| `lifecycle/wallpapers.json`、`wallpapers/` | 图库索引与图片 |

浏览器 Cookie 使用 HttpOnly、SameSite=Strict；HTTPS 配置启用 Secure。服务端只持久化完整登录的令牌摘要，不保存原始 Cookie，也不恢复只完成第一步的临时会话。恢复时校验凭据指纹；损坏的状态文件会报错，不会自动放行。

忘记密码时，单步模式可用已绑定的 OTP、Passkey 或备份代码登录；刚通过这些方式验证的会话可在五分钟内重设密码。两步模式下丢失密码，需从服务器恢复。

先停止 Harness，再以运行账户执行恢复脚本，确保 HOME 和 DSH_HOME 指向实际数据：

```bash
sudo systemctl stop deepseek-harness.service
sudo -u deepseek-harness env \
  HOME=/var/lib/deepseek-harness \
  DSH_HOME=/var/lib/deepseek-harness/.dsh \
  node /absolute/path/dsh-lifecycle/scripts/reset.mjs --confirm
sudo systemctl start deepseek-harness.service
```

默认只重置密码和会话，保留第二因素。仅在密码和全部第二因素都丢失时，再加 `--all-factors`。工具将受影响文件移为同目录备份；随后从首次设置页获取新初始密码，并立即完成改密。备份同样需要妥善保护。不要在服务运行时手工替换凭据文件。

## Passkey 域名

在「登录与安全 → Passkey」保存 HTTPS 公开地址，例如 `https://dsh.example.com`，再从同一域名访问并绑定。公网 IP 不支持；本地测试允许 `http://localhost`。已有 Passkey 绑定到旧域名时，需先移除旧凭据才能更换域名。

保存域名或变更验证策略会撤销现有登录，需要按新规则重新登录。DNS 解析、证书校验、浏览器支持和云厂商的域名访问要求都需满足。

## 卸载

停止 Harness，先从 profile 移除本插件 bundle 与专属 patch，并恢复需要的原始 Web 端口配置，再启动。若原服务使用密码网关保护，移除网关后应先检查反向代理和访问范围。

独立控制服务可用 `sudo systemctl disable --now dsh-lifecycle.service` 停用。卸载插件不等于删除凭据；数据目录由管理员备份、保留或手工清理，本仓库不提供一键清空凭据的卸载脚本。

macOS 先执行以下命令停用托管服务；如果已从页面关机，第一条可能提示服务未加载。随后将两个 plist 移出 `~/Library/LaunchAgents/`，避免下次登录自动启动。保留或备份控制配置与认证数据，再按平时的命令手动启动 DSH。

```bash
launchctl bootout --wait "gui/$(id -u)/net.deepseek.dsh-lifecycle.harness"
launchctl bootout --wait "gui/$(id -u)/net.deepseek.dsh-lifecycle"
```

Windows 在普通 PowerShell 中读取自己安装的任务名，依次结束并删除这两个任务。已停止的任务可能提示没有运行实例。备份并移走控制目录即可保留诊断资料；不删除认证数据目录。

```powershell
$config = Get-Content "$env:LOCALAPPDATA\dsh-lifecycle\config.json" -Raw -Encoding utf8 | ConvertFrom-Json
schtasks.exe /End /TN $config.service
schtasks.exe /End /TN $config.controllerTask
schtasks.exe /Delete /TN $config.service /F
schtasks.exe /Delete /TN $config.controllerTask /F
```
