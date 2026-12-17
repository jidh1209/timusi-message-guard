using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("提姆丝Message Guard")]
[assembly: System.Reflection.AssemblyDescription("Local read-only message history archive")]
[assembly: System.Reflection.AssemblyVersion("0.1.0.0")]

namespace TimusiMessageGuard
{
    internal sealed class Session
    {
        internal int Port;
        internal int Pid;
        internal string Token;
        private static string ExpectedNodePath { get { return Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "runtime", "node.exe")); } }
        private static string GenerateNonce()
        {
            byte[] bytes = new byte[16];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(bytes);
            return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
        }
        private static bool FixedTimeEquals(string a, string b)
        {
            if (a == null || b == null || a.Length != b.Length) return false;
            int diff = 0;
            for (int i = 0; i < a.Length; i++) diff |= a[i] ^ b[i];
            return diff == 0;
        }
        private string ComputeProof(string nonce)
        {
            using (var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(Token)))
                return BitConverter.ToString(hmac.ComputeHash(Encoding.UTF8.GetBytes(nonce))).Replace("-", "").ToLowerInvariant();
        }
        internal static Session Read(string dataDir)
        {
            var raw = File.ReadAllText(Path.Combine(dataDir, "session.json"));
            var values = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(raw);
            if (values == null || !values.ContainsKey("port") || !values.ContainsKey("token") || !values.ContainsKey("pid"))
                throw new InvalidDataException("Invalid local service session.");
            int port = Convert.ToInt32(values["port"]);
            int pid = Convert.ToInt32(values["pid"]);
            string token = Convert.ToString(values["token"]) ?? "";
            if (port < 1 || port > 65535 || pid < 1 || token.Length != 64 || !System.Text.RegularExpressions.Regex.IsMatch(token, "^[0-9a-f]+$"))
                throw new InvalidDataException("Invalid local service session.");
            return new Session { Port = port, Pid = pid, Token = token };
        }
        internal bool VerifyProcess()
        {
            try
            {
                using (var proc = Process.GetProcessById(Pid))
                {
                    if (proc.HasExited) return false;
                    string actual = Path.GetFullPath(proc.MainModule.FileName);
                    return string.Equals(actual, ExpectedNodePath, StringComparison.OrdinalIgnoreCase);
                }
            }
            catch { return false; }
        }
        internal string Url { get { return "http://127.0.0.1:" + Port; } }
        internal Dictionary<string, object> Call(string endpoint, string method, object body)
        {
            if (!VerifyProcess()) throw new InvalidDataException("Local service process mismatch.");
            string nonce = GenerateNonce();
            var request = (HttpWebRequest)WebRequest.Create(Url + "/api/" + endpoint);
            request.Method = method;
            request.Proxy = null;
            request.Timeout = 2000;
            request.ReadWriteTimeout = 2000;
            request.Headers["Authorization"] = "Bearer " + Token;
            request.Headers["X-TMG-Nonce"] = nonce;
            if (body != null)
            {
                byte[] bytes = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(body));
                request.ContentType = "application/json";
                request.ContentLength = bytes.Length;
                using (var stream = request.GetRequestStream()) stream.Write(bytes, 0, bytes.Length);
            }
            using (var response = (HttpWebResponse)request.GetResponse())
            {
                string proof = response.Headers["X-TMG-Proof"];
                if (!FixedTimeEquals(proof, ComputeProof(nonce)))
                    throw new InvalidDataException("Local service proof mismatch.");
                using (var reader = new StreamReader(response.GetResponseStream()))
                    return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
            }
        }
    }

    internal static class Program
    {
        internal static string GetArgument(string[] args, string name)
        {
            int index = Array.IndexOf(args, name);
            if (index < 0) return null;
            if (index + 1 >= args.Length || string.IsNullOrEmpty(args[index + 1]) || args[index + 1].StartsWith("--"))
                throw new ArgumentException("Missing argument value: " + name);
            return args[index + 1];
        }
        internal static string Quote(string value)
        {
            // Windows CommandLineToArgvW quoting; no shell is used to launch Node.
            var output = new StringBuilder("\"");
            int slashes = 0;
            foreach (char c in value)
            {
                if (c == '\\') { slashes++; continue; }
                if (c == '"') { output.Append('\\', slashes * 2 + 1); output.Append('"'); }
                else { output.Append('\\', slashes); output.Append(c); }
                slashes = 0;
            }
            output.Append('\\', slashes * 2);
            return output.Append('"').ToString();
        }
        internal static string InstanceKey(string dataDir)
        {
            using (var hash = SHA256.Create())
                return BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(dataDir.ToLowerInvariant()))).Replace("-", "").Substring(0, 20);
        }
        [STAThread]
        internal static int Main(string[] args)
        {
            bool demo = Array.IndexOf(args, "--demo") >= 0;
            string dataDir = Path.GetFullPath(GetArgument(args, "--data-dir") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), demo ? "TimusiMessageGuard-demo" : "TimusiMessageGuard"));
            string key = InstanceKey(dataDir);
            if (Array.IndexOf(args, "--quit") >= 0)
            {
                try { using (var exit = EventWaitHandle.OpenExisting("Local\\TMG-Exit-" + key)) exit.Set(); }
                catch (WaitHandleCannotBeOpenedException) { try { Session.Read(dataDir).Call("shutdown", "POST", null); } catch { } }
                return 0;
            }
            if (Array.IndexOf(args, "--self-test") >= 0)
            {
                string root = AppDomain.CurrentDomain.BaseDirectory;
                return File.Exists(Path.Combine(root, "runtime", "node.exe")) && File.Exists(Path.Combine(root, "dist", "src", "main.js")) && File.Exists(Path.Combine(root, "web", "index.html")) ? 0 : 2;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            bool created;
            using (var mutex = new Mutex(true, "Local\\TMG-Tray-" + key, out created))
            {
                if (!created)
                {
                    try { Open(dataDir, Array.IndexOf(args, "--settings") >= 0); }
                    catch { MessageBox.Show("提姆丝Message Guard 正在启动。请稍后从托盘打开历史。", "提姆丝Message Guard"); }
                    return 0;
                }
                try
                {
                    Directory.CreateDirectory(dataDir);
                    using (var context = new GuardContext(dataDir, key, demo, args)) Application.Run(context);
                    return 0;
                }
                catch (Exception)
                {
                    MessageBox.Show("启动未完成。请确认程序目录内包含 runtime、dist 和 web 文件夹，再重新启动。", "提姆丝Message Guard", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }
                finally { mutex.ReleaseMutex(); }
            }
        }
        internal static void Open(string dataDir, bool settings)
        {
            Session session = Session.Read(dataDir);
            var issued = session.Call("auth/code", "POST", null);
            object codeObj;
            string code = issued != null && issued.TryGetValue("code", out codeObj) ? Convert.ToString(codeObj) : null;
            if (string.IsNullOrEmpty(code) || code.Length != 64 || !System.Text.RegularExpressions.Regex.IsMatch(code, "^[0-9a-f]+$"))
                throw new InvalidDataException("Invalid auth exchange code.");
            Process.Start(new ProcessStartInfo(session.Url + "/#code=" + code + (settings ? "&view=settings" : "")) { UseShellExecute = true });
        }
    }

    internal sealed class GuardContext : ApplicationContext
    {
        private readonly string dataDir;
        private readonly NotifyIcon icon;
        private readonly Control dispatcher = new Control();
        private readonly ToolStripMenuItem statusItem;
        private readonly ToolStripMenuItem pauseItem;
        private readonly ToolStripMenuItem startupItem;
        private readonly System.Windows.Forms.Timer timer;
        private readonly EventWaitHandle exitEvent;
        private readonly RegisteredWaitHandle exitWait;
        private readonly bool openWhenReady;
        private readonly bool openSettings;
        private readonly bool demo;
        private Process core;
        private bool polling, closing, opened, paused, autoStart;
        private DateTime started = DateTime.UtcNow;
        private string lastState;

        internal GuardContext(string directory, string instanceKey, bool isDemo, string[] args)
        {
            dataDir = directory; demo = isDemo;
            openWhenReady = Array.IndexOf(args, "--background") < 0;
            openSettings = Array.IndexOf(args, "--settings") >= 0;
            dispatcher.CreateControl();
            icon = new NotifyIcon { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath), Visible = true, Text = "提姆丝Message Guard · 正在启动" };
            var menu = new ContextMenuStrip();
            statusItem = new ToolStripMenuItem("正在读取本地缓存…") { Enabled = false };
            menu.Items.Add(statusItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("打开历史", null, delegate { OpenHistory(false); });
            menu.Items.Add("设置", null, delegate { OpenHistory(true); });
            menu.Items.Add("打开日志文件夹", null, delegate
            {
                string logs = Path.Combine(dataDir, "logs"); Directory.CreateDirectory(logs);
                string explorer = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe");
                Process.Start(new ProcessStartInfo(explorer, Program.Quote(logs)) { UseShellExecute = false });
            });
            pauseItem = new ToolStripMenuItem("暂停归档", null, delegate { ChangeSetting("paused", !paused); });
            startupItem = new ToolStripMenuItem("Windows 登录时启动", null, delegate { ChangeSetting("autoStart", !autoStart); });
            pauseItem.Enabled = !demo; startupItem.Enabled = !demo;
            menu.Items.Add(pauseItem); menu.Items.Add(startupItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出", null, delegate { Quit(); });
            icon.ContextMenuStrip = menu;
            icon.DoubleClick += delegate { OpenHistory(false); };
            exitEvent = new EventWaitHandle(false, EventResetMode.AutoReset, "Local\\TMG-Exit-" + instanceKey);
            exitWait = ThreadPool.RegisterWaitForSingleObject(exitEvent, delegate { dispatcher.BeginInvoke(new Action(Quit)); }, null, -1, true);
            bool connected = false;
            try { Session.Read(dataDir).Call("status", "GET", null); connected = true; } catch { }
            if (!connected) StartCore(args);
            timer = new System.Windows.Forms.Timer { Interval = 2500 };
            timer.Tick += delegate { Poll(); }; timer.Start(); Poll();
        }
        private void StartCore(string[] args)
        {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            string node = Path.Combine(root, "runtime", "node.exe");
            string script = Path.Combine(root, "dist", "src", "main.js");
            if (!File.Exists(node) || !File.Exists(script)) throw new FileNotFoundException();
            string arguments = "--disable-warning=ExperimentalWarning " + Program.Quote(script) + " --data-dir " + Program.Quote(dataDir) + " --tray-path " + Program.Quote(Application.ExecutablePath) + " --parent-pid " + Process.GetCurrentProcess().Id;
            if (demo) arguments += " --demo";
            string port = Program.GetArgument(args, "--port");
            if (port != null) { int parsed; if (!Int32.TryParse(port, out parsed) || parsed < 0 || parsed > 65535) throw new ArgumentException(); arguments += " --port " + parsed; }
            core = new Process { StartInfo = new ProcessStartInfo(node, arguments)
            {
                WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardOutput = true, RedirectStandardError = true
            } };
            // Drain both pipes, but never log message data or raw exception contents.
            core.OutputDataReceived += delegate { };
            core.ErrorDataReceived += delegate { };
            core.Start(); core.BeginOutputReadLine(); core.BeginErrorReadLine();
        }
        private void OpenHistory(bool settings)
        {
            try { Program.Open(dataDir, settings); }
            catch { icon.ShowBalloonTip(3000, "提姆丝Message Guard", "服务尚未就绪，请稍后再试。", ToolTipIcon.Info); }
        }
        private void ChangeSetting(string name, bool value)
        {
            Task.Run(delegate
            {
                try { Session.Read(dataDir).Call("settings", "PATCH", new Dictionary<string, object> { { name, value } }); }
                catch { dispatcher.BeginInvoke(new Action(delegate { icon.ShowBalloonTip(3000, "提姆丝Message Guard", "设置没有保存，请打开历史页面检查服务状态。", ToolTipIcon.Warning); })); }
                dispatcher.BeginInvoke(new Action(Poll));
            });
        }
        private void Poll()
        {
            if (polling || closing) return;
            polling = true;
            Task.Run(delegate
            {
                Dictionary<string, object> result = null;
                try { result = Session.Read(dataDir).Call("status", "GET", null); } catch { }
                if (closing) return;
                dispatcher.BeginInvoke(new Action(delegate
                {
                    polling = false; if (closing) return;
                    if (result == null)
                    {
                        statusItem.Text = DateTime.UtcNow - started < TimeSpan.FromSeconds(20) ? "正在启动本地服务…" : "服务未连接 · 请退出后重启";
                        icon.Text = "提姆丝Message Guard · 等待本地服务"; return;
                    }
                    object stateValue;
                    string state = result.TryGetValue("state", out stateValue) && stateValue != null ? Convert.ToString(stateValue) : "";
                    var labels = new Dictionary<string, string> { {"guarding","正在保护"}, {"waiting","等待客户端"}, {"paused","归档已暂停"}, {"parser_error","缓存格式需要检查"}, {"db_not_found","未发现本地缓存"}, {"starting","正在读取缓存"}, {"snapshot_busy","等待缓存写入完成"}, {"demo","演示模式"} };
                    string label = labels.ContainsKey(state) ? labels[state] : "本地服务已连接";
                    statusItem.Text = label; icon.Text = "提姆丝Message Guard · " + label;
                    object settingsObj;
                    var settings = result.TryGetValue("settings", out settingsObj) ? settingsObj as Dictionary<string, object> : null;
                    if (settings != null)
                    {
                        object pausedObj, autoStartObj;
                        if (settings.TryGetValue("paused", out pausedObj) && pausedObj is bool) paused = (bool)pausedObj;
                        if (settings.TryGetValue("autoStart", out autoStartObj) && autoStartObj is bool) autoStart = (bool)autoStartObj;
                        pauseItem.Text = paused ? "继续归档" : "暂停归档"; startupItem.Checked = autoStart;
                    }
                    if (lastState != state && state == "parser_error") icon.ShowBalloonTip(4000, "提姆丝Message Guard", "缓存格式需要检查；已经保存的历史仍然保留。", ToolTipIcon.Warning);
                    lastState = state;
                    if (openWhenReady && !opened) { opened = true; OpenHistory(openSettings); }
                }));
            });
        }
        private void Quit()
        {
            if (closing) return; closing = true; timer.Stop(); icon.Visible = false;
            try { Session.Read(dataDir).Call("shutdown", "POST", null); } catch { }
            ExitThread();
        }
        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                closing = true; timer.Dispose(); icon.Visible = false; icon.Dispose();
                exitWait.Unregister(null); exitEvent.Dispose(); dispatcher.Dispose();
                if (core != null) core.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
