using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace MailManager
{
    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            SetCurrentProcessExplicitAppUserModelID("cn.mailmanager.desktop");

            string profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "MailManager");
            string testProfile = Environment.GetEnvironmentVariable("MAILMANAGER_TEST_PROFILE");
            int debugPort = 0;
            if (!string.IsNullOrWhiteSpace(testProfile))
            {
                var isolatedProfile = Path.GetFullPath(testProfile).TrimEnd(Path.DirectorySeparatorChar);
                var isolatedPrefix = isolatedProfile + Path.DirectorySeparatorChar;
                var livePrefix = profile + Path.DirectorySeparatorChar;
                if (!Path.IsPathRooted(testProfile) ||
                    isolatedPrefix.StartsWith(livePrefix, StringComparison.OrdinalIgnoreCase) ||
                    livePrefix.StartsWith(isolatedPrefix, StringComparison.OrdinalIgnoreCase))
                {
                    MessageBox.Show("测试配置文件必须使用独立目录。", "MailManager", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }
                profile = isolatedProfile;
#if MAILMANAGER_FIXTURES
                if (int.TryParse(Environment.GetEnvironmentVariable("MAILMANAGER_TEST_CDP_PORT"), out int port) &&
                    port >= 1024 && port <= 65535)
                {
                    debugPort = port;
                }
#endif
            }

            string instanceName;
            using (var sha256 = SHA256.Create())
            {
                instanceName = @"Local\MailManager-" + BitConverter.ToString(sha256.ComputeHash(Encoding.UTF8.GetBytes(profile.ToUpperInvariant())));
            }
            using (var activate = new EventWaitHandle(false, EventResetMode.AutoReset, instanceName + "-activate"))
            using (var instance = new Mutex(true, instanceName, out bool firstInstance))
            {
                if (!firstInstance)
                {
                    activate.Set();
                    return;
                }

                try
                {
                    using (var window = new MailWindow(profile, debugPort, activate))
                    {
                        Application.Run(window);
                    }
                }
                finally
                {
                    instance.ReleaseMutex();
                }
            }
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);
    }
}
