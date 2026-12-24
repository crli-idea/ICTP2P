// The verified download and this worker live in a unique directory under
// the portable installation. Only paths present in the signed ZIP are changed.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

class Updater {
    static readonly string Work = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
    static readonly string Root = Path.GetDirectoryName(Work);
    static readonly string Launcher = Path.Combine(Root, "ICTP2P.exe");
    static readonly string Zip = Path.Combine(Work, "package.zip");
    static readonly string Stage = Path.Combine(Work, "new");
    static readonly string Backup = Path.Combine(Work, "old");
    static readonly Stack<string> installed = new Stack<string>();

    static void Check(bool ok, string error) {
        if (!ok) throw new InvalidDataException(error);
    }
    static void CheckTarget(string path) {
        for (var p = path; p != Root; p = Path.GetDirectoryName(p)) {
            if (File.Exists(p) || Directory.Exists(p))
                Check((File.GetAttributes(p) & FileAttributes.ReparsePoint) == 0, "安装目录包含链接，无法安全替换。");
        }
    }
    static void Prepare(string digest) {
        using (var file = File.Open(Zip, FileMode.Open, FileAccess.Read, FileShare.Read))
        using (var sha = SHA256.Create()) {
            var actual = BitConverter.ToString(sha.ComputeHash(file)).Replace("-", "");
            Check(String.Equals(actual, digest, StringComparison.OrdinalIgnoreCase), "更新包校验失败。");
            file.Position = 0;
            using (var archive = new ZipArchive(file, ZipArchiveMode.Read)) {
                long total = 0;
                foreach (var entry in archive.Entries) {
                    var name = entry.FullName;
                    Check(name.StartsWith("ICTP2P/", StringComparison.Ordinal) && name.IndexOfAny(new[]{'\\',':'}) < 0,
                          "更新包路径无效。");
                    name = name.Substring(7);
                    foreach (string part in name.Split('/'))
                        Check(part.Length > 0 && !part.EndsWith(".") && !part.EndsWith(" "), "无效的更新文件名。");
                    var output = Path.Combine(Stage, name);
                    Check(Path.GetFullPath(output).StartsWith(Stage + "\\", StringComparison.OrdinalIgnoreCase), "更新路径越界。");
                    CheckTarget(Path.GetFullPath(Path.Combine(Root, name)));
                    total = checked(total + entry.Length);
                    Check(total <= 1024L * 1024 * 1024, "解压后的更新包过大。");
                    Directory.CreateDirectory(Path.GetDirectoryName(output));
                    using (var input = entry.Open())
                    using (var dest = File.Open(output, FileMode.CreateNew, FileAccess.Write))
                        input.CopyTo(dest);
                }
            }
        }
        foreach (var name in new[]{"ICTP2P.exe", @"app\bin\ictp-client.exe", @"app\bin\node.exe",
                                  @"app\bin\easytier-core.exe", @"app\panel\index.html", @"app\bridge.mjs"})
            Check(File.Exists(Path.Combine(Stage, name)), "更新包缺少必要文件。");
    }
    static void Move(string from, string to) {
        Directory.CreateDirectory(Path.GetDirectoryName(to));
        for (int attempt = 0; ; attempt++) {
            try { File.Move(from, to); return; }
            catch (IOException) { if (attempt >= 25) throw; }
            catch (UnauthorizedAccessException) { if (attempt >= 25) throw; }
            Thread.Sleep(200);
        }
    }
    static void Install() {
        foreach (var src in Directory.GetFiles(Stage, "*", SearchOption.AllDirectories)) {
            var name = src.Substring(Stage.Length + 1);
            var dest = Path.Combine(Root, name);
            CheckTarget(dest);
            if (File.Exists(dest)) Move(dest, Path.Combine(Backup, name));
            installed.Push(name);
            Move(src, dest);
        }
    }
    static void Restore() {
        while (installed.Count > 0) {
            var name = installed.Pop();
            var dest = Path.Combine(Root, name);
            var saved = Path.Combine(Backup, name);
            if (File.Exists(dest)) Move(dest, Path.Combine(Stage, name));
            if (File.Exists(saved)) Move(saved, dest);
        }
    }
    static void Launch() {
        var ready = @"Local\ICTP2P-ready-" + Guid.NewGuid().ToString("N");
        using (var ack = new EventWaitHandle(false, EventResetMode.ManualReset, ready)) {
            var start = new ProcessStartInfo(Launcher) { WorkingDirectory = Root, UseShellExecute = false };
            start.EnvironmentVariables.Remove("ICTP_UPDATE_EVENT");
            start.EnvironmentVariables.Remove("ICTP_PANEL_PARENT");
            start.EnvironmentVariables["ICTP_UPDATE_READY"] = ready;
            start.EnvironmentVariables["ICTP_UPDATE_WORKER"] = Process.GetCurrentProcess().Id.ToString();
            using (var child = Process.Start(start)) {
                for (int i = 0; i < 150; i++) {
                    if (ack.WaitOne(200)) return;
                    if (child.HasExited) throw new IOException("新版启动失败。");
                }
                if (!child.HasExited) child.Kill();
                child.WaitForExit(5000);
                throw new IOException("新版控制台启动超时。");
            }
        }
    }
    static void Cleanup() {
        foreach (var path in new[]{Backup, Stage}) {
            try { if (Directory.Exists(path)) Directory.Delete(path, true); } catch (IOException) {}
        }
        try { File.Delete(Zip); } catch (IOException) {}
    }
    static int Main(string[] args) {
        // The detached worker has a redirected pipe but no Windows console.
        var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
        bool requested = false, stopped = false;
        try {
            Check(args.Length == 1 && Regex.IsMatch(Path.GetFileName(Work), @"^\.ictp-update-[a-f0-9]{32}$"), "更新目录无效。");
            using (var parent = Process.GetProcessById(Int32.Parse(Environment.GetEnvironmentVariable("ICTP_PANEL_PARENT"))))
            using (var apply = EventWaitHandle.OpenExisting(Environment.GetEnvironmentVariable("ICTP_UPDATE_EVENT"))) {
                Check(String.Equals(parent.MainModule.FileName, Launcher, StringComparison.OrdinalIgnoreCase), "启动程序与安装目录不匹配。");
                Prepare(args[0]);
                output.WriteLine("ready");
                requested = true;
                apply.Set();
                Check(parent.WaitForExit(30000), "客户端未退出，未替换文件。");
                stopped = true;
            }
            try {
                Install();
                Launch();
            } catch (Exception failure) {
                Restore();
                Launch();
                MessageBox.Show("已恢复原版本。\n" + failure.Message, "ICTP2P 更新失败");
            }
            Cleanup();
            return 0;
        } catch (Exception error) {
            if (stopped) MessageBox.Show("更新未完成，备份保留在 " + Work + "\n" + error.Message, "ICTP2P");
            else if (requested) MessageBox.Show(error.Message, "ICTP2P 更新失败");
            else output.WriteLine(error.Message);
            return 1;
        }
    }
}
