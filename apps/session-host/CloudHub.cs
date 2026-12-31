using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.SignalR;
using Ramphastos.Core;
using Ramphastos.Protocol;
using Ramphastos.Server;

namespace AxnTerm.SessionHost;

/// <summary>
/// The Ramphastos endpoint (/ramphastos): the host's synced projection — clients
/// see the live PTY list and drive terminals over pty:&lt;id&gt; duplex streams
/// instead of per-terminal /ws sockets.
/// </summary>
public static class CloudHub
{
    public static IServiceCollection AddCloudHub(this IServiceCollection services)
    {
        services.AddRamphastos(
            sp => new AxnHostVm(
                sp.GetRequiredService<PtyHost>(),
                sp.GetRequiredService<ControlBroker>(),
                sp.GetRequiredService<ILogger<AxnHostVm>>()),
            opts => opts.ConfigureSession = session => ((AxnHostVm)session.Root).Attach(session));
        services.AddSingleton<ExecFilter>();
        services.Configure<HubOptions<RamphastosHub>>(o => o.AddFilter<ExecFilter>());
        return services;
    }

    /// <summary>
    /// Answers <c>/vm/exec</c> beside the session's queue. A Ramphastos session
    /// awaits each command before it takes the next message, keystrokes
    /// included, so a git or docker call would freeze every terminal.
    /// </summary>
    private sealed class ExecFilter(
        RamphastosConnectionHandler handler, IHubContext<RamphastosHub> hub, ILogger<ExecFilter> logger) : IHubFilter
    {
        public ValueTask<object?> InvokeMethodAsync(
            HubInvocationContext context, Func<HubInvocationContext, ValueTask<object?>> next)
        {
            // What this does not take — malformed, a viewer's, no session yet —
            // gets its answer from Ramphastos.
            if (context.HubMethodName == nameof(RamphastosHub.Send)
                && context.HubMethodArguments is [JsonObject envelope]
                && ParseExec(envelope) is var (id, call)
                && VmControlledBy(context.Context.ConnectionId) is { } vm)
            {
                var connectionId = context.Context.ConnectionId;
                vm.PostExec(call, result => ReplyAsync(connectionId, id, result));
                return ValueTask.FromResult<object?>(null);
            }
            return next(context);
        }

        private AxnHostVm? VmControlledBy(string connectionId) =>
            handler.Manager.Sessions.Select(s => s.Root).OfType<AxnHostVm>()
                .FirstOrDefault(vm => vm.IsController(connectionId));

        private async Task ReplyAsync(string connectionId, string id, Task<JsonObject> result)
        {
            JsonObject? value = null;
            ErrorBody? error = null;
            try
            {
                value = await result;
            }
            catch (Exception ex)
            {
                error = new ErrorBody { Code = ErrorCode.InvokeFailed, Message = ex.Message };
            }
            try
            {
                await hub.Clients.Client(connectionId).SendAsync(
                    "message", (object)new ResultMessage { Ref = id, Value = value, Error = error });
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "exec result for connection {ConnId} not sent", connectionId);
            }
        }

        private static (string Id, ExecCall Call)? ParseExec(JsonObject envelope)
        {
            try
            {
                if ((string?)envelope["type"] != MessageType.Invoke || (string?)envelope["path"] != "/vm/exec")
                {
                    return null;
                }
                var invoke = (InvokeMessage)MessageSerializer.Deserialize(envelope);
                JsonNode? Arg(int i) => i < invoke.Args?.Count ? invoke.Args[i] : null;
                return (invoke.Id, new ExecCall(
                    (string)Arg(0)!, Arg(1).Deserialize<string[]>(), (string?)Arg(2), (string?)Arg(3)));
            }
            catch (Exception ex) when (ex is JsonException or InvalidOperationException or ArgumentNullException)
            {
                return null;
            }
        }
    }
}

/// <summary>The arguments of <see cref="AxnHostVm.Exec"/>.</summary>
public sealed record ExecCall(string Id, string[]? Argv, string? Command, string? Cwd);
