// Minimal WebView2 desktop host used only to reproduce the iframe sandbox
// contract checks over CDP. It hosts the real WebView2 Runtime; no app code
// is modified and no installer is built.
using System;
using System.IO;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        var url = args.Length > 0 ? args[0] : "http://localhost:1420/";
        var port = args.Length > 1 ? args[1] : "9229";
        var extra = Environment.GetEnvironmentVariable("WV2_EXTRA_ARGS") ?? "";
        var userData = Path.Combine(Path.GetTempPath(), "adkm-wv2-harness-" + port);
        Directory.CreateDirectory(userData);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        var form = new Form { Width = 1024, Height = 768, Text = "WebView2 sandbox contract harness" };
        var web = new WebView2 { Dock = DockStyle.Fill };
        form.Controls.Add(web);
        form.Shown += async (_, _) =>
        {
            var allowedOrigin = new Uri(url).GetLeftPart(UriPartial.Authority);
            var options = new CoreWebView2EnvironmentOptions
            {
                AdditionalBrowserArguments =
                    "--remote-debugging-port=" + port + " --remote-allow-origins=" + allowedOrigin + " " + extra,
            };
            var env = await CoreWebView2Environment.CreateAsync(null, userData, options);
            await web.EnsureCoreWebView2Async(env);
            web.CoreWebView2.ProcessFailed += (_, e) =>
            {
                var props = "";
                foreach (var p in e.GetType().GetProperties())
                    props += p.Name + "=" + p.GetValue(e) + "; ";
                Console.Error.WriteLine("PROCESS_FAILED: " + props);
            };
            web.CoreWebView2.NavigationCompleted += (_, e) =>
                Console.WriteLine("NAVIGATED: " + e.IsSuccess + " webError=" + e.WebErrorStatus);
            Console.WriteLine("WV2_READY");
            web.CoreWebView2.Navigate(url);
        };
        Application.Run(form);
    }
}
