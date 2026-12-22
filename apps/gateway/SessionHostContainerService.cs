using Docker.DotNet;
using Docker.DotNet.Models;
using System.Collections.Concurrent;
using System.Net;
using System.Text;

namespace AxnTerm.Gateway;

/// <summary>What <see cref="SessionHostContainerService.PlanSessionHost"/> derives from a user.</summary>
public sealed record SessionHostPlan(
    IReadOnlyList<string> Volumes, IList<string> Binds, IList<string> Env, string? UserDataDir, bool NixManaged);

public sealed class SessionHostContainerService : ISessionHostContainers, IDisposable
{
    private readonly DockerClient _docker;
    private readonly ILogger<SessionHostContainerService> _logger;
    private readonly string _image;
    private readonly string _network;
    private readonly string _prefix;
    private readonly int _hostPort;
    private readonly string? _dataMount;
    private readonly string _puid;
    private readonly string _pgid;
    private readonly string _defaultPtyCwd;
    private readonly string _home;
    private readonly string _stateDir;
    private readonly bool _nixEnabled;
    private readonly UserCapabilities _caps;
    private readonly string? _runtime;
    private readonly bool _privileged;
    private readonly bool _dind;
    private readonly string _user;
    private readonly bool _hardening;
    private readonly string _hostname;
    private readonly string? _homeVolumePrefix;
    private readonly string? _nixVolumePrefix;
    private readonly string? _nixFlake;
    private readonly long _memory;
    private readonly long? _pidsLimit;
    private readonly long _nanoCpus;
    private readonly UserLocks _spawnLocks;
    private readonly SessionHostNetworkMode _networkMode;
    private readonly string? _dockerHost;
    private readonly string? _gatewayContainerRef;
    /// <summary>Per-user networks this process has attached the gateway to.</summary>
    private readonly ConcurrentDictionary<string, bool> _attachedNetworks = new(StringComparer.Ordinal);
    /// <summary>Full id of the gateway's own container (per-user mode, set by InitializeAsync).</summary>
    private volatile string? _gatewayContainerId;
    private bool _podman;
    private string? _engineVersion;
    private HttpClient? _engineHttp;

    /// <summary>Label naming the owner on session hosts, helpers and volumes.</summary>
    private const string UserLabel = "axn-term-user";

    /// <summary>Seconds between SIGTERM and SIGKILL when an idle host is stopped.</summary>
    private const uint StopGraceSeconds = 10;

    public SessionHostContainerService(
        UserCapabilities caps, UserLocks spawnLocks, IConfiguration configuration, ILogger<SessionHostContainerService> logger)
    {
        _logger = logger;
        _spawnLocks = spawnLocks;
        _image = configuration["SESSION_HOST_IMAGE"] ?? "axn-term-host";
        _network = configuration["SESSION_HOST_NETWORK"] ?? "axn-term_default";
        _prefix = configuration["SESSION_HOST_PREFIX"] ?? "axn-term-host";
        // SESSION_HOST_NETWORK_MODE=per-user gives every user's session host
        // a network of its own, shared only with the gateway — see
        // SessionHostNetworking. The gateway has to attach itself to each of
        // them, so it must know its own container.
        _networkMode = SessionHostNetworking.ParseMode(configuration[SessionHostNetworking.ModeSetting]);
        if (_networkMode == SessionHostNetworkMode.PerUser)
        {
            _gatewayContainerRef = SessionHostNetworking.GatewayContainerRef(
                configuration[SessionHostNetworking.GatewayContainerSetting],
                configuration["HOSTNAME"] ?? Environment.MachineName);
        }
        _hostPort = int.TryParse(configuration["SESSION_HOST_PORT"], out var p) ? p : 7682;
        _dataMount = configuration["DATA_MOUNT"];
        _puid = configuration["PUID"] ?? "1000";
        _pgid = configuration["PGID"] ?? "1000";
        _defaultPtyCwd = configuration["PTY_CWD"] ?? "/tmp";
        _home = configuration["SESSION_HOST_HOME"] ?? _defaultPtyCwd;
        _stateDir = configuration["AXN_STATE_DIR"] ?? "/tmp/axn-term";
        _nixEnabled = configuration["AXN_USER_NIX_ENABLED"] is "1" or "true";
        _caps = caps;
        // SESSION_HOST_RUNTIME picks the OCI runtime for session hosts, e.g.
        // "kata" to run each session in its own KVM-backed VM so users can
        // run dockerd inside without privileges on the host.
        _runtime = string.IsNullOrWhiteSpace(configuration["SESSION_HOST_RUNTIME"])
            ? null
            : configuration["SESSION_HOST_RUNTIME"];
        // SESSION_HOST_PRIVILEGED grants full capabilities inside the session
        // host — safe under a VM runtime like kata where the guest kernel is
        // the isolation boundary; required for dockerd inside the session.
        _privileged = configuration["SESSION_HOST_PRIVILEGED"] == "1"
            || configuration["SESSION_HOST_PRIVILEGED"]?.Equals("true", StringComparison.OrdinalIgnoreCase) == true;
        // SESSION_HOST_DIND=1 enables docker-in-session: full capabilities
        // and unconfined seccomp inside the session host plus ip_forward —
        // everything an inner dockerd needs. Under kata this is the correct
        // form (HostConfig.Privileged tries to pass host devices into the
        // VM and fails).
        _dind = configuration["SESSION_HOST_DIND"] == "1"
            || configuration["SESSION_HOST_DIND"]?.Equals("true", StringComparison.OrdinalIgnoreCase) == true;
        // SESSION_HOST_USER overrides the container user (default PUID:PGID).
        // Docker-in-session typically wants "0:0" so dockerd can run.
        _user = string.IsNullOrWhiteSpace(configuration["SESSION_HOST_USER"])
            ? $"{_puid}:{_pgid}"
            : configuration["SESSION_HOST_USER"]!;
        // DIND and PRIVILEGED put the user on (near-)root terms with the
        // kernel the host runs on — refused unless that kernel is a kata
        // guest; a root session host on the host kernel is warned about.
        // See SessionHostResources.ValidateIsolation.
        var isolationWarning = SessionHostResources.ValidateIsolation(
            _dind,
            _privileged,
            _runtime,
            configuration["SESSION_HOST_ALLOW_UNSAFE_RUNC"] == "1",
            _user);
        if (isolationWarning is not null)
        {
            _logger.LogWarning("UNSAFE session host isolation: {Warning}", isolationWarning);
        }
        // SESSION_HOST_HARDENING=1 turns on no-new-privileges and the
        // reduced capability set of non-DIND, non-privileged session hosts
        // (SessionHostResources.Security). Off by default: images that rely
        // on setuid binaries such as sudo stop working with it.
        _hardening = SessionHostResources.ParseHardening(configuration[SessionHostResources.HardeningSetting]);
        // SESSION_HOST_HOSTNAME sets the session host's hostname — it's what
        // the shell prompt shows (user@hostname). Default keeps the familiar
        // "axn-machine" instead of a raw container id.
        _hostname = string.IsNullOrWhiteSpace(configuration["SESSION_HOST_HOSTNAME"])
            ? "axn-machine"
            : configuration["SESSION_HOST_HOSTNAME"]!;
        // SESSION_HOST_HOME_VOLUME enables a persistent per-user home: a
        // named docker volume "<prefix>-<user>" mounted at /home/<user>,
        // created on demand. Everything under $HOME survives session-host
        // recreation — userland installs (nix, mise, ~/.local, dotfiles)
        // persist; system-level changes remain ephemeral.
        _homeVolumePrefix = string.IsNullOrWhiteSpace(configuration["SESSION_HOST_HOME_VOLUME"])
            ? null
            : configuration["SESSION_HOST_HOME_VOLUME"]!;
        // SESSION_HOST_NIX_VOLUME enables a persistent per-user nix store:
        // a named docker volume "<prefix>-<user>" mounted at /nix, created
        // on demand and seeded from the image. Each user's store is private
        // and survives session-host recreation.
        _nixVolumePrefix = string.IsNullOrWhiteSpace(configuration["SESSION_HOST_NIX_VOLUME"])
            ? null
            : configuration["SESSION_HOST_NIX_VOLUME"]!;
        // AXN_NIX_FLAKE is a deployment-wide default home-manager flake ref
        // applied on session-host spawn; a user's own nix-flake file (see
        // entrypoint) takes precedence.
        _nixFlake = string.IsNullOrWhiteSpace(configuration["AXN_NIX_FLAKE"])
            ? null
            : configuration["AXN_NIX_FLAKE"]!;

        // Per-container limits so one session can't starve the box:
        // SESSION_HOST_MEMORY (docker size, default 4g), SESSION_HOST_PIDS
        // (default 4096), SESSION_HOST_CPUS (default 2); "0" lifts a limit.
        _memory = SessionHostResources.ParseMemory(configuration["SESSION_HOST_MEMORY"]);
        _pidsLimit = SessionHostResources.ParsePids(configuration["SESSION_HOST_PIDS"]);
        _nanoCpus = SessionHostResources.ParseNanoCpus(configuration["SESSION_HOST_CPUS"]);

        var dockerHost = configuration["DOCKER_HOST"];
        _dockerHost = dockerHost;
        _docker = string.IsNullOrWhiteSpace(dockerHost)
            ? new DockerClientConfiguration().CreateClient()
            : new DockerClientConfiguration(new Uri(dockerHost)).CreateClient();
    }

    public SessionHostNetworkMode NetworkMode => _networkMode;

    /// <summary>The network <paramref name="userId"/>'s session host is created on.</summary>
    public string NetworkName(string userId) =>
        SessionHostNetworking.NetworkFor(_networkMode, _network, ContainerName(userId));

    /// <summary>
    /// Startup check for per-user networks (a no-op in shared mode): finds
    /// the gateway's own container and what engine it is talking to. Throws
    /// with the reason when either fails, so the gateway refuses to start
    /// instead of failing every connect later.
    /// </summary>
    public async Task InitializeAsync(CancellationToken cancellationToken = default)
    {
        if (_networkMode != SessionHostNetworkMode.PerUser || _gatewayContainerId is not null)
        {
            return;
        }

        var self = _gatewayContainerRef!;
        ContainerInspectResponse inspect;
        // The engine (or the socket proxy in front of it) may come up a
        // moment after the gateway: retry connection failures briefly.
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                inspect = await _docker.Containers.InspectContainerAsync(self, cancellationToken);
                break;
            }
            catch (DockerApiException ex) when (ex.StatusCode == HttpStatusCode.NotFound)
            {
                throw new InvalidOperationException(
                    $"{SessionHostNetworking.ModeSetting}=per-user: the engine has no container '{self}', so the gateway cannot attach itself to the per-user networks. "
                    + $"Set {SessionHostNetworking.GatewayContainerSetting} to the gateway's container name or id "
                    + "(the default is the container hostname, which is the container id unless `hostname:` is overridden).");
            }
            catch (Exception ex) when (ex is not DockerApiException && ex is not OperationCanceledException && attempt < 10)
            {
                _logger.LogInformation("Container engine not reachable yet ({Error}); retrying", ex.Message);
                await Task.Delay(TimeSpan.FromSeconds(1), cancellationToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                throw new InvalidOperationException(
                    $"{SessionHostNetworking.ModeSetting}=per-user: could not look up the gateway's own container '{self}' ({ex.Message})", ex);
            }
        }

        try
        {
            var version = await _docker.System.GetVersionAsync(cancellationToken);
            _podman = SessionHostNetworking.IsPodman(version);
            _engineVersion = version.Version;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // Docker and podman need different create calls to end up with
            // networks that are closed to each other — never guess.
            throw new InvalidOperationException(
                $"{SessionHostNetworking.ModeSetting}=per-user: could not read the engine version (GET /version: {ex.Message}); "
                + "it decides how the per-user networks are created. Allow VERSION on the socket proxy.", ex);
        }

        _gatewayContainerId = inspect.ID;
        _logger.LogInformation(
            "Per-user session networks: gateway container {GatewayContainer}, engine {Engine} {EngineVersion}",
            inspect.Name?.TrimStart('/') ?? self, _podman ? "podman" : "docker", _engineVersion);
    }

    public async Task<SessionHostEndpoint> EnsureSessionHostAsync(SessionUser user, CancellationToken cancellationToken = default)
    {
        var userId = user.Id;
        // Serialize spawn per user: concurrent /ws connects (e.g. React
        // StrictMode double-mount, browser retry) must not race docker
        // create — the second caller waits and attaches to the host the
        // first one spawned. The idle reaper takes the same lock to stop a
        // container, so a host handed out here is never stopped mid-connect.
        using var gate = await _spawnLocks.AcquireAsync(userId, cancellationToken);
        var containerName = ContainerName(userId);
        _logger.LogInformation("Ensuring session host container {ContainerName} for user {UserId}", containerName, userId);

        var perUser = _networkMode == SessionHostNetworkMode.PerUser;
        var network = NetworkName(userId);
        // A network that had to be created now cannot be the one an
        // existing container was created on (containers reference networks
        // by id) — that container is replaced below.
        var networkCreated = perUser && await EnsureUserNetworkAsync(network, userId, cancellationToken);

        var existing = await TryStartExistingAsync(containerName, network, networkCreated, cancellationToken);
        var secret = existing.Secret;
        SessionHostOutcome outcome;
        if (secret is not null)
        {
            outcome = existing.Started ? SessionHostOutcome.Started : SessionHostOutcome.Reused;
            _logger.LogDebug("Session host container {ContainerName} already exists and is running", containerName);
        }
        else
        {
            outcome = existing.Removed ? SessionHostOutcome.Recreated : SessionHostOutcome.Created;
            secret = SessionHostSecret.Generate();
            await CreateAndStartAsync(containerName, user, network, secret, cancellationToken);
        }

        // Shared network: the container name resolves there. Per-user: the
        // gateway joins the user's network and uses the host's address on
        // it — name resolution on a network joined at runtime differs
        // between engines.
        var address = containerName;
        if (perUser)
        {
            await AttachGatewayAsync(network, cancellationToken);
            address = await AddressOnNetworkAsync(containerName, network, cancellationToken) ?? containerName;
        }

        var endpoint = new SessionHostEndpoint(address, _hostPort, secret, outcome);
        await WaitForAgentReadyAsync(endpoint, containerName, cancellationToken);
        return endpoint;
    }

    /// <summary>The container that hosts <paramref name="userId"/>'s sessions.</summary>
    public string ContainerName(string userId) => $"{_prefix}-{userId}";

    /// Removes the user's session host so the next /ws connect spawns a
    /// fresh one — "recreate my environment" (home/nix volumes persist).
    /// In per-user network mode the user's network goes with it.
    /// Returns false when there was no container to remove.
    public async Task<bool> RecreateSessionHostAsync(string userId, CancellationToken cancellationToken = default)
    {
        // Share the spawn gate so a recreate never races an in-flight spawn.
        using var gate = await _spawnLocks.AcquireAsync(userId, cancellationToken);
        var containerName = ContainerName(userId);
        bool removed;
        try
        {
            await _docker.Containers.RemoveContainerAsync(
                containerName,
                new ContainerRemoveParameters { Force = true },
                cancellationToken);
            _logger.LogInformation("Removed session host {ContainerName} on recreate request", containerName);
            removed = true;
        }
        catch (DockerApiException ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            // Nothing to remove — the next connect will spawn anyway.
            removed = false;
        }

        if (_networkMode == SessionHostNetworkMode.PerUser)
        {
            await RemoveUserNetworkAsync(NetworkName(userId), cancellationToken);
        }

        return removed;
    }

    /// <summary>
    /// Creates the user's network when the engine does not have it. True
    /// when it was created by this call.
    /// </summary>
    private async Task<bool> EnsureUserNetworkAsync(string network, string userId, CancellationToken cancellationToken)
    {
        await InitializeAsync(cancellationToken);
        try
        {
            await _docker.Networks.InspectNetworkAsync(network, cancellationToken);
            return false;
        }
        catch (DockerApiException ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            // fall through — create it
        }

        _logger.LogInformation("Creating network {Network} for user {UserId}", network, userId);
        // Whatever this process attached to under that name is gone.
        _attachedNetworks.TryRemove(network, out _);
        if (_podman)
        {
            var (path, body) = SessionHostNetworking.PodmanCreateRequest(_engineVersion, network, UserLabel, userId);
            _engineHttp ??= SessionHostNetworking.CreateEngineHttpClient(_dockerHost);
            using var content = new StringContent(body, Encoding.UTF8, "application/json");
            using var response = await _engineHttp.PostAsync(path, content, cancellationToken);
            if (!response.IsSuccessStatusCode)
            {
                var detail = await response.Content.ReadAsStringAsync(cancellationToken);
                throw new InvalidOperationException(
                    $"podman refused to create network {network} (POST {path}: {(int)response.StatusCode} {detail}). "
                    + "Per-user networks on podman need its own API (libpod) to set the isolate option; "
                    + "a docker socket proxy in front of podman does not pass it.");
            }
        }
        else
        {
            await _docker.Networks.CreateNetworkAsync(
                SessionHostNetworking.DockerCreateParameters(network, UserLabel, userId), cancellationToken);
        }

        return true;
    }

    /// <summary>
    /// Attaches the gateway's own container to a user's network, once per
    /// process and network: a recreated gateway container starts without
    /// any of them, a restarted one keeps what it had.
    /// </summary>
    private async Task AttachGatewayAsync(string network, CancellationToken cancellationToken)
    {
        if (_attachedNetworks.ContainsKey(network))
        {
            return;
        }

        var gateway = _gatewayContainerId!;
        var self = await _docker.Containers.InspectContainerAsync(gateway, cancellationToken);
        if (self.NetworkSettings?.Networks?.ContainsKey(network) != true)
        {
            await _docker.Networks.ConnectNetworkAsync(
                network, new NetworkConnectParameters { Container = gateway }, cancellationToken);
            _logger.LogInformation("Attached the gateway to network {Network}", network);
        }

        _attachedNetworks[network] = true;
    }

    /// <summary>The session host's address on <paramref name="network"/>; null when the engine reports none.</summary>
    private async Task<string?> AddressOnNetworkAsync(string containerName, string network, CancellationToken cancellationToken)
    {
        var inspect = await _docker.Containers.InspectContainerAsync(containerName, cancellationToken);
        if (inspect.NetworkSettings?.Networks is { } networks
            && networks.TryGetValue(network, out var endpoint)
            && !string.IsNullOrWhiteSpace(endpoint?.IPAddress))
        {
            return endpoint.IPAddress;
        }

        _logger.LogWarning(
            "Session host {ContainerName} has no address on {Network}; falling back to its name", containerName, network);
        return null;
    }

    /// <summary>
    /// Detaches the gateway from a user's network and removes it. Best
    /// effort: the container is already gone, and a network that stays is
    /// reused by the next spawn.
    /// </summary>
    private async Task RemoveUserNetworkAsync(string network, CancellationToken cancellationToken)
    {
        _attachedNetworks.TryRemove(network, out _);
        try
        {
            await InitializeAsync(cancellationToken);
            try
            {
                await _docker.Networks.DisconnectNetworkAsync(
                    network,
                    new NetworkDisconnectParameters { Container = _gatewayContainerId, Force = true },
                    cancellationToken);
            }
            catch (DockerApiException ex)
            {
                // Not attached, or no such network — the delete below tells.
                _logger.LogDebug("Detaching the gateway from {Network}: {Error}", network, ex.Message);
            }

            await _docker.Networks.DeleteNetworkAsync(network, cancellationToken);
            _logger.LogInformation("Removed network {Network}", network);
        }
        catch (DockerApiException ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            // never created, or removed already
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Could not remove network {Network}", network);
        }
    }

    /// <summary>
    /// Running session hosts of this gateway: containers that carry the
    /// owner label and the name this gateway would give that owner — and,
    /// in shared network mode, are on its session network (another stack's
    /// hosts are on another network). In per-user mode there is no common
    /// network; the name (prefix + user id, which the network name is
    /// derived from as well) is what tells this stack's hosts apart. The
    /// data-dir helper containers share the label but have an engine-chosen
    /// name and no network.
    /// </summary>
    public async Task<IReadOnlyList<RunningSessionHost>> ListRunningAsync(CancellationToken cancellationToken)
    {
        var containers = await _docker.Containers.ListContainersAsync(
            SessionHostNetworking.RunningHostsQuery(_networkMode, _network, UserLabel),
            cancellationToken);

        var hosts = new List<RunningSessionHost>();
        foreach (var container in containers)
        {
            if (container.Labels is null
                || !container.Labels.TryGetValue(UserLabel, out var userId)
                || string.IsNullOrEmpty(userId))
            {
                continue;
            }
            var name = ContainerName(userId);
            if (container.Names?.Any(n => n.TrimStart('/') == name) == true)
            {
                hosts.Add(new RunningSessionHost(userId, name));
            }
        }
        return hosts;
    }

    /// <summary>
    /// Stops a session host and leaves the container and its volumes in
    /// place: with restart policy unless-stopped an explicitly stopped
    /// container stays down (also across engine restarts) until
    /// <see cref="TryStartExistingAsync"/> starts it on the next connect.
    /// The caller holds the user's spawn lock.
    /// </summary>
    public async Task<bool> StopAsync(string containerName, CancellationToken cancellationToken)
    {
        try
        {
            // false = it was already stopped (304).
            return await _docker.Containers.StopContainerAsync(
                containerName,
                new ContainerStopParameters { WaitBeforeKillSeconds = StopGraceSeconds },
                cancellationToken);
        }
        catch (DockerApiException ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            return false;
        }
    }

    /// <summary>
    /// Starts the user's existing session host and returns its secret, read
    /// back from the container env (survives gateway restarts). Null when
    /// there is none to reuse — including hosts created before the secret
    /// existed: those accept unauthenticated connections, so they are
    /// removed here and the caller recreates them (volumes persist).
    /// </summary>
    private async Task<(string? Secret, bool Started, bool Removed)> TryStartExistingAsync(
        string containerName, string network, bool networkCreated, CancellationToken cancellationToken)
    {
        ContainerInspectResponse inspect;
        try
        {
            inspect = await _docker.Containers.InspectContainerAsync(containerName, cancellationToken);
        }
        catch (DockerApiException ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            return (null, false, false);
        }

        // A host with the same name but on another network belongs to a
        // different stack (container names are global, networks are
        // project-scoped): it would stay unreachable from here while
        // hello-ing the old gateway forever — recreate it on ours. The same
        // happens after SESSION_HOST_NETWORK_MODE changed (the host is on
        // the shared network but belongs on its own, or the reverse) and
        // when a per-user network had to be created anew.
        if (networkCreated ||
            inspect.NetworkSettings?.Networks is null ||
            !inspect.NetworkSettings.Networks.ContainsKey(network))
        {
            _logger.LogWarning(
                "Session host {ContainerName} is not on network {Network}; recreating it",
                containerName, network);
            await _docker.Containers.RemoveContainerAsync(
                containerName,
                new ContainerRemoveParameters { Force = true },
                cancellationToken);
            return (null, false, true);
        }

        var secret = SessionHostSecret.FromEnv(inspect.Config?.Env);
        if (secret is null)
        {
            _logger.LogWarning("Session host {ContainerName} has no {EnvName}; recreating it", containerName, SessionHostSecret.EnvName);
            await _docker.Containers.RemoveContainerAsync(
                containerName,
                new ContainerRemoveParameters { Force = true },
                cancellationToken);
            return (null, false, true);
        }

        // Stopped: reaped for idleness, or down since an engine restart.
        var started = !inspect.State.Running;
        if (started)
        {
            await _docker.Containers.StartContainerAsync(
                containerName,
                new ContainerStartParameters(),
                cancellationToken);
            _logger.LogInformation("Started stopped session host {ContainerName}", containerName);
        }

        return (secret, started, false);
    }

    private async Task CreateAndStartAsync(
        string containerName, SessionUser user, string network, string secret, CancellationToken cancellationToken)
    {
        var userId = user.Id;
        var plan = PlanSessionHost(user, secret);
        // Docker would auto-create the volumes at start; we create them
        // explicitly so they carry the owner label for inspection/cleanup.
        foreach (var volumeName in plan.Volumes)
        {
            await EnsureVolumeAsync(volumeName, userId, cancellationToken);
        }

        if (plan.UserDataDir is not null)
        {
            await EnsureUserDataDirAsync(userId, plan.NixManaged, cancellationToken);
        }

        var createParams = BuildCreateParameters(containerName, userId, network, plan.Env, plan.Binds);

        _logger.LogInformation("Creating session host container {ContainerName} from image {Image}", containerName, _image);
        CreateContainerResponse response;
        try
        {
            response = await _docker.Containers.CreateContainerAsync(createParams, cancellationToken);
        }
        catch (DockerApiException ex)
        {
            _logger.LogError(ex, "Docker create failed for {ContainerName}: {StatusCode} {ResponseBody}", containerName, ex.StatusCode, ex.Message);
            throw;
        }

        _logger.LogInformation("Created session host container {ContainerId}", response.ID);

        try
        {
            await _docker.Containers.StartContainerAsync(
                response.ID,
                new ContainerStartParameters(),
                cancellationToken);
        }
        catch (DockerApiException ex)
        {
            _logger.LogError(ex, "Docker start failed for {ContainerName}: {StatusCode} {ResponseBody}", containerName, ex.StatusCode, ex.Message);
            throw;
        }
    }

    /// <summary>
    /// Everything of a session host that follows from who it is for: the
    /// named volumes to create, the binds and the environment. Ids
    /// (<see cref="SessionUser.Id"/>) name volumes and the data dir; the
    /// account (<see cref="SessionUser.Account"/>) names the in-container
    /// user and its home. No engine call.
    /// </summary>
    public SessionHostPlan PlanSessionHost(SessionUser user, string secret)
    {
        var userId = user.Id;
        var account = user.Account;
        var volumes = new List<string>();
        var binds = new List<string>();
        var nixManaged = false;
        // DATA_MOUNT is shared by all users; each container only ever sees
        // its own <DATA_MOUNT>/<user> subdirectory. Configured paths under
        // DATA_MOUNT (PTY_CWD, SESSION_HOST_HOME, AXN_STATE_DIR — compose
        // defaults them there) move into that subdirectory, so no two
        // hosts share a home, cwd or control.sock.
        var userDataDir = UserDataDir(_dataMount, userId);
        var ptyCwd = RebaseOntoUserDataDir(_defaultPtyCwd, _dataMount, userDataDir);
        var home = RebaseOntoUserDataDir(_home, _dataMount, userDataDir);
        var stateDir = RebaseOntoUserDataDir(_stateDir, _dataMount, userDataDir);

        if (_homeVolumePrefix is not null)
        {
            // Persistent home: a named volume per user id, mounted at the
            // account's /home/<account> (the same string unless ids come
            // from the token's sub).
            var volumeName = $"{_homeVolumePrefix}-{userId}";
            volumes.Add(volumeName);
            home = $"/home/{account}";
            // `Z` relabels the volume to this container's private SELinux
            // category on every create. Without it a recreated host (secret
            // rotation, POST /session/recreate) gets a new category and is
            // denied its own $HOME on SELinux podman; non-SELinux hosts
            // ignore the flag.
            binds.Add($"{volumeName}:{home}:Z");
            // With a real home the shell should land there unless DATA_MOUNT
            // overrides the cwd.
            ptyCwd = userDataDir ?? home;
        }

        if (_nixVolumePrefix is not null)
        {
            // Persistent nix store: a named volume per user at /nix. The
            // entrypoint seeds an empty volume from the image's nix seed
            // and hands ownership to the session user.
            var volumeName = $"{_nixVolumePrefix}-{userId}";
            volumes.Add(volumeName);
            binds.Add($"{volumeName}:/nix:Z");
        }

        if (userDataDir is not null)
        {
            // Mount only the user's own data directory, at the same path so
            // shell paths are familiar. It is pre-created with the session
            // user as owner below — docker would create it root-owned, and
            // a non-root session host (the compose default) could not write it.
            binds.Add($"{userDataDir}:{userDataDir}");
            ptyCwd = userDataDir;

            // Per-user nix config: the user's own writable nix dir mounted at
            // ~/.config/nix when entitled + AXN_USER_NIX_ENABLED is on.
            if (_nixEnabled && _caps.NixManaged(userId))
            {
                var nixDir = Path.Combine(userDataDir, "nix");
                binds.Add($"{nixDir}:/home/{account}/.config/nix");
                nixManaged = true;
            }
        }

        var env = new List<string>
        {
            $"SESSION_HOST_PORT={_hostPort}",
            // The in-container account: what the entrypoint creates and
            // the shell runs as.
            $"USER={account}",
            $"LOGNAME={account}",
            $"KEYCLOAK_USERNAME={account}",
            $"PUID={_puid}",
            $"PGID={_pgid}",
            "TERM=xterm-256color",
            "PTY_CMD=/bin/bash",
            "PTY_ARGS=",
            $"PTY_CWD={ptyCwd}",
            $"HOME={home}",
            $"AXN_STATE_DIR={stateDir}",
            $"{SessionHostSecret.EnvName}={secret}",
        };
        if (userDataDir is not null)
        {
            env.Add($"AXN_USER_DATA_DIR={userDataDir}");
        }

        if (nixManaged)
        {
            env.Add("AXN_USER_NIX_MANAGED=1");
        }

        if (_nixFlake is not null)
        {
            env.Add($"AXN_NIX_FLAKE={_nixFlake}");
        }

        return new SessionHostPlan(volumes, binds, env, userDataDir, nixManaged);
    }

    /// <summary>
    /// What the engine is asked to create for a session host: the image,
    /// identity, limits and isolation settings from the gateway env, on
    /// <paramref name="network"/> (the shared network, or the user's own).
    /// No engine call — the unit tests assert on the result.
    /// </summary>
    public CreateContainerParameters BuildCreateParameters(
        string containerName, string userId, string network, IList<string> env, IList<string> binds)
    {
        var security = SessionHostResources.Security(_dind, _privileged, _hardening, _user);
        return new CreateContainerParameters
        {
            Image = _image,
            Name = containerName,
            Hostname = _hostname,
            User = _user,
            Labels = new Dictionary<string, string> { [UserLabel] = userId },
            ExposedPorts = new Dictionary<string, EmptyStruct>
            {
                [$"{_hostPort}/tcp"] = default,
            },
            Env = env,
            WorkingDir = "/app",
            HostConfig = new HostConfig
            {
                NetworkMode = network,
                RestartPolicy = new RestartPolicy { Name = RestartPolicyKind.UnlessStopped },
                Binds = binds,
                Runtime = _runtime,
                Privileged = _privileged,
                // tini as PID 1: reaps zombies left by PTY shells and exec
                // children and forwards signals.
                Init = true,
                Memory = _memory,
                PidsLimit = _pidsLimit,
                NanoCPUs = _nanoCpus,
                CapAdd = security.CapAdd,
                CapDrop = security.CapDrop,
                SecurityOpt = security.SecurityOpt,
                Sysctls = security.Sysctls,
            },
        };
    }

    /// <summary>
    /// Creates &lt;DATA_MOUNT&gt;/&lt;userId&gt; (and its nix/ subdir) owned by the
    /// session user, via a short-lived root helper container from the
    /// session-host image: the gateway does not mount DATA_MOUNT itself.
    /// The helper sees all of DATA_MOUNT but only runs the fixed script
    /// below, without network; existing entries are left untouched, and a
    /// symlink the user planted at nix/ is never followed. A failure is
    /// logged, not fatal — docker then creates the dir root-owned and a
    /// root-mode entrypoint still hands it over.
    /// </summary>
    private async Task EnsureUserDataDirAsync(string userId, bool withNix, CancellationToken cancellationToken)
    {
        const string script = """
            d="/data/$1"
            if [ ! -e "$d" ] && [ ! -L "$d" ]; then
                mkdir "$d" && chown "$2" "$d" || exit 1
            fi
            if [ "$3" = 1 ] && [ -d "$d" ] && [ ! -L "$d" ] \
                && [ ! -e "$d/nix" ] && [ ! -L "$d/nix" ]; then
                mkdir "$d/nix" && chown "$2" "$d/nix" || exit 1
            fi
            """;
        var owner = DataDirOwner(_user, _puid, _pgid);
        var dataMountRoot = _dataMount!.TrimEnd('/');
        string? helperId = null;
        try
        {
            var created = await _docker.Containers.CreateContainerAsync(
                new CreateContainerParameters
                {
                    Image = _image,
                    User = "0:0",
                    Entrypoint = new List<string> { "/bin/sh", "-c", script, "sh", userId, owner, withNix ? "1" : "0" },
                    Labels = new Dictionary<string, string> { [UserLabel] = userId },
                    HostConfig = new HostConfig
                    {
                        NetworkMode = "none",
                        Binds = new List<string> { $"{(dataMountRoot.Length == 0 ? "/" : dataMountRoot)}:/data" },
                    },
                },
                cancellationToken);
            helperId = created.ID;
            await _docker.Containers.StartContainerAsync(helperId, new ContainerStartParameters(), cancellationToken);
            var result = await _docker.Containers.WaitContainerAsync(helperId, cancellationToken);
            if (result.StatusCode != 0)
            {
                _logger.LogWarning("Preparing the data dir for {UserId} exited with {StatusCode}", userId, result.StatusCode);
            }
        }
        catch (DockerApiException ex)
        {
            _logger.LogWarning(ex, "Could not prepare the data dir for {UserId}", userId);
        }
        finally
        {
            if (helperId is not null)
            {
                try
                {
                    await _docker.Containers.RemoveContainerAsync(
                        helperId,
                        new ContainerRemoveParameters { Force = true },
                        CancellationToken.None);
                }
                catch (DockerApiException ex)
                {
                    _logger.LogWarning(ex, "Could not remove data dir helper {ContainerId}", helperId);
                }
            }
        }
    }

    /// <summary>
    /// Owner ("uid:gid") for a user's data dir: the session host's numeric
    /// non-root SESSION_HOST_USER when set, else PUID:PGID — which is also
    /// the uid the entrypoint pins the session account to in root mode.
    /// </summary>
    public static string DataDirOwner(string sessionHostUser, string puid, string pgid)
    {
        var parts = sessionHostUser.Split(':');
        var numeric = parts.Length is 1 or 2 && parts.All(p => p.Length > 0 && p.All(char.IsAsciiDigit));
        if (numeric && parts[0] != "0")
        {
            return parts.Length == 2 ? sessionHostUser : $"{parts[0]}:{pgid}";
        }

        return $"{puid}:{pgid}";
    }

    private async Task EnsureVolumeAsync(string name, string userId, CancellationToken cancellationToken)
    {
        try
        {
            await _docker.Volumes.InspectAsync(name, cancellationToken);
            return;
        }
        catch (DockerApiException ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            // fall through — create it
        }

        _logger.LogInformation("Creating volume {VolumeName} for user {UserId}", name, userId);
        await _docker.Volumes.CreateAsync(
            new VolumesCreateParameters
            {
                Name = name,
                Labels = new Dictionary<string, string> { [UserLabel] = userId },
            },
            cancellationToken);
    }

    private async Task WaitForAgentReadyAsync(SessionHostEndpoint endpoint, string containerName, CancellationToken cancellationToken)
    {
        // Generous bound: a kata VM cold boot plus entrypoint work (nix seed
        // copy on first spawn) can take tens of seconds.
        var timeout = TimeSpan.FromSeconds(60);
        var poll = TimeSpan.FromMilliseconds(250);
        var deadline = DateTime.UtcNow + timeout;

        using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(1) };
        while (DateTime.UtcNow < deadline)
        {
            try
            {
                // The host answers 401 to anything without its secret.
                using var request = new HttpRequestMessage(HttpMethod.Get, $"http://{endpoint.Host}:{endpoint.Port}/");
                request.Headers.Add(SessionHostSecret.HeaderName, endpoint.Secret);
                using var response = await http.SendAsync(request, cancellationToken);
                if (response.StatusCode == HttpStatusCode.OK)
                {
                    return;
                }
            }
            catch (Exception ex)
            {
                _logger.LogTrace(ex, "Agent {ContainerName} not ready yet", containerName);
            }

            await Task.Delay(poll, cancellationToken);
        }

        throw new InvalidOperationException($"Session host container {containerName} did not become ready in time");
    }

    public void Dispose()
    {
        _docker.Dispose();
        _engineHttp?.Dispose();
    }

    /// <summary>
    /// The user's own directory under DATA_MOUNT ("&lt;DATA_MOUNT&gt;/&lt;userId&gt;"),
    /// or null when no DATA_MOUNT is configured. Only this directory is
    /// bind-mounted into the user's session host — never DATA_MOUNT itself.
    /// userId comes from <see cref="UserIdentity.ToUserId"/>, so it is a
    /// single safe path segment.
    /// </summary>
    public static string? UserDataDir(string? dataMount, string userId)
    {
        if (string.IsNullOrWhiteSpace(dataMount))
        {
            return null;
        }

        return $"{dataMount.TrimEnd('/')}/{userId}";
    }

    /// <summary>
    /// Moves a configured path that lies in DATA_MOUNT (the mount itself or
    /// anything below it) to the same place inside the user's data dir —
    /// DATA_MOUNT itself is not mounted into session hosts. Other paths are
    /// container-local already and stay as they are.
    /// </summary>
    public static string RebaseOntoUserDataDir(string path, string? dataMount, string? userDataDir)
    {
        if (string.IsNullOrWhiteSpace(dataMount) || userDataDir is null)
        {
            return path;
        }

        var root = dataMount.TrimEnd('/');
        var trimmed = path.TrimEnd('/');
        if (trimmed == root)
        {
            return userDataDir;
        }

        return path.StartsWith(root + "/", StringComparison.Ordinal)
            ? userDataDir + path[root.Length..]
            : path;
    }
}
