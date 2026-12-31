using Ramphastos.Core;

namespace AxnTerm.SessionHost;

/// <summary>
/// Per-connection terminal geometry with smallest-wins semantics
/// (tmux-style): a shared PTY is resized to the smallest viewport across
/// live connections. When the smallest device disconnects its viewport
/// leaves the set and the PTY grows back to the next-smallest.
/// </summary>
public sealed class ViewportSizer
{
    private readonly Dictionary<string, (int cols, int rows)> _viewports = new();

    /// <summary>The connection gave up its claim; callers re-fit PTYs after.</summary>
    public bool Remove(string connectionId) => _viewports.Remove(connectionId);

    /// <summary>The smallest columns and rows of all viewports; the current
    /// size where none claims any.</summary>
    public static (int cols, int rows) Fit(
        (int cols, int rows) current, IReadOnlyCollection<(int cols, int rows)> viewports) => (
        viewports.Where(v => v.cols > 0).Select(v => v.cols).DefaultIfEmpty(current.cols).Min(),
        viewports.Where(v => v.rows > 0).Select(v => v.rows).DefaultIfEmpty(current.rows).Min());

    /// <summary>Record the invoking connection's viewport (when cols/rows
    /// are given), compute the smallest-wins geometry and apply it to the
    /// PTY and its projection. Returns the effective size.</summary>
    public (int cols, int rows) Apply(
        PtySession pty, IDictionary<string, RemotePtyInfo> infos,
        int? cols = null, int? rows = null)
    {
        if (cols.HasValue && rows.HasValue && ConnectionContext.Current is { } conn)
        {
            _viewports[conn.Id] = (cols.Value, rows.Value);
        }

        var (ec, er) = Fit((pty.Cols, pty.Rows), _viewports.Values);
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
