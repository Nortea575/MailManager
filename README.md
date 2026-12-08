# MailManager

MailManager 是一款 Windows 多邮箱客户端。它把多个邮箱账号汇集到统一收件箱，让你在同一处查找、阅读和回复邮件，并始终看得见邮件来自哪个账号。

**[下载最新版 · Windows x64](https://github.com/Nortea575/MailManager/releases/latest)**

在发布页的 **Assets** 中下载 `MailManager-*-Windows-x64-Setup.exe` 并运行。自 0.2.0 起，可以在安装向导的 **附加任务** 中勾选 **创建桌面快捷方式**。

如果安装目录需要管理员权限，在安装向导中选择 **为所有用户安装**，再确认 Windows 的授权提示。

![MailManager 添加账号窗口](docs/images/mailmanager-inbox.png)

## 主要功能

- 集中管理 QQ 邮箱、网易 163 邮箱、西安交通大学学生邮箱、个人 Outlook.com、Gmail 和其他 IMAP/SMTP 邮箱。同一服务商可以添加多个账号。
- 在统一收件箱、单账号视图和文件夹之间切换。侧栏默认按邮箱平台分组，也可使用自定义分组，并显示各账号收件箱未读数。
- 默认阅读格式化正文和内嵌图片，也可切换为纯文本。邮件里的网页链接通过系统默认浏览器打开。
- 在全部或指定账号中搜索，按发件人、主题、日期和已读状态筛选。查看本机和在线搜索的覆盖范围。
- 手动撰写、回复和发送邮件。发送前核对发件账号、收件人和附件，回复默认使用原邮件所属账号。
- 在来源账号中标记已读或未读、归档邮件并移动到可用的文件夹。
- 在 **全部未读** 中勾选邮件，或全选当前筛选结果后批量标为已读。
- 拖动工作台的分隔线调节左栏和列表宽度，双击分隔线恢复默认宽度。
- 在 **设置** 中选择主题、默认阅读格式和关闭到系统托盘。通过 **软件更新** 检查版本、下载并覆盖安装。
- 通过 **设置 → Dot** 选择开放给 Dot 的邮箱，并管理获授权的远程 Dot 服务。

## 添加邮箱

启动 MailManager 后，选择 **添加账号**，再选择邮箱服务商。

| 邮箱 | 连接前需要准备 |
| --- | --- |
| QQ 邮箱、网易 163 邮箱 | 在邮箱网页设置中开启 IMAP/SMTP 服务，然后使用邮箱生成的客户端授权码。 |
| 西安交通大学学生邮箱 | 在学生邮箱中生成客户端专用密码，并在 MailManager 中填写这项专用密码。 |
| Gmail、个人 Outlook.com | 首次连接时，在 MailManager 中配置本机 OAuth 客户端，再在浏览器里授权。见下方说明。 |
| 其他邮箱 | 按服务商提供的资料填写 IMAP 和 SMTP 服务器、端口、加密方式和登录信息。 |

### Gmail

1. 在 Google Cloud 项目中启用 **Gmail API**，在 Google Auth Platform 创建 **桌面应用** 类型的 OAuth 客户端。若使用外部测试模式，将要连接的 Gmail 账号加入测试用户。外部测试模式的 Gmail 授权会在七天后到期。 [Google 桌面应用 OAuth 指南](https://developers.google.com/identity/protocols/oauth2/native-app) · [应用受众说明](https://support.google.com/cloud/answer/15549945?hl=en)
2. 在 MailManager 的 Gmail 添加账号页选择 **配置 OAuth 客户端**，填写客户端 ID。客户端配置中提供密钥时，也将它填入对应字段。
3. 选择 **打开浏览器授权**，登录要连接的 Gmail 账号并授予所请求的邮箱权限。

### 个人 Outlook.com

1. 在 Microsoft Entra 注册支持 **个人 Microsoft 账号** 的应用。在 **身份验证** 中添加 **移动和桌面应用程序** 平台，登记 `http://localhost`，并启用公共客户端流。 [Microsoft 应用注册指南](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app) · [重定向 URI 设置](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url)
2. 在 Outlook.com 网页的邮箱设置中开启 IMAP。 [Outlook.com 的 IMAP 设置](https://support.microsoft.com/en-us/outlook/pop-imap-and-smtp-settings-for-outlook-com)
3. 在 MailManager 的 Outlook 添加账号页配置应用程序（客户端）ID。选择 **打开浏览器授权**，登录要连接的个人 Microsoft 账号。

## 同步和搜索范围

- 连接邮箱后会索引所有可访问文件夹中的邮件。选择 **同步全部邮件** 可刷新当前范围内的邮箱。正文和附件在打开或保存时从邮箱获取。
- 在 **设置 → 查看占用空间** 查看本机数据库大小和各账号的索引占比。切换到 **邮箱用量** 可查看服务商配额进度和已同步邮件的大小估算。
- 本机搜索覆盖当前视图中已同步的邮件。在线搜索由邮箱服务商执行，每个账号最多返回 100 封。跨账号在线搜索默认查找常用文件夹，跳过垃圾邮件和废纸篓。
- 某个账号或文件夹无法访问时，在线搜索继续返回其他已检查范围的结果，并标出未检查的范围。已有的本机摘要仍可查看。
- 你可以重命名、重新授权或移除账号。移除账号会清除本地缓存，服务商上的邮件会保留。

## 应用内更新和 Dot

从 0.2.0 升级时，先运行一次 0.3.0 安装包覆盖现有应用。之后通过 **设置 → 软件更新** 下载新版并选择 **安装并重启**。

Dot 通过独立服务访问已授权邮箱。服务器管理员配置维护公钥后，在 **设置 → Dot → 远程安装与管理** 校验服务器指纹和授权，再安装服务或管理运行状态。 [Dot 配置与本机验收](dot-deploy/README.md)

## 从源码运行或打包

构建环境为 Windows x64，需要 Node.js 22.13 或更高版本（含 npm）。在仓库根目录运行以下命令。

```powershell
npm ci
npm run dev
```

运行 `npm run make` 生成 Windows x64 安装程序，输出位于 `out/installer/`。

## 第三方许可

随应用分发的字体和界面资源许可见 [public/licenses](public/licenses/)。

邮箱标识用于辨识对应的服务。 [QQ 邮箱](https://mail.qq.com/) · [网易 163 邮箱](https://mail.163.com/) · [西安交通大学校徽](https://www.xjtu.edu.cn/info/1024/5221.htm) · [Outlook](https://outlook.live.com/mail/) · [Gmail](https://workspace.google.com/products/gmail/)
