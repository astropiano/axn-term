package dev.axnterm.mobile;

import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Queue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

/**
 * Local on-device PTYs — the "work on this machine" half of the phone's
 * role. {@code start} spawns /system/bin/sh (or a one-shot
 * {@code sh -c command}) on a real pty; output streams back as base64
 * "data" events and process death as "exit". The app's private dir is
 * HOME — Android gives the sandbox no other writable place anyway.
 *
 * The plugin outlives the page: a reloaded page starts the same ids again
 * and gets the running shells back.
 */
@CapacitorPlugin(name = "LocalPty")
public class PtyPlugin extends Plugin {

    private static final String SHELL = "/system/bin/sh";

    private static final int SIGHUP = 1;
    private static final int SIGKILL = 9;
    private static final int SIGCONT = 18;

    /** How long the programs of a closed session get to exit after SIGHUP. */
    private static final int CLOSE_GRACE_MS = 500;
    /**
     * An exit waits until the remaining output is out. A background job that
     * holds the terminal open would keep it waiting: give up after this long
     * without output, or after the maximum.
     */
    private static final int DRAIN_IDLE_MS = 500;
    private static final int DRAIN_MAX_MS = 5000;
    /** Recent output kept per PTY, shown to a page that attaches later. */
    private static final int TAIL_BYTES = 128 * 1024;
    /** Input waiting for a program that does not read. */
    private static final int MAX_PENDING_INPUT = 8 * 1024 * 1024;
    /** Time between the two resizes that make a program repaint. */
    private static final int REDRAW_NUDGE_MS = 80;

    /** One PTY. Its threads use the fds, so {@link #reap} closes them after both have ended. */
    private static class Pty {
        final int fd;
        final int pid;
        final int wakeFd;
        int cols;
        int rows;
        boolean nudging;
        /** Exited or being killed: its id is free, the last output may still be on its way. */
        volatile boolean ended;
        /** The fds are closed. */
        boolean done;
        /** The kill pass — or, once the pid may be reused, a finished stand-in. */
        Future<?> hangUp;
        final CountDownLatch outputEnded = new CountDownLatch(1);

        final byte[] tail = new byte[TAIL_BYTES];
        volatile long outputBytes;

        final Queue<byte[]> input = new ArrayDeque<>();
        int pendingInput;
        boolean writing;

        Pty(int[] started, int cols, int rows) {
            this.fd = started[0];
            this.pid = started[1];
            this.wakeFd = started[2];
            this.cols = cols;
            this.rows = rows;
        }

        void remember(byte[] buf, int n) {
            int at = (int) (outputBytes % TAIL_BYTES);
            int first = Math.min(n, TAIL_BYTES - at);
            System.arraycopy(buf, 0, tail, at, first);
            System.arraycopy(buf, first, tail, 0, n - first);
            outputBytes += n;
        }

        /** A terminal reset and the recent output, from the start of a line or sequence. */
        byte[] replay() {
            int n = (int) Math.min(outputBytes, TAIL_BYTES);
            int start = (int) ((outputBytes - n) % TAIL_BYTES);
            int skip = 0;
            if (outputBytes > TAIL_BYTES) {
                while (skip < n) {
                    byte b = tail[(start + skip) % TAIL_BYTES];
                    if (b == 0x1b) break;
                    skip++;
                    if (b == '\n') break;
                }
            }
            ByteArrayOutputStream out = new ByteArrayOutputStream(n - skip + 2);
            out.write(0x1b);
            out.write('c');
            for (int i = skip; i < n; i++) out.write(tail[(start + i) % TAIL_BYTES]);
            return out.toByteArray();
        }
    }

    /**
     * The newest PTY of each id, until its exit is reported. Also the lock
     * for starting a PTY and for every event: only the PTY in here may emit,
     * so nothing of an old one reaches a new one with the same id.
     */
    private final Map<String, Pty> ptys = new HashMap<>();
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

        synchronized (ptys) {
            Pty running = ptys.get(id);
            if (running != null && !running.ended) {
                // Resolve first: the page ignores events of this id until then.
                call.resolve(new JSObject().put("spawned", false));
                emitData(id, running.replay());
                nudge(running);
                return;
            }
            int[] started = PtyNative.nativeStart(
                cols, rows, argv.toArray(new String[0]), envp, cwd);
            if (started == null) {
                call.reject("pty spawn failed");
                return;
            }
            Pty pty = new Pty(started, cols, rows);
            ptys.put(id, pty);
            call.resolve(new JSObject().put("spawned", true));
            io.execute(() -> pump(id, pty));
            io.execute(() -> reap(id, pty));
        }
    }

    /** The ids of the running PTYs — after a reload the page may not know all of them. */
    @PluginMethod
    public void list(PluginCall call) {
        JSArray ids = new JSArray();
        synchronized (ptys) {
            for (Map.Entry<String, Pty> e : ptys.entrySet()) {
                if (!e.getValue().ended) ids.put(e.getKey());
            }
        }
        call.resolve(new JSObject().put("ids", ids));
    }

    private void emitData(String id, byte[] bytes) {
        notifyListeners("data", new JSObject()
            .put("id", id)
            .put("data", Base64.encodeToString(bytes, Base64.NO_WRAP)), false);
    }

    /** Master → JS, until the output ends. */
    private void pump(String id, Pty pty) {
        byte[] buf = new byte[16384];
        int n;
        while ((n = PtyNative.nativeRead(pty.fd, pty.wakeFd, buf)) > 0) {
            synchronized (ptys) {
                pty.remember(buf, n);
                if (ptys.get(id) == pty) emitData(id, Arrays.copyOf(buf, n));
            }
        }
        pty.outputEnded.countDown();
    }

    /** Waits for the process on its own thread → "exit" event, after the last output. */
    private void reap(String id, Pty pty) {
        int code = PtyNative.nativeWait(pty.pid);
        pty.ended = true;
        try {
            long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(DRAIN_MAX_MS);
            long seen;
            do {
                seen = pty.outputBytes;
            } while (!pty.outputEnded.await(DRAIN_IDLE_MS, TimeUnit.MILLISECONDS)
                && pty.outputBytes != seen && System.nanoTime() < deadline);

            Future<?> hangUp;
            synchronized (pty) {
                hangUp = pty.hangUp;
                if (hangUp == null) pty.hangUp = CompletableFuture.completedFuture(null);
            }
            if (hangUp != null) hangUp.get();
            PtyNative.nativeReap(pty.pid);

            PtyNative.nativeWake(pty.wakeFd);
            pty.outputEnded.await();
            synchronized (pty) {
                while (pty.writing) pty.wait();
                pty.done = true;
                PtyNative.nativeClose(pty.fd);
                PtyNative.nativeClose(pty.wakeFd);
            }
        } catch (InterruptedException | ExecutionException ignored) {
            // Nothing interrupts these threads and the kill pass does not throw.
        }
        synchronized (ptys) {
            if (!ptys.remove(id, pty)) return;
            notifyListeners("exit", new JSObject()
                .put("id", id)
                .put("code", code), false);
        }
    }

    private Pty find(PluginCall call) {
        String id = call.getString("id");
        synchronized (ptys) {
            return ptys.get(id);
        }
    }

    @PluginMethod
    public void write(PluginCall call) {
        Pty pty = find(call);
        byte[] data = Base64.decode(call.getString("data", ""), Base64.DEFAULT);
        if (pty != null && data.length > 0) {
            synchronized (pty) {
                if (pty.pendingInput > 0 && pty.pendingInput + data.length > MAX_PENDING_INPUT) {
                    call.reject("the program does not read its input");
                    return;
                }
                pty.input.add(data);
                pty.pendingInput += data.length;
                if (!pty.writing && !pty.done) {
                    pty.writing = true;
                    io.execute(() -> drainInput(pty));
                }
            }
        }
        call.resolve();
    }

    /** Writes the queued input in order, off the plugin thread: a program that does not read blocks it. */
    private void drainInput(Pty pty) {
        while (true) {
            byte[] data;
            synchronized (pty) {
                data = pty.input.poll();
                if (data == null) {
                    pty.writing = false;
                    pty.notifyAll();
                    return;
                }
            }
            PtyNative.nativeWrite(pty.fd, pty.wakeFd, data);
            synchronized (pty) {
                pty.pendingInput -= data.length;
            }
        }
    }

    @PluginMethod
    public void resize(PluginCall call) {
        Pty pty = find(call);
        if (pty != null) {
            synchronized (pty) {
                pty.cols = call.getInt("cols", 80);
                pty.rows = call.getInt("rows", 24);
                applySize(pty);
            }
        }
        call.resolve();
    }

    private void applySize(Pty pty) {
        if (!pty.done && !pty.nudging) PtyNative.nativeSetSize(pty.fd, pty.cols, pty.rows);
    }

    /**
     * Make the program repaint for a page that attached: one row less, then
     * the size it has by then. A resize to the same size sends no SIGWINCH.
     */
    private void nudge(Pty pty) {
        synchronized (pty) {
            if (pty.done || pty.nudging || pty.rows < 2) return;
            PtyNative.nativeSetSize(pty.fd, pty.cols, pty.rows - 1);
            pty.nudging = true;
        }
        io.execute(() -> {
            try {
                Thread.sleep(REDRAW_NUDGE_MS);
            } catch (InterruptedException ignored) {}
            synchronized (pty) {
                pty.nudging = false;
                applySize(pty);
            }
        });
    }

    @PluginMethod
    public void kill(PluginCall call) {
        Pty pty = find(call);
        if (pty != null) hangUp(pty);
        call.resolve();
    }

    /** End all programs of the session, background jobs included. */
    private void hangUp(Pty pty) {
        synchronized (pty) {
            if (pty.hangUp != null) return;
            pty.ended = true;
            pty.hangUp = io.submit(() -> {
                PtyNative.nativeSignalSession(pty.pid, SIGHUP);
                PtyNative.nativeSignalSession(pty.pid, SIGCONT);
                for (int waited = 0; waited < CLOSE_GRACE_MS; waited += 20) {
                    if (PtyNative.nativeSignalSession(pty.pid, 0) == 0) return null;
                    Thread.sleep(20);
                }
                // Again until nothing is left: a program may fork meanwhile.
                for (int i = 0; i < 50 && PtyNative.nativeSignalSession(pty.pid, SIGKILL) > 0; i++) {
                    Thread.sleep(20);
                }
                return null;
            });
        }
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
                Future<byte[]> err =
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
        synchronized (ptys) {
            for (Pty pty : ptys.values()) hangUp(pty);
            ptys.clear();
        }
        // Not shutdownNow: it would drop the kill passes.
        io.shutdown();
    }
}
