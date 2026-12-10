# MailManager

MailManager 是一款 Windows 多邮箱客户端。它把多个邮箱账号汇集到统一收件箱，让你在同一处查找、阅读和回复邮件，并始终看得见邮件来自哪个账号。

**[下载最新版 · Windows x64](https://github.com/Nortea575/MailManager/releases/latest)**

在发布页的 **Assets** 中下载 `MailManager-*-Windows-x64-Setup.exe` 并运行。支持配备 .NET Framework 4.8 的 Windows 10 或 11 x64。缺少 WebView2 Runtime 时，安装向导会联网安装。需要桌面快捷方式时，在向导的 **附加任务** 中勾选。

如果安装目录需要管理员权限，在安装向导中选择 **为所有用户安装**，再确认 Windows 的授权提示。

![MailManager 的全宽统一收件箱（演示邮件）](docs/images/mailmanager-inbox.png)

## 主要功能

- 集中管理 QQ 邮箱、网易 163 邮箱、西安交通大学学生邮箱、个人 Outlook.com、Gmail 和其他 IMAP/SMTP 邮箱。同一服务商可以添加多个账号。
- 从顶栏切换统一收件箱和单账号视图。账号菜单显示分组、未读数和同步状态，当前文件夹可在列表上方切换。
- 默认浏览全宽邮件列表。选择一封邮件后打开阅读区，支持格式化正文、内嵌图片、适合宽度、缩放和纯文本。邮件里的网页链接通过系统默认浏览器打开。
- 应用运行期间每五分钟检查各账号的收件箱，包括关闭到系统托盘后。启动和 Windows 唤醒时会补查。
- 在全部或指定账号中搜索，按发件人、主题、日期和已读状态筛选。查看本机和在线搜索的覆盖范围。
- 手动撰写、回复和发送邮件。发送前核对发件账号、收件人和附件，回复默认使用原邮件所属账号。
- 在来源账号中标记已读或未读、归档邮件并移动到可用的文件夹。
- 在 **全部未读** 中勾选邮件，或全选当前筛选结果后批量标为已读。
- 在并排阅读时拖动分隔线调节列表宽度，双击分隔线恢复默认宽度。
- 从顶栏 **外观** 切换白昼、黑夜和性能模式。性能模式简化动效，并使用实色表面。
- 在 **设置** 中选择默认阅读格式和关闭到系统托盘。通过 **软件更新** 检查版本、下载并覆盖安装。

## 添加邮箱

打开顶栏的邮箱菜单，选择 **添加账号**，再选择邮箱服务商。

| 邮箱 | 连接前需要准备 |
| --- | --- |
| QQ 邮箱、网易 163 邮箱 | 在邮箱网页设置中开启 IMAP/SMTP 服务，然后使用邮箱生成的客户端授权码。 |
| 西安交通大学学生邮箱 | 在学生邮箱中生成客户端专用密码，并在 MailManager 中填写这项专用密码。 |
| Gmail、个人 Outlook.com | 首次连接时，在 MailManager 中配置本机 OAuth 客户端，再在浏览器里授权。见下方说明。 |
| 其他邮箱 | 按服务商提供的资料填写 IMAP 和 SMTP 服务器、端口、加密方式和登录信息。 |

### Gmail

1. 在 MailManager 的 Gmail 添加账号页选择 **配置 OAuth 客户端**。用表单中的入口在同一 Google Cloud 项目启用 **Gmail API**，并创建 **桌面应用** 类型的 OAuth 客户端。若使用外部测试模式，将要连接的 Gmail 账号加入测试用户。外部测试模式的 Gmail 授权会在七天后到期。 [Google 桌面应用 OAuth 指南](https://developers.google.com/identity/protocols/oauth2/native-app) · [应用受众说明](https://support.google.com/cloud/answer/15549945?hl=en)
2. 回到 MailManager 填写客户端 ID。客户端配置中提供密钥时，也将它填入对应字段。
3. 选择 **打开浏览器授权**，登录要连接的 Gmail 账号并授予所请求的邮箱权限。

### 个人 Outlook.com

1. 在 MailManager 的 Outlook 添加账号页选择 **配置 OAuth 客户端**，通过表单入口打开 Microsoft Entra 应用注册。创建支持 **个人 Microsoft 账号** 的应用。在 **身份验证** 中为 **移动和桌面应用程序** 平台登记 `http://localhost`，并启用公共客户端流。 [Microsoft 应用注册指南](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app) · [重定向 URI 设置](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url)
2. 通过表单中的 IMAP 设置入口开启 Outlook.com 的 IMAP。 [Outlook.com 的 IMAP 设置](https://support.microsoft.com/en-us/outlook/pop-imap-and-smtp-settings-for-outlook-com)
3. 回到 MailManager 填写应用程序（客户端）ID。选择 **打开浏览器授权**，登录要连接的个人 Microsoft 账号。

## 同步和搜索范围

- 选择 **同步全部邮件** 可刷新当前范围内各账号的文件夹索引。后台定时检查覆盖收件箱。正文和附件在打开或保存时从邮箱获取。
- 在 **设置 → 查看占用空间** 查看本机数据库大小和各账号的索引占比。切换到 **邮箱用量** 可查看服务商配额进度和已同步邮件的大小估算。
- 本机搜索覆盖当前视图中已同步的邮件。在线搜索由邮箱服务商执行，每个账号最多返回 100 封。跨账号在线搜索默认查找常用文件夹，跳过垃圾邮件和废纸篓。
- 某个账号或文件夹无法访问时，在线搜索继续返回其他已检查范围的结果，并标出未检查的范围。已有的本机摘要仍可查看。
- 你可以重命名、重新授权或移除账号。移除账号会清除本地缓存，服务商上的邮件会保留。

## 升级

可从 **设置 → 软件更新** 下载新版，也可以运行最新安装包覆盖原安装。首次打开时会沿用原来的邮箱账号、凭据和邮件索引。

5.0.0 移除了客户端的 Dot 集成。以前在独立服务上授予的访问权限可在该服务上撤销。

## 从源码运行或打包

在 Windows x64 上安装 Node.js 26（含 npm）和 .NET 9 SDK。在仓库根目录运行以下命令。

```powershell
npm ci
npm run make
```

安装程序位于 `out/installer/`。

## 第三方许可

随应用分发的字体和界面资源许可见 [public/licenses](public/licenses/)。

邮箱标识用于辨识对应的服务。 [QQ 邮箱](https://mail.qq.com/) · [网易 163 邮箱](https://mail.163.com/) · [西安交通大学校徽](https://www.xjtu.edu.cn/info/1024/5221.htm) · [Outlook](https://outlook.live.com/mail/) · [Gmail](https://workspace.google.com/products/gmail/)
