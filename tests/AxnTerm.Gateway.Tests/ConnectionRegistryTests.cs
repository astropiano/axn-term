using AxnTerm.Gateway;

namespace AxnTerm.Gateway.Tests;

public class ConnectionRegistryTests
{
    [Fact]
    public void CountsOpenConnectionsPerUser()
    {
        var registry = new ConnectionRegistry(new FakeClock());

        var first = registry.Open("alice", "/ws");
        var second = registry.Open("alice", "/tasks");
        registry.Open("bob", "/cloud");

        Assert.Equal(2, registry.Count("alice"));
        Assert.Equal(1, registry.Count("bob"));
        Assert.Equal(0, registry.Count("carol"));
        Assert.NotEqual(first.Id, second.Id);

        registry.Close(first);
        Assert.Equal(1, registry.Count("alice"));
        registry.Close(second);
        Assert.Equal(0, registry.Count("alice"));
        Assert.Equal(1, registry.Count("bob"));
    }

    [Fact]
    public void RemembersWhoIsConnectedSinceWhenAndWhere()
    {
        var clock = new FakeClock();
        var registry = new ConnectionRegistry(clock);

        clock.Advance(TimeSpan.FromMinutes(1));
        var ws = registry.Open("alice", "/ws", subject: "sub-1", username: "Alice", clientIp: "203.0.113.7");
        clock.Advance(TimeSpan.FromMinutes(1));
        registry.Open("bob", "/tasks");

        Assert.Equal(registry.StartedAt + TimeSpan.FromMinutes(1), ws.OpenedAt);
        Assert.Equal(["/ws", "/tasks"], registry.Connections().Select(c => c.Endpoint));
        var alice = Assert.Single(registry.Connections("alice"));
        Assert.Equal(("alice", "sub-1", "Alice", "203.0.113.7"), (alice.UserId, alice.Subject, alice.Username, alice.ClientIp));
        Assert.Empty(registry.Connections("carol"));
    }

    [Fact]
    public void CloseReturnsTheDurationOnce()
    {
        var clock = new FakeClock();
        var registry = new ConnectionRegistry(clock);
        var connection = registry.Open("alice", "/ws");
        var other = registry.Open("alice", "/ws");

        clock.Advance(TimeSpan.FromSeconds(90));

        Assert.Equal(TimeSpan.FromSeconds(90), registry.Close(connection));
        // A second close neither counts down again nor moves last activity.
        clock.Advance(TimeSpan.FromSeconds(10));
        Assert.Null(registry.Close(connection));
        Assert.Equal(1, registry.Count("alice"));
        registry.Close(other);
        Assert.Equal(0, registry.Count("alice"));
    }

    [Fact]
    public void AUserWithAnOpenConnectionIsNotIdle()
    {
        var clock = new FakeClock();
        var registry = new ConnectionRegistry(clock);
        var first = registry.Open("alice", "/ws");
        var second = registry.Open("alice", "/tasks");

        clock.Advance(TimeSpan.FromHours(100));
        Assert.Null(registry.IdleFor("alice"));
        Assert.Equal(clock.GetUtcNow(), registry.LastActivity("alice"));

        // Still one left.
        registry.Close(first);
        clock.Advance(TimeSpan.FromHours(100));
        Assert.Null(registry.IdleFor("alice"));

        registry.Close(second);
        Assert.Equal(TimeSpan.Zero, registry.IdleFor("alice"));
    }

    [Fact]
    public void IdleTimeCountsFromTheLastClose()
    {
        var clock = new FakeClock();
        var registry = new ConnectionRegistry(clock);
        var connection = registry.Open("alice", "/ws");
        clock.Advance(TimeSpan.FromHours(3));
        registry.Close(connection);
        var closedAt = clock.GetUtcNow();

        clock.Advance(TimeSpan.FromMinutes(45));

        Assert.Equal(TimeSpan.FromMinutes(45), registry.IdleFor("alice"));
        Assert.Equal(closedAt, registry.LastActivity("alice"));

        // Reconnecting ends the idle period; it restarts at the next close.
        var again = registry.Open("alice", "/ws");
        Assert.Null(registry.IdleFor("alice"));
        clock.Advance(TimeSpan.FromMinutes(5));
        registry.Close(again);
        clock.Advance(TimeSpan.FromMinutes(2));
        Assert.Equal(TimeSpan.FromMinutes(2), registry.IdleFor("alice"));
    }

    [Fact]
    public void AnUnseenUserIsIdleSinceGatewayStartNotSinceForever()
    {
        var clock = new FakeClock();
        var registry = new ConnectionRegistry(clock);

        Assert.Equal(TimeSpan.Zero, registry.IdleFor("never-connected"));

        clock.Advance(TimeSpan.FromMinutes(30));

        Assert.Equal(TimeSpan.FromMinutes(30), registry.IdleFor("never-connected"));
        Assert.Equal(registry.StartedAt, registry.LastActivity("never-connected"));
    }

    [Fact]
    public async Task ConcurrentOpensAndClosesBalance()
    {
        var registry = new ConnectionRegistry(TimeProvider.System);
        const int workers = 16;
        const int rounds = 500;
        var kept = new System.Collections.Concurrent.ConcurrentBag<OpenConnection>();

        await Task.WhenAll(Enumerable.Range(0, workers).Select(worker => Task.Run(() =>
        {
            var user = $"user-{worker % 4}";
            for (var i = 0; i < rounds; i++)
            {
                var connection = registry.Open(user, "/ws");
                _ = registry.Count(user);
                _ = registry.IdleFor(user);
                _ = registry.Connections(user);
                if (i % 10 == 0)
                {
                    kept.Add(connection);
                }
                else
                {
                    Assert.NotNull(registry.Close(connection));
                }
            }
        })));

        Assert.Equal(workers * (rounds / 10), kept.Count);
        Assert.Equal(kept.Count, registry.Connections().Count);
        Assert.Equal(kept.Count, Enumerable.Range(0, 4).Sum(i => registry.Count($"user-{i}")));
        Assert.Equal(kept.Count, kept.Select(c => c.Id).Distinct().Count());

        foreach (var connection in kept)
        {
            Assert.NotNull(registry.Close(connection));
        }
        Assert.Empty(registry.Connections());
        Assert.All(Enumerable.Range(0, 4), i => Assert.NotNull(registry.IdleFor($"user-{i}")));
    }
}
