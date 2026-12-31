using Microsoft.AspNetCore.SignalR;

namespace AxnTerm.Host;

/// <summary>
/// Ties <c>/remote</c> connections to the device that said hello on them. The
/// hello hook gets only the message, so this filter provides its connection.
/// </summary>
public sealed class RemoteConnections : IHubFilter
{
    // Boxed and emptied after the call: session loops started by a hello
    // capture the execution context and would keep the connection alive.
    private static readonly AsyncLocal<Caller?> Current = new();

    private sealed class Caller
    {
        public HubCallerContext? Context;
    }

    /// <summary>Admits the connection whose hello is being authorized.</summary>
    public static bool Admit(DeviceAccess access, string? token)
    {
        if (Current.Value?.Context is not { } context
            || access.Admit(token, context.Abort) is not { } connection)
        {
            return false;
        }
        // A repeated hello replaces its registration; one as another device
        // adds to it — the connection ends when either is revoked.
        var key = (typeof(RemoteConnections), connection.DeviceId);
        (context.Items.TryGetValue(key, out var old) ? old as IDisposable : null)?.Dispose();
        context.Items[key] = connection;
        return true;
    }

    public async ValueTask<object?> InvokeMethodAsync(
        HubInvocationContext invocation, Func<HubInvocationContext, ValueTask<object?>> next)
    {
        var caller = new Caller { Context = invocation.Context };
        Current.Value = caller;
        try
        {
            return await next(invocation);
        }
        finally
        {
            caller.Context = null;
        }
    }

    public async Task OnDisconnectedAsync(
        HubLifetimeContext context, Exception? exception, Func<HubLifetimeContext, Exception?, Task> next)
    {
        foreach (var connection in context.Context.Items.Values.OfType<DeviceConnection>().ToArray())
        {
            connection.Dispose();
        }
        await next(context, exception);
    }
}
