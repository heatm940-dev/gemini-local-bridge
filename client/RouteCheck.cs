using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

internal static class RouteCheck
{
    static HttpWebRequest Request(Uri address, string method) {
        var request = (HttpWebRequest)WebRequest.Create(address);
        request.Method = method;
        request.Proxy = null;
        request.AllowAutoRedirect = false;
        request.Timeout = 3500;
        request.ReadWriteTimeout = 3500;
        if (method == "POST") request.ContentLength = 0;
        return request;
    }

    public static string Check(string address, string product, int port) {
        Uri mcp;
        if (!Uri.TryCreate(address, UriKind.Absolute, out mcp) || mcp.Scheme != "https" || mcp.UserInfo.Length != 0)
            return "接入地址需要 HTTPS。";
        try {
            using (var response = Request(new Uri(mcp, "health"), "GET").GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream())) {
                var buffer = new char[4097];
                int length = reader.ReadBlock(buffer, 0, buffer.Length);
                if (length == buffer.Length) return "接入地址返回了意外内容。请核对转发地址。";
                var info = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(new string(buffer, 0, length));
                if (!Object.Equals(info["ok"], true) || Convert.ToString(info["name"]) != product || Convert.ToInt32(info["port"]) != port)
                    return "接入地址指向另一套服务。请核对转发路径和端口。";
            }
            try {
                using (Request(mcp, "POST").GetResponse()) return "接入地址返回了意外内容。请核对末尾是否为 /mcp。";
            } catch (WebException error) {
                using (var response = error.Response as HttpWebResponse) {
                    if (response != null && response.StatusCode == HttpStatusCode.Unauthorized &&
                        (response.Headers["WWW-Authenticate"] ?? "").StartsWith("Bearer", StringComparison.OrdinalIgnoreCase))
                        return "本机探测通过。网页是否已授权请看工作台调用记录。";
                }
                throw;
            }
        } catch (WebException error) {
            using (var response = error.Response as HttpWebResponse) {
                if (response != null) return "接入地址返回 HTTP " + (int)response.StatusCode + "。请核对隧道转发。";
            }
            if (WindowsNetworkCheck(mcp, product, port))
                return "本机探测通过。网页是否已授权请看工作台调用记录。";
            return "这台电脑暂时无法验证 HTTPS 地址。若网页刚刚调用成功，可继续用。";
        } catch (Exception) {
            return "接入地址返回了意外内容。请核对转发地址。";
        }
    }

    static bool WindowsNetworkCheck(Uri mcp, string product, int port) {
        try {
            string health = ReadWithWindowsCurl(new Uri(mcp, "health"), false);
            var info = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(health);
            if (!Object.Equals(info["ok"], true) || Convert.ToString(info["name"]) != product || Convert.ToInt32(info["port"]) != port)
                return false;
            string reply = ReadWithWindowsCurl(mcp, true);
            return Regex.IsMatch(reply, @"^HTTP/[^ ]+ 401\b", RegexOptions.IgnoreCase) &&
                Regex.IsMatch(reply, @"^WWW-Authenticate:\s*Bearer\b", RegexOptions.Multiline | RegexOptions.IgnoreCase);
        } catch {
            return false;
        }
    }

    static string ReadWithWindowsCurl(Uri address, bool challenge) {
        var path = Path.Combine(Environment.SystemDirectory, "curl.exe");
        if (!File.Exists(path) || address.AbsoluteUri.Contains("\"")) throw new IOException();
        var start = new ProcessStartInfo(path,
            "--disable --noproxy \"*\" --silent --max-time 5 --max-filesize 32768 " +
            (challenge ? "--include --request POST " : "--fail ") + "-- \"" + address.AbsoluteUri + "\"") {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true
        };
        using (var process = Process.Start(start)) {
            var read = process.StandardOutput.ReadToEndAsync();
            if (!process.WaitForExit(6500)) { process.Kill(); throw new IOException(); }
            return process.ExitCode == 0 ? read.GetAwaiter().GetResult() : "";
        }
    }
}
