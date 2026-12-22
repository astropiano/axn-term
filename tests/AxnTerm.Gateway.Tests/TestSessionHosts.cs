using AxnTerm.Gateway;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace AxnTerm.Gateway.Tests;

/// <summary>
/// Builds a <see cref="SessionHostContainerService"/> from in-memory
/// settings. The engine address points nowhere: the tests only use the
/// parts that never call the engine.
/// </summary>
internal static class TestSessionHosts
{
    public static SessionHostContainerService Create(params (string Key, string? Value)[] settings)
    {
        var values = new Dictionary<string, string?>
        {
            ["DOCKER_HOST"] = "tcp://127.0.0.1:1",
            ["HOSTNAME"] = "gateway-under-test",
        };
        foreach (var (key, value) in settings)
        {
            values[key] = value;
        }

        var config = new ConfigurationBuilder().AddInMemoryCollection(values).Build();
        var stateDir = Path.Combine(Path.GetTempPath(), "axn-gateway-tests-" + Guid.NewGuid().ToString("N"));
        return new SessionHostContainerService(
            new UserCapabilities(stateDir),
            new UserLocks(),
            config,
            NullLogger<SessionHostContainerService>.Instance);
    }
}
