using AxnTerm.SessionHost;
using Microsoft.Extensions.Configuration;

namespace AxnTerm.SessionHost.Tests;

public sealed class SandboxTests
{
    private static Sandbox SandboxOf(params (string Key, string Value)[] vars)
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(vars.Select(v => new KeyValuePair<string, string?>(v.Key, v.Value)))
            .Build();
        return Sandbox.FromConfiguration(config, "/work");
    }

    [Fact]
    public void Default_is_off_and_wrap_is_a_passthrough()
    {
        var sandbox = SandboxOf();
        Assert.False(sandbox.Enabled);
        var (app, args) = sandbox.Wrap("/bin/sh", new[] { "-c", "echo hi" }, default);
        Assert.Equal("/bin/sh", app);
        Assert.Equal(new[] { "-c", "echo hi" }, args);
        Assert.True(sandbox.AllowsPath("/anywhere"));
    }

    [Theory]
    [InlineData("")]
    [InlineData(" ")]
    [InlineData("OFF")]
    [InlineData("none")]
    [InlineData("false")]
    [InlineData("no")]
    public void Every_spelling_of_off_is_off(string mode) =>
        Assert.False(SandboxOf(("AXN_SANDBOX_MODE", mode)).Enabled);

    [Fact]
    public void An_unknown_mode_is_refused_instead_of_running_unconfined()
    {
        var error = Assert.Throws<InvalidOperationException>(() => SandboxOf(("AXN_SANDBOX_MODE", "contaner")));
        Assert.Contains("contaner", error.Message);
        Assert.Contains("AXN_SANDBOX_MODE", error.Message);
    }

    [Theory]
    [InlineData("--privileged")]
    [InlineData("a b")]
    public void A_container_that_is_no_container_name_is_refused(string container)
    {
        // The name comes from the client (`?container=`) and is a docker argument.
        var sandbox = SandboxOf(("AXN_SANDBOX_MODE", "container"), ("AXN_SANDBOX_CONTAINER", "sbx"));
        Assert.Throws<InvalidOperationException>(() =>
            sandbox.Wrap("/bin/sh", [], new Sandbox.WrapOptions(Container: container)));
    }

    [Fact]
    public void User_mode_wraps_in_setpriv_when_the_service_is_root()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }
        var sandbox = SandboxOf(("AXN_SANDBOX_MODE", "user"), ("AXN_SANDBOX_USER", "axn-agent"));
        var (app, args) = sandbox.WrapUser("/bin/sh", new[] { "-c", "id" }, serviceIsRoot: true);
        Assert.Equal("setpriv", app);
        Assert.Equal(
            new[] { "--reuid", "axn-agent", "--regid", "axn-agent", "--init-groups", "/bin/sh", "-c", "id" },
            args);
    }

    [Fact]
    public void User_mode_wraps_in_sudo_when_the_service_is_not_root()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }
        var sandbox = SandboxOf(("AXN_SANDBOX_MODE", "user"), ("AXN_SANDBOX_USER", "axn-agent"));
        var (app, args) = sandbox.WrapUser("/bin/sh", new[] { "-c", "id" }, serviceIsRoot: false);
        Assert.Equal("sudo", app);
        Assert.Equal(new[] { "-n", "-H", "-u", "axn-agent", "--", "/bin/sh", "-c", "id" }, args);
    }

    [Fact]
    public void Container_mode_builds_a_docker_exec()
    {
        var sandbox = SandboxOf(
            ("AXN_SANDBOX_MODE", "container"),
            ("AXN_SANDBOX_CONTAINER", "sbx"));
        var (app, args) = sandbox.Wrap(
            "/bin/bash", new[] { "-l" },
            new Sandbox.WrapOptions(
                Cwd: "/work", Tty: true, Stdin: true,
                Env: new Dictionary<string, string> { ["TERM"] = "xterm-256color", ["AXN_SESSION_ID"] = "s1" }));
        Assert.Equal("docker", app);
        Assert.Equal(
            new[]
            {
                "exec", "-i", "-t",
                "-e", "TERM=xterm-256color", "-e", "AXN_SESSION_ID=s1",
                "-w", "/work", "sbx", "/bin/bash", "-l",
            },
            args);
    }

    [Fact]
    public void Container_mode_wrap_option_overrides_the_configured_container()
    {
        // A workspace's container (WrapOptions.Container) replaces the
        // configured default; unset it falls back, and with no default at
        // all the override alone satisfies the check.
        var sandbox = SandboxOf(
            ("AXN_SANDBOX_MODE", "container"),
            ("AXN_SANDBOX_CONTAINER", "default-sbx"));
        var (_, args) = sandbox.Wrap("/bin/sh", Array.Empty<string>(),
            new Sandbox.WrapOptions(Container: "ws-sbx"));
        Assert.Equal(new[] { "exec", "ws-sbx", "/bin/sh" }, args);

        (_, args) = sandbox.Wrap("/bin/sh", Array.Empty<string>(), default);
        Assert.Equal("default-sbx", args[1]);

        var noDefault = SandboxOf(("AXN_SANDBOX_MODE", "container"));
        (_, args) = noDefault.Wrap("/bin/sh", Array.Empty<string>(),
            new Sandbox.WrapOptions(Container: "ws-sbx"));
        Assert.Equal("ws-sbx", args[1]);
    }

    [Fact]
    public void Container_mode_without_a_container_refuses()
    {
        var sandbox = SandboxOf(("AXN_SANDBOX_MODE", "container"));
        Assert.Throws<InvalidOperationException>(() => sandbox.Wrap("/bin/sh", Array.Empty<string>(), default));
    }

    [Fact]
    public void Roots_allow_only_paths_under_them()
    {
        var sandbox = SandboxOf(
            ("AXN_SANDBOX_MODE", "user"),
            ("AXN_SANDBOX_ROOTS", "/extra"));
        Assert.True(sandbox.AllowsPath("/work"));
        Assert.True(sandbox.AllowsPath("/work/src/main.cs"));
        Assert.True(sandbox.AllowsPath("/extra/thing"));
        Assert.False(sandbox.AllowsPath("/work2/sibling"));
        Assert.False(sandbox.AllowsPath("/etc/passwd"));
    }
}
