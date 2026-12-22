using System.Text;
using System.Text.Json.Nodes;

namespace AxnTerm.Gateway;

/// <summary>A capability change could not be written to disk; nothing was changed.</summary>
public sealed class CapabilityStoreException(string message, Exception inner) : Exception(message, inner);

/// <summary>
/// Per-user capability/entitlement map, persisted as JSON in the gateway's
/// own state directory (<see cref="StateDir"/>). Today it carries only
/// `nixManaged` — whether the user's session host mounts a writable
/// ~/.config/nix — but the shape is meant to grow (resource overrides,
/// dind opt-in, …).
///
/// A change is in effect only once it is on disk: the new state is written
/// to a temp file and renamed over the old one, and a failed write throws
/// <see cref="CapabilityStoreException"/> and leaves memory and file as
/// they were — a grant never looks saved and then vanishes on restart.
/// </summary>
public sealed class UserCapabilities
{
    public const string FileName = "user-capabilities.json";

    private readonly string _file;
    private readonly ILogger? _logger;
    private readonly object _lock = new();
    private JsonObject _state = new();

    public UserCapabilities(string stateDir, ILogger<UserCapabilities>? logger = null)
    {
        _file = Path.Combine(stateDir, FileName);
        _logger = logger;
        Load();
    }

    /// <summary>
    /// The gateway's own state directory: Discovery:StateDir (the compose
    /// files mount a volume there — it also holds the server id), else
    /// AXN_STATE_DIR, else /tmp/axn-term. AXN_STATE_DIR alone is not
    /// enough in the compose stacks: it is the path session hosts use
    /// inside their containers, which the gateway container does not have.
    /// </summary>
    public static string StateDir(IConfiguration config) =>
        config["Discovery:StateDir"] ?? config["AXN_STATE_DIR"] ?? "/tmp/axn-term";

    /// <summary>Where the map is stored.</summary>
    public string FilePath => _file;

    public bool NixManaged(string userId)
    {
        lock (_lock)
        {
            return Read(userId)?["nixManaged"] is JsonValue value
                && value.TryGetValue<bool>(out var managed)
                && managed;
        }
    }

    public JsonObject Get(string userId)
    {
        lock (_lock)
        {
            return Read(userId)?.DeepClone() as JsonObject ?? new JsonObject();
        }
    }

    /// <exception cref="CapabilityStoreException">The change could not be saved; it is not in effect.</exception>
    public void SetNixManaged(string userId, bool managed)
    {
        lock (_lock)
        {
            // Change a copy and swap it in only after it reached the disk.
            var next = _state.DeepClone() as JsonObject ?? new JsonObject();
            EnsureUser(next, userId)["nixManaged"] = managed;
            Save(next);
            _state = next;
        }
    }

    public JsonObject All()
    {
        lock (_lock)
        {
            return _state.DeepClone() as JsonObject ?? new JsonObject();
        }
    }

    private JsonObject? Read(string userId) =>
        _state["users"]?[userId] as JsonObject;

    private static JsonObject EnsureUser(JsonObject state, string userId)
    {
        if (state["users"] is not JsonObject users)
        {
            users = new JsonObject();
            state["users"] = users;
        }
        if (users[userId] is not JsonObject entry)
        {
            entry = new JsonObject();
            users[userId] = entry;
        }
        return entry;
    }

    private void Load()
    {
        try
        {
            if (File.Exists(_file) &&
                JsonNode.Parse(File.ReadAllText(_file)) is JsonObject o)
            {
                _state = o;
            }
        }
        catch (Exception ex)
        {
            // corrupt or unreadable state — start empty rather than fail startup
            _logger?.LogWarning(ex, "Could not read user capabilities from {File}; starting without any", _file);
        }
    }

    /// <summary>
    /// Writes <paramref name="state"/> next to the target and renames it
    /// into place: a reader, a crash or a full disk never sees half a file,
    /// and the previous file stays until the new one is complete.
    /// </summary>
    private void Save(JsonObject state)
    {
        var directory = Path.GetDirectoryName(_file)!;
        var temp = Path.Combine(directory, $".{FileName}.{Guid.NewGuid():N}.tmp");
        try
        {
            Directory.CreateDirectory(directory);
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                stream.Write(Encoding.UTF8.GetBytes(state.ToJsonString()));
                stream.Flush(flushToDisk: true);
            }
            File.Move(temp, _file, overwrite: true);
        }
        catch (Exception ex)
        {
            try
            {
                File.Delete(temp);
            }
            catch
            {
                // nothing to clean up, or not allowed to
            }

            _logger?.LogError(ex, "Could not save user capabilities to {File}", _file);
            throw new CapabilityStoreException($"could not save user capabilities to {_file}: {ex.Message}", ex);
        }
    }
}

/// <summary>The admin capability endpoint's write, apart from routing and the admin check.</summary>
public static class CapabilityEndpoints
{
    public const string Route = "/admin/users/{userId}/capabilities";

    /// <summary>
    /// Applies a PUT body to <paramref name="userId"/> and answers with the
    /// stored capabilities. A change that could not be persisted answers
    /// 500 and writes no audit event — nothing changed.
    /// </summary>
    public static IResult Put(string userId, JsonObject body, UserCapabilities caps, AuditLog audit, AuditActor actor)
    {
        if (body["nixManaged"] is not null)
        {
            var nixManaged = body["nixManaged"]!.GetValue<bool>();
            try
            {
                caps.SetNixManaged(userId, nixManaged);
            }
            catch (CapabilityStoreException)
            {
                // Logged by the store, with the path and the cause.
                return Results.Json(
                    new { error = "the capability change could not be saved and was not applied" },
                    statusCode: StatusCodes.Status500InternalServerError);
            }

            audit.Write(new AuditEvent(AuditLog.AdminCapabilitiesChanged)
            {
                Endpoint = Route,
                Target = userId,
                Detail = $"nixManaged={(nixManaged ? "true" : "false")}",
            }.By(actor));
        }

        return Results.Json(caps.Get(userId));
    }
}
