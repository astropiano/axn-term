using System.Globalization;

namespace AxnTerm.Gateway;

/// <summary>
/// Per-container resource limits and the isolation policy for session
/// hosts, parsed from the gateway env (pure — see SessionHostContainerService).
/// </summary>
public static class SessionHostResources
{
    public const string DefaultMemory = "4g";
    public const long DefaultPids = 4096;
    public const string DefaultCpus = "2";

    /// <summary>
    /// Docker-style memory size ("512m", "4g", plain bytes); binary units.
    /// Unset → <see cref="DefaultMemory"/>, "0" → no limit.
    /// </summary>
    public static long ParseMemory(string? value)
    {
        var text = string.IsNullOrWhiteSpace(value) ? DefaultMemory : value.Trim().ToLowerInvariant();
        if (text.EndsWith('b'))
        {
            text = text[..^1];
        }

        var multiplier = text.Length > 0 ? text[^1] switch
        {
            'k' => 1L << 10,
            'm' => 1L << 20,
            'g' => 1L << 30,
            't' => 1L << 40,
            _ => 1L,
        } : 1L;
        var number = multiplier == 1L ? text : text[..^1];
        if (!decimal.TryParse(number, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var amount) || amount < 0)
        {
            throw new InvalidOperationException($"SESSION_HOST_MEMORY: invalid size '{value}'");
        }

        return (long)(amount * multiplier);
    }

    /// <summary>Unset → <see cref="DefaultPids"/>, "0" → no limit.</summary>
    public static long? ParsePids(string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return DefaultPids;
        }

        if (!long.TryParse(value.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var pids))
        {
            throw new InvalidOperationException($"SESSION_HOST_PIDS: invalid count '{value}'");
        }

        return pids == 0 ? null : pids;
    }

    /// <summary>CPUs as docker NanoCPUs ("1.5" → 1.5e9). Unset → <see cref="DefaultCpus"/>, "0" → no limit.</summary>
    public static long ParseNanoCpus(string? value)
    {
        var text = string.IsNullOrWhiteSpace(value) ? DefaultCpus : value.Trim();
        if (!decimal.TryParse(text, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var cpus) || cpus < 0)
        {
            throw new InvalidOperationException($"SESSION_HOST_CPUS: invalid CPU count '{value}'");
        }

        return (long)(cpus * 1_000_000_000m);
    }

    /// <summary>
    /// DIND/privileged session hosts hand the user (near-)root on the
    /// kernel they run on. That is only contained by a VM runtime like kata;
    /// under runc it is the host kernel. Refuses the combination unless
    /// SESSION_HOST_ALLOW_UNSAFE_RUNC is set; returns a warning to log then.
    ///
    /// A root session host (<paramref name="user"/> "0:0", "root", …)
    /// without a VM runtime is warned about, not refused: the user's shell
    /// is still an unprivileged account and the container keeps a reduced
    /// capability set (<see cref="Security"/>), but the entrypoint and the
    /// session-host service that handle that user's input are root on the
    /// host kernel — and persistent home volumes need this mode, so
    /// existing deployments run it.
    /// </summary>
    public static string? ValidateIsolation(
        bool dind, bool privileged, string? runtime, bool allowUnsafeRunc, string? user = null)
    {
        if (runtime?.Contains("kata", StringComparison.OrdinalIgnoreCase) == true)
        {
            return null;
        }

        var warnings = new List<string>();
        if (dind || privileged)
        {
            var flags = string.Join(" + ", new[] { dind ? "SESSION_HOST_DIND" : null, privileged ? "SESSION_HOST_PRIVILEGED" : null }
                .Where(f => f is not null));
            if (!allowUnsafeRunc)
            {
                throw new InvalidOperationException(
                    $"{flags} requires SESSION_HOST_RUNTIME=kata (or SESSION_HOST_ALLOW_UNSAFE_RUNC=1 to accept host-kernel exposure)");
            }

            warnings.Add($"{flags} without a VM runtime: session users get root-equivalent access to the host kernel (SESSION_HOST_ALLOW_UNSAFE_RUNC=1)");
        }

        if (IsRootUser(user))
        {
            warnings.Add(
                $"SESSION_HOST_USER={user} without a VM runtime: the session host's entrypoint and service run as root on the host kernel "
                + "(user shells do not) — use SESSION_HOST_RUNTIME=kata, a rootless engine or a non-root SESSION_HOST_USER");
        }

        return warnings.Count == 0 ? null : string.Join("; ", warnings);
    }

    /// <summary>
    /// True when a container `user` value ("uid[:gid]" or "name[:group]")
    /// names root: uid 0 or the name "root". Any other name counts as
    /// non-root — the gateway cannot look into the image's passwd.
    /// </summary>
    public static bool IsRootUser(string? user)
    {
        var name = user?.Split(':')[0].Trim();
        if (string.IsNullOrEmpty(name))
        {
            return false;
        }

        return name == "root" || (name.All(char.IsAsciiDigit) && name.TrimStart('0').Length == 0);
    }

    /// <summary>Env var: `1`/`true` turns the container hardening of <see cref="Security"/> on; off by default.</summary>
    public const string HardeningSetting = "SESSION_HOST_HARDENING";

    /// <summary>The engine's security option that makes setuid bits and file capabilities inert.</summary>
    public const string NoNewPrivileges = "no-new-privileges:true";

    /// <summary>
    /// What a root-mode session host keeps when hardened — everything the
    /// image's entrypoint and the session-host service do as root:
    /// CHOWN (home/nix volume, data dir, control socket handed to the
    /// session user), DAC_OVERRIDE (state dir and files inside the user's
    /// 0700/0750 home), FOWNER (mode/time changes on those), SETUID +
    /// SETGID (runuser/setpriv drop to the session user), KILL (ending the
    /// user's PTY and exec process trees), SYS_PTRACE (reading the PTY
    /// user's /proc/&lt;pid&gt;/cwd). Not kept from the engine default:
    /// NET_RAW, NET_BIND_SERVICE, MKNOD, AUDIT_WRITE, SETFCAP, SETPCAP,
    /// FSETID, SYS_CHROOT.
    /// </summary>
    public static readonly IReadOnlyList<string> RootModeCapabilities =
        ["CHOWN", "DAC_OVERRIDE", "FOWNER", "KILL", "SETGID", "SETUID", "SYS_PTRACE"];

    /// <summary>"1" or "true" → on; unset/blank, "0" or "false" → off (the default: opt in once it has run with your image).</summary>
    public static bool ParseHardening(string? value)
    {
        var text = value?.Trim().ToLowerInvariant();
        return text switch
        {
            "1" or "true" => true,
            null or "" or "0" or "false" => false,
            _ => throw new InvalidOperationException($"{HardeningSetting} must be 1 or 0 (got '{value}')"),
        };
    }

    /// <summary>Capability and security options of a session host container.</summary>
    public sealed record SecurityOptions(
        IList<string>? CapAdd, IList<string>? CapDrop, IList<string>? SecurityOpt, IDictionary<string, string>? Sysctls);

    /// <summary>
    /// The capability set and security options a session host is created
    /// with.
    /// <list type="bullet">
    /// <item>DIND: all capabilities, unconfined seccomp, ip_forward — what
    /// an inner dockerd needs (kata only, see <see cref="ValidateIsolation"/>).</item>
    /// <item>Privileged, or hardening switched off: the engine's default
    /// set plus SYS_PTRACE, as before the hardening existed.</item>
    /// <item>Otherwise (the default): no-new-privileges and every
    /// capability dropped; a root-mode host gets back
    /// <see cref="RootModeCapabilities"/>, a non-root one nothing — its
    /// processes never held effective capabilities anyway.</item>
    /// </list>
    /// </summary>
    public static SecurityOptions Security(bool dind, bool privileged, bool hardening, string? user)
    {
        if (dind)
        {
            return new SecurityOptions(
                CapAdd: new List<string> { "ALL" },
                CapDrop: null,
                SecurityOpt: new List<string> { "seccomp=unconfined" },
                Sysctls: new Dictionary<string, string> { ["net.ipv4.ip_forward"] = "1" });
        }

        if (privileged || !hardening)
        {
            // SYS_PTRACE lets the root-owned host resolve the PTY user's
            // /proc/<pid>/cwd — cwd/exec/fs-* all resolve through it.
            return new SecurityOptions(new List<string> { "SYS_PTRACE" }, null, null, null);
        }

        return new SecurityOptions(
            CapAdd: IsRootUser(user) ? RootModeCapabilities.ToList() : null,
            CapDrop: new List<string> { "ALL" },
            SecurityOpt: new List<string> { NoNewPrivileges },
            Sysctls: null);
    }
}
