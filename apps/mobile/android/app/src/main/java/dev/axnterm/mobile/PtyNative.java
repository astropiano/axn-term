package dev.axnterm.mobile;

/**
 * JNI bridge to pty.c — forkpty-equivalent on top of posix_openpt
 * (bionic has no libutil). PtyPlugin owns the fd/pid bookkeeping.
 */
final class PtyNative {
    static {
        System.loadLibrary("axnpty");
    }

    private PtyNative() {}

    /** @return { masterFd, pid }, or null when openpt/fork fails. */
    static native int[] nativeStart(int cols, int rows, String[] argv, String[] envp, String cwd);

    static native void nativeSetSize(int fd, int cols, int rows);

    /** Blocking waitpid — call from a dedicated thread. */
    static native int nativeWait(int pid);

    /** SIGKILL the child's process group. */
    static native void nativeKill(int pid);

    static native void nativeClose(int fd);
}
