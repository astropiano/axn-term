using System.Diagnostics;

namespace AxnTerm.SessionHost.Tests;

/// <summary>The line `axn-term session …` sends from a web terminal — the same
/// as the desktop CLI's (the tests in cli.rs).</summary>
[System.Runtime.Versioning.UnsupportedOSPlatform("windows")]
public sealed class ControlClientScriptTests : IDisposable
{
    private readonly string _dir = Directory.CreateTempSubdirectory("axn-script-test").FullName;

    public ControlClientScriptTests()
    {
        Write("axn-term", ControlListener.ClientScript);
        // Stands in for curl: keeps the form field, answers 200.
        Write("curl", """
            #!/bin/sh
            for arg; do
              case "$arg" in line=*) printf '%s' "${arg#line=}" > "$LINE_FILE" ;; esac
            done
            printf '\n200'
            """);
    }

    public void Dispose() => Directory.Delete(_dir, recursive: true);

    [Fact]
    public void ArgumentsAreQuotedForTheAppsParser()
    {
        Assert.Equal(
            """axn-session plain it's C:\dir\ "" "npm run dev" 'say "hi"' "'quoted'" "it's "'"'"both"'"'" ways" """.TrimEnd(),
            Line("command", "axn-session", "plain", "it's", @"C:\dir\", "", "npm run dev", "say \"hi\"", "'quoted'",
                "it's \"both\" ways"));
        Assert.Equal(
            "axn-session create \"/my dir\" -n x", Line("command", "axn-session", "create", "/my dir", "-n", "x"));
        Assert.Equal("axn-tell \"my api\" the \"fix\" is in", Line("command", "axn-tell", "my api", "the \"fix\" is", "in"));
        Assert.Equal("axn-broadcast --to \"my api\" ls -la", Line("command", "axn-broadcast", "--to", "my api", "ls -la"));
        Assert.Equal("axn-awesome cmd ls -la", Line("command", "axn-awesome", "cmd", "ls -la"));
    }

    [Fact]
    public void AWholeLineAndFreeTextGoVerbatim()
    {
        Assert.Equal("axn-session-summary fixing the build", Line("summary", "fixing the", "build"));
        Assert.Equal("axn-session-summary", Line("summary"));
        Assert.Equal("axn-rename my api 2", Line("rename", "my api", "2"));
        Assert.Equal("axn-tell bob it's done", Line("command", "axn-tell bob it's done"));
        Assert.Equal("axn-relate 'add' 'my dir'", Line("command", "axn-relate", "'add' 'my dir'"));
        Assert.Equal("axn-broadcast say \"hi you\"", Line("command", "axn-broadcast", "say", "\"hi you\""));
        Assert.Equal(@"axn-draft a\nb %s two  spaces", Line("command", "axn-draft", @"a\nb", "%s", "two  spaces"));
    }

    private string Line(params string[] args)
    {
        var lineFile = Path.Combine(_dir, "line");
        File.Delete(lineFile);
        var start = new ProcessStartInfo("/bin/sh", [Path.Combine(_dir, "axn-term"), "session", .. args])
        {
            Environment =
            {
                ["PATH"] = $"{_dir}:{Environment.GetEnvironmentVariable("PATH")}",
                ["LINE_FILE"] = lineFile,
                ["AXN_SESSION_ID"] = "main",
                ["AXN_TERM_PTY_SECRET"] = "secret",
                ["AXN_TERM_CONTROL_SOCKET"] = "socket",
            },
        };
        using var process = Process.Start(start)!;
        process.WaitForExit();
        Assert.Equal(0, process.ExitCode);
        return File.ReadAllText(lineFile);
    }

    private void Write(string name, string script)
    {
        var path = Path.Combine(_dir, name);
        File.WriteAllText(path, script);
        File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
    }
}
