using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

namespace MailManager
{
    internal sealed class BackendProcess : IDisposable
    {
        private readonly Process process;
        private readonly StreamWriter input;

        public BackendProcess(string resources, string profile, string version, Action<string> receive, Action exited)
        {
            var script = Path.Combine(resources, "backend", "main", "index.js");
            var start = new ProcessStartInfo
            {
                FileName = Path.Combine(resources, "node.exe"),
                Arguments = QuoteArgument(script) + " " + QuoteArgument(profile) + " " + QuoteArgument(version),
                WorkingDirectory = resources,
                CreateNoWindow = true,
                UseShellExecute = false,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
            };
            process = new Process { StartInfo = start, EnableRaisingEvents = true };
            process.OutputDataReceived += (_, args) =>
            {
                if (args.Data != null) receive(args.Data);
            };
            process.Exited += (_, __) => exited();
            process.Start();
            input = new StreamWriter(process.StandardInput.BaseStream, new UTF8Encoding(false)) { AutoFlush = true };
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
        }

        public void Send(string line) => input.WriteLine(line);

        public void Dispose()
        {
            input.Dispose();
            if (!process.WaitForExit(3000))
            {
                try
                {
                    process.Kill();
                    process.WaitForExit();
                }
                catch (InvalidOperationException) when (process.HasExited)
                {
                }
            }
            process.Dispose();
        }

        private static string QuoteArgument(string value)
        {
            return "\"" + Regex.Replace(value, "(\\\\*)([\"]|$)", "$1$1$2").Replace("\"", "\\\"") + "\"";
        }
    }
}
