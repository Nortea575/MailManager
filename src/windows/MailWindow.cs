using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace MailManager
{
    internal sealed class MailWindow : Form
    {
        private const string AppHost = "app.mailmanager.local";
        private const string AppDocument = "https://" + AppHost + "/index.html";
        private const int WmPowerBroadcast = 0x0218;
        private const int PbtApmResumeAutomatic = 0x0012;
        private readonly string resources = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "resources");
        private readonly string profile;
        private readonly int debugPort;
        private readonly EventWaitHandle activationSignal;
        private readonly WebView2 view = new WebView2 { Dock = DockStyle.Fill, AllowExternalDrop = false };
        private readonly NotifyIcon tray;
        private readonly ContextMenuStrip trayMenu;
        private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
        private BackendProcess backend;
        private SynchronizationContext ui;
        private RegisteredWaitHandle activation;
        private bool closeToTray;
        private bool quitRequested;
        private volatile bool closing;

        public MailWindow(string profile, int debugPort, EventWaitHandle activationSignal)
        {
            this.profile = profile;
            this.debugPort = debugPort;
            this.activationSignal = activationSignal;
            Text = "MailManager";
            Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            AutoScaleMode = AutoScaleMode.Dpi;
            MinimumSize = new Size(740, 560);
            Size = new Size(1360, 860);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(15, 16, 17);
            view.DefaultBackgroundColor = BackColor;
            Controls.Add(view);

            trayMenu = new ContextMenuStrip();
            trayMenu.Items.Add("打开 MailManager", null, (_, __) => OpenWindow());
            trayMenu.Items.Add("退出 MailManager", null, (_, __) => Quit());
            tray = new NotifyIcon { Text = Text, Icon = Icon, ContextMenuStrip = trayMenu };
            tray.MouseClick += (_, args) =>
            {
                if (args.Button == MouseButtons.Left) OpenWindow();
            };
        }

        protected override async void OnShown(EventArgs e)
        {
            base.OnShown(e);
            ui = SynchronizationContext.Current;
            activation = ThreadPool.RegisterWaitForSingleObject(activationSignal, (_, __) => Post(OpenWindow), null, Timeout.Infinite, false);

            try
            {
                string renderer = Path.Combine(resources, "renderer");
                if (!File.Exists(Path.Combine(renderer, "index.html"))) throw new FileNotFoundException();

                CoreWebView2EnvironmentOptions options = null;
#if MAILMANAGER_FIXTURES
                if (debugPort != 0)
                {
                    options = new CoreWebView2EnvironmentOptions($"--remote-debugging-port={debugPort} --remote-debugging-address=127.0.0.1");
                }
#endif
                var environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(profile, "WebView2"), options);
                if (closing) return;
                await view.EnsureCoreWebView2Async(environment);
                if (closing) return;

                var web = view.CoreWebView2;
                UpdateMemoryUsageTarget();
                web.SetVirtualHostNameToFolderMapping(AppHost, renderer, CoreWebView2HostResourceAccessKind.Deny);
                web.Settings.AreHostObjectsAllowed = false;
                web.Settings.AreDevToolsEnabled = false;
                web.Settings.AreDefaultContextMenusEnabled = false;
                web.Settings.AreBrowserAcceleratorKeysEnabled = false;
                web.Profile.IsPasswordAutosaveEnabled = false;
                web.Profile.IsGeneralAutofillEnabled = false;
                ulong appNavigation = 0;
                web.NavigationStarting += (_, args) =>
                {
                    if (IsAppDocument(args.Uri)) appNavigation = args.NavigationId;
                    else args.Cancel = true;
                };
                web.FrameNavigationStarting += (_, args) => args.Cancel = args.Uri != "about:srcdoc" && args.Uri != "about:blank";
                web.NewWindowRequested += (_, args) => args.Handled = true;
                web.LaunchingExternalUriScheme += (_, args) => args.Cancel = true;
                web.DownloadStarting += (_, args) => args.Cancel = true;
                web.PermissionRequested += (_, args) =>
                {
                    args.State = CoreWebView2PermissionState.Deny;
                    args.SavesInProfile = false;
                };
                web.NavigationCompleted += (_, args) =>
                {
                    if (args.NavigationId == appNavigation && !args.IsSuccess && args.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)
                        Post(() => ShowFailure("无法加载邮件界面。请重新安装 MailManager。"));
                };
                web.WebMessageReceived += (_, args) =>
                {
                    if (!IsAppDocument(args.Source) || !IsAppDocument(web.Source)) return;
                    string line = args.WebMessageAsJson;
                    var request = ReadMessage(line);
                    if (request != null && request.ContainsKey("id") && request.TryGetValue("method", out object method) && method is string &&
                        request.TryGetValue("args", out object arguments) && arguments is object[] &&
                        !request.ContainsKey("nativeId") && !request.ContainsKey("event"))
                    {
                        SendToBackend(line);
                    }
                };
                var version = typeof(MailWindow).Assembly.GetName().Version.ToString(3);
                backend = new BackendProcess(resources, profile, version, line => Post(() => ReceiveFromBackend(line)),
                    () => Post(() => ShowFailure("本地邮件服务已关闭。请重新打开 MailManager。")));
                NetworkChange.NetworkAvailabilityChanged += OnNetworkAvailabilityChanged;
                SetTheme("dark");
                web.Navigate(AppDocument);
            }
            catch (WebView2RuntimeNotFoundException)
            {
                ShowFailure("找不到 Microsoft Edge WebView2 运行时。请重新运行 MailManager 安装程序。");
            }
            catch (Exception error) when (error is IOException || error is Win32Exception || error is COMException || error is InvalidOperationException)
            {
                ShowFailure("无法启动 MailManager。请重新安装后重试。");
            }
        }

        protected override void OnVisibleChanged(EventArgs e)
        {
            base.OnVisibleChanged(e);
            UpdateMemoryUsageTarget();
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            UpdateMemoryUsageTarget();
        }

        private void UpdateMemoryUsageTarget()
        {
            if (closing) return;
            var web = view.CoreWebView2;
            if (web == null) return;
            var target = !Visible || WindowState == FormWindowState.Minimized
                ? CoreWebView2MemoryUsageTargetLevel.Low
                : CoreWebView2MemoryUsageTargetLevel.Normal;
            if (web.MemoryUsageTargetLevel != target) web.MemoryUsageTargetLevel = target;
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            base.OnFormClosing(e);
            if (!quitRequested && e.CloseReason == CloseReason.UserClosing && closeToTray)
            {
                e.Cancel = true;
                tray.Visible = true;
                Hide();
            }
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            closing = true;
            NetworkChange.NetworkAvailabilityChanged -= OnNetworkAvailabilityChanged;
            activation?.Unregister(null);
            tray.Dispose();
            trayMenu.Dispose();
            backend?.Dispose();
            base.OnFormClosed(e);
        }

        protected override void WndProc(ref Message message)
        {
            if (message.Msg == WmPowerBroadcast && message.WParam.ToInt64() == PbtApmResumeAutomatic && backend != null)
                Post(() => SendToBackend("{\"event\":\"system:resume\"}"));
            base.WndProc(ref message);
        }

        private void OpenWindow()
        {
            Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            tray.Visible = false;
        }

        private void Quit()
        {
            quitRequested = true;
            Close();
        }

        private void ShowFailure(string message)
        {
            if (closing || quitRequested) return;
            quitRequested = true;
            OpenWindow();
            MessageBox.Show(this, message, Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }

        private void Post(Action action)
        {
            if (closing) return;
            ui.Post(_ =>
            {
                if (!closing) action();
            }, null);
        }

        private void OnNetworkAvailabilityChanged(object sender, NetworkAvailabilityEventArgs e)
        {
            if (e.IsAvailable) Post(() => SendToBackend("{\"event\":\"system:resume\"}"));
        }

        private static bool IsAppDocument(string url) => string.Equals(url, AppDocument, StringComparison.Ordinal);

        private Dictionary<string, object> ReadMessage(string line)
        {
            try
            {
                return json.DeserializeObject(line) as Dictionary<string, object>;
            }
            catch (Exception error) when (error is ArgumentException || error is InvalidOperationException)
            {
                return null;
            }
        }

        private void SendToBackend(string line)
        {
            if (quitRequested) return;
            try
            {
                backend.Send(line);
            }
            catch (IOException)
            {
                Post(() => ShowFailure("本地邮件服务已关闭。请重新打开 MailManager。"));
            }
        }

        private void ReceiveFromBackend(string line)
        {
            var message = ReadMessage(line);
            if (message == null) return;
            if (message.TryGetValue("nativeId", out object id))
            {
                var reply = new Dictionary<string, object> { ["nativeId"] = id };
                try
                {
                    reply["result"] = RunNativeMethod((string)message["method"], (object[])message["args"]);
                }
                catch (Exception error) when (error is ArgumentException || error is FormatException || error is CryptographicException ||
                    error is IOException || error is UnauthorizedAccessException || error is Win32Exception || error is COMException)
                {
                    reply["error"] = "Windows 无法完成此操作。";
                }
                SendToBackend(json.Serialize(reply));
            }
            else if ((message.ContainsKey("id") || message.ContainsKey("event")) && IsAppDocument(view.CoreWebView2.Source))
            {
                view.CoreWebView2.PostWebMessageAsJson(line);
            }
        }

        private object RunNativeMethod(string method, object[] args)
        {
            switch (method)
            {
                case "protect":
                    return Convert.ToBase64String(ProtectedData.Protect(Convert.FromBase64String((string)args[0]), null, DataProtectionScope.CurrentUser));
                case "unprotect":
                    return Convert.ToBase64String(ProtectedData.Unprotect(Convert.FromBase64String((string)args[0]), null, DataProtectionScope.CurrentUser));
                case "openExternal":
                    if (!Uri.TryCreate((string)args[0], UriKind.Absolute, out var url) ||
                        (url.Scheme != Uri.UriSchemeHttp && url.Scheme != Uri.UriSchemeHttps) || string.IsNullOrEmpty(url.Host) || url.UserInfo.Length != 0)
                        throw new ArgumentException();
#if MAILMANAGER_FIXTURES
                    if (debugPort != 0)
                    {
                        File.AppendAllText(Path.Combine(profile, "opened-links.txt"), url.AbsoluteUri + Environment.NewLine);
                        return null;
                    }
#endif
                    using (Process.Start(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true })) { }
                    return null;
                case "chooseAttachments":
#if MAILMANAGER_FIXTURES
                    if (debugPort != 0)
                    {
                        string fixture = Path.Combine(profile, "pick-attachment.txt");
                        return File.Exists(fixture) ? new[] { fixture } : Array.Empty<string>();
                    }
#endif
                    using (var dialog = new OpenFileDialog { Title = "添加附件", Multiselect = true, RestoreDirectory = true })
                        return dialog.ShowDialog(this) == DialogResult.OK ? dialog.FileNames : Array.Empty<string>();
                case "chooseAttachmentDestination":
                    string name = (string)args[0];
                    if (string.IsNullOrEmpty(name) || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || name == "." || name == "..")
                        throw new ArgumentException();
#if MAILMANAGER_FIXTURES
                    if (debugPort != 0)
                    {
                        string folder = Path.Combine(profile, "saved-attachment");
                        Directory.CreateDirectory(folder);
                        return Path.Combine(folder, name);
                    }
#endif
                    using (var dialog = new SaveFileDialog { Title = "保存附件", FileName = name, RestoreDirectory = true })
                        return dialog.ShowDialog(this) == DialogResult.OK ? dialog.FileName : null;
                case "setTheme":
                    SetTheme((string)args[0]);
                    return null;
                case "setCloseToTray":
                    closeToTray = (bool)args[0];
                    return null;
                case "installUpdate":
                    InstallUpdate((string)args[0]);
                    return null;
                default:
                    throw new ArgumentException();
            }
        }

        private void SetTheme(string theme)
        {
            bool dark = theme == "dark";
            CoreWebView2PreferredColorScheme colorScheme;
            switch (theme)
            {
                case "light": colorScheme = CoreWebView2PreferredColorScheme.Light; break;
                case "dark": colorScheme = CoreWebView2PreferredColorScheme.Dark; break;
                case "system":
                    colorScheme = CoreWebView2PreferredColorScheme.Auto;
                    dark = Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme", 1) is int mode && mode == 0;
                    break;
                default: throw new ArgumentException();
            }
            view.CoreWebView2.Profile.PreferredColorScheme = colorScheme;
            BackColor = dark ? Color.FromArgb(15, 16, 17) : Color.FromArgb(253, 253, 251);
            view.DefaultBackgroundColor = BackColor;
            int useDarkMode = dark ? 1 : 0;
            // Windows 10 used attribute 19 before attribute 20 was documented.
            if (DwmSetWindowAttribute(Handle, 20, ref useDarkMode, sizeof(int)) != 0)
                DwmSetWindowAttribute(Handle, 19, ref useDarkMode, sizeof(int));
        }

        private void InstallUpdate(string requestedPath)
        {
            var path = Path.GetFullPath(requestedPath);
            var pending = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "mailmanager-updater", "pending");
            if (!string.Equals(Path.GetDirectoryName(path), pending, StringComparison.OrdinalIgnoreCase) ||
                !Regex.IsMatch(Path.GetFileName(path), @"\AMailManager-[0-9]+\.[0-9]+\.[0-9]+(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?-Windows-x64-Setup\.exe\z") ||
                (File.GetAttributes(path) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
                throw new ArgumentException();
            using (Process.Start(new ProcessStartInfo(path, "/S --updated --force-run") { UseShellExecute = true })) { }
            Post(Quit);
        }

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);
    }
}
