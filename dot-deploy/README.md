# 部署 MailManager Dot 服务

Dot 通过 HTTPS 访问你在 MailManager 中开放的邮箱。云端服务运行在自己的 Linux 服务器上，Windows 关闭后仍可检查邮件和发送提醒。每个部署对应一个已获授权的 OAuth 用户。

## 首次安装

1. 在 Windows 启用 OpenSSH 客户端。准备带 OpenSSH 和 systemd 的 Linux 服务器、Python 3、Node.js 22.13 或更高版本，以及可从公网访问的 HTTPS 域名。为 Dot 创建一个独立普通用户，例如 `mailmanager-dot`。管理员为该用户执行 `sudo loginctl enable-linger mailmanager-dot`，使 systemd 用户服务在退出 SSH 后继续运行。 [systemd linger 说明](https://www.freedesktop.org/software/systemd/man/latest/loginctl.html)
2. 将本目录的 `mailmanager-dot-admin.py` 放在该用户可访问的固定位置。管理员以该普通用户身份执行 `python3 mailmanager-dot-admin.py prepare <桌面公钥文件>`。管理程序为这把桌面 SSH 公钥写入受限的 `authorized_keys` 条目，用于校验、安装与管理 Dot 用户服务。在服务器上运行 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256`，将指纹通过可信渠道交给桌面操作者。SSH 私钥留在 Windows 本机。
3. 在该用户的 `~/.config/mailmanager-dot/service.env` 配置下文的 HTTPS、OAuth 与密钥，文件权限设为 `0600`。在 MailManager 打开 **设置 → Dot → 远程安装与管理**，填写服务器 IP 或域名、SSH 端口、维护用户、Ed25519 SHA256 指纹及本机 SSH 私钥位置，点击校验。校验通过后可安装或覆盖安装、启动、停止或重启服务。
4. 回到 **设置 → Dot**，填写公网 HTTPS 服务地址和 Dot 管理密钥，校验连接后选择要开放的账号。Gmail 和个人 Outlook.com 会在浏览器请求各自的只读权限。这里也可撤销共享。

## HTTPS 和授权

| `service.env` 设置 | 用途 |
| --- | --- |
| `MAILMANAGER_DOT_ORIGIN` | 公网 HTTPS 根地址，例如 `https://mail.example.com`。OAuth 资源地址为 `https://mail.example.com/mcp`。 |
| `MAILMANAGER_DOT_STORAGE_KEY` | 独立随机生成的 32 字节密钥，使用标准 Base64 编码，并在升级时沿用。用于加密服务器上存放的凭据和签名密钥。 |
| `MAILMANAGER_DOT_MANAGEMENT_TOKEN` | 独立随机生成的管理密钥，至少 32 个无空格 ASCII 字符。在 MailManager 的 Dot 设置中填写。 |
| `MAILMANAGER_DOT_OAUTH_ISSUER`、`MAILMANAGER_DOT_OAUTH_JWKS_URL`、`MAILMANAGER_DOT_OAUTH_SUBJECT` | 外部 OAuth 授权服务器的 HTTPS issuer、HTTPS JWKS URL 与唯一获准的用户 `sub`。 |
| `MAILMANAGER_DOT_BIND`、`MAILMANAGER_DOT_PORT` | 默认使用 `127.0.0.1:8787`，前面接一个 HTTPS 反向代理。 |
| `MAILMANAGER_DOT_TLS_CERT_FILE`、`MAILMANAGER_DOT_TLS_KEY_FILE` | 需要由 Dot 直接提供 HTTPS 时同时填写证书链文件和私钥文件。服务进程须能读取它们。 |
| `MAILMANAGER_DOT_DATABASE` | 可选。远程安装默认使用 `~/.local/share/mailmanager-dot/mailmanager-dot.sqlite3`。若修改，请在该服务状态目录中指定数据库文件。 |

为 ChatGPT 配置外部 OAuth 服务器，发布发现文档，支持授权码及 S256 PKCE。JWT 的 `aud` 为上述完整 `/mcp` 资源地址，`scope` 包含 `mail.read`，`sub` 与部署配置一致。OAuth 客户端注册方式与授权服务配套，回调地址以 ChatGPT MCP 管理页显示的值为准。 [OpenAI MCP OAuth 指南](https://developers.openai.com/plugins/build/auth)

- **Gmail** 在 Google Cloud 启用 Gmail API，注册 Web 应用，许可回调 `<HTTPS 根地址>/oauth/gmail/callback`。将其客户端 ID 与密钥填入 `MAILMANAGER_DOT_GMAIL_CLIENT_ID` 和 `MAILMANAGER_DOT_GMAIL_CLIENT_SECRET`。云端申请 `gmail.readonly`。Google 对公开应用及在服务器传输受限范围的数据有审核要求。 [Google Web OAuth](https://developers.google.com/identity/protocols/oauth2/web-server) · [Gmail API 权限](https://developers.google.com/workspace/gmail/api/auth/scopes)
- **个人 Outlook.com** 在 Microsoft Entra 注册支持个人 Microsoft 账号的 Web 应用，许可回调 `<HTTPS 根地址>/oauth/outlook/callback`。将其客户端 ID 与密钥填入 `MAILMANAGER_DOT_OUTLOOK_CLIENT_ID` 和 `MAILMANAGER_DOT_OUTLOOK_CLIENT_SECRET`。使用委托型 `Mail.Read`、`User.Read` 与 `offline_access`。 [Microsoft 应用注册](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app) · [Graph 权限](https://learn.microsoft.com/en-us/graph/permissions-reference#mailread)

管理密钥、服务存储密钥、邮箱密码和 OAuth 令牌留在配置文件、MailManager 或授权页面中。

## 连接 ChatGPT 与接收提醒

在源码目录按服务地址生成 portable 插件目录。

```sh
node scripts/configure-dot-plugin.cjs https://mail.example.com
```

生成的 `out/dot-plugin/` 包含 manifest、MCP 连接和邮件技能。按 OpenAI 的插件打包流程安装或导入。也可以先在 ChatGPT 插件页添加自定义 MCP 服务器，填写完整的 `https://mail.example.com/mcp`，完成 OAuth 后测试。 [OpenAI 插件打包指南](https://developers.openai.com/plugins/build/plugins) · [连接与测试](https://developers.openai.com/plugins/deploy/connect-chatgpt)

在 Dot 聊天里指定账号、提醒条件和间隔。云端对每个选定邮箱的收件箱执行定时检查，以签名 Webhook 向当前聊天发送匹配邮件引用和未完整检查的范围。聊天需要正文时，再通过只读工具读取相应邮件。订阅默认七天，到期前由 ChatGPT 刷新，用户也可在聊天中取消。 [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events)

## 本地验收

在源码目录安装依赖后运行下列命令。本机回环测试需要 OpenSSL 和支持 `tls.setDefaultCACertificates` 的 Node.js，例如 22.19 或 24.5 及其所在主版本后续版本。可以在 `MAILMANAGER_OPENSSL` 指定 OpenSSL 可执行文件。

```sh
npm ci
npm run verify:dot
```

测试使用临时 SQLite、TLS 邮箱和 JWKS 模拟服务，并验证只读范围、授权撤销和签名事件。部署后可请求 `GET /healthz` 检查运行状态和版本。ChatGPT 托管会话中的实际事件投递应使用已上线的 HTTPS 服务完成验收。
