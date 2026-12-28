/**
 * The rail's "Hosts" card reads `settings.remoteDevices` from the shared
 * settings blob — on web that's localStorage, not config.yaml, so
 * pairing seeds it here. Re-pairing the same host replaces its entry —
 * the roster never duplicates a host.
 */
export function seedRosterEntry(entry: {
  hostId: string;
  deviceId: string;
  url: string;
  name?: string;
  spki?: string;
  endpoints?: string[];
}): void {
  try {
    const KEY = 'axn-term:settings';
    const settings = JSON.parse(localStorage.getItem(KEY) ?? '{}') as {
      remoteEnabled?: boolean;
      remoteDevices?: { hostId?: string }[];
    };
    settings.remoteEnabled = true;
    const list = [...(settings.remoteDevices ?? [])];
    const i = list.findIndex((d) => d.hostId === entry.hostId);
    if (i >= 0) list[i] = entry;
    else list.push(entry);
    settings.remoteDevices = list;
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // cosmetic only — the card just won't render
  }
}

/** Keep a roster entry's `url` in step with the endpoint that answered
 *  last — remote backends build their socket URL from it, and a network
 *  switch changes which endpoint wins. */
export function syncRosterGateway(hostId: string, gateway: string): void {
  try {
    const KEY = 'axn-term:settings';
    const s = JSON.parse(localStorage.getItem(KEY) ?? '{}') as {
      remoteDevices?: { hostId?: string; url?: string }[];
    };
    let touched = false;
    for (const d of s.remoteDevices ?? [])
      if (d.hostId === hostId && d.url !== gateway) {
        d.url = gateway;
        touched = true;
      }
    if (touched) localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // roster update failed — remote sessions keep the pairing-time URL
  }
}
