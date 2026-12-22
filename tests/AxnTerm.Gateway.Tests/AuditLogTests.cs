using System.Net;
using System.Security.Claims;
using System.Text.Json;
using AxnTerm.Gateway;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;

namespace AxnTerm.Gateway.Tests;

public class AuditLogTests
{
    private static readonly DateTimeOffset At = new(2026, 12, 22, 9, 30, 15, 250, TimeSpan.FromHours(2));

    [Fact]
    public void ACloseEventCarriesWhoWhereAndHowItEnded()
    {
        var json = new AuditEvent(AuditLog.SessionClosed)
        {
            Timestamp = At,
            UserId = "alice",
            Endpoint = "/ws",
            Container = "axn-term-host-alice",
            ConnectionId = 7,
            Connections = 0,
            DurationMs = 61_500,
            CloseCode = 4001,
            CloseReason = "pty-exited",
            ClosedBy = "host",
        }.By(new AuditActor("0b1c-sub", "Alice", "203.0.113.7")).ToJson();

        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        Assert.Equal(
            ["log", "ts", "event", "sub", "user", "userId", "ip", "endpoint", "container",
                "connectionId", "connections", "durationMs", "closeCode", "closeReason", "closedBy"],
            root.EnumerateObject().Select(p => p.Name));
        Assert.Equal("audit", root.GetProperty("log").GetString());
        // UTC, whatever offset the event was stamped with.
        Assert.Equal("2026-12-22T07:30:15.250Z", root.GetProperty("ts").GetString());
        Assert.Equal("session.closed", root.GetProperty("event").GetString());
        Assert.Equal("0b1c-sub", root.GetProperty("sub").GetString());
        Assert.Equal("Alice", root.GetProperty("user").GetString());
        Assert.Equal("alice", root.GetProperty("userId").GetString());
        Assert.Equal("203.0.113.7", root.GetProperty("ip").GetString());
        Assert.Equal("/ws", root.GetProperty("endpoint").GetString());
        Assert.Equal("axn-term-host-alice", root.GetProperty("container").GetString());
        Assert.Equal(7, root.GetProperty("connectionId").GetInt64());
        Assert.Equal(0, root.GetProperty("connections").GetInt32());
        Assert.Equal(61_500, root.GetProperty("durationMs").GetInt64());
        Assert.Equal(4001, root.GetProperty("closeCode").GetInt32());
        Assert.Equal("pty-exited", root.GetProperty("closeReason").GetString());
        Assert.Equal("host", root.GetProperty("closedBy").GetString());
    }

    [Fact]
    public void UnsetFieldsAreLeftOut()
    {
        var json = new AuditEvent(AuditLog.ContainerReaped)
        {
            Timestamp = At,
            UserId = "alice",
            Container = "axn-term-host-alice",
            IdleSeconds = 86_400,
        }.ToJson();

        using var doc = JsonDocument.Parse(json);
        Assert.Equal(
            ["log", "ts", "event", "userId", "container", "idleSeconds"],
            doc.RootElement.EnumerateObject().Select(p => p.Name));
        Assert.DoesNotContain("null", json);
    }

    [Fact]
    public void AnEventIsAlwaysOneLine()
    {
        // User name and close reason come from the other side of the wire.
        var json = new AuditEvent(AuditLog.SessionClosed)
        {
            Timestamp = At,
            User = "eve\n{\"log\":\"audit\",\"event\":\"forged\"}",
            CloseReason = "bye\r\n\u2028next",
        }.ToJson();

        Assert.DoesNotContain('\n', json);
        Assert.DoesNotContain('\r', json);
        Assert.DoesNotContain('\u2028', json);
        using var doc = JsonDocument.Parse(json);
        Assert.Equal("session.closed", doc.RootElement.GetProperty("event").GetString());
        Assert.StartsWith("eve\n", doc.RootElement.GetProperty("user").GetString());
    }

    [Fact]
    public void LongTextIsCut()
    {
        var json = new AuditEvent(AuditLog.SessionClosed) { Timestamp = At, CloseReason = new string('x', 5000) }.ToJson();

        using var doc = JsonDocument.Parse(json);
        Assert.Equal(AuditEvent.MaxTextLength, doc.RootElement.GetProperty("closeReason").GetString()!.Length);
    }

    [Fact]
    public void TheProviderPrintsOnlyAuditEventsAsJsonLines()
    {
        var output = new StringWriter();
        var clock = new FakeClock(At);
        using var loggers = LoggerFactory.Create(b => b.AddProvider(new AuditJsonLoggerProvider(output)));
        var audit = new AuditLog(loggers, clock);

        loggers.CreateLogger("AxnTerm.Gateway.Other").LogWarning("not an audit event");
        audit.Write(new AuditEvent(AuditLog.SessionOpened) { UserId = "alice", Endpoint = "/ws" });
        clock.Advance(TimeSpan.FromSeconds(5));
        audit.Write(new AuditEvent(AuditLog.SessionClosed) { UserId = "alice", Endpoint = "/ws", DurationMs = 5000 });

        var lines = output.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        Assert.Equal(2, lines.Length);
        using var opened = JsonDocument.Parse(lines[0]);
        using var closed = JsonDocument.Parse(lines[1]);
        Assert.Equal("session.opened", opened.RootElement.GetProperty("event").GetString());
        // Stamped by the log's clock when the caller did not.
        Assert.Equal("2026-12-22T07:30:15.250Z", opened.RootElement.GetProperty("ts").GetString());
        Assert.Equal("2026-12-22T07:30:20.250Z", closed.RootElement.GetProperty("ts").GetString());
    }

    [Fact]
    public void AFilteredCategoryWritesNothing()
    {
        var output = new StringWriter();
        using var loggers = LoggerFactory.Create(b => b
            .AddProvider(new AuditJsonLoggerProvider(output))
            .AddFilter(AuditLog.Category, LogLevel.None));

        new AuditLog(loggers, new FakeClock()).Write(new AuditEvent(AuditLog.SessionOpened));

        Assert.Equal("", output.ToString());
    }

    [Fact]
    public void AWarningFilterOnEverythingElseDoesNotSilenceTheAuditCategory()
    {
        // Program.cs pins the category the same way.
        var output = new StringWriter();
        using var loggers = LoggerFactory.Create(b => b
            .SetMinimumLevel(LogLevel.Warning)
            .AddFilter("Microsoft.AspNetCore", LogLevel.Warning)
            .AddFilter(AuditLog.Category, LogLevel.Information)
            .AddProvider(new AuditJsonLoggerProvider(output)));

        new AuditLog(loggers, new FakeClock()).Write(new AuditEvent(AuditLog.SessionOpened));

        Assert.Contains("\"event\":\"session.opened\"", output.ToString());
    }

    [Theory]
    [InlineData(null, true)]
    [InlineData("", true)]
    [InlineData("true", true)]
    [InlineData("false", false)]
    [InlineData(" False ", false)]
    [InlineData("0", false)]
    public void IsOnUnlessSwitchedOff(string? value, bool expected)
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["Audit:Enabled"] = value })
            .Build();

        Assert.Equal(expected, AuditLog.Enabled(config));
    }

    [Fact]
    public void TheActorComesFromTheTokenAndTheConnection()
    {
        var context = new DefaultHttpContext
        {
            User = new ClaimsPrincipal(new ClaimsIdentity(
                [new Claim("sub", "0b1c-sub"), new Claim("preferred_username", "Alice")], "Bearer")),
        };
        context.Connection.RemoteIpAddress = IPAddress.Parse("::ffff:203.0.113.7");
        // Never read: the token itself must not end up in an event.
        context.Request.Headers.Authorization = "Bearer eyJ.secret.jwt";
        context.Request.QueryString = new QueryString("?access_token=eyJ.secret.jwt&cmd=cat%20secrets");

        var actor = AuditActor.From(context);

        Assert.Equal(new AuditActor("0b1c-sub", "Alice", "203.0.113.7"), actor);
        Assert.DoesNotContain("secret", new AuditEvent(AuditLog.SessionOpened).By(actor).ToJson());
    }

    [Fact]
    public void TheSubjectSurvivesTheBearerHandlersClaimMapping()
    {
        var mapped = new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "0b1c-sub")], "Bearer"));

        Assert.Equal("0b1c-sub", AuditActor.Subject(mapped));
        Assert.Null(AuditActor.Subject(new ClaimsPrincipal(new ClaimsIdentity())));
    }
}
