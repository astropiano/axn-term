using Ramphastos.Core;

namespace AxnTerm.SessionHost;

/// <summary>
/// Terminal geometry with smallest-wins semantics (tmux-style): a shared PTY
/// is resized to the smallest viewport the live connections show it in. Each
/// connection claims a size per PTY — its panes differ in size. When the
/// smallest device disconnects or hides the terminal its claim goes and the
/// PTY grows back to the next-smallest.
/// </summary>
public sealed class ViewportSizer
{
    /// <summary>PTY id → connection id → size.</summary>
    private readonly Dictionary<string, Dictionary<string, (int cols, int rows)>> _viewports = new();

    /// <summary>The connection gave up all its claims; callers re-fit PTYs after.</summary>
    public bool Remove(string connectionId)
    {
        var removed = false;
        foreach (var claims in _viewports.Values)
        {
            removed |= claims.Remove(connectionId);
        }
        return removed;
    }

    /// <summary>The connection no longer shows this PTY; callers re-fit it after.</summary>
    public bool Remove(string connectionId, string ptyId) =>
        _viewports.TryGetValue(ptyId, out var claims) && claims.Remove(connectionId);

    /// <summary>The PTY is gone — a later one may reuse its id.</summary>
    public void Forget(string ptyId) => _viewports.Remove(ptyId);

    /// <summary>The smallest columns and rows of all viewports; the current
    /// size where none claims any.</summary>
    public static (int cols, int rows) Fit(
        (int cols, int rows) current, IReadOnlyCollection<(int cols, int rows)> viewports) => (
        viewports.Where(v => v.cols > 0).Select(v => v.cols).DefaultIfEmpty(current.cols).Min(),
        viewports.Where(v => v.rows > 0).Select(v => v.rows).DefaultIfEmpty(current.rows).Min());

    /// <summary>Record the invoking connection's viewport of this PTY (when
    /// cols/rows are given), compute the smallest-wins geometry and apply it
    /// to the PTY and its projection. Returns the effective size.</summary>
    public (int cols, int rows) Apply(
        PtySession pty, IDictionary<string, RemotePtyInfo> infos,
        int? cols = null, int? rows = null)
    {
        if (!_viewports.TryGetValue(pty.Id, out var claims))
        {
            _viewports[pty.Id] = claims = new();
        }
        if (cols.HasValue && rows.HasValue && ConnectionContext.Current is { } conn)
        {
            claims[conn.Id] = (cols.Value, rows.Value);
        }

        var (ec, er) = Fit((pty.Cols, pty.Rows), claims.Values);
        if (ec != pty.Cols || er != pty.Rows)
        {
            pty.Pty.Resize(ec, er);
            pty.Cols = ec;
            pty.Rows = er;
            if (infos.TryGetValue(pty.Id, out var info))
            {
                info.Cols = ec;
                info.Rows = er;
            }
        }
        return (ec, er);
    }
}
