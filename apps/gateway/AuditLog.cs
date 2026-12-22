using System.Buffers;
using System.Net;
using System.Security.Claims;
using System.Text;
using System.Text.Json;

namespace AxnTerm.Gateway;

/// <summary>Who caused an audit event: token subject, user name, client address.</summary>
public sealed record AuditActor(string? Sub, string? User, string? Ip)
{
    public static readonly AuditActor None = new(null, null, null);

    /// <summary>
    /// The authenticated caller of a request. The address is the
    /// connection's remote address AFTER the forwarded-headers middleware,
    /// so it is the real client only when the reverse proxy is listed in
    /// ForwardedHeaders:KnownProxies/KnownNetworks — otherwise the proxy's.
    /// </summary>
    public static AuditActor From(HttpContext context) => new(
        Subject(context.User),
        context.User.FindFirst("preferred_username")?.Value ?? context.User.Identity?.Name,
        FormatIp(context.Connection.RemoteIpAddress));

    /// <summary>The token's `sub` (the bearer handler may map it to NameIdentifier).</summary>
    public static string? Subject(ClaimsPrincipal user) =>
        user.FindFirst("sub")?.Value ?? user.FindFirst(ClaimTypes.NameIdentifier)?.Value;

    public static string? FormatIp(IPAddress? address) =>
        address is null ? null : (address.IsIPv4MappedToIPv6 ? address.MapToIPv4() : address).ToString();
}

/// <summary>
/// One audit record. Only identifiers and connection metadata — never a
/// token, a session-host secret, a query string or anything a terminal
/// carried. Unset fields are left out of the JSON.
/// </summary>
public sealed record AuditEvent(string Event)
{
    /// <summary>Longest free-text value written (a WebSocket close reason is at most 123 bytes).</summary>
    public const int MaxTextLength = 256;

    public DateTimeOffset Timestamp { get; init; }
    /// <summary>Token `sub` of the caller.</summary>
    public string? Sub { get; init; }
    /// <summary>Token `preferred_username` of the caller.</summary>
    public string? User { get; init; }
    /// <summary>The derived id that names the user's container and volumes.</summary>
    public string? UserId { get; init; }
    public string? Ip { get; init; }
    /// <summary>The gateway route: /ws, /cloud, /ramphastos, /tasks, /remote, /session/recreate, /admin/….</summary>
    public string? Endpoint { get; init; }
    public string? Container { get; init; }
    /// <summary>Registry id of the connection — pairs session.opened with session.closed.</summary>
    public long? ConnectionId { get; init; }
    /// <summary>The user's open connections after this event.</summary>
    public int? Connections { get; init; }
    public long? DurationMs { get; init; }
    public int? CloseCode { get; init; }
    public string? CloseReason { get; init; }
    /// <summary>client | host | aborted | error.</summary>
    public string? ClosedBy { get; init; }
    public long? IdleSeconds { get; init; }
    /// <summary>The user id an admin action applies to.</summary>
    public string? Target { get; init; }
    public string? Detail { get; init; }

    public AuditEvent By(AuditActor actor) => this with { Sub = actor.Sub, User = actor.User, Ip = actor.Ip };

    /// <summary>The set fields, in output order.</summary>
    public IReadOnlyList<KeyValuePair<string, object?>> Fields()
    {
        var fields = new List<KeyValuePair<string, object?>>(16)
        {
            new("log", "audit"),
            new("ts", Timestamp.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture)),
            new("event", Event),
        };
        void Add(string name, object? value)
        {
            if (value is string text)
            {
                value = text.Length > MaxTextLength ? text[..MaxTextLength] : text;
            }
            if (value is not null)
            {
                fields.Add(new(name, value));
            }
        }
        Add("sub", Sub);
        Add("user", User);
        Add("userId", UserId);
        Add("ip", Ip);
        Add("endpoint", Endpoint);
        Add("container", Container);
        Add("connectionId", ConnectionId);
        Add("connections", Connections);
        Add("durationMs", DurationMs);
        Add("closeCode", CloseCode);
        Add("closeReason", CloseReason);
        Add("closedBy", ClosedBy);
        Add("idleSeconds", IdleSeconds);
        Add("target", Target);
        Add("detail", Detail);
        return fields;
    }

    /// <summary>One JSON object, no line breaks (control characters are escaped).</summary>
    public string ToJson() => ToJson(Fields());

    public static string ToJson(IReadOnlyList<KeyValuePair<string, object?>> fields)
    {
        var buffer = new ArrayBufferWriter<byte>(256);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            foreach (var (name, value) in fields)
            {
                switch (value)
                {
                    case string text: writer.WriteString(name, text); break;
                    case int number: writer.WriteNumber(name, number); break;
                    case long number: writer.WriteNumber(name, number); break;
                    case bool flag: writer.WriteBoolean(name, flag); break;
                    default: writer.WriteString(name, value?.ToString()); break;
                }
            }
            writer.WriteEndObject();
        }
        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }
}

/// <summary>
/// The gateway's audit trail: who connected to which session host, from
/// where and for how long, and what happened to the containers. Events go
/// through the logger category <see cref="Category"/> at Information, so
/// any logging provider receives them; <see cref="AuditJsonLoggerProvider"/>
/// prints them as JSON lines.
/// </summary>
public sealed class AuditLog
{
    public const string Category = "AxnTerm.Audit";

    public const string SessionOpened = "session.opened";
    public const string SessionClosed = "session.closed";
    /// <summary>An authenticated connect that never reached its session host.</summary>
    public const string SessionFailed = "session.failed";
    public const string ContainerSpawned = "container.spawned";
    /// <summary>A stopped container (idle-reaped, engine restart) was started again.</summary>
    public const string ContainerStarted = "container.started";
    public const string ContainerRecreated = "container.recreated";
    public const string ContainerReaped = "container.reaped";
    public const string AdminCapabilitiesChanged = "admin.capabilities.changed";
    public const string RemoteHello = "remote.hello";

    private readonly ILogger _logger;
    private readonly TimeProvider _time;

    public AuditLog(ILoggerFactory loggers, TimeProvider time)
    {
        _logger = loggers.CreateLogger(Category);
        _time = time;
    }

    /// <summary>Audit:Enabled (env Audit__Enabled) — on unless explicitly "false"/"0".</summary>
    public static bool Enabled(IConfiguration config)
    {
        var raw = config["Audit:Enabled"]?.Trim();
        return !(string.Equals(raw, "false", StringComparison.OrdinalIgnoreCase) || raw == "0");
    }

    public void Write(AuditEvent auditEvent)
    {
        if (!_logger.IsEnabled(LogLevel.Information))
        {
            return;
        }
        var stamped = auditEvent.Timestamp == default
            ? auditEvent with { Timestamp = _time.GetUtcNow() }
            : auditEvent;
        _logger.Log(
            LogLevel.Information,
            new EventId(0, stamped.Event),
            stamped.Fields(),
            null,
            static (fields, _) => AuditEvent.ToJson(fields));
    }
}

/// <summary>
/// Prints <see cref="AuditLog.Category"/> entries — and nothing else — as
/// one JSON object per line on stdout, where a log collector picks them up
/// (every line has "log":"audit"). The console provider is filtered off
/// for the category, so an event is not printed twice.
/// </summary>
[ProviderAlias("AxnAudit")]
public sealed class AuditJsonLoggerProvider : ILoggerProvider
{
    private readonly AuditLogger _logger;

    /// <param name="writer">Defaults to stdout, resolved at write time.</param>
    public AuditJsonLoggerProvider(TextWriter? writer = null) => _logger = new AuditLogger(writer);

    public ILogger CreateLogger(string categoryName) =>
        categoryName == AuditLog.Category ? _logger : Microsoft.Extensions.Logging.Abstractions.NullLogger.Instance;

    public void Dispose()
    {
    }

    private sealed class AuditLogger(TextWriter? writer) : ILogger
    {
        private readonly object _lock = new();

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => logLevel >= LogLevel.Information && logLevel != LogLevel.None;

        public void Log<TState>(
            LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            if (!IsEnabled(logLevel))
            {
                return;
            }
            var line = formatter(state, exception);
            lock (_lock)
            {
                (writer ?? Console.Out).WriteLine(line);
            }
        }
    }
}
