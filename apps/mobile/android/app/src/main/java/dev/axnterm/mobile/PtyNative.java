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

    /** @return { masterFd, pid, wakeFd }, or null when openpt/fork fails. */
    static native int[] nativeStart(int cols, int rows, String[] argv, String[] envp, String cwd);

    static native void nativeSetSize(int fd, int cols, int rows);

    /** Blocks for output; -1 once no process has the terminal open, or after nativeWake. */
    static native int nativeRead(int fd, int wakeFd, byte[] into);

    /** Blocks until the program took all of it; false on error or after nativeWake. */
    static native boolean nativeWrite(int fd, int wakeFd, byte[] data);

    /** Ends nativeRead and nativeWrite for good. */
    static native void nativeWake(int wakeFd);

    /** Blocks until the child exits. It stays a zombie, so its pid is not reused before nativeReap. */
    static native int nativeWait(int pid);

    static native void nativeReap(int pid);

    /**
     * Signal all processes of the session the child leads, background jobs
     * included. Only before nativeReap.
     * @return how many were still running
     */
    static native int nativeSignalSession(int pid, int signal);

    static native void nativeClose(int fd);
}
