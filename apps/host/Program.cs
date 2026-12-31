using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using AxnTerm.Gateway;
using AxnTerm.Host;
using AxnTerm.SessionHost;
using Makaretu.Dns;
using Microsoft.AspNetCore.Http.Json;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.FileProviders;
using Ramphastos.Core;
using Ramphastos.Server;

var builder = WebApplication.CreateBuilder(args);

// No file watching, ever: the host's only config is env vars, and it runs
// with an arbitrary inherited cwd — the default appsettings*.json reload
// providers would root a PhysicalFileProvider there, and a recursive
// Watch on that provider registers one inotify handle per directory
// (observed: ~65k watches = the entire per-user budget, breaking tauri
// builds and anything else needing file watches on the machine).
// NullFileProvider makes every Watch() return NullChangeToken.
builder.Environment.ContentRootFileProvider = new NullFileProvider();
builder.Environment.WebRootFileProvider = new NullFileProvider();

// Hosting logs every request line at Information — including WebSocket
// URLs carrying tokens. Keep framework logs to warnings (same as gateway).
builder.Logging.AddFilter("Microsoft.AspNetCore", LogLevel.Warning);

var stateDir = builder.Configuration["AXN_STATE_DIR"]
    ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".axn-term");
var hostDir = Path.Combine(stateDir, "host");
Directory.CreateDirectory(hostDir);

var auth = EmbeddedAuth.LoadOrCreate(hostDir);
var adminToken = EmbeddedAuth.LoadOrCreateAdminToken(hostDir);
var devices = new DeviceStore(Path.Combine(hostDir, "devices.json"), auth.DeriveSecret("refresh-token-rotation"));
var access = new DeviceAccess(auth, devices);
var pairings = new PairingStore();
var insecure = string.Equals(builder.Configuration["AXN_HOST_INSECURE"], "1", StringComparison.OrdinalIgnoreCase);

// AXN_HOST_PORT picks the HTTP port (7683 default), AXN_HOST_HTTPS_PORT
// the TLS one (port+1). The cert is self-signed over the host identity
// key — clients pin its SPKI via the pair link, no CA or OS trust store
// involved. Cleartext HTTP stays for local/admin and non-pinning
// clients; AXN_HOST_TLS=0 drops the TLS listener entirely.
// ASPNETCORE_URLS set → verbatim binding, no auto-TLS (caller-managed).
var httpPort = int.TryParse(builder.Configuration["AXN_HOST_PORT"], out var hp) ? hp : 7683;
var httpsPort = int.TryParse(builder.Configuration["AXN_HOST_HTTPS_PORT"], out var tp) ? tp : httpPort + 1;
var tlsActive = !string.Equals(builder.Configuration["AXN_HOST_TLS"], "0", StringComparison.OrdinalIgnoreCase)
    && string.IsNullOrWhiteSpace(builder.Configuration["ASPNETCORE_URLS"]);
if (string.IsNullOrWhiteSpace(builder.Configuration["ASPNETCORE_URLS"]))
{
    builder.WebHost.ConfigureKestrel(k =>
    {
        k.ListenAnyIP(httpPort);
        if (tlsActive) k.ListenAnyIP(httpsPort, o => o.UseHttps(auth.CreateTlsCertificate()));
    });
}

builder.Services.AddSingleton(auth);
builder.Services.AddSingleton(devices);
builder.Services.AddSingleton(pairings);

// Session-host surface, in-process — no container, no gateway hop.
builder.Services.AddSingleton<ControlBroker>();
builder.Services.AddSingleton<PtyHost>();
builder.Services.AddHostedService<ControlListener>();
builder.Services.AddSingleton<SessionHostService>();
builder.Services.AddHostedService(sp => sp.GetRequiredService<SessionHostService>());

builder.Services.AddCors();
var originPolicy = OriginPolicy.FromConfig(builder.Configuration["Cors:AllowedOrigins"]);
var diagnostics = new RemoteDiagnostics(
    maxAccounts: builder.Configuration.GetValue("RemoteAuthority:Diagnostics:MaxAccounts", RemoteDiagnostics.DefaultMaxAccounts),
    ttl: TimeSpan.FromMinutes(builder.Configuration.GetValue("RemoteAuthority:Diagnostics:TtlMinutes", RemoteDiagnostics.DefaultTtl.TotalMinutes)));
builder.Services.AddSingleton(diagnostics);
builder.Services.AddRateLimiter(o =>
{
    o.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    o.GlobalLimiter = RemoteRateLimit.Create(
        builder.Configuration.GetValue("RemoteAuthority:RateLimit:PermitsPerMinute", RemoteRateLimit.DefaultPermitsPerMinute),
        TimeSpan.FromMinutes(1));
});

ILogger? remoteLog = null;
var remoteAllowAnonymous = insecure
    || string.Equals(builder.Configuration["RemoteAuthority:AllowAnonymous"], "true", StringComparison.OrdinalIgnoreCase);

// Client-authoritative /remote hub: hello-level auth — the hello carries a
// device access JWT; every paired device shares the 'axn' owner namespace
// (single-owner host: sessions are 'axn/<id>').
builder.Services.AddRamphastos(
    _ => (ApplicationModel?)null,
    opts =>
    {
        opts.AuthorizeHello = hello =>
        {
            var role = hello.Role?.ToString() ?? "unknown";
            if (remoteAllowAnonymous)
            {
                return true;
            }
            if (!RemoteConnections.Admit(access, hello.Auth))
            {
                var reason = string.IsNullOrEmpty(hello.Auth)
                    ? "not paired (no token)"
                    : "expired token or unknown device — re-pair or refresh";
                remoteLog?.LogWarning("[remote] hello denied role={Role}: {Reason}", role, reason);
                diagnostics.Record(EmbeddedAuth.OwnerSub, role, hello.Session, false, reason);
                return false;
            }
            var owned = !string.IsNullOrEmpty(hello.Session)
                && hello.Session.StartsWith(EmbeddedAuth.OwnerSub + "/", StringComparison.Ordinal);
            if (!owned)
            {
                remoteLog?.LogWarning("[remote] hello denied role={Role}: session outside 'axn/' namespace", role);
            }
            diagnostics.Record(EmbeddedAuth.OwnerSub, role, hello.Session, owned,
                owned ? null : "session does not belong to this host's namespace");
            return owned;
        };
    });
builder.Services.AddSignalR().AddHubOptions<RamphastosHub>(o => o.AddFilter(new RemoteConnections()));

var app = builder.Build();
remoteLog = app.Services.GetRequiredService<ILoggerFactory>().CreateLogger("AxnTerm.Host.Remote");

if (insecure)
{
    app.Logger.LogWarning(
        "!!! AXN_HOST_INSECURE=1: this host accepts UNAUTHENTICATED connections — anyone who can reach its port gets a shell. Local development only. !!!");
}

var publicBaseUrl = GatewayHardening.PublicBaseUrl(builder.Configuration);

app.UseCors(p =>
{
    if (originPolicy.AllowAny)
    {
        p.AllowAnyOrigin();
    }
    else
    {
        p.SetIsOriginAllowed(originPolicy.IsAllowed);
    }
    p.AllowAnyHeader().AllowAnyMethod();
});

// Cross-site WebSocket hijacking guard — same policy as the gateway.
app.Use(async (context, next) =>
{
    if (OriginPolicy.IsWebSocketPath(context.Request.Path)
        && OriginPolicy.IsWebSocketUpgrade(context.Request)
        && !originPolicy.IsAllowedRequest(context.Request))
    {
        remoteLog?.LogWarning("[origin] rejected WebSocket upgrade to {Path} from {Origin}",
            context.Request.Path.Value, context.Request.Headers.Origin.ToString());
        context.Response.StatusCode = StatusCodes.Status403Forbidden;
        return;
    }
    await next();
});

app.UseRateLimiter();
app.UseWebSockets(new WebSocketOptions
{
    KeepAliveInterval = TimeSpan.FromSeconds(30),
    KeepAliveTimeout = TimeSpan.FromSeconds(60),
});
app.Use(WebSocketAuth.NegotiateSubprotocol);

// ---- auth helpers -----------------------------------------------------

/// Bearer token from the Authorization header or, for WebSocket upgrades,
/// the 'bearer.<jwt>' subprotocol / deprecated ?access_token= query.
string? BearerToken(HttpContext ctx) => WebSocketAuth.ResolveAndWarn(ctx, remoteLog);

/// A paired device presented a valid access JWT.
bool RequireDevice(HttpContext ctx) => insecure || access.Check(BearerToken(ctx));

/// The same for a WebSocket: revoking the device aborts it. Dispose
/// `connection` when the socket is done (null on an insecure host).
bool AdmitDevice(HttpContext ctx, out DeviceConnection? connection)
{
    connection = insecure ? null : access.Admit(BearerToken(ctx), ctx.Abort);
    return insecure || connection is not null;
}

/// The local admin credential — header or bearer; constant-time compare.
bool IsAdmin(HttpContext ctx)
{
    if (insecure)
    {
        return true;
    }
    var provided = ctx.Request.Headers["X-Axn-Host-Admin"].FirstOrDefault()
        ?? (ctx.Request.Headers.Authorization.FirstOrDefault()?.StartsWith("Bearer ", StringComparison.Ordinal) == true
            ? ctx.Request.Headers.Authorization.First()!["Bearer ".Length..]
            : null);
    // FixedTimeEquals throws on mismatched lengths — compare in constant
    // time only when the lengths already agree (length is no secret).
    return provided is not null
        && provided.Length == adminToken.Length
        && CryptographicOperations.FixedTimeEquals(
            Encoding.UTF8.GetBytes(adminToken), Encoding.UTF8.GetBytes(provided));
}

// ---- public surface ---------------------------------------------------

app.MapGet("/", () => "axn-term host");
app.MapGet("/healthz", () => Results.Ok());
app.MapGet("/jwks", () => Results.Json(auth.JwksDocument()));

// Discovery — public by design (like the gateway's): no secrets, just how
// to talk to this server. `auth.mode: embedded` tells clients to pair via
// /pair instead of an OIDC issuer.
var hostName = builder.Configuration["Discovery:Name"] ?? Environment.MachineName;
app.MapGet(ServerDiscovery.Path, (HttpRequest request) =>
{
    var origin = ServerDiscovery.RequestOrigin(request, publicBaseUrl);
    return Results.Json(new
    {
        service = "axn-term",
        version = 1,
        id = auth.HostId,
        name = hostName,
        auth = new
        {
            mode = "embedded",
            issuer = auth.HostId,
            alg = "ES256",
            jwks = $"{origin}/jwks",
            pair = $"{origin}/pair",
            token = $"{origin}/token",
            fingerprint = auth.Fingerprint,
        },
        endpoints = new[] { new { label = "local", gateway = origin, issuer = origin, web = (string?)null } }
            // TLS endpoints first — pinning clients prefer them; plain
            // clients fail the probe fast and land on the http entry.
            .Concat((tlsActive ? LocalEndpoints.Enumerate(httpsPort, "https") : new List<(string Label, string Url)>())
                .Concat(LocalEndpoints.Enumerate(httpPort))
                .Where(e => !string.Equals(e.Url, origin, StringComparison.OrdinalIgnoreCase))
                .Select(e => new { label = e.Label, gateway = e.Url, issuer = e.Url, web = (string?)null }))
            .ToArray(),
        clients = new { web = (string?)null, desktop = (string?)null, mobile = (string?)null },
        features = new { remote = true, cloud = false },
    }, new JsonSerializerOptions(JsonSerializerDefaults.Web));
});

// Redeem a one-time pairing key → device id + refresh token + first access
// token. This IS the trust ceremony — rate-limited per IP by the global
// limiter; keys are single-use and expire ~15 min after issue.
app.MapPost("/pair", async (HttpRequest request) =>
{
    var body = await JsonSerializer.DeserializeAsync<PairRequest>(request.Body,
        new JsonSerializerOptions(JsonSerializerDefaults.Web));
    if (body is null || string.IsNullOrWhiteSpace(body.Key))
    {
        return Results.Json(new { error = "key is required" }, statusCode: StatusCodes.Status400BadRequest);
    }
    if (!insecure && !pairings.Redeem(body.Key))
    {
        remoteLog?.LogInformation("[pair] rejected key redemption from {Remote}", request.HttpContext.Connection.RemoteIpAddress);
        return Results.Json(new { error = "invalid or expired pairing key" }, statusCode: StatusCodes.Status401Unauthorized);
    }
    var (device, refresh) = devices.Issue(body.Name, body.Device);
    remoteLog?.LogInformation("[pair] device {Device} ({Name}) paired", device.Id, device.Name);
    return Results.Json(new
    {
        deviceId = device.Id,
        refreshToken = refresh,
        accessToken = auth.MintAccessToken(device.Id, device.Generation),
        expiresIn = (int)EmbeddedAuth.AccessTokenTtl.TotalSeconds,
        host = new { id = auth.HostId, publicKey = auth.PublicKeyBase64Url, fingerprint = auth.Fingerprint },
    });
});

// OAuth2 refresh grant: rotate the refresh token, mint a new access token.
// Presenting a refresh token whose successor is in use revokes the device
// (reuse detect).
app.MapPost("/token", async (HttpRequest request) =>
{
    // JSON (apps) or form-urlencoded (OAuth2-canonical clients).
    string? grantType, refreshToken;
    if (request.HasFormContentType)
    {
        var form = await request.ReadFormAsync();
        grantType = form["grant_type"];
        refreshToken = form["refresh_token"];
    }
    else
    {
        var body = await JsonSerializer.DeserializeAsync<TokenRequest>(request.Body,
            new JsonSerializerOptions(JsonSerializerDefaults.Web));
        grantType = body?.GrantType;
        refreshToken = body?.RefreshToken;
    }
    if (grantType != "refresh_token" || string.IsNullOrWhiteSpace(refreshToken))
    {
        return Results.Json(new { error = "unsupported_grant" }, statusCode: StatusCodes.Status400BadRequest);
    }
    if (insecure)
    {
        return Results.Json(new
        {
            refresh_token = refreshToken,
            access_token = auth.MintAccessToken("dev_insecure", 0),
            expires_in = (int)EmbeddedAuth.AccessTokenTtl.TotalSeconds,
        });
    }
    var (result, device, next) = devices.Rotate(refreshToken);
    return result switch
    {
        DeviceStore.RotateResult.Ok => Results.Json(new
        {
            // OAuth2 response shape — snake_case, so stock clients parse it.
            refresh_token = next,
            access_token = auth.MintAccessToken(device!.Id, device.Generation),
            expires_in = (int)EmbeddedAuth.AccessTokenTtl.TotalSeconds,
        }),
        DeviceStore.RotateResult.TokenReuse => Results.Json(
            new { error = "refresh token reuse — device revoked" }, statusCode: StatusCodes.Status401Unauthorized),
        // The token just rotated (a sibling window/client beat this one to
        // it) — not theft. 409: the client re-reads its credential store
        // and retries with the current token instead of being un-paired.
        DeviceStore.RotateResult.Superseded => Results.Json(
            new { error = "refresh token superseded — retry with the current one" },
            statusCode: StatusCodes.Status409Conflict),
        _ => Results.Json(new { error = "unknown device" }, statusCode: StatusCodes.Status401Unauthorized),
    };
});

// ---- admin surface (local UI only — the admin-token file is 0600) -------

app.MapPost("/pair-issue", (HttpContext ctx) =>
{
    if (!IsAdmin(ctx))
    {
        return Results.Unauthorized();
    }
    var (key, expires) = pairings.Issue();
    var origin = ServerDiscovery.RequestOrigin(ctx.Request, publicBaseUrl);
    // axn-term://pair#<b64url json>: endpoints + FULL host public key +
    // one-time secret. Fragment = never sent to a server, never logged.
    // `u` is the best LAN address — the admin request arrives via loopback,
    // and 127.0.0.1 is dead on a phone. `a` lists every other address,
    // origin last so same-machine redemption (flow tests) still finds it.
    // TLS addresses first — a pinning client redeems over https; clients
    // that can't pin (desktop remote_fetch today) fall through to http.
    var addrs = (tlsActive ? LocalEndpoints.Enumerate(httpsPort, "https") : new List<(string Label, string Url)>())
        .Concat(LocalEndpoints.Enumerate(httpPort))
        .Select(e => e.Url).ToList();
    var payload = Convert.ToBase64String(JsonSerializer.SerializeToUtf8Bytes(new
    {
        u = addrs.FirstOrDefault() ?? origin,
        a = addrs.Skip(1).Append(origin).Distinct().ToArray(),
        k = auth.PublicKeyBase64Url,
        p = auth.SpkiBase64Url,
        s = key,
        n = hostName,
    })).Replace('+', '-').Replace('/', '_').TrimEnd('=');
    return Results.Json(new
    {
        key,
        link = $"axn-term://pair#{payload}",
        expiresAt = expires,
        fingerprint = auth.Fingerprint,
    });
});

app.MapGet("/devices", (HttpContext ctx) =>
    IsAdmin(ctx)
        ? Results.Json(devices.List().Select(d => new
        {
            id = d.Id, name = d.Name, createdAt = d.CreatedAt, lastSeenAt = d.LastSeenAt,
            expiresAt = d.ExpiresAt,
        }))
        : Results.Unauthorized());

app.MapGet("/devices/history", (HttpContext ctx) =>
    IsAdmin(ctx)
        ? Results.Json(devices.ListHistory().Select(h => new
        {
            id = h.Id, name = h.Name, createdAt = h.CreatedAt, lastSeenAt = h.LastSeenAt,
            removedAt = h.RemovedAt, reason = h.Reason,
        }))
        : Results.Unauthorized());

app.MapDelete("/devices/{id}", (HttpContext ctx, string id) =>
    IsAdmin(ctx)
        ? devices.Revoke(id) ? Results.NoContent() : Results.NotFound()
        : Results.Unauthorized());

// ---- device surface (paired-device access token) -------------------------

app.Map("/ws", async (HttpContext ctx, SessionHostService sessions, ILogger<HostApp> logger) =>
{
    if (!ctx.WebSockets.IsWebSocketRequest)
    {
        ctx.Response.StatusCode = StatusCodes.Status400BadRequest;
        return;
    }
    if (!AdmitDevice(ctx, out var connection))
    {
        ctx.Response.StatusCode = StatusCodes.Status401Unauthorized;
        return;
    }
    using var live = connection;
    using var socket = await ctx.WebSockets.AcceptWebSocketAsync();
    try
    {
        var cmd = ctx.Request.Query["cmd"].FirstOrDefault();
        var cwd = ctx.Request.Query["cwd"].FirstOrDefault();
        var container = ctx.Request.Query["container"].FirstOrDefault();
        await sessions.RunSessionAsync(socket, cmd, cwd, container, ctx.RequestAborted);
    }
    catch (Exception ex)
    {
        logger.LogError(ex, "Session failed");
    }
});

app.Map("/tasks", async (HttpContext ctx, SessionHostService sessions, ILogger<HostApp> logger) =>
{
    if (!ctx.WebSockets.IsWebSocketRequest)
    {
        ctx.Response.StatusCode = StatusCodes.Status400BadRequest;
        return;
    }
    if (!AdmitDevice(ctx, out var connection))
    {
        ctx.Response.StatusCode = StatusCodes.Status401Unauthorized;
        return;
    }
    using var live = connection;
    using var socket = await ctx.WebSockets.AcceptWebSocketAsync();
    try
    {
        await sessions.RunTaskSubscriptionAsync(socket, ctx.RequestAborted);
    }
    catch (Exception ex)
    {
        logger.LogError(ex, "Task subscription failed");
    }
});

app.MapRamphastos("/remote");

ClientSession[] OwnedMirrors() =>
    app.Services.GetRequiredService<RamphastosConnectionHandler>().Manager.Endpoints
        .OfType<ClientSession>()
        .Where(s => s.Id.StartsWith(EmbeddedAuth.OwnerSub + "/", StringComparison.Ordinal))
        .ToArray();

app.MapGet("/remote/sessions", (HttpContext ctx) =>
{
    if (!RequireDevice(ctx))
    {
        return Results.Unauthorized();
    }
    var mirrors = OwnedMirrors();
    return Results.Ok(new
    {
        sessions = mirrors.Select(s => s.Id).ToArray(),
        sessionDetails = mirrors.Select(s => (object)new { id = s.Id, online = s.AuthorityOnline }).ToArray(),
    });
});

app.MapGet("/remote/status", (HttpContext ctx) =>
{
    if (!RequireDevice(ctx))
    {
        return Results.Unauthorized();
    }
    var mirrors = OwnedMirrors();
    return Results.Json(new
    {
        account = new { sub = EmbeddedAuth.OwnerSub },
        sessions = mirrors.Select(s => new { id = s.Id, online = s.AuthorityOnline }).ToArray(),
        attempts = diagnostics.For(EmbeddedAuth.OwnerSub).Select(a => new
        {
            at = a.At, role = a.Role, session = a.Session, accepted = a.Accepted, reason = a.Reason,
        }).ToArray(),
    }, new JsonSerializerOptions(JsonSerializerDefaults.Web));
});

// mDNS `_axn-term._tcp` — clients on the LAN/tailnet find this host
// without a typed address. Same TXT layout the desktop emits; an
// announcement only helps a client FIND the host — trust is the pairing.
var mdns = new ServiceDiscovery();
app.Lifetime.ApplicationStarted.Register(() =>
{
    try
    {
        var boundPort = app.Urls.Select(u => new Uri(u)).FirstOrDefault()?.Port ?? 7683;
        var addrs = LocalEndpoints.Enumerate(boundPort);
        if (addrs.Count == 0) return;
        var profile = new ServiceProfile(
            $"{hostName} ({auth.HostId})", "_axn-term._tcp", (ushort)boundPort,
            addrs.Select(e => IPAddress.Parse(new Uri(e.Url).Host)));
        profile.AddProperty("v", "1");
        profile.AddProperty("server", addrs[0].Url);
        // Same 250-byte whole-entry budget as the desktop's TXT `alt`.
        var alt = "";
        foreach (var a in addrs.Skip(1).Select(e => e.Url))
        {
            var next = alt.Length == 0 ? a : $"{alt} {a}";
            if (next.Length > 250) break;
            alt = next;
        }
        if (alt.Length > 0) profile.AddProperty("alt", alt);
        profile.AddProperty("sid", auth.HostId);
        profile.AddProperty("did", auth.HostId);
        profile.AddProperty("name", hostName);
        mdns.Advertise(profile);
        remoteLog?.LogInformation("[mdns] announcing {Name} → {Server}", hostName, addrs[0].Url);
    }
    catch (Exception e)
    {
        remoteLog?.LogWarning("[mdns] announce failed: {Error}", e.Message);
    }
});
app.Lifetime.ApplicationStopping.Register(() => mdns.Unadvertise());

app.Run();

sealed record PairRequest(string? Key, string? Name, string? Device);
sealed record TokenRequest(
    [property: System.Text.Json.Serialization.JsonPropertyName("grant_type")] string? GrantType,
    [property: System.Text.Json.Serialization.JsonPropertyName("refresh_token")] string? RefreshToken);

/// <summary>Logger marker type — the implicit Program class collides with AxnTerm.Gateway.Program.</summary>
public sealed class HostApp;
