using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace AxnTerm.Gateway;

/// <summary>Which token claim a user's id is derived from.</summary>
public enum UserIdSource
{
    /// <summary>`preferred_username` — the default; ids of existing deployments.</summary>
    Username,

    /// <summary>`sub` — stable for the lifetime of the account, never reassigned.</summary>
    Sub,
}

/// <summary>
/// Who a session host belongs to. <see cref="Id"/> names the container,
/// the home/nix volumes, the data dir and the capability entry;
/// <see cref="Account"/> is the Linux account inside the container (what
/// the prompt shows). In <see cref="UserIdSource.Username"/> mode both are
/// the same string.
/// </summary>
public sealed record SessionUser(string Id, string Account);

/// <summary>
/// Maps an authenticated principal to the user id that names its session
/// host container, home/nix volumes and in-container account.
/// </summary>
public static class UserIdentity
{
    /// <summary>Env var: <c>username</c> (default) or <c>sub</c>.</summary>
    public const string IdSourceSetting = "SESSION_HOST_ID_SOURCE";

    private const int MaxHashedPrefixLength = 23;

    /// <summary>Hex digits of sha256(sub) in a <see cref="SubjectId"/>: 30 × 4 = 120 bits.</summary>
    private const int SubjectIdHexLength = 30;

    /// <summary>Every id <see cref="SubjectId"/> can return.</summary>
    private static readonly Regex SubjectIdShape = new(
        "^u-[0-9a-f]{30}$", RegexOptions.CultureInvariant);

    /// <summary>Every id the hashing branch of <see cref="ToUserId"/> can
    /// return: a letter-led prefix of at most 23 chars not ending in '-'/'_',
    /// then '-' and 8 lowercase hex.</summary>
    private static readonly Regex HashedIdShape = new(
        "^[a-z](?:[a-z0-9_-]{0,21}[a-z0-9])?-[0-9a-f]{8}$", RegexOptions.CultureInvariant);

    /// <summary>What the session-host entrypoint accepts as an account name
    /// (it falls back to "axn" otherwise, while the PTY still targets the
    /// id). Clean names already exclude a leading '_'/'-'.</summary>
    private static readonly Regex LinuxUserName = new(
        "^[a-z][a-z0-9_-]{0,31}$", RegexOptions.CultureInvariant);

    /// <summary>Accounts and groups that already exist in the session-host
    /// image: the entrypoint reuses an existing account instead of creating
    /// one, so passing e.g. "root" through would hand out a root PTY. Keep
    /// in sync with the image's /etc/passwd and /etc/group.</summary>
    private static readonly HashSet<string> ReservedNames = new(StringComparer.Ordinal)
    {
        // /etc/passwd
        "root", "daemon", "bin", "sys", "sync", "games", "man", "lp", "mail",
        "news", "uucp", "proxy", "www-data", "backup", "list", "irc", "gnats",
        "nobody", "ubuntu", "app",
        // /etc/group
        "adm", "tty", "disk", "kmem", "dialout", "fax", "voice", "cdrom",
        "floppy", "tape", "sudo", "audio", "dip", "operator", "src", "shadow",
        "utmp", "video", "sasl", "plugdev", "staff", "users", "nogroup", "docker",
    };

    /// <summary>
    /// The token's user name (preferred_username, then sub) mapped through
    /// <see cref="ToUserId"/>; null when the token carries no identity claim —
    /// callers answer 401. There is deliberately no client-supplied or
    /// default fallback: the id selects whose shell the caller gets.
    /// </summary>
    public static string? Resolve(ClaimsPrincipal user)
    {
        var name = UserName(user);
        if (string.IsNullOrWhiteSpace(name))
        {
            name = user.FindFirst(ClaimTypes.NameIdentifier)?.Value
                ?? user.FindFirst("sub")?.Value;
        }

        return string.IsNullOrWhiteSpace(name) ? null : ToUserId(name);
    }

    /// <summary>Unset/blank or "username" → <see cref="UserIdSource.Username"/>;
    /// "sub" → <see cref="UserIdSource.Sub"/>. Anything else refuses to start.</summary>
    public static UserIdSource ParseIdSource(string? raw)
    {
        var value = raw?.Trim().ToLowerInvariant();
        return value switch
        {
            null or "" or "username" => UserIdSource.Username,
            "sub" => UserIdSource.Sub,
            _ => throw new InvalidOperationException(
                $"{IdSourceSetting} must be 'username' or 'sub' (got '{raw}')"),
        };
    }

    /// <summary>
    /// The caller's session identity under <paramref name="source"/>; null
    /// when the token lacks the claim it needs — callers answer 401.
    /// <list type="bullet">
    /// <item><see cref="UserIdSource.Username"/>: id and account are
    /// <see cref="Resolve"/> — exactly the ids from before the setting.</item>
    /// <item><see cref="UserIdSource.Sub"/>: the id is
    /// <see cref="SubjectId"/> of the token's `sub`, and there is no
    /// fallback to the user name (a name can be changed and handed to
    /// someone else; that is what this mode exists to rule out). The
    /// account is the user name mapped through <see cref="ToUserId"/>, so
    /// the shell still shows a readable name that is a valid, non-reserved
    /// Linux account; without a user name it is the id.</item>
    /// </list>
    /// </summary>
    public static SessionUser? ResolveUser(ClaimsPrincipal user, UserIdSource source)
    {
        if (source == UserIdSource.Username)
        {
            var legacy = Resolve(user);
            return legacy is null ? null : new SessionUser(legacy, legacy);
        }

        var sub = Subject(user);
        if (string.IsNullOrWhiteSpace(sub))
        {
            return null;
        }

        var id = SubjectId(sub);
        var name = UserName(user);
        return new SessionUser(id, string.IsNullOrWhiteSpace(name) ? id : ToUserId(name));
    }

    /// <summary>
    /// Id for a token subject: "u-" plus the first 30 hex digits (120 bits)
    /// of sha256(sub) — 32 characters of [a-z0-9-] starting with a letter,
    /// which is a valid container, volume and Linux account name whatever
    /// the identity provider puts into `sub`. Only the subject is hashed,
    /// not the issuer: a deployment that accepts several issuer URLs for
    /// one realm must map them to the same container.
    /// </summary>
    public static string SubjectId(string sub)
    {
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(sub));
        return "u-" + Convert.ToHexStringLower(hash)[..SubjectIdHexLength];
    }

    /// <summary>The token's `sub` (the bearer handler may map it to NameIdentifier).</summary>
    private static string? Subject(ClaimsPrincipal user) =>
        user.FindFirst("sub")?.Value ?? user.FindFirst(ClaimTypes.NameIdentifier)?.Value;

    private static string? UserName(ClaimsPrincipal user)
    {
        var name = user.Identity?.Name;
        if (string.IsNullOrWhiteSpace(name))
        {
            name = user.FindFirst("preferred_username")?.Value;
        }

        return name;
    }

    /// <summary>
    /// Container/volume-safe id for a raw user name. Names that are already
    /// clean — ASCII lowercase letters, digits, '-' and '_', not starting or
    /// ending with '-'/'_' — pass through unchanged, so existing users keep
    /// their container and home volume names. Any name sanitizing would
    /// alter (case, dots, non-ASCII, …) becomes
    /// "&lt;ascii-sanitized-prefix&gt;-&lt;first 8 hex of sha256(raw)&gt;": stripping
    /// characters is lossy ("john.doe" and "johndoe" would otherwise share a
    /// container and home), the hash keeps distinct raw names apart. The
    /// prefix is capped so the result stays a valid 32-char Linux user name
    /// (the entrypoint creates an account from it).
    /// A clean name that has exactly the shape of a hashed id (e.g.
    /// "johndoe-30f69670") is hashed as well — otherwise a user could pick
    /// the hashed id of someone else ("john.doe") as their name and get
    /// that user's container and home.
    /// Clean names that are not a valid Linux user name (longer than 32
    /// chars, or not starting with a letter, e.g. "2fa-tester") or that name
    /// an account/group of the session-host image ("root", "daemon", …) are
    /// hashed too: the entrypoint could not create that account, or would
    /// reuse the existing system one. So is a clean name with the shape of
    /// a <see cref="SubjectId"/> ("u-" + 30 hex): a volume created under
    /// such a name would otherwise be picked up by the account whose `sub`
    /// hashes to it once the deployment switches to
    /// <see cref="UserIdSource.Sub"/>. Every other clean name keeps its id.
    /// </summary>
    public static string ToUserId(string rawName)
    {
        var sanitized = SanitizeAscii(rawName);
        if (sanitized == rawName
            && LinuxUserName.IsMatch(rawName)
            && !ReservedNames.Contains(rawName)
            && !HashedIdShape.IsMatch(rawName)
            && !SubjectIdShape.IsMatch(rawName))
        {
            return rawName;
        }

        var prefix = sanitized.Length > MaxHashedPrefixLength
            ? sanitized[..MaxHashedPrefixLength].TrimEnd('-', '_')
            : sanitized;
        // Linux user names must start with a letter or '_'.
        if (prefix.Length == 0 || !char.IsAsciiLetterLower(prefix[0]))
        {
            prefix = "u" + prefix;
            if (prefix.Length > MaxHashedPrefixLength)
            {
                prefix = prefix[..MaxHashedPrefixLength].TrimEnd('-', '_');
            }
        }

        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(rawName));
        return $"{prefix}-{Convert.ToHexStringLower(hash)[..8]}";
    }

    private static string SanitizeAscii(string name)
    {
        var builder = new StringBuilder(name.Length);
        foreach (var c in name)
        {
            // ASCII-only folding: Unicode case mapping would turn e.g. the
            // Kelvin sign into a plain 'k'.
            var lower = char.IsAsciiLetterUpper(c) ? (char)(c + ('a' - 'A')) : c;
            if (char.IsAsciiLetterLower(lower) || char.IsAsciiDigit(lower) || lower is '-' or '_')
            {
                builder.Append(lower);
            }
        }

        return builder.ToString().Trim('-', '_');
    }
}
