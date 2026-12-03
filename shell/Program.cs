using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace IgniteShell
{
    internal static class Program
    {
        private const string MutexName = "Local\\IGNITE_Z1E_SINGLE_INSTANCE_V1";
        private static readonly IntPtr HwndBroadcast = new IntPtr(0xffff);
        internal static readonly int WmIgniteShow = RegisterWindowMessage("IGNITE_Z1E_SHOW_WINDOW");

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int RegisterWindowMessage(string message);

        [DllImport("user32.dll")]
        private static extern bool PostMessage(IntPtr hwnd, int msg, IntPtr wparam, IntPtr lparam);

        [STAThread]
        private static void Main(string[] args)
        {
            bool createdNew;
            using (Mutex mutex = new Mutex(true, MutexName, out createdNew))
            {
                if (!createdNew)
                {
                    // Already running (possibly hidden in Tray) -> wake up the existing window!
                    PostMessage(HwndBroadcast, WmIgniteShow, IntPtr.Zero, IntPtr.Zero);
                    return;
                }

                try { SetProcessDPIAware(); } catch { }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);

                bool startMinimized = false;
                if (args != null)
                {
                    foreach (string a in args)
                    {
                        if (string.Equals(a, "--minimized", StringComparison.OrdinalIgnoreCase))
                            startMinimized = true;
                    }
                }
                Application.Run(new IgniteForm(startMinimized));
            }
        }
    }

    public sealed class IgniteForm : Form
    {
        private const string AppUrl = "http://127.0.0.1:17420";
        private const int HotkeyId = 0x51E0;
        private const uint ModAlt = 0x0001;
        private const uint ModShift = 0x0004;
        private const uint VkF = 0x46;

        private const int WmHotkey = 0x0312;
        private const int WmNcHitTest = 0x0084;
        private const int WmNcLButtonDown = 0x00A1;
        private const int HtCaption = 0x02;
        private const int HtLeft = 10;
        private const int HtRight = 11;
        private const int HtTop = 12;
        private const int HtTopLeft = 13;
        private const int HtTopRight = 14;
        private const int HtBottom = 15;
        private const int HtBottomLeft = 16;
        private const int HtBottomRight = 17;

        private const int DwmwaWindowCornerPreference = 33;
        private const int DwmwcpRound = 2;
        private const int DwmwaBorderColor = 34;

        [DllImport("user32.dll")]
        private static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

        [DllImport("user32.dll")]
        private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        private readonly WebView2 _webView;
        private readonly NotifyIcon _trayIcon;
        private readonly string _rootDir;
        private readonly bool _startMinimized;
        private Process _nodeProc;
        private bool _reallyExit;
        private bool _trayHintShown;

        public IgniteForm(bool startMinimized)
        {
            _startMinimized = startMinimized;
            _rootDir = ResolveRootDir();

            Text = "IGNITE // Powered by Z1e";
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            Size = new Size(1140, 680);
            MinimumSize = new Size(880, 540);
            BackColor = Color.FromArgb(13, 15, 18); // #0D0F12
            Padding = new Padding(1);

            string icoPath = Path.Combine(_rootDir, "shell", "ignite.ico");
            if (File.Exists(icoPath))
            {
                Icon = new Icon(icoPath);
            }

            _webView = new WebView2();
            _webView.Dock = DockStyle.Fill;
            _webView.DefaultBackgroundColor = Color.FromArgb(13, 15, 18);
            Controls.Add(_webView);

            ContextMenuStrip menu = new ContextMenuStrip();
            menu.Items.Add("显示 / 隐藏 IGNITE (Alt+Shift+F)", null, delegate { ToggleVisibility(); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("彻底退出 IGNITE", null, delegate { ExitCompletely(); });

            _trayIcon = new NotifyIcon();
            _trayIcon.Icon = Icon ?? SystemIcons.Application;
            _trayIcon.Text = "IGNITE // Powered by Z1e";
            _trayIcon.ContextMenuStrip = menu;
            _trayIcon.Visible = true;
            _trayIcon.DoubleClick += delegate { ToggleVisibility(); };

            Load += async delegate { await InitializeAsync(); };
            Shown += delegate { if (_startMinimized) Hide(); };
            FormClosing += OnFormClosing;
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            try
            {
                int pref = DwmwcpRound;
                DwmSetWindowAttribute(Handle, DwmwaWindowCornerPreference, ref pref, sizeof(int));
                int borderColor = 0x00302723; // #232730 in BGR
                DwmSetWindowAttribute(Handle, DwmwaBorderColor, ref borderColor, sizeof(int));
            }
            catch { }

            RegisterHotKey(Handle, HotkeyId, ModAlt | ModShift, VkF);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            using (Pen pen = new Pen(Color.FromArgb(35, 39, 48), 1))
            {
                e.Graphics.DrawRectangle(pen, 0, 0, Width - 1, Height - 1);
            }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == Program.WmIgniteShow)
            {
                ShowAndActivate();
                return;
            }

            if (m.Msg == WmHotkey && m.WParam.ToInt32() == HotkeyId)
            {
                ToggleVisibility();
                return;
            }

            if (m.Msg == WmNcHitTest)
            {
                base.WndProc(ref m);
                Point pt = PointToClient(Cursor.Position);
                const int grip = 6;
                bool left = pt.X <= grip;
                bool right = pt.X >= ClientSize.Width - grip;
                bool top = pt.Y <= grip;
                bool bottom = pt.Y >= ClientSize.Height - grip;

                if (top && left) { m.Result = (IntPtr)HtTopLeft; return; }
                if (top && right) { m.Result = (IntPtr)HtTopRight; return; }
                if (bottom && left) { m.Result = (IntPtr)HtBottomLeft; return; }
                if (bottom && right) { m.Result = (IntPtr)HtBottomRight; return; }
                if (left) { m.Result = (IntPtr)HtLeft; return; }
                if (right) { m.Result = (IntPtr)HtRight; return; }
                if (top) { m.Result = (IntPtr)HtTop; return; }
                if (bottom) { m.Result = (IntPtr)HtBottom; return; }
                return;
            }

            base.WndProc(ref m);
        }

        private static string ResolveRootDir()
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            DirectoryInfo cur = new DirectoryInfo(baseDir);
            for (int i = 0; i < 6 && cur != null; i++)
            {
                if (File.Exists(Path.Combine(cur.FullName, "worker", "server.js")))
                    return cur.FullName;
                cur = cur.Parent;
            }
            return baseDir;
        }

        private string ResolveNodeExecutable()
        {
            string bundled = Path.Combine(_rootDir, "runtime", "node.exe");
            if (File.Exists(bundled)) return bundled;
            return "node";
        }

        private async Task InitializeAsync()
        {
            StartNodeDaemonIfNeeded();
            await WaitForServerReadyAsync();

            string wv2Data = Path.Combine(_rootDir, ".webview2");
            Directory.CreateDirectory(wv2Data);
            CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, wv2Data);
            await _webView.EnsureCoreWebView2Async(env);

            CoreWebView2Settings settings = _webView.CoreWebView2.Settings;
            settings.AreDefaultContextMenusEnabled = false;
            settings.AreDevToolsEnabled = false;
            settings.IsZoomControlEnabled = false;
            settings.IsStatusBarEnabled = false;

            _webView.CoreWebView2.WebMessageReceived += OnWebMessage;
            _webView.Source = new Uri(AppUrl);
        }

        private void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            try
            {
                string msg = e.TryGetWebMessageAsString() ?? "";
                if (msg.Contains("\"drag\""))
                {
                    ReleaseCapture();
                    SendMessage(Handle, WmNcLButtonDown, (IntPtr)HtCaption, IntPtr.Zero);
                }
                else if (msg.Contains("\"minimize\"") || msg.Contains("\"close\""))
                {
                    HideToTray();
                }
                else if (msg.Contains("\"exit\""))
                {
                    ExitCompletely();
                }
            }
            catch { }
        }

        private void StartNodeDaemonIfNeeded()
        {
            string serverJs = Path.Combine(_rootDir, "worker", "server.js");
            if (!File.Exists(serverJs)) return;

            try
            {
                using (HttpClient hc = new HttpClient())
                {
                    hc.Timeout = TimeSpan.FromMilliseconds(350);
                    HttpResponseMessage resp = hc.GetAsync(AppUrl + "/api/state").GetAwaiter().GetResult();
                    if (resp.IsSuccessStatusCode) return;
                }
            }
            catch { }

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = ResolveNodeExecutable();
            psi.Arguments = "\"" + serverJs + "\"";
            psi.WorkingDirectory = Path.Combine(_rootDir, "worker");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;

            try
            {
                _nodeProc = Process.Start(psi);
            }
            catch (Exception ex)
            {
                MessageBox.Show("启动后台服务失败：\n" + ex.Message, "IGNITE", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private static async Task WaitForServerReadyAsync()
        {
            using (HttpClient hc = new HttpClient())
            {
                hc.Timeout = TimeSpan.FromMilliseconds(600);
                for (int i = 0; i < 30; i++)
                {
                    try
                    {
                        HttpResponseMessage r = await hc.GetAsync(AppUrl + "/api/state");
                        if (r.IsSuccessStatusCode) return;
                    }
                    catch { }
                    await Task.Delay(150);
                }
            }
        }

        private void HideToTray()
        {
            Hide();
            if (!_trayHintShown)
            {
                _trayHintShown = true;
                _trayIcon.ShowBalloonTip(1800, "IGNITE 已最小化到托盘", "按 Alt + Shift + F 或双击托盘图标随时呼出", ToolTipIcon.None);
            }
        }

        private void ShowAndActivate()
        {
            Show();
            WindowState = FormWindowState.Normal;
            Activate();
        }

        private void ToggleVisibility()
        {
            if (Visible) Hide();
            else ShowAndActivate();
        }

        private void ExitCompletely()
        {
            _reallyExit = true;
            Close();
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            if (!_reallyExit && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                HideToTray();
                return;
            }

            UnregisterHotKey(Handle, HotkeyId);
            _trayIcon.Visible = false;
            _trayIcon.Dispose();

            // Gracefully shut down server.js & any warm background browser first
            try
            {
                using (HttpClient hc = new HttpClient())
                {
                    hc.Timeout = TimeSpan.FromMilliseconds(500);
                    hc.PostAsync(AppUrl + "/api/shutdown", null).GetAwaiter().GetResult();
                }
            }
            catch { }

            try
            {
                if (_nodeProc != null && !_nodeProc.HasExited)
                    _nodeProc.Kill();
            }
            catch { }
        }
    }
}
