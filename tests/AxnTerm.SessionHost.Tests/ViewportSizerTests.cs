using AxnTerm.SessionHost;

namespace AxnTerm.SessionHost.Tests;

/// <summary>The size of a PTY shared by several clients.</summary>
public sealed class ViewportSizerTests
{
    [Fact]
    public void The_smallest_viewport_wins() =>
        Assert.Equal((80, 30), ViewportSizer.Fit((120, 40), [(120, 30), (80, 40)]));

    [Fact]
    public void The_terminal_grows_when_the_smallest_client_leaves_or_enlarges() =>
        Assert.Equal((120, 40), ViewportSizer.Fit((80, 24), [(120, 40)]));

    [Fact]
    public void Without_a_viewport_the_size_stays()
    {
        Assert.Equal((80, 24), ViewportSizer.Fit((80, 24), []));
        Assert.Equal((80, 24), ViewportSizer.Fit((80, 24), [(0, 0)]));
    }
}
