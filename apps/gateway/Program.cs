using System.Collections.Concurrent;
using System.IdentityModel.Tokens.Jwt;
using System.Net.WebSockets;
using System.Security.Claims;
using AxnTerm.Gateway;
using Ramphastos.Core;
using Ramphastos.Server;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Protocols;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using Microsoft.IdentityModel.Tokens;
using System.Text.Json;
using System.Text.Json.Nodes;

var builder = WebApplication.CreateBuilder(args);

// Hosting logs every request line at Information — including WebSocket
// URLs carrying the deprecated `?access_token=`. Keep framework logs to warnings.
builder.Logging.AddFilter("Microsoft.AspNetCore", LogLevel.Warning);

// Audit trail (AuditLog): its own category, pinned to Information whatever
// the other log levels say, printed as one JSON object per line by its own
// provider instead of the console formatter. Audit:Enabled=false turns it off.
var auditEnabled = AuditLog.Enabled(builder.Configuration);
builder.Logging.AddFilter(AuditLog.Category, auditEnabled ? LogLevel.Information : LogLevel.None);
if (auditEnabled)
{
    builder.Logging.AddFilter<Microsoft.Extensions.Logging.Console.ConsoleLoggerProvider>(AuditLog.Category, LogLevel.None);
    builder.Logging.AddProvider(new AuditJsonLoggerProvider());
}

// JWT setup is hoisted into locals so the /remote hub's hello-level auth
// can validate viewer/controller tokens against the same JWKS.
var authAuthority = builder.Configuration["Authentication:Authority"];
if (string.IsNullOrWhiteSpace(authAuthority))
{
    throw new InvalidOperationException("Authentication:Authority is required");
}

var jwksUri = builder.Configuration["Authentication:JwksUri"];
if (string.IsNullOrWhiteSpace(jwksUri))
{
    jwksUri = $"{authAuthority.TrimEnd('/')}/protocol/openid-connect/certs";
}

var audience = builder.Configuration["Authentication:Audience"];
var clientId = builder.Configuration["Authentication:ClientId"];
var validIssuers = GatewayAuth.ParseValidIssuers(builder.Configuration["Authentication:ValidIssuer"], builder.Configuration["Authentication:ValidIssuers"]);
GatewayAuth.RequireTokenBinding(validIssuers, audience, clientId);

var hasAudience = !string.IsNullOrWhiteSpace(audience);
var hasIssuers = validIssuers.Count > 0;

var tokenValidationParameters = new TokenValidationParameters
{
    ValidateIssuer = hasIssuers,
    ValidateAudience = hasAudience,
    ValidateLifetime = true,
    ClockSkew = GatewayHardening.ClockSkew(builder.Configuration),
    ValidAlgorithms = GatewayHardening.ValidAlgorithms(builder.Configuration),
    NameClaimType = "preferred_username",
    RoleClaimType = "roles",
};

if (hasIssuers)
{
    tokenValidationParameters.ValidIssuers = validIssuers;
}

// Fetch the JWKS directly from the internal Keycloak URL. We cannot rely on
// the discovery document's jwks_uri because Keycloak advertises the public
// hostname (keycloak.localhost), which is not resolvable inside the gateway
// container, while keycloak:8082 is.
// HTTPS is required for the JWKS/metadata unless the dev-only
// Authentication:RequireHttpsMetadata=false is set (in-network Keycloak).
var requireHttpsMetadata = GatewayHardening.RequireHttpsMetadata(builder.Configuration);
var jwksConfig = new ConfigurationManager<OpenIdConnectConfiguration>(
    jwksUri,
    new JwkConfigurationRetriever(),
    new HttpDocumentRetriever { RequireHttps = requireHttpsMetadata });
var publicBaseUrl = GatewayHardening.PublicBaseUrl(builder.Configuration);
builder.Services.Configure<ForwardedHeadersOptions>(
    o => GatewayHardening.ConfigureForwardedHeaders(o, builder.Configuration));

builder.Services.AddAuthentication(options =>
{
    options.DefaultAuthenticateScheme = JwtBearerDefaults.AuthenticationScheme;
    options.DefaultChallengeScheme = JwtBearerDefaults.AuthenticationScheme;
})
.AddJwtBearer(JwtBearerDefaults.AuthenticationScheme, options =>
{
    options.Authority = authAuthority;
    options.Audience = hasAudience ? audience : null;
    options.RequireHttpsMetadata = requireHttpsMetadata;
    options.TokenValidationParameters = tokenValidationParameters;
    options.ConfigurationManager = jwksConfig;

    // WebSocket clients cannot send custom headers from JavaScript, so the
    // token also rides the upgrade as the subprotocol 'bearer.<jwt>' (see
    // WebSocketAuth), with the old '?access_token=' query as a deprecated
    // fallback for one release.
    options.Events = new JwtBearerEvents
    {
        OnMessageReceived = context =>
        {
            var accessToken = WebSocketAuth.ResolveAndWarn(
                context.HttpContext,
                context.HttpContext.RequestServices.GetService<ILoggerFactory>()?.CreateLogger("AxnTerm.Gateway.WebSocketAuth"));
            if (!string.IsNullOrEmpty(accessToken))
            {
                context.Token = accessToken;
            }

            return Task.CompletedTask;
        },
        // Tokens of other clients in the realm must not open shells here.
        OnTokenValidated = context =>
        {
            var azp = context.SecurityToken is JsonWebToken jwt && jwt.TryGetPayloadValue<string>("azp", out var value)
                ? value
                : context.Principal?.FindFirst("azp")?.Value;
            if (!GatewayAuth.IsAuthorizedParty(azp, clientId))
            {
                context.Fail("token was not issued to this client (azp)");
            }

            return Task.CompletedTask;
        },
    };
});

builder.Services.AddAuthorization();
builder.Services.AddCors();
builder.Services.AddSingleton(TimeProvider.System);
builder.Services.AddSingleton<ConnectionRegistry>();
builder.Services.AddSingleton<AuditLog>();
builder.Services.AddSingleton<UserLocks>();
builder.Services.AddSingleton<SessionHostContainerService>();
builder.Services.AddSingleton<ISessionHostContainers>(sp => sp.GetRequiredService<SessionHostContainerService>());
// SESSION_HOST_ID_SOURCE: which token claim names a user's container and
// volumes — `username` (default, the ids existing deployments have) or
// `sub` (never reassigned). See UserIdentity.ResolveUser.
var idSource = UserIdentity.ParseIdSource(builder.Configuration[UserIdentity.IdSourceSetting]);
// Stops session hosts nobody has been connected to for
// SESSION_HOST_IDLE_TIMEOUT_MINUTES (0 = never) — see IdleReaper.
var idleTimeout = IdleReaper.ParseIdleTimeout(builder.Configuration[IdleReaper.TimeoutSetting]);
builder.Services.AddSingleton(sp => new IdleReaper(
    sp.GetRequiredService<ISessionHostContainers>(),
    sp.GetRequiredService<ConnectionRegistry>(),
    sp.GetRequiredService<UserLocks>(),
    sp.GetRequiredService<AuditLog>(),
    sp.GetRequiredService<ILogger<IdleReaper>>(),
    idleTimeout));
builder.Services.AddHostedService<IdleReaperService>();
// Lets the /remote hello callback (no HttpContext of its own) name the
// client address in its audit event.
builder.Services.AddHttpContextAccessor();
builder.Services.AddSingleton(sp => new UserCapabilities(
    builder.Configuration["AXN_STATE_DIR"] ?? "/tmp/axn-term"));

// Ramphastos hub for client-authoritative sessions (/remote): a desktop
// axn-term connects outbound with role "authority" and owns the model —
// the hub mirrors its snapshots/patches, forwards invokes and tunnels
// pty:<id> streams to remote viewers. Server-authoritative sessions are
// not created here (the VM factory is a bare placeholder; remote clients
// always attach to an existing mirrored session by id).
//
// Auth is identity-scoped on the hello envelope (the transport itself is
// unauthenticated — hellos carry a user JWT in `auth`, validated against
// the same JWKS as the HTTP routes). A mirrored session belongs to the
// account that published it:
//   - session ids are namespaced '<jwt-sub>/<id>' — the prefix is
//     self-proving for both authority and viewer hellos, so ownership
//     needs no shared state and survives restarts.
//   - authorities must pin a session id; viewers attach to an existing
//     one in their own namespace — same Keycloak account on the phone
//     gets in, nobody else does.
// RemoteAuthority:AllowAnonymous=true opens the endpoint for local dev.
var remoteAllowAnonymous =
    string.Equals(builder.Configuration["RemoteAuthority:AllowAnonymous"], "true", StringComparison.OrdinalIgnoreCase);
// Authorized parties (azp) for hello tokens — see GatewayAuth.RemoteClientIds.
var remoteClientIds = GatewayAuth.RemoteClientIds(builder.Configuration["RemoteAuthority:ClientIds"], clientId);
var jwtHandler = new JwtSecurityTokenHandler();
var diagnostics = new RemoteDiagnostics(
    maxAccounts: builder.Configuration.GetValue("RemoteAuthority:Diagnostics:MaxAccounts", RemoteDiagnostics.DefaultMaxAccounts),
    ttl: TimeSpan.FromMinutes(builder.Configuration.GetValue("RemoteAuthority:Diagnostics:TtlMinutes", RemoteDiagnostics.DefaultTtl.TotalMinutes)));
// Browser origins allowed for CORS and WebSocket upgrades (issue #102).
var originPolicy = OriginPolicy.FromConfig(builder.Configuration["Cors:AllowedOrigins"]);
var remotePermitsPerMinute = builder.Configuration.GetValue(
    "RemoteAuthority:RateLimit:PermitsPerMinute", RemoteRateLimit.DefaultPermitsPerMinute);
builder.Services.AddRateLimiter(o =>
{
    o.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    o.GlobalLimiter = RemoteRateLimit.Create(remotePermitsPerMinute, TimeSpan.FromMinutes(1));
});
builder.Services.AddSingleton(diagnostics);
// Set after Build() — the hello callback runs long after startup.
ILogger? remoteLog = null;
AuditLog? remoteAudit = null;
IHttpContextAccessor? remoteHttp = null;
// Keep claim names verbatim — the default inbound mapping renames "sub" to
// NameIdentifier, which would make the <sub>/<session> namespace check below
// resolve to preferred_username instead and always reject valid hellos.
jwtHandler.MapInboundClaims = false;
builder.Services.AddRamphastos(
    // Null factory = client-authoritative hub: a viewer hello to an unknown
    // session claims a mirrored slot (authority_offline), never a server-
    // owned session that would permanently reject the authority's attach.
    _ => (Ramphastos.Core.ApplicationModel?)null,
    opts =>
    {
        opts.AuthorizeHello = hello =>
        {
            var role = hello.Role?.ToString() ?? "unknown";
            remoteLog?.LogInformation("[remote] hello role={Role} session={Session} anon={Anon}",
                role, hello.Session, remoteAllowAnonymous);
            if (remoteAllowAnonymous)
            {
                AuditRemoteHello(null, role, true, "anonymous hellos allowed");
                return true;
            }
            var check = CheckRemoteToken(hello.Auth);
            // Failed checks are filed only under a subject whose token
            // signature verifies (expired / wrong issuer / wrong app) —
            // forged tokens are logged but never stored (issue #102).
            var account = check.Sub ?? SignedRemoteSubject(hello.Auth);
            if (!check.Ok)
            {
                remoteLog?.LogWarning("[remote] hello denied role={Role}: {Reason}", role, check.Reason);
                diagnostics.Record(account, role, hello.Session, false, check.Reason);
                AuditRemoteHello(account, role, false, check.Reason);
                return false;
            }
            // Tenant isolation is structural: every session id lives in the
            // caller's own namespace '<sub>/<id>' — self-proving on both the
            // publish and the attach path, stateless across restarts, no
            // shared registry to hijack. Unprefixed ids are rejected.
            var owned = !string.IsNullOrEmpty(hello.Session)
                && hello.Session.StartsWith(check.Sub + "/", StringComparison.Ordinal);
            var reason = owned ? null : "session does not belong to this account";
            if (!owned)
            {
                remoteLog?.LogWarning("[remote] hello denied role={Role}: {Reason}", role, reason);
            }
            diagnostics.Record(account, role, hello.Session, owned, reason);
            AuditRemoteHello(check.Sub, role, owned, reason);
            return owned;
        };
    });

var app = builder.Build();
remoteLog = app.Services.GetRequiredService<ILoggerFactory>().CreateLogger("AxnTerm.Gateway.Remote");
remoteAudit = app.Services.GetRequiredService<AuditLog>();
remoteHttp = app.Services.GetRequiredService<IHttpContextAccessor>();
app.Logger.LogInformation(
    "Session host ids come from the token's {Claim} ({Setting})",
    idSource == UserIdSource.Sub ? "sub" : "preferred_username", UserIdentity.IdSourceSetting);

// Resolve eagerly so misconfiguration (JWT validation, session-host
// isolation policy, resource limits) fails the gateway at startup, not on
// the first connect — options and singletons are otherwise built lazily.
app.Services.GetRequiredService<IOptionsMonitor<JwtBearerOptions>>().Get(JwtBearerDefaults.AuthenticationScheme);
var sessionHosts = app.Services.GetRequiredService<SessionHostContainerService>();
// SESSION_HOST_NETWORK_MODE=per-user: the gateway must find its own
// container to attach it to the users' networks — refuse to start when it
// cannot. Skipped when no route can spawn a session host.
if (builder.Configuration.GetValue("Hub:CloudEnabled", true))
{
    await sessionHosts.InitializeAsync();
}
// The registry's start time is the "last activity" of every user it has
// not seen yet — pin it to process start, not to the first connect.
app.Services.GetRequiredService<ConnectionRegistry>();

// X-Forwarded-* only from ForwardedHeaders:KnownProxies/KnownNetworks.
app.UseForwardedHeaders();

// CORS: the shell may be served from a different origin than the gateway
// (localhost subdomains, mDNS names, LAN IPs), so /remote/sessions et al.
// must answer preflight — for Cors:AllowedOrigins only ("*" = any).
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

// Cross-site WebSocket hijacking guard: browsers send Origin on every
// upgrade; native clients send none and pass. Same origin always passes.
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

// Per-IP limit on the unauthenticated /remote surface (hub upgrades and
// /remote/* lookups); RemoteAuthority:RateLimit:PermitsPerMinute, 0 = off.
app.UseRateLimiter();

app.UseAuthentication();
app.UseAuthorization();

// Client-authoritative "remote" hub (desktop mirror) — see AddRamphastos
// above. Deliberately NOT RequireAuthorization: hello-level token check
// instead (desktops have no JWT). Hub__RemoteEnabled toggles the surface.
if (builder.Configuration.GetValue("Hub:RemoteEnabled", true))
{
    app.MapRamphastos("/remote");
}
app.UseWebSockets(new WebSocketOptions
{
    KeepAliveInterval = WebSocketProxy.KeepAliveInterval,
    KeepAliveTimeout = WebSocketProxy.KeepAliveTimeout,
});
// Accept every socket with 'axn.v1' when offered — never the 'bearer.'
// token entry. Covers the proxies below and the SignalR /remote hub.
app.Use(WebSocketAuth.NegotiateSubprotocol);

// Discovery for remote clients: the mirrored sessions this account owns.
// A phone browser hits this after Keycloak login to list "your desktops"
// instead of typing session ids. Owner-scoped — same sub check as the
// viewer hello. In AllowAnonymous dev mode the endpoint still requires a
// JWT (there is no owner to match otherwise).
if (builder.Configuration.GetValue("Hub:RemoteEnabled", true))
{
    // Remote endpoints take the same tokens as the hub hello (web, desktop
    // and mobile clients) — the [Authorize] pipeline only admits the web
    // client's azp, which would lock the apps out of their own discovery.
    ClientSession[] OwnedMirrors(string sub) =>
        app.Services.GetRequiredService<RamphastosConnectionHandler>().Manager.Endpoints
            .OfType<ClientSession>()
            .Where(s => s.Id.StartsWith(sub + "/", StringComparison.Ordinal))
            .ToArray();

    app.MapGet("/remote/sessions", (HttpRequest request) =>
    {
        var check = CheckRemoteToken(BearerToken(request));
        if (!check.Ok)
        {
            return Results.Json(new { error = check.Reason }, statusCode: StatusCodes.Status401Unauthorized);
        }
        var mirrors = OwnedMirrors(check.Sub!);
        return Results.Ok(new
        {
            // Bare ids — the original shape; older clients String() every
            // entry, so objects here would become '[object Object]' ids.
            sessions = mirrors.Select(s => s.Id).ToArray(),
            // Rich shape for current clients: offline mirrors stay listed
            // (the desktop may return), but viewers must know which are
            // attachable right now.
            sessionDetails = mirrors
                .Select(s => (object)new { id = s.Id, online = s.AuthorityOnline })
                .ToArray(),
        });
    });

    // "Why doesn't my desktop show up?" — this account's mirrored sessions
    // plus its recent hub hello attempts with the reason each was denied.
    // Clients show it on the empty/waiting state instead of spinning.
    app.MapGet("/remote/status", (HttpRequest request) =>
    {
        var token = BearerToken(request);
        var check = CheckRemoteToken(token);
        if (!check.Ok)
        {
            return Results.Json(new { error = check.Reason }, statusCode: StatusCodes.Status401Unauthorized);
        }
        var mirrors = OwnedMirrors(check.Sub!);
        return Results.Json(new
        {
            account = new
            {
                sub = check.Sub,
                user = GatewayAuth.UnverifiedClaim(jwtHandler, token, "preferred_username"),
            },
            sessions = mirrors.Select(s => new { id = s.Id, online = s.AuthorityOnline }).ToArray(),
            attempts = diagnostics.For(check.Sub!).Select(a => new
            {
                at = a.At,
                role = a.Role,
                session = a.Session,
                accepted = a.Accepted,
                reason = a.Reason,
            }).ToArray(),
        }, new JsonSerializerOptions(JsonSerializerDefaults.Web));
    });
}

// Server discovery: clients are configured with nothing but this server's
// address and read gateway/issuer/client ids from here. Public by design —
// it holds no secrets, only what a login page would reveal anyway.
var serverId = ServerDiscovery.ResolveServerId(
    app.Configuration,
    app.Configuration["Discovery:StateDir"] ?? app.Configuration["AXN_STATE_DIR"] ?? "/tmp/axn-term");
app.MapGet(ServerDiscovery.Path, (HttpRequest request) =>
    Results.Json(
        ServerDiscovery.Build(app.Configuration, serverId, ServerDiscovery.RequestOrigin(request, publicBaseUrl)),
        new JsonSerializerOptions(JsonSerializerDefaults.Web)));

app.MapGet("/", () => "axn-term session gateway");
app.MapGet("/healthz", () => Results.Ok());

// Per-user capability map — admin-gated. realm_access.roles carries the
// Keycloak realm roles; 'admin' is the only entitlement today.
static bool IsAdmin(ClaimsPrincipal user) =>
    user.FindAll("realm_access")
        .Select(c => c.Value)
        .Select(v => { try { return JsonDocument.Parse(v).RootElement; } catch { return default; } })
        .Any(el => el.ValueKind == JsonValueKind.Object &&
                   el.TryGetProperty("roles", out var r) &&
                   r.EnumerateArray().Any(x => x.GetString() == "admin"));

var capsGroup = app.MapGroup("/admin");

capsGroup.MapGet("/users", [Microsoft.AspNetCore.Authorization.Authorize] (
    ClaimsPrincipal user, UserCapabilities caps) =>
        IsAdmin(user) ? Results.Json(caps.All()) : Results.Forbid());

capsGroup.MapGet("/users/{userId}/capabilities", [Microsoft.AspNetCore.Authorization.Authorize] (
    string userId, ClaimsPrincipal user, UserCapabilities caps) =>
        IsAdmin(user) ? Results.Json(caps.Get(userId)) : Results.Forbid());

capsGroup.MapPut("/users/{userId}/capabilities", [Microsoft.AspNetCore.Authorization.Authorize] async (
    string userId, HttpRequest req, ClaimsPrincipal user, UserCapabilities caps, AuditLog audit) =>
{
    if (!IsAdmin(user)) return Results.Forbid();
    var body = await JsonNode.ParseAsync(req.Body) as JsonObject;
    if (body is null) return Results.BadRequest();
    if (body["nixManaged"] is not null)
    {
        var nixManaged = body["nixManaged"]!.GetValue<bool>();
        caps.SetNixManaged(userId, nixManaged);
        audit.Write(new AuditEvent(AuditLog.AdminCapabilitiesChanged)
        {
            Endpoint = "/admin/users/{userId}/capabilities",
            Target = userId,
            Detail = $"nixManaged={(nixManaged ? "true" : "false")}",
        }.By(AuditActor.From(req.HttpContext)));
    }
    return Results.Json(caps.Get(userId));
});

// The three session-host proxy endpoints share one body: WS check →
// resolve the caller's user → ensure their host → raw-frame bridge. They
// differ only in the upstream path and which query params go along.
static async Task ProxySessionHostWebSocket(
    HttpContext context,
    SessionHostContainerService hosts,
    ConnectionRegistry registry,
    AuditLog audit,
    ILogger<Program> logger,
    CancellationToken cancellationToken,
    UserIdSource idSource,
    string endpoint,
    string hostPath,
    string? queryString)
{
    if (!context.WebSockets.IsWebSocketRequest)
    {
        context.Response.StatusCode = StatusCodes.Status400BadRequest;
        return;
    }

    var sessionUser = UserIdentity.ResolveUser(context.User, idSource);
    if (sessionUser is null)
    {
        context.Response.StatusCode = StatusCodes.Status401Unauthorized;
        return;
    }

    // The derived id: container, volumes, locks, connection registry and
    // the audit `userId`. The token's own sub and user name are in `actor`.
    var userId = sessionUser.Id;
    var actor = AuditActor.From(context);
    // Audit events of this connection share who/where; the query string
    // (token, sub-shell command) is never part of them.
    var about = new AuditEvent("")
    {
        UserId = userId,
        Endpoint = endpoint,
        Container = hosts.ContainerName(userId),
    }.By(actor);
    // Registered before the container is ensured, so the idle reaper —
    // which re-checks under the same per-user lock — never stops a host a
    // connect is waiting for.
    var connection = registry.Open(userId, endpoint, actor.Sub, actor.User, actor.Ip);
    about = about with { ConnectionId = connection.Id };
    var accepted = false;
    ProxyClose? close = null;
    string? error = null;
    try
    {
        var agentHost = await hosts.EnsureSessionHostAsync(sessionUser, cancellationToken);
        var containerEvent = agentHost.Outcome switch
        {
            SessionHostOutcome.Created => AuditLog.ContainerSpawned,
            SessionHostOutcome.Started => AuditLog.ContainerStarted,
            SessionHostOutcome.Recreated => AuditLog.ContainerRecreated,
            _ => null,
        };
        if (containerEvent is not null)
        {
            audit.Write(about with
            {
                Event = containerEvent,
                Detail = agentHost.Outcome == SessionHostOutcome.Recreated ? "replaced an unusable container" : null,
            });
        }

        using var serverSocket = await context.WebSockets.AcceptWebSocketAsync();
        accepted = true;
        audit.Write(about with { Event = AuditLog.SessionOpened, Connections = registry.Count(userId) });
        close = await WebSocketProxy.RunAsync(serverSocket, agentHost, hostPath, queryString, cancellationToken);
    }
    catch (Exception ex)
    {
        // The type only: messages can quote the upstream URL and its query.
        error = ex.GetType().Name;
        logger.LogError(ex, "WebSocket {HostPath} failed for user {UserId}", hostPath, userId);
        context.Abort();
    }
    finally
    {
        var duration = registry.Close(connection);
        audit.Write(about with
        {
            Event = accepted ? AuditLog.SessionClosed : AuditLog.SessionFailed,
            Connections = registry.Count(userId),
            DurationMs = (long)(duration ?? TimeSpan.Zero).TotalMilliseconds,
            CloseCode = close?.Status is { } status ? (int)status : null,
            CloseReason = close?.Description,
            ClosedBy = close?.ClosedBy ?? "error",
            Detail = error,
        });
    }
}

// Hosted session paths — per-user session-host containers behind /ws and
// the multiplexed /cloud + /ramphastos hubs, plus /session/recreate and
// /tasks. Hub__CloudEnabled=false makes this a remote-only gateway:
// mirrored desktops via /remote are the only sessions, and no route can
// spawn or reach a session-host container.
if (builder.Configuration.GetValue("Hub:CloudEnabled", true))
{
app.Map("/ws", [Microsoft.AspNetCore.Authorization.Authorize] (
    HttpContext context,
    SessionHostContainerService hosts,
    ConnectionRegistry registry,
    AuditLog audit,
    ILogger<Program> logger,
    CancellationToken cancellationToken) =>
    ProxySessionHostWebSocket(
        context, hosts, registry, audit, logger, cancellationToken, idSource,
        "/ws", "/ws", WebSocketProxy.ForwardedQuery(context.Request.Query)));

// The proxy forwards raw WebSocket frames only, so clients must connect
// with the SignalR WebSockets transport and skipNegotiation. /ramphastos
// kept as an alias.
    foreach (var cloudPath in new[] { "/cloud", "/ramphastos" })
    app.Map(cloudPath, [Microsoft.AspNetCore.Authorization.Authorize] (
    HttpContext context,
    SessionHostContainerService hosts,
    ConnectionRegistry registry,
    AuditLog audit,
    ILogger<Program> logger,
    CancellationToken cancellationToken) =>
    ProxySessionHostWebSocket(
        context, hosts, registry, audit, logger, cancellationToken, idSource,
        cloudPath, "/ramphastos", WebSocketProxy.QueryWithoutToken(context.Request.Query)));

// Recreate my session host: drops the container; the next /ws connect
// spawns a fresh one. Persistent volumes (home, nix store) are kept —
// this is the "re-apply my environment config" trigger.
app.MapPost("/session/recreate", [Microsoft.AspNetCore.Authorization.Authorize] async (
    HttpContext context,
    SessionHostContainerService hosts,
    AuditLog audit,
    CancellationToken cancellationToken) =>
{
    var userId = UserIdentity.ResolveUser(context.User, idSource)?.Id;
    if (userId is null)
    {
        return Results.Unauthorized();
    }

    var removed = await hosts.RecreateSessionHostAsync(userId, cancellationToken);
    audit.Write(new AuditEvent(AuditLog.ContainerRecreated)
    {
        UserId = userId,
        Endpoint = "/session/recreate",
        Container = hosts.ContainerName(userId),
        Detail = removed ? "removed on request; the next connect spawns it" : "requested; there was no container",
    }.By(AuditActor.From(context)));
    return Results.NoContent();
});

app.Map("/tasks", [Microsoft.AspNetCore.Authorization.Authorize] (
    HttpContext context,
    SessionHostContainerService hosts,
    ConnectionRegistry registry,
    AuditLog audit,
    ILogger<Program> logger,
    CancellationToken cancellationToken) =>
    ProxySessionHostWebSocket(
        context, hosts, registry, audit, logger, cancellationToken, idSource,
        "/tasks", "/tasks", null));
}

app.Run();
/// <summary>
/// Validate a remote-surface JWT (hub hello, /remote/*) against the same
/// JWKS/parameters as the HTTP routes and the remote client list; the
/// reason says why when it fails.
/// </summary>
GatewayAuth.TokenCheck CheckRemoteToken(string? token)
{
    if (string.IsNullOrEmpty(token))
    {
        return new(null, "not signed in (no token)");
    }
    try
    {
        var oidc = jwksConfig.GetConfigurationAsync(CancellationToken.None)
            .GetAwaiter().GetResult();
        // Clone per validation: mutating the shared parameters would leak
        // refreshed keys into the JwtBearer handler and race concurrent
        // hellos.
        var parms = tokenValidationParameters.Clone();
        parms.IssuerSigningKeys = oidc.SigningKeys;
        return GatewayAuth.CheckHelloToken(jwtHandler, token, parms, remoteClientIds);
    }
    catch (Exception e)
    {
        remoteLog?.LogWarning(e, "[remote] cannot load signing keys");
        return new(null, "server cannot reach its login server (signing keys)");
    }
}

/// <summary>
/// Subject of a token that failed <see cref="CheckRemoteToken"/> but whose
/// signature verifies against our keys — see GatewayAuth.SignedSubject.
/// </summary>
string? SignedRemoteSubject(string? token)
{
    if (string.IsNullOrEmpty(token))
    {
        return null;
    }
    try
    {
        // Already loaded by CheckRemoteToken just before — served from cache.
        var oidc = jwksConfig.GetConfigurationAsync(CancellationToken.None)
            .GetAwaiter().GetResult();
        var parms = tokenValidationParameters.Clone();
        parms.IssuerSigningKeys = oidc.SigningKeys;
        return GatewayAuth.SignedSubject(jwtHandler, token, parms);
    }
    catch
    {
        return null;
    }
}

/// <summary>
/// Audit record of a /remote hub hello. The hub's connections themselves
/// are opened and closed inside Ramphastos.Server, so the hello — the only
/// point where the gateway learns who is on the other end — is what gets
/// recorded. The session id is left out: it embeds a client-chosen name.
/// </summary>
void AuditRemoteHello(string? sub, string role, bool accepted, string? reason)
{
    string? ip = null;
    try
    {
        // Best effort: set when the hello is dispatched inside its request.
        ip = AuditActor.FormatIp(remoteHttp?.HttpContext?.Connection.RemoteIpAddress);
    }
    catch
    {
        // request already gone
    }
    remoteAudit?.Write(new AuditEvent(AuditLog.RemoteHello)
    {
        Sub = sub,
        Ip = ip,
        Endpoint = "/remote",
        Detail = $"role={role} {(accepted ? "accepted" : "denied")}{(reason is null ? "" : ": " + reason)}",
    });
}

string? BearerToken(HttpRequest request) =>
    WebSocketAuth.ResolveAndWarn(request.HttpContext, remoteLog);

/// <summary>
/// Placeholder application model for the /remote hub — sessions here are
/// client-authoritative (their state lives in the authority client, the
/// hub mirrors it). A fresh non-authority hello would create a session
/// from this empty root, which is not a supported flow but stays harmless.
/// </summary>
sealed class RelayVm : ApplicationModel;
