using System.Net.Sockets;
using System.Text.Json;
using System.Text.RegularExpressions;
using Docker.DotNet.Models;

namespace AxnTerm.Gateway;

/// <summary>Which network a session host is put on.</summary>
public enum SessionHostNetworkMode
{
    /// <summary>Every session host joins SESSION_HOST_NETWORK (the default).</summary>
    Shared,

    /// <summary>Each user's session host gets a network of its own that
    /// only that container and the gateway are attached to.</summary>
    PerUser,
}

/// <summary>
/// Network placement of session hosts, parsed from the gateway env (pure —
/// the engine calls are in SessionHostContainerService).
/// </summary>
public static class SessionHostNetworking
{
    /// <summary>Env var: <c>shared</c> (default) or <c>per-user</c>.</summary>
    public const string ModeSetting = "SESSION_HOST_NETWORK_MODE";

    /// <summary>Env var: name or id of the gateway's own container; the
    /// container hostname (its short id unless overridden) when unset.</summary>
    public const string GatewayContainerSetting = "SESSION_HOST_GATEWAY_CONTAINER";

    /// <summary>netavark option that blocks traffic between the networks carrying it.</summary>
    public const string PodmanIsolateOption = "isolate";

    private static readonly Regex SemVer = new(@"^\d+\.\d+\.\d+", RegexOptions.CultureInvariant);

    /// <summary>Unset/blank or "shared" → <see cref="SessionHostNetworkMode.Shared"/>;
    /// "per-user" → <see cref="SessionHostNetworkMode.PerUser"/>. Anything else refuses to start.</summary>
    public static SessionHostNetworkMode ParseMode(string? raw)
    {
        var value = raw?.Trim().ToLowerInvariant();
        return value switch
        {
            null or "" or "shared" => SessionHostNetworkMode.Shared,
            "per-user" => SessionHostNetworkMode.PerUser,
            _ => throw new InvalidOperationException(
                $"{ModeSetting} must be 'shared' or 'per-user' (got '{raw}')"),
        };
    }

    /// <summary>
    /// The network of one user's session host in per-user mode: the
    /// container name plus "-net". The container name already carries the
    /// stack's prefix and the user id, so two users (or two stacks with
    /// different prefixes) never share one.
    /// </summary>
    public static string UserNetworkName(string containerName) => $"{containerName}-net";

    /// <summary>The network a session host container is created on.</summary>
    public static string NetworkFor(SessionHostNetworkMode mode, string sharedNetwork, string containerName) =>
        mode == SessionHostNetworkMode.PerUser ? UserNetworkName(containerName) : sharedNetwork;

    /// <summary>
    /// What the gateway asks the engine for to find itself: the configured
    /// name/id, else the container hostname — docker and podman both set it
    /// to the container's short id unless compose overrides `hostname:`.
    /// </summary>
    public static string GatewayContainerRef(string? configured, string? hostname)
    {
        if (!string.IsNullOrWhiteSpace(configured))
        {
            return configured.Trim();
        }
        if (!string.IsNullOrWhiteSpace(hostname))
        {
            return hostname.Trim();
        }
        throw new InvalidOperationException(
            $"{ModeSetting}=per-user: the gateway cannot tell which container it runs in — set {GatewayContainerSetting} to its container name or id");
    }

    /// <summary>
    /// Engine query for the idle reaper. Shared mode keeps today's filter
    /// (owner label + the shared network). In per-user mode there is no
    /// common network to filter on: the label alone selects candidates and
    /// the caller's name check (prefix + user id, which also names the
    /// network) keeps other stacks' containers out.
    /// </summary>
    public static ContainersListParameters RunningHostsQuery(
        SessionHostNetworkMode mode, string sharedNetwork, string userLabel)
    {
        var filters = new Dictionary<string, IDictionary<string, bool>>
        {
            ["label"] = new Dictionary<string, bool> { [userLabel] = true },
        };
        if (mode == SessionHostNetworkMode.Shared)
        {
            filters["network"] = new Dictionary<string, bool> { [sharedNetwork] = true };
        }
        // All = false (the default): running containers only.
        return new ContainersListParameters { Filters = filters };
    }

    /// <summary>
    /// A user's network on a docker engine: a plain bridge with egress.
    /// Docker never forwards between two user-defined bridges, so nothing
    /// else is needed to keep tenants apart.
    /// </summary>
    public static NetworksCreateParameters DockerCreateParameters(string network, string userLabel, string userId) => new()
    {
        Name = network,
        Driver = "bridge",
        CheckDuplicate = true,
        Internal = false,
        Labels = new Dictionary<string, string> { [userLabel] = userId },
    };

    /// <summary>True when the engine behind the API is podman.</summary>
    public static bool IsPodman(VersionResponse? version) =>
        version?.Components?.Any(c => c.Name?.Contains("podman", StringComparison.OrdinalIgnoreCase) == true) == true;

    /// <summary>
    /// A user's network on podman. netavark forwards between bridge
    /// networks unless they carry `isolate`, and podman's docker-compatible
    /// create endpoint drops that option — so the network is created
    /// through podman's own API. Returns the request path and JSON body.
    /// </summary>
    public static (string Path, string Body) PodmanCreateRequest(
        string? engineVersion, string network, string userLabel, string userId)
    {
        var match = SemVer.Match(engineVersion ?? "");
        var version = match.Success ? match.Value : "4.0.0";
        var body = JsonSerializer.Serialize(new Dictionary<string, object>
        {
            ["name"] = network,
            ["driver"] = "bridge",
            ["internal"] = false,
            ["dns_enabled"] = true,
            ["labels"] = new Dictionary<string, string> { [userLabel] = userId },
            ["options"] = new Dictionary<string, string> { [PodmanIsolateOption] = "true" },
        });
        return ($"/v{version}/libpod/networks/create", body);
    }

    /// <summary>
    /// Plain HTTP client for the engine API at DOCKER_HOST (unix://, tcp://,
    /// http://; the default docker socket when unset) — for the one podman
    /// call Docker.DotNet has no method for.
    /// </summary>
    public static HttpClient CreateEngineHttpClient(string? dockerHost)
    {
        var target = string.IsNullOrWhiteSpace(dockerHost) ? "unix:///var/run/docker.sock" : dockerHost.Trim();
        var uri = new Uri(target);
        if (uri.Scheme == "unix")
        {
            var socketPath = uri.AbsolutePath;
            var handler = new SocketsHttpHandler
            {
                ConnectCallback = async (_, cancellationToken) =>
                {
                    var socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
                    try
                    {
                        await socket.ConnectAsync(new UnixDomainSocketEndPoint(socketPath), cancellationToken);
                        return new NetworkStream(socket, ownsSocket: true);
                    }
                    catch
                    {
                        socket.Dispose();
                        throw;
                    }
                },
            };
            return new HttpClient(handler) { BaseAddress = new Uri("http://localhost") };
        }

        var scheme = uri.Scheme == "https" ? "https" : "http";
        return new HttpClient { BaseAddress = new Uri($"{scheme}://{uri.Authority}") };
    }
}
