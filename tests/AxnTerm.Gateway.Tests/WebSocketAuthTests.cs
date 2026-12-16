using System.Net.WebSockets;
using AxnTerm.Gateway;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Logging;

namespace AxnTerm.Gateway.Tests;

public class WebSocketAuthTests
{
    private const string Jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2ln-_x";

    [Fact]
    public void TokenComesFromTheBearerSubprotocol()
    {
        var ctx = Context(protocols: $"axn.v1, bearer.{Jwt}");

        var (token, source) = WebSocketAuth.Resolve(ctx.Request);

        Assert.Equal(Jwt, token);
        Assert.Equal(WebSocketAuth.TokenSource.Subprotocol, source);
    }

    [Fact]
    public void SubprotocolWinsOverQueryAndHeaderWinsOverBoth()
    {
        var ctx = Context(protocols: $"axn.v1, bearer.{Jwt}", query: "?access_token=old");
        Assert.Equal((Jwt, WebSocketAuth.TokenSource.Subprotocol), WebSocketAuth.Resolve(ctx.Request));

        ctx.Request.Headers.Authorization = "Bearer hdr";
        Assert.Equal(("hdr", WebSocketAuth.TokenSource.Header), WebSocketAuth.Resolve(ctx.Request));
    }

    [Fact]
    public void QueryFallbackStillWorksAndWarnsOncePerConnectionWithoutTheToken()
    {
        var ctx = Context(query: $"?access_token={Jwt}&cmd=ls");
        var logger = new ListLogger();

        Assert.Equal(Jwt, WebSocketAuth.ResolveAndWarn(ctx, logger));
        Assert.Equal(Jwt, WebSocketAuth.ResolveAndWarn(ctx, logger));

        var line = Assert.Single(logger.Lines);
        Assert.Contains("Deprecated", line);
        Assert.Contains("/ws", line);
        Assert.DoesNotContain(Jwt, line);
        Assert.DoesNotContain("cmd=", line);
    }

    [Fact]
    public void SubprotocolPathLogsNothing()
    {
        var logger = new ListLogger();
        Assert.Equal(Jwt, WebSocketAuth.ResolveAndWarn(Context(protocols: $"axn.v1,bearer.{Jwt}"), logger));
        Assert.Empty(logger.Lines);
    }

    [Fact]
    public void NoTokenResolvesToNone()
    {
        Assert.Equal(((string?)null, WebSocketAuth.TokenSource.None), WebSocketAuth.Resolve(Context(protocols: "axn.v1, bearer.").Request));
    }

    [Fact]
    public void SelectedSubprotocolIsAxnV1AndNeverTheToken()
    {
        Assert.Equal("axn.v1", WebSocketAuth.SelectSubprotocol(["axn.v1", $"bearer.{Jwt}"]));
        Assert.Null(WebSocketAuth.SelectSubprotocol([$"bearer.{Jwt}"]));
        Assert.Null(WebSocketAuth.SelectSubprotocol([]));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("bearer.smuggled")]
    public async Task AcceptNegotiatesAxnV1WithoutEchoingTheToken(string? handlerChoice)
    {
        var ctx = Context(protocols: $"axn.v1, bearer.{Jwt}");
        var fake = new FakeWebSocketFeature();
        ctx.Features.Set<IHttpWebSocketFeature>(fake);

        await WebSocketAuth.NegotiateSubprotocol(ctx, () =>
            ctx.Features.Get<IHttpWebSocketFeature>()!.AcceptAsync(new WebSocketAcceptContext { SubProtocol = handlerChoice }));

        Assert.Equal("axn.v1", fake.Accepted!.SubProtocol);
    }

    [Fact]
    public async Task LegacyClientWithoutSubprotocolsIsAcceptedWithNone()
    {
        var ctx = Context(query: "?access_token=t");
        var fake = new FakeWebSocketFeature();
        ctx.Features.Set<IHttpWebSocketFeature>(fake);

        await WebSocketAuth.NegotiateSubprotocol(ctx, () => ctx.WebSockets.AcceptWebSocketAsync());

        Assert.Null(fake.Accepted!.SubProtocol);
    }

    [Fact]
    public async Task StaleSubprotocolOnAReusedAcceptContextIsCleared()
    {
        // SignalR's no-subprotocol accept path reuses a static
        // WebSocketAcceptContext — a protocol selected for an earlier
        // connection lingers on it. An upgrade that offered nothing must
        // still be accepted with none, not echo the stale selection.
        var poisoned = new WebSocketAcceptContext { SubProtocol = "axn.v1" };
        var ctx = Context();
        var fake = new FakeWebSocketFeature();
        ctx.Features.Set<IHttpWebSocketFeature>(fake);

        await WebSocketAuth.NegotiateSubprotocol(ctx, () =>
            ctx.Features.Get<IHttpWebSocketFeature>()!.AcceptAsync(poisoned));

        Assert.Null(fake.Accepted!.SubProtocol);
    }

    private static DefaultHttpContext Context(string? protocols = null, string query = "")
    {
        var ctx = new DefaultHttpContext();
        ctx.Request.Path = "/ws";
        ctx.Request.QueryString = new QueryString(query);
        if (protocols is not null)
        {
            ctx.Request.Headers.SecWebSocketProtocol = protocols;
        }
        return ctx;
    }

    private sealed class FakeWebSocketFeature : IHttpWebSocketFeature
    {
        public WebSocketAcceptContext? Accepted { get; private set; }
        public bool IsWebSocketRequest => true;

        public Task<WebSocket> AcceptAsync(WebSocketAcceptContext context)
        {
            Accepted = context;
            return Task.FromResult<WebSocket>(null!);
        }
    }

    private sealed class ListLogger : ILogger
    {
        public List<string> Lines { get; } = [];
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) =>
            Lines.Add(formatter(state, exception));
    }
}
