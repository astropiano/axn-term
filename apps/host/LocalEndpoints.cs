using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;

namespace AxnTerm.Host;

/// <summary>
/// Every address this host is reachable on — the discovery document and
/// pair links advertise these, because the request that fetched them often
/// arrived via loopback (the desktop UI talks to its own sidecar) and a
/// link carrying 127.0.0.1 is dead on a phone.
/// </summary>
public static class LocalEndpoints
{
    /// <summary>(label, url) — label is "lan" | "tailnet" | "public", LAN first.</summary>
    public static List<(string Label, string Url)> Enumerate(int port, string scheme = "http")
    {
        var found = new List<(string, string)>();
        foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (ni.OperationalStatus != OperationalStatus.Up) continue;
            foreach (var ua in ni.GetIPProperties().UnicastAddresses)
            {
                var a = ua.Address;
                if (a.AddressFamily != AddressFamily.InterNetwork || IPAddress.IsLoopback(a)) continue;
                var b = a.GetAddressBytes();
                // 169.254/16 link-local — not routable, useless to clients.
                if (b[0] == 169 && b[1] == 254) continue;
                var label =
                    b[0] == 100 && (b[1] & 0xC0) == 0x40 ? "tailnet"  // 100.64/10 CGNAT (tailscale)
                    : b[0] == 10 || (b[0] == 172 && (b[1] & 0xF0) == 16) || (b[0] == 192 && b[1] == 168) ? "lan"
                    : "public";
                found.Add((label, $"{scheme}://{a}:{port}"));
            }
        }
        return found
            .OrderBy(f => f.Item1 switch { "lan" => 0, "tailnet" => 1, _ => 2 })
            .ToList();
    }
}
