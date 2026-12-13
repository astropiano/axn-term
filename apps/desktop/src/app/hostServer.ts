import { invoke } from '@tauri-apps/api/core';
import { remoteFetch } from './remoteServer';
import type { HostDevice, HostHistoryEntry, HostStatus, PairIssue } from '@axn-term/shell-ui';

/**
 * Desktop side of "Share this device": lifecycle of the local
 * AxnTerm.Host sidecar (spawn/stop/status via Tauri commands) and the
 * admin calls on it (/pair-issue, /devices) authenticated with the
 * admin-token file the host wrote into the state dir — the local proof
 * that this UI owns the host.
 */

const hostUrl = async (): Promise<string> => {
  const status = await invoke<HostStatus>('host_status');
  if (!status.url) throw new Error('host is not running');
  return status.url;
};

/**
 * Live "is the sidecar hosting" flag — the platform's host.start/stop
 * wrappers and the boot status check keep it current; consumers
 * (the publish-authority gate) subscribe instead of polling.
 */
export const sidecarRun = (() => {
  let running = false;
  const cbs = new Set<() => void>();
  return {
    get: () => running,
    set(v: boolean) {
      if (v === running) return;
      running = v;
      cbs.forEach((cb) => cb());
    },
    subscribe(cb: () => void): () => void {
      cbs.add(cb);
      return () => cbs.delete(cb);
    },
  };
})();

const adminHeaders = async (): Promise<[string, string][]> => [
  ['X-Axn-Host-Admin', (await invoke<string>('host_admin_token')).trim()],
];

const adminFetch = async (path: string, init?: RequestInit): Promise<Response> => {
  const base = await hostUrl();
  const headers = new Headers(init?.headers);
  for (const [k, v] of await adminHeaders()) headers.set(k, v);
  return remoteFetch(`${base}${path}`, { ...init, headers });
};

export const hostServer = {
  status: () => invoke<HostStatus>('host_status'),
  start: async (port?: number): Promise<HostStatus> => {
    const status = await invoke<HostStatus>('host_start', { port });
    // host_start resolves on spawn — the listener isn't bound yet. Wait
    // for /healthz so a following admin call doesn't hit refused.
    if (status.state === 'running' && status.url) {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const ok = await remoteFetch(`${status.url}/healthz`)
          .then((r) => r.ok)
          .catch(() => false);
        if (ok) return status;
        const s = await invoke<HostStatus>('host_status');
        if (s.state !== 'running') return s; // died during boot
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    return status;
  },
  stop: () => invoke<HostStatus>('host_stop'),

  async issuePairLink(): Promise<PairIssue> {
    const res = await adminFetch('/pair-issue', { method: 'POST' });
    if (!res.ok) throw new Error(`pair-issue failed (${res.status})`);
    return (await res.json()) as PairIssue;
  },

  async listDevices(): Promise<HostDevice[]> {
    const res = await adminFetch('/devices');
    if (!res.ok) throw new Error(`devices failed (${res.status})`);
    return (await res.json()) as HostDevice[];
  },

  async listDeviceHistory(): Promise<HostHistoryEntry[]> {
    const res = await adminFetch('/devices/history');
    if (!res.ok) throw new Error(`devices/history failed (${res.status})`);
    return (await res.json()) as HostHistoryEntry[];
  },

  async revokeDevice(id: string): Promise<void> {
    const res = await adminFetch(`/devices/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) throw new Error(`revoke failed (${res.status})`);
  },
};
