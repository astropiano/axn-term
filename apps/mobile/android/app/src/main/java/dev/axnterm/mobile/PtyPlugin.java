package dev.axnterm.mobile;

import android.os.ParcelFileDescriptor;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Local on-device PTYs — the "work on this machine" half of the phone's
 * role. {@code start} spawns /system/bin/sh (or a one-shot
 * {@code sh -c command}) on a real pty; output streams back as base64
 * "data" events and process death as "exit". The app's private dir is
 * HOME — Android gives the sandbox no other writable place anyway.
 */
@CapacitorPlugin(name = "LocalPty")
public class PtyPlugin extends Plugin {

    private static final String SHELL = "/system/bin/sh";

    /**
     * A live PTY: the native master fd + pid. Each Java stream gets its
     * own dup'd {@link ParcelFileDescriptor} so a stream close (or GC
     * finalizer) can never close an fd another owner still uses — mixing
     * streams over a shared FileDescriptor is what fdsan flags as a
     * double-close once the fd number is recycled.
     */
    private static class Pty {
        final int fd;
        final int pid;
        final ParcelFileDescriptor readPfd;
        final OutputStream out;
        private final AtomicBoolean closed = new AtomicBoolean();

        Pty(int fd, int pid) throws IOException {
            this.fd = fd;
            this.pid = pid;
            this.readPfd = ParcelFileDescriptor.fromFd(fd);
            this.out = new ParcelFileDescriptor.AutoCloseOutputStream(
                ParcelFileDescriptor.fromFd(fd));
        }

        /** Kill + close exactly once — kill(), reap(), destroy all race. */
        void closeOnce(boolean killFirst) {
            if (!closed.compareAndSet(false, true)) return;
            if (killFirst) PtyNative.nativeKill(pid);
            try { out.close(); } catch (IOException ignored) {}
            try { readPfd.close(); } catch (IOException ignored) {}
            PtyNative.nativeClose(fd);
        }
    }

    private final Map<String, Pty> ptys = new ConcurrentHashMap<>();
    private final ExecutorService io = Executors.newCachedThreadPool();

    @PluginMethod
    public void start(PluginCall call) {
        String id = call.getString("id");
        if (id == null) {
            call.reject("id is required");
            return;
        }
        int cols = call.getInt("cols", 80);
        int rows = call.getInt("rows", 24);
        String shell = call.getString("shell", SHELL);
        String command = call.getString("command");
        String cwd = call.getString("cwd");
        if (cwd == null) cwd = getContext().getFilesDir().getAbsolutePath();

        List<String> argv = new ArrayList<>();
        if (command != null) {
            argv.add(SHELL);
            argv.add("-c");
            argv.add(command);
        } else {
            argv.add(shell != null ? shell : SHELL);
        }

        String home = getContext().getFilesDir().getAbsolutePath();
        String[] envp = {
            "PATH=/product/bin:/apex/system/bin:/apex/com.android.runtime/bin:/apex/com.android.art/bin:/system_ext/bin:/system/bin:/system/xbin:/odm/bin:/vendor/bin",
            "HOME=" + home,
            "TMPDIR=" + getContext().getCacheDir().getAbsolutePath(),
            "SHELL=" + (shell != null ? shell : SHELL),
            "TERM=xterm-256color",
            "COLORTERM=truecolor",
            "LANG=C.UTF-8",
        };

        int[] res = PtyNative.nativeStart(
            cols, rows, argv.toArray(new String[0]), envp, cwd);
        if (res == null) {
            call.reject("pty spawn failed");
            return;
        }
        Pty pty;
        try {
            pty = new Pty(res[0], res[1]);
        } catch (IOException e) {
            PtyNative.nativeKill(res[1]);
            PtyNative.nativeClose(res[0]);
            call.reject("pty attach failed: " + e.getMessage());
            return;
        }
        ptys.put(id, pty);
        pump(id, pty);
        reap(id, pty);
        call.resolve(new JSObject().put("ok", true));
    }

    /** Master → JS: read until EOF (EIO on Linux when the child dies). */
    private void pump(String id, Pty pty) {
        io.execute(() -> {
            byte[] buf = new byte[16384];
            try (InputStream in = new ParcelFileDescriptor.AutoCloseInputStream(pty.readPfd)) {
                int n;
                while ((n = in.read(buf)) >= 0) {
                    if (n == 0) continue;
                    byte[] chunk = n == buf.length ? buf : Arrays.copyOf(buf, n);
                    notifyListeners("data", new JSObject()
                        .put("id", id)
                        .put("data", Base64.encodeToString(chunk, Base64.NO_WRAP)), false);
                }
            } catch (IOException ignored) {
                // EIO = child gone; the reaper thread reports the exit.
            }
        });
    }

    /** Blocking waitpid on its own thread → "exit" event. */
    private void reap(String id, Pty pty) {
        io.execute(() -> {
            int code = PtyNative.nativeWait(pty.pid);
            ptys.remove(id);
            pty.closeOnce(false);
            notifyListeners("exit", new JSObject()
                .put("id", id)
                .put("code", code), false);
        });
    }

    @PluginMethod
    public void write(PluginCall call) {
        String id = call.getString("id");
        Pty pty = id == null ? null : ptys.get(id);
        if (pty == null) {
            call.resolve();
            return;
        }
        try {
            pty.out.write(Base64.decode(call.getString("data", ""), Base64.DEFAULT));
            pty.out.flush();
            call.resolve();
        } catch (IOException e) {
            call.reject("write failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void resize(PluginCall call) {
        String id = call.getString("id");
        Pty pty = id == null ? null : ptys.get(id);
        if (pty != null) {
            PtyNative.nativeSetSize(pty.fd, call.getInt("cols", 80), call.getInt("rows", 24));
        }
        call.resolve();
    }

    @PluginMethod
    public void kill(PluginCall call) {
        String id = call.getString("id");
        Pty pty = id == null ? null : ptys.remove(id);
        if (pty != null) pty.closeOnce(true);
        call.resolve();
    }

    /** Non-PTY one-shot for backend.exec — plain pipes, no terminal. */
    @PluginMethod
    public void exec(PluginCall call) {
        String command = call.getString("command");
        if (command == null) {
            call.reject("command is required");
            return;
        }
        String cwd = call.getString("cwd", getContext().getFilesDir().getAbsolutePath());
        io.execute(() -> {
            try {
                Process p = new ProcessBuilder(SHELL, "-c", command)
                    .directory(new File(cwd))
                    .redirectErrorStream(false)
                    .start();
                // Drain both pipes concurrently — draining stdout fully
                // first deadlocks on stderr-heavy commands (the child
                // blocks on a full stderr pipe).
                java.util.concurrent.Future<byte[]> err =
                    io.submit(() -> p.getErrorStream().readAllBytes());
                byte[] out = p.getInputStream().readAllBytes();
                int code = p.waitFor();
                call.resolve(new JSObject()
                    .put("stdout", new String(out))
                    .put("stderr", new String(err.get()))
                    .put("code", code));
            } catch (Exception e) {
                call.reject("exec failed: " + e.getMessage());
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        for (Pty p : ptys.values()) p.closeOnce(true);
        ptys.clear();
        io.shutdownNow();
    }
}
