using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

namespace AxnTerm.SessionHost;

/// <summary>How commands spawned for sessions are confined.</summary>
public enum SandboxMode
{
    /// <summary>Every spawn runs as the service user — the historical behavior.</summary>
    Off,
    /// <summary>Every spawn drops to a dedicated unprivileged account:
    /// `setpriv` when the service is root, `sudo -n -u` otherwise (needs a
    /// NOPASSWD sudoers rule). The kernel enforces the boundary; the host's
    /// other users' files stay invisible to the session.</summary>
    User,
    /// <summary>Every spawn is proxied through `docker exec` into a
    /// long-lived container that sees only its bind mounts. Mount the repo
    /// (and the state dir, if task state matters) at the same absolute path
    /// as on the host so resolved paths stay valid inside.</summary>
    Container,
}

/// <summary>
/// The sandbox boundary for session commands. The session PTY, `exec` and
/// the fs-* helpers all go through <see cref="Wrap"/> so every host-touching
/// path crosses the same boundary; fs-* requests additionally get a root
/// allowlist (<see cref="AllowsPath"/>) because the host-side broker reads
/// files without spawning anything.
/// </summary>
public sealed partial class Sandbox
{
    public SandboxMode Mode { get; private init; } = SandboxMode.Off;
    /// <summary>Account name for <see cref="SandboxMode.User"/> (`AXN_SANDBOX_USER`).</summary>
    public string User { get; private init; } = "axn-agent";
    /// <summary>`docker exec` target for <see cref="SandboxMode.Container"/>
    /// (`AXN_SANDBOX_CONTAINER`) — a running container name or id.</summary>
    public string Container { get; private init; } = "";
    /// <summary>Resolved fs/exec paths must sit under one of these roots —
    /// the session cwd plus `AXN_SANDBOX_ROOTS` and the state dir.</summary>
    public string[] Roots { get; private init; } = Array.Empty<string>();

    public bool Enabled => Mode != SandboxMode.Off;

    /// <summary>Options for one spawn: <see cref="Cwd"/> becomes
    /// `docker exec -w`, <see cref="Tty"/>/<see cref="Stdin"/> become
    /// `-t`/`-i`, <see cref="Env"/> becomes `-e` pairs (a docker exec'd
    /// process gets the container's env, never the client's).</summary>
    public readonly record struct WrapOptions(
        string? Cwd = null, bool Tty = false, bool Stdin = false,
        IReadOnlyDictionary<string, string>? Env = null,
        /// <summary>Per-spawn `docker exec` target (workspace override);
        /// falls back to <see cref="Container"/> when null/empty.</summary>
        string? Container = null);

    public static Sandbox FromConfiguration(IConfiguration configuration, params string[] defaultRoots)
    {
        var mode = ParseMode(configuration["AXN_SANDBOX_MODE"]);
        var roots = defaultRoots
            .Concat((configuration["AXN_SANDBOX_ROOTS"] ?? "")
                .Split(':', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            .Where(r => !string.IsNullOrEmpty(r))
            .Select(Path.GetFullPath)
            .ToArray();
        return new Sandbox
        {
            Mode = mode,
            User = configuration["AXN_SANDBOX_USER"] ?? "axn-agent",
            Container = configuration["AXN_SANDBOX_CONTAINER"] ?? "",
            Roots = roots,
        };
    }

    /// <summary>
    /// The mode an `AXN_SANDBOX_MODE` value names; same spellings as the
    /// desktop (`parse_mode` in sandbox.rs). Anything else throws, and the
    /// host does not start: a typo must not run sessions unconfined.
    /// </summary>
    private static SandboxMode ParseMode(string? value) => (value ?? "").Trim().ToLowerInvariant() switch
    {
        "" or "off" or "none" or "false" or "no" => SandboxMode.Off,
        "user" => SandboxMode.User,
        "container" => SandboxMode.Container,
        var other => throw new InvalidOperationException(
            $"unknown sandbox mode '{other}' (AXN_SANDBOX_MODE) — expected 'off', 'user' or 'container'; " +
            "refusing to run unconfined sessions"),
    };

    /// <summary>What docker accepts as a container name or id.</summary>
    [GeneratedRegex(@"\A[a-zA-Z0-9][a-zA-Z0-9_.-]*\z")]
    private static partial Regex ContainerName();

    /// <summary>Login home for <see cref="User"/> — shell env and default
    /// spawn cwd in user mode.</summary>
    public string UserHome => OperatingSystem.IsMacOS() ? $"/Users/{User}" : $"/home/{User}";

    /// <summary>
    /// Rewrite `app args` so the spawn crosses the sandbox boundary. In
    /// <see cref="SandboxMode.Off"/> the command passes through unchanged.
    /// </summary>
    public (string App, IReadOnlyList<string> Args) Wrap(string app, IReadOnlyList<string> args, WrapOptions options)
    {
        return Mode switch
        {
            SandboxMode.User => WrapUser(app, args, geteuid() == 0),
            SandboxMode.Container => WrapContainer(app, args, options),
            _ => (app, args),
        };
    }

    /// <summary>`user` mode without the uid probe — split out for tests.</summary>
    public (string App, IReadOnlyList<string> Args) WrapUser(string app, IReadOnlyList<string> args, bool serviceIsRoot)
    {
        if (OperatingSystem.IsWindows())
        {
            throw new InvalidOperationException("sandbox mode 'user' is not supported on Windows — use 'container'");
        }

        // setpriv execs the command directly (pid stays the child — cwd
        // tracking keeps working); sudo is a parent process, so a `sudo -u`
        // PTY puts sudo, not the shell, in the registry — acceptable, the
        // exit still propagates.
        var argv = new List<string>();
        var runner = serviceIsRoot ? "setpriv" : "sudo";
        argv.AddRange(serviceIsRoot
            ? new[] { "--reuid", User, "--regid", User, "--init-groups", app }
            : new[] { "-n", "-H", "-u", User, "--", app });
        argv.AddRange(args);
        return (runner, argv);
    }

    /// <summary>`container` mode: `docker exec` into the configured container.</summary>
    public (string App, IReadOnlyList<string> Args) WrapContainer(string app, IReadOnlyList<string> args, WrapOptions options)
    {
        var container = string.IsNullOrEmpty(options.Container) ? Container : options.Container;
        if (string.IsNullOrEmpty(container))
        {
            throw new InvalidOperationException("AXN_SANDBOX_CONTAINER is not set");
        }
        // The override comes from the client; docker must not read it as a flag.
        if (!ContainerName().IsMatch(container))
        {
            throw new InvalidOperationException($"'{container}' is not a container name");
        }

        var argv = new List<string> { "exec" };
        if (options.Stdin || options.Tty)
        {
            argv.Add("-i");
        }
        if (options.Tty)
        {
            argv.Add("-t");
        }
        if (options.Env is { } env)
        {
            foreach (var pair in env)
            {
                argv.Add("-e");
                argv.Add($"{pair.Key}={pair.Value}");
            }
        }
        if (options.Cwd is { } cwd)
        {
            argv.Add("-w");
            argv.Add(cwd);
        }
        argv.Add(container);
        argv.Add(app);
        argv.AddRange(args);
        return ("docker", argv);
    }

    /// <summary>
    /// fs/exec enforcement at the broker: a resolved path must equal or sit
    /// under a configured root — the service user can read far more than the
    /// sandbox should reach, so the check happens here, not in the kernel.
    /// </summary>
    public bool AllowsPath(string resolved)
    {
        if (!Enabled)
        {
            return true;
        }
        var comparison = OperatingSystem.IsLinux() ? StringComparison.Ordinal : StringComparison.OrdinalIgnoreCase;
        return Roots.Any(root =>
            resolved.Equals(root, comparison) ||
            resolved.StartsWith(root + Path.DirectorySeparatorChar, comparison));
    }

    [DllImport("libc", SetLastError = true)]
    private static extern uint geteuid();
}
