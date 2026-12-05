using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

sealed partial class DesktopWorkbench
{
    string Root { get { return AppDomain.CurrentDomain.BaseDirectory; } }
    bool IsFree { get { return product == "gpt-local-bridge" || product == "gemini-local-bridge"; } }
    bool installerBusy;
    bool installerCancelled;
    Process installerProcess;

    async Task StopInstallerTree(Process running) {
        if (running == null || running.HasExited) return;
        var taskkill = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"),
            "/PID " + running.Id.ToString(System.Globalization.CultureInfo.InvariantCulture) + " /T /F") {
            UseShellExecute = false, CreateNoWindow = true
        };
        using (var stop = Process.Start(taskkill)) {
            await Task.Run(() => stop.WaitForExit(5000));
        }
    }

    async Task<object> CancelInstall() {
        var running = installerProcess;
        if (running == null || running.HasExited) return new { ok = false, error = "当前没有可取消的安装。" };
        installerCancelled = true;
        await StopInstallerTree(running);
        return new { ok = true };
    }
    string SettingsFile { get { return Path.Combine(state, "settings.json"); } }
    string SettingsBackup { get { return Path.Combine(state, "settings.last-good.json"); } }

    Dictionary<string, object> ReadLocalSettings(string file) {
        var settings = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(file));
        object workspace, permission;
        if (settings == null || !settings.TryGetValue("workspace", out workspace)
            || !(workspace is string) || !Path.IsPathRooted((string)workspace)
            || !settings.TryGetValue("permissionMode", out permission)
            || !new[] { "readonly", "workspace", "full" }.Contains(Convert.ToString(permission)))
            throw new IOException("本地桥设置文件格式无效。");
        return settings;
    }

    bool SettingsDamaged() {
        if (!IsFree) return false;
        if (!File.Exists(SettingsFile)) return File.Exists(SettingsBackup);
        try { ReadLocalSettings(SettingsFile); return false; }
        catch (ArgumentException) { return true; }
        catch (InvalidOperationException) { return true; }
        catch (IOException) { return true; }
        catch (UnauthorizedAccessException) { return true; }
    }

    async Task RequireStopped(Dictionary<string, object> config) {
        foreach (var entry in new[] {
            Tuple.Create("bridgePort", product == "gpt-local-bridge" ? 3131 : 3135, "BRIDGE_PORT"),
            Tuple.Create("consolePort", product == "gpt-local-bridge" ? 3132 : 3136, "CONSOLE_PORT")
        }) {
            object value;
            int port;
            if (!config.TryGetValue(entry.Item1, out value) || !Int32.TryParse(Convert.ToString(value), out port)) {
                if (!Int32.TryParse(Environment.GetEnvironmentVariable(entry.Item3), out port)) port = entry.Item2;
            }
            if (port < 1024 || port > 65535) throw new IOException("配置端口无效。");
            using (var socket = new System.Net.Sockets.TcpClient()) {
                var pending = socket.ConnectAsync("127.0.0.1", port);
                if (await Task.WhenAny(pending, Task.Delay(3500)) != pending)
                    throw new IOException("无法确认当前服务已停止。请先停止服务后重试。");
                try { await pending; }
                catch (System.Net.Sockets.SocketException error) {
                    if (error.SocketErrorCode == System.Net.Sockets.SocketError.ConnectionRefused) continue;
                    throw new IOException("无法确认当前服务已停止。请先停止服务后重试。");
                }
                throw new IOException("本地桥端口仍在使用。请先在工作台停止服务。");
            }
        }
    }

    async Task<object> RecoverSettings() {
        if (installerBusy || !SettingsDamaged()) throw new IOException("当前无需恢复，或正在执行其它配置。");
        foreach (var file in new[] { state, SettingsFile, SettingsBackup }) {
            if ((File.Exists(file) || Directory.Exists(file)) &&
                (File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) throw new IOException("不支持恢复链接目录里的设置。");
        }
        var recovered = File.Exists(SettingsBackup) ? ReadLocalSettings(SettingsBackup) :
            new Dictionary<string, object> { { "workspace", Path.Combine(Root, "workspaces") }, { "installerConnection", "local" } };
        installerBusy = true;
        string pending = null;
        try {
            await RequireStopped(recovered);
            recovered["permissionMode"] = "readonly";
            recovered["approvalMode"] = "prompt";
            recovered["desktopEnabled"] = false;
            recovered["emergencyPaused"] = true;
            pending = Path.Combine(state, "settings-recovery-" + Guid.NewGuid().ToString("N") + ".tmp");
            using (var file = new FileStream(pending, FileMode.CreateNew))
            using (var writer = new StreamWriter(file, new UTF8Encoding(false))) writer.Write(json.Serialize(recovered));
            if (!SettingsDamaged()) throw new IOException("设置已改变，请重新体检。");
            string original = Path.Combine(state, "settings-damaged-" + Guid.NewGuid().ToString("N") + ".bak");
            if (File.Exists(SettingsFile)) File.Replace(pending, SettingsFile, original);
            else File.Move(pending, SettingsFile);
            return new { ok = true };
        } finally {
            if (pending != null && File.Exists(pending)) File.Delete(pending);
            installerBusy = false;
        }
    }
    Process service;

    string ChooseWorkspace() {
        using (var picker = new FolderBrowserDialog { Description = "选择允许网页 AI 访问的项目文件夹" }) {
            return picker.ShowDialog(this) == DialogResult.OK ? picker.SelectedPath : "";
        }
    }

    static string Quote(string path) { return "\"" + path + "\""; }

    ProcessStartInfo WindowsPowerShell(string arguments) {
        return new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"), arguments) {
            WorkingDirectory = Root, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardOutput = true, StandardOutputEncoding = Encoding.UTF8,
            RedirectStandardError = true, StandardErrorEncoding = Encoding.UTF8
        };
    }

    async Task<object> RunSetup(Stream input) {
        if (installerBusy) throw new InvalidOperationException("正在处理上一次请求，请稍等。");
        installerBusy = true;
        string planFile = null;
        try {
            var data = json.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(ReadRequestBody(input, 16384)));
            string mode = Convert.ToString(data["mode"]);
            bool changeConnection = mode == "connection";
            if (mode != "preview" && mode != "reuse" && mode != "apply" && !changeConnection) throw new IOException("无效的安装操作。");
            string defaultWorkspace = Path.Combine(Root, "workspaces");
            object incoming;
            var selected = mode != "reuse" && data.TryGetValue("plan", out incoming) ? incoming as Dictionary<string, object> : null;
            var plan = selected ?? new Dictionary<string, object>(StringComparer.Ordinal);
            foreach (var entry in new Dictionary<string, object> {
                { "workspace", defaultWorkspace }, { "write", false }, { "commands", false },
                { "python", false }, { "desktop", false }, { "connection", "local" }, { "origin", "" }, { "autostart", false }
            }) {
                if (!plan.ContainsKey(entry.Key)) plan.Add(entry.Key, entry.Value);
            }
            plan["version"] = 1;
            plan["product"] = product;
            if (String.IsNullOrWhiteSpace(Convert.ToString(plan["workspace"]))) plan["workspace"] = defaultWorkspace;
            bool repair = File.Exists(Path.Combine(state, "settings.json"));
            if (changeConnection && !repair) throw new IOException("请先完成本地桥安装。");
            if (repair) {
                plan["workspace"] = defaultWorkspace;
                if (!changeConnection) {
                    plan["connection"] = "local";
                    plan["origin"] = "";
                } else {
                    plan["write"] = plan["commands"] = plan["python"] = plan["desktop"] = false;
                    await RequireStopped(ReadLocalSettings(SettingsFile));
                }
                plan["autostart"] = false;
            }
            planFile = Path.Combine(Path.GetTempPath(), "local-bridge-" + Guid.NewGuid().ToString("N") + ".json");
            using (var file = new FileStream(planFile, FileMode.CreateNew))
            using (var writer = new StreamWriter(file, new UTF8Encoding(false))) writer.Write(json.Serialize(plan));
            string flags = mode == "preview" ? " -Preview" : mode == "reuse" ? " -ReuseOnly" : repair ? (changeConnection ? " -Repair -ChangeConnection" : " -Repair") : "";
            string args = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File " +
                Quote(Path.Combine(Root, "scripts", "installer.ps1")) + " -PlanFile " + Quote(planFile) + flags;
            using (var process = Process.Start(WindowsPowerShell(args))) {
                installerProcess = process;
                installerCancelled = false;
                Task<string> outputRead = process.StandardOutput.ReadToEndAsync();
                Task<string> errorsRead = process.StandardError.ReadToEndAsync();
                bool finished = await Task.Run(() => process.WaitForExit(mode == "preview" ? 60000 : 900000));
                if (!finished) {
                    await StopInstallerTree(process);
                    return new { ok = false, error = "操作超时。请重新体检已装组件后重试。" };
                }
                if (installerCancelled)
                    return new { ok = false, error = "安装已中止。请重新体检，已完成的系统组件可能仍在。" };
                string output = await outputRead;
                string errors = await errorsRead;
                if (process.ExitCode != 0) {
                    if (mode != "preview") {
                        Directory.CreateDirectory(state);
                        File.WriteAllText(Path.Combine(state, "last-install.log"), output + Environment.NewLine + errors);
                    }
                    foreach (string line in errors.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries)) {
                        const string prefix = "BRIDGE_SETUP: ";
                        if (line.StartsWith(prefix, StringComparison.Ordinal))
                            return new { ok = false, error = line.Substring(prefix.Length) };
                    }
                    return new { ok = false, error = mode == "preview" ? "检查未完成。请确认已完整解压安装包，再重新体检。" :
                        "安装未完成。可以在当前页重新体检。详情已存到本机安装日志。" };
                }
                return mode == "preview" ? (object)new { ok = true, found = json.DeserializeObject(output) } : new { ok = true };
            }
        } finally {
            installerProcess = null;
            installerBusy = false;
            if (planFile != null && File.Exists(planFile)) File.Delete(planFile);
        }
    }

    string StartLog { get { return Path.Combine(state, "last-start.log"); } }

    string LastStartProblem() {
        if (SettingsDamaged()) return "原设置损坏或无法读取。请到「安装与配置」恢复为只读设置。";
        if (!IsFree || !File.Exists(StartLog)) return "";
        string error;
        try {
            using (var stream = new FileStream(StartLog, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            using (var reader = new StreamReader(stream)) {
                var buffer = new char[8192];
                error = new string(buffer, 0, reader.ReadBlock(buffer, 0, buffer.Length));
            }
        } catch (IOException) { return ""; }
        if (String.IsNullOrWhiteSpace(error)) return "";
        if (error.IndexOf("EADDRINUSE", StringComparison.OrdinalIgnoreCase) >= 0 ||
            error.IndexOf("address already in use", StringComparison.OrdinalIgnoreCase) >= 0 ||
            (error.Contains("端口") && error.Contains("占用"))) {
            return "本地桥端口已被占用。关闭占用端口的程序或另一份本地桥后，点「启动本地桥」重试。";
        }
        if (error.Contains("Core dependencies missing") || error.Contains("ERR_MODULE_NOT_FOUND"))
            return "基础组件不完整。请打开「安装与配置」补齐基础组件。";
        return "本地桥上次启动失败。可核对安装目录下的 .state/last-start.log 后重试。";
    }

    void StartFreeService() {
        if (SettingsDamaged()) throw new IOException(LastStartProblem());
        if (service != null && !service.HasExited) return;
        if (File.Exists(StartLog)) File.WriteAllText(StartLog, "");
        var info = WindowsPowerShell("-NoProfile -NonInteractive -ExecutionPolicy Bypass -File " +
            Quote(Path.Combine(Root, "scripts", "start-configured.ps1")));
        var started = Process.Start(info);
        service = started;
        ObserveFreeService(started);
    }

    async void ObserveFreeService(Process started) {
        try {
            var stdout = started.StandardOutput.ReadToEndAsync();
            var stderr = started.StandardError.ReadToEndAsync();
            await Task.Run(() => started.WaitForExit());
            string output = await stdout;
            string errors = await stderr;
            if (started.ExitCode != 0 && service == started)
                File.WriteAllText(StartLog, "Exit code " + started.ExitCode + Environment.NewLine + errors + output);
        } catch (IOException) {
            // The workbench can still report the service as unreachable if the log is unavailable.
        } finally {
            if (service == started) service = null;
            started.Dispose();
        }
    }
}
