using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

sealed partial class DesktopWorkbench : Form
{
    const string Address = "https://omni-workbench.local/";
    static readonly HashSet<string> Allowed = new HashSet<string> {
        "GET /api/status", "GET /api/audit", "GET /api/memory", "GET /api/snapshots",
        "POST /api/owner", "POST /api/select-folder", "POST /api/settings", "POST /api/pause", "POST /api/desktop-tools",
        "POST /api/rollback", "POST /api/license", "POST /api/restart", "POST /api/shutdown"
    };
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    readonly WebView2 view = new WebView2 { Dock = DockStyle.Fill };
    readonly HttpClient local = new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false }) {
        Timeout = TimeSpan.FromSeconds(45), MaxResponseContentBufferSize = 8 * 1024 * 1024
    };
    readonly string binding = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "Omni.instance");
    readonly string product;
    readonly string page;
    string state;
    string probedUrl;
    string probeReport;
    DateTime nextProbe;

    internal DesktopWorkbench() {
        Text = "Omni Local Bridge · 安全控制工作台";
        MinimumSize = new Size(840, 580);
        ClientSize = new Size(1240, 900);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.None;
        Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        string manifest = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "package.json");
        product = File.Exists(manifest)
            ? Convert.ToString(json.Deserialize<Dictionary<string, object>>(File.ReadAllText(manifest))["name"])
            : "omni-local-bridge";
        state = IsFree ? Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".state") :
            File.Exists(binding) ? File.ReadAllText(binding).Trim() : "";
        if (IsFree) Text = (product == "gpt-local-bridge" ? "GPT" : "Gemini") + " Local Bridge · 工作台";
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("Workbench.html"))
        using (var reader = new StreamReader(stream)) page = reader.ReadToEnd();
        Controls.Add(view);
        Controls.Add(CreateTitleBar());
        Shown += OpenWorkbench;
    }

    [DllImport("user32.dll")] static extern bool ReleaseCapture();
    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr window, int message, IntPtr wParam, IntPtr lParam);

    Control CreateTitleBar() {
        var bar = new Panel { Dock = DockStyle.Top, Height = 40, BackColor = Color.FromArgb(249, 250, 248) };
        var name = new Label {
            Text = IsFree ? (product == "gpt-local-bridge" ? "GPT Local Bridge" : "Gemini Local Bridge") : "Omni Local Bridge",
            Font = new Font("Segoe UI", 10),
            ForeColor = Color.FromArgb(30, 56, 50), Dock = DockStyle.Fill,
            TextAlign = ContentAlignment.MiddleLeft, Padding = new Padding(43, 0, 0, 0)
        };
        var mark = new PictureBox {
            Image = Icon.ToBitmap(), SizeMode = PictureBoxSizeMode.Zoom,
            Location = new Point(12, 9), Size = new Size(22, 22), Enabled = false
        };
        name.Controls.Add(mark);
        bar.Controls.Add(name);
        var buttons = new FlowLayoutPanel {
            Dock = DockStyle.Right, Width = 135, WrapContents = false,
            FlowDirection = FlowDirection.LeftToRight, Margin = Padding.Empty
        };
        bar.Controls.Add(buttons);
        name.MouseDown += delegate(object sender, MouseEventArgs e) {
            if (e.Button == MouseButtons.Left && e.Clicks == 1) {
                ReleaseCapture();
                SendMessage(Handle, 0xA1, new IntPtr(2), IntPtr.Zero);
            }
        };
        name.DoubleClick += delegate { ToggleMaximize(); };
        foreach (var item in new[] {
            Tuple.Create("最小化窗口", "\uE921", new Action(() => WindowState = FormWindowState.Minimized)),
            Tuple.Create("最大化或还原窗口", "\uE922", new Action(ToggleMaximize)),
            Tuple.Create("关闭窗口", "\uE8BB", new Action(Close))
        }) {
            var button = new Button { AccessibleName = item.Item1, Text = item.Item2,
                Font = new Font("Segoe MDL2 Assets", 10), Width = 45, Height = 40, Margin = Padding.Empty, FlatStyle = FlatStyle.Flat };
            button.FlatAppearance.BorderSize = 0;
            button.Click += delegate { item.Item3(); };
            buttons.Controls.Add(button);
        }
        return bar;
    }

    void ToggleMaximize() {
        MaximizedBounds = Screen.FromControl(this).WorkingArea;
        WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
    }

    protected override void WndProc(ref Message message) {
        base.WndProc(ref message);
        if (message.Msg != 0x84 || WindowState != FormWindowState.Normal) return;
        int coordinates = unchecked((int)message.LParam.ToInt64());
        Point point = PointToClient(new Point((short)coordinates, (short)(coordinates >> 16)));
        const int edge = 6;
        bool left = point.X < edge, right = point.X >= Width - edge;
        if (point.Y < edge) message.Result = new IntPtr(left ? 13 : right ? 14 : 12);
        else if (point.Y >= Height - edge) message.Result = new IntPtr(left ? 16 : right ? 17 : 15);
        else if (left || right) message.Result = new IntPtr(left ? 10 : 11);
    }

    // 只放行工作台自身这一个地址。比较前做归一化：WebView2 传进来的 Uri 可能带
    // 结尾斜杠、可能大小写不一致，直接字符串相等会误判成"外部地址"而把正常导航砍掉。
    static bool IsWorkbench(string target) {
        if (string.IsNullOrEmpty(target)) return false;
        Uri candidate;
        if (!Uri.TryCreate(target, UriKind.Absolute, out candidate)) return false;
        return string.Equals(candidate.GetLeftPart(UriPartial.Authority) + "/", Address, StringComparison.OrdinalIgnoreCase);
    }

    async void OpenWorkbench(object sender, EventArgs args) {
        try {
            string profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Omni Local Bridge", "Workbench");
            var web = await CreateWebView(profile);
            web.Settings.AreHostObjectsAllowed = false;
            web.Settings.AreDevToolsEnabled = false;
            web.Settings.AreDefaultContextMenusEnabled = false;
            web.Settings.IsPasswordAutosaveEnabled = false;
            web.Settings.IsGeneralAutofillEnabled = false;
            web.NavigationStarting += (s, e) => { if (!IsWorkbench(e.Uri)) e.Cancel = true; };
            // 这一层拦的是 iframe / 子框架导航。注意它**对主框架同样触发**，
            // 所以必须和上一行用同一个判断——无条件 Cancel 会把 Navigate(Address)
            // 自己砍掉，页面永远停在 about:blank（表现为窗口空白、"启动失败"）。
            web.FrameNavigationStarting += (s, e) => { if (!IsWorkbench(e.Uri)) e.Cancel = true; };
            web.NewWindowRequested += (s, e) => e.Handled = true;
            web.DownloadStarting += (s, e) => e.Cancel = true;
            web.PermissionRequested += (s, e) => e.State = CoreWebView2PermissionState.Deny;
            web.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            web.WebResourceRequested += Dispatch;
            web.Navigate(Address);
        } catch (Exception error) {
            MessageBox.Show(this, "本地界面无法启动。请检查 Microsoft Edge WebView2 Runtime。" +
                Environment.NewLine + error.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }
    }

    // 建 WebView2 环境，固定走软件渲染（不起 GPU 进程）。
    //
    // 为什么要关 GPU：部分机器上 WebView2 的 GPU 进程连续崩溃
    // （chrome_debug.log: exit_code=5 = ACCESS_DENIED）。Chromium 重试 6 次后直接
    // "FATAL: GPU process isn't usable. Goodbye." 把整个浏览器进程带走，窗口只剩
    // 一块未绘制的灰底 —— 就是白屏，且 EnsureCoreWebView2Async 并不抛异常。
    // 单写 --disable-gpu 不够：软件合成依旧会拉起 GPU 进程，必须连 GPU 沙箱
    // 和 --no-sandbox 一起关掉，才是真正不依赖 GPU 的路径。
    //
    // 代价：工作台是纯静态页面（内嵌 HTML + fetch 本机 API），没有 WebGL、
    // 没有 canvas 动画、没有视频，软件合成的差别人眼看不出来。换"一定能打开"。
    async Task<CoreWebView2> CreateWebView(string profile) {
        var options = new CoreWebView2EnvironmentOptions(
            "--disable-gpu --disable-gpu-compositing --disable-gpu-sandbox --no-sandbox --in-process-gpu");
        CoreWebView2 web = null;
        // 上一次客户端被任务管理器结束（或被强杀）时，WebView2 的 browser 子进程
        // 可能还活着并占着 profile 目录，此时新建环境会抛
        // CO_E_SERVER_EXEC_FAILURE (0x80080005)。等于用户"刚关掉又马上打开"就必然失败。
        // 这里等一会儿重试足够：残留进程收尾通常就在一两秒内。
        //
        // 不要只 catch COMException —— WebView2 托管层会把底层失败包成别的类型
        // （实测外层不是 COMException，所以按类型捕获会把重试整个跳过）。
        // 这里对任何异常都重试，最坏情况只是多等 1.8 秒再报错，代价可以接受。
        //
        // 注意：C# 5 的 catch 块里不能 await，所以异常先记到 retry 里，出了 try 再等。
        Exception last = null;
        for (int attempt = 0; web == null; attempt++) {
            bool retry = false;
            try {
                var environment = await CoreWebView2Environment.CreateAsync(null, profile, options);
                await view.EnsureCoreWebView2Async(environment);
                web = view.CoreWebView2;
            } catch (Exception error) {
                last = error;
                if (attempt >= 3) throw;
                retry = true;
            }
            if (retry) await Task.Delay(800);
        }
        if (web == null) throw last ?? new InvalidOperationException("无法初始化本地界面。");
        web.ProcessFailed += (s, e) => {
            // 真崩了就把话说清楚，别让用户对着一块灰底猜。
            if (e.ProcessFailedKind != CoreWebView2ProcessFailedKind.BrowserProcessExited) return;
            try { MessageBox.Show(this, "本地界面进程已退出，请重新打开客户端。", Text,
                MessageBoxButtons.OK, MessageBoxIcon.Warning); } catch { }
        };
        return web;
    }



    CoreWebView2WebResourceResponse Response(int status, string body, string type = "application/json") {
        string headers = "Content-Type: " + type + "; charset=utf-8\r\nCache-Control: no-store\r\n" +
            "Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
            "connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
        return view.CoreWebView2.Environment.CreateWebResourceResponse(
            new MemoryStream(Encoding.UTF8.GetBytes(body)), status, ((HttpStatusCode)status).ToString(), headers);
    }

    async void Dispatch(object sender, CoreWebView2WebResourceRequestedEventArgs args) {
        using (var pending = args.GetDeferral()) {
            try {
                var uri = new Uri(args.Request.Uri);
                string verb = args.Request.Method;
                string route = verb + " " + uri.AbsolutePath;
                if (uri.GetLeftPart(UriPartial.Authority) + "/" != Address) {
                    args.Response = Response(403, "{}");
                } else if (route == "GET /") {
                    args.Response = Response(200, page, "text/html");
                } else if (route == "GET /desktop/environment") {
                    args.Response = Response(200, json.Serialize(new {
                        firstSetup = IsFree, configured = File.Exists(Path.Combine(state, "settings.json")) || (IsFree && File.Exists(SettingsBackup)),
                        controlReady = File.Exists(Path.Combine(state, "native-client.key")),
                        startupProblem = LastStartProblem(), settingsDamaged = SettingsDamaged(), product = product
                    }));
                } else if (IsFree && route == "POST /desktop/cancel-install") {
                    args.Response = Response(200, json.Serialize(await CancelInstall()));
                } else if (IsFree && route == "POST /desktop/recover-settings") {
                    args.Response = Response(200, json.Serialize(await RecoverSettings()));
                } else if (IsFree && route == "POST /desktop/install") {
                    args.Response = Response(200, json.Serialize(await RunSetup(args.Request.Content)));
                } else if (route == "POST /desktop/choose") {
                    if (IsFree) {
                        args.Response = Response(200, json.Serialize(new { ok = true, path = ChooseWorkspace() }));
                        return;
                    }
                    ChooseInstance();
                    args.Response = Response(200, json.Serialize(new { ok = true }));
                } else if (route == "POST /desktop/start") {
                    StartExistingInstance();
                    args.Response = Response(200, json.Serialize(new { ok = true }));
                } else if (route == "POST /desktop/windows-mcp-download") {
                    Process.Start(new ProcessStartInfo("https://pypi.org/project/windows-mcp/0.8.5/") { UseShellExecute = true });
                    args.Response = Response(200, json.Serialize(new { ok = true }));
                } else if (route == "GET /desktop/route") {
                    args.Response = Response(200, json.Serialize(new { result = await ProbeRoute() }));
                } else if (Allowed.Contains(route)) {
                    using (var response = await Forward(uri.PathAndQuery, verb, args.Request.Content)) {
                        args.Response = Response((int)response.StatusCode, await response.Content.ReadAsStringAsync());
                    }
                } else {
                    args.Response = Response(404, "{}");
                }
            } catch (Exception error) {
                args.Response = Response(503, json.Serialize(new { ok = false, error = error.Message }));
            }
        }
    }

    async Task<HttpResponseMessage> Forward(string path, string method, Stream input) {
        if (String.IsNullOrWhiteSpace(state) || !File.Exists(Path.Combine(state, "settings.json")))
            throw new IOException("请在「安装与配置」选择已有 Omni 实例目录。");
        string keyPath = Path.Combine(state, "native-client.key");
        if (!File.Exists(keyPath)) throw new IOException("实例尚未准备本机控制凭据。请检查服务版本和启动状态。");
        var settings = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(state, "settings.json")));
        object configured;
        int standard = product == "gpt-local-bridge" ? 3132 : product == "gemini-local-bridge" ? 3136 : 3140;
        int fromEnvironment;
        if (IsFree && Int32.TryParse(Environment.GetEnvironmentVariable("CONSOLE_PORT"), out fromEnvironment)) standard = fromEnvironment;
        int port = settings.TryGetValue("consolePort", out configured) ? Convert.ToInt32(configured) : standard;
        if (port < 1024 || port > 65535) throw new IOException("实例控制端口无效。");
        using (var outbound = new HttpRequestMessage(new HttpMethod(method), "http://127.0.0.1:" + port + path)) {
            outbound.Headers.Add(IsFree ? "x-console-session" : "x-native-key", File.ReadAllText(keyPath).Trim());
            if (method == "POST") {
                byte[] body = ReadRequestBody(input, 65536);
                outbound.Content = new ByteArrayContent(body.Length == 0 ? Encoding.UTF8.GetBytes("{}") : body);
                outbound.Content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json");
            }
            return await local.SendAsync(outbound);
        }
    }

    static byte[] ReadRequestBody(Stream input, int limit) {
        if (input == null) return new byte[0];
        var buffer = new byte[4096];
        using (var body = new MemoryStream()) {
            // The WebView2 request stream only accepts a zero destination offset.
            int read;
            while ((read = input.Read(buffer, 0, buffer.Length)) > 0) {
                if (body.Length + read > limit) throw new IOException("请求过大。");
                body.Write(buffer, 0, read);
            }
            return body.ToArray();
        }
    }

    void ChooseInstance() {
        using (var picker = new FolderBrowserDialog { Description = "选择 Omni 实例的安装目录或其 .state 目录" }) {
            if (picker.ShowDialog(this) != DialogResult.OK) return;
            var selected = picker.SelectedPath;
            if (!File.Exists(Path.Combine(selected, "settings.json"))) selected = Path.Combine(selected, ".state");
            if (!File.Exists(Path.Combine(selected, "settings.json")) || !File.Exists(Path.Combine(selected, "owner-password.txt")))
                throw new IOException("所选目录没有可识别的 Omni 实例数据。");
            File.WriteAllText(binding, selected);
            state = selected;
            probedUrl = null;
        }
    }

    void StartExistingInstance() { StartFreeService(); }

    async Task<string> ProbeRoute() {
        Dictionary<string, object> status;
        using (var response = await Forward("/api/status", "GET", null)) {
            if (!response.IsSuccessStatusCode) throw new IOException("本机工作台无法读取服务状态。");
            status = json.Deserialize<Dictionary<string, object>>(await response.Content.ReadAsStringAsync());
        }
        string url = Convert.ToString(status["mcpUrl"]);
        if (new Uri(url).IsLoopback) return "仅本机运行，尚未启用公网入口。";
        if (url == probedUrl && DateTime.UtcNow < nextProbe) return probeReport;
        string result = await Task.Run(() => RouteCheck.Check(url, product, Convert.ToInt32(status["bridgePort"])));
        probedUrl = url;
        probeReport = result;
        nextProbe = DateTime.UtcNow.AddSeconds(30);
        return result;
    }
}

static partial class BridgeProgram
{
    // BuildVersion 不在源码里，由打包脚本按 package.json 生成 BuildInfo.g.cs。
    // 以前这里是 const string expectedVersion = "1.0.2"，改版本时忘了改它，
    // 新包一启动就报"客户端与安装文件的产品或版本不同"直接退出。

    /// <summary>启动前核对安装包完整性，以及清单里的产品名和版本号。</summary>
    static void VerifyPackage() {
#if GPT_FREE
        const string expectedProduct = "gpt-local-bridge";
#elif GEMINI_FREE
        const string expectedProduct = "gemini-local-bridge";
#else
        throw new IOException("请按 README 选择产品后重新编译。");
#endif
#if GPT_FREE || GEMINI_FREE
        // 版本号不再写在这里。打包时通过 BuildVersion 传入，运行期再和 package.json 对一次；
        // 死写 "1.0.2" 会让新版本包一启动就报"产品或版本不同"直接退出。
        const string expectedVersion = BuildVersion;
        string root = AppDomain.CurrentDomain.BaseDirectory;
        foreach (string item in new[] { "package.json", "package-lock.json", "WebView2Loader.dll",
                 "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll",
                 @"scripts\installer.ps1", @"scripts\start-configured.ps1", @"src\server.mjs" }) {
            if (!File.Exists(Path.Combine(root, item)))
                throw new IOException("安装包缺少 " + item + "。请完整解压对应 ZIP，再打开客户端。");
        }
        var reader = new JavaScriptSerializer();
        foreach (string item in new[] { "package.json", "package-lock.json" }) {
            Dictionary<string, object> manifest;
            try { manifest = reader.Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(root, item))); }
            catch (ArgumentException) { throw new IOException("安装包清单损坏。请重新下载并完整解压对应 ZIP。"); }
            object foundProduct, foundVersion;
            if (manifest == null || !manifest.TryGetValue("name", out foundProduct) ||
                !manifest.TryGetValue("version", out foundVersion) ||
                !String.Equals(Convert.ToString(foundProduct), expectedProduct, StringComparison.Ordinal) ||
                !String.Equals(Convert.ToString(foundVersion), expectedVersion, StringComparison.Ordinal)) {
                throw new IOException("客户端与安装文件的产品或版本不同。请完整解压对应 ZIP 到新文件夹，再打开客户端。");
            }
        }
#endif
    }

    [STAThread]
    static void Main() {
        ServicePointManager.SecurityProtocol = SecurityProtocolType.SystemDefault;
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        try {
            VerifyPackage();
        } catch (Exception error) {
            MessageBox.Show(error.Message, "本地桥安装包无法打开", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        RunWorkbench();
    }


    [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
    static void RunWorkbench() {
        Application.Run(new DesktopWorkbench());
    }
}
