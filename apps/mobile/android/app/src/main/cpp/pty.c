/**
 * JNI PTY for the local shell — Termux model. Android's bionic has no
 * libutil/forkpty, so the master is opened via posix_openpt + grantpt +
 * unlockpt and the child does setsid + TIOCSCTTY + execve itself.
 *
 * PtyNative is the Java peer; PtyPlugin owns the threads. The master is
 * non-blocking: reads and writes wait in poll() together with an eventfd,
 * because closing an fd does not end a call blocked on it.
 */
#include <jni.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/ioctl.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

static char **to_argv(JNIEnv *env, jobjectArray list) {
    if (!list) return NULL;
    jsize n = (*env)->GetArrayLength(env, list);
    char **argv = calloc((size_t)n + 1, sizeof(char *));
    if (!argv) return NULL;
    for (jsize i = 0; i < n; i++) {
        jstring s = (jstring)(*env)->GetObjectArrayElement(env, list, i);
        const char *utf = (*env)->GetStringUTFChars(env, s, NULL);
        argv[i] = strdup(utf);
        (*env)->ReleaseStringUTFChars(env, s, utf);
        (*env)->DeleteLocalRef(env, s);
    }
    return argv;
}

static void free_argv(char **argv) {
    for (char **p = argv; p && *p; p++) free(*p);
    free(argv);
}

/** What getdents64 returns — readdir() allocates, so the child can't use it. */
struct dirent64_raw {
    unsigned long long ino;
    long long off;
    unsigned short reclen;
    unsigned char type;
    char name[];
};

/**
 * Close everything above stderr: not all files of the app (WebView
 * databases, sockets) are close-on-exec. No close_range — Android's seccomp
 * filter kills a process for a syscall it does not know.
 */
static void close_inherited_fds(void) {
    int dir = open("/proc/self/fd", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (dir < 0) {
        struct rlimit lim;
        int max = getrlimit(RLIMIT_NOFILE, &lim) == 0 && lim.rlim_cur < 65536
            ? (int)lim.rlim_cur : 65536;
        for (int fd = 3; fd < max; fd++) close(fd);
        return;
    }
    _Alignas(struct dirent64_raw) char buf[4096];
    long n;
    while ((n = syscall(SYS_getdents64, dir, buf, sizeof buf)) > 0) {
        for (long at = 0; at < n;) {
            struct dirent64_raw *e = (struct dirent64_raw *)(buf + at);
            at += e->reclen;
            int fd = 0;
            const char *c = e->name;
            for (; *c >= '0' && *c <= '9'; c++) fd = fd * 10 + (*c - '0');
            if (*c == '\0' && fd > STDERR_FILENO && fd != dir) close(fd);
        }
    }
    close(dir);
}

/** The forked child: only async-signal-safe calls, the app has threads. */
static void run_child(const char *slave_name, const char *dir, char **argv, char **envp,
                      const char *exec_error) {
    // The runtime's threads block or ignore signals (SIGQUIT, SIGPIPE…) and
    // both survive exec — Ctrl+\ would do nothing in the shell.
    for (int sig = 1; sig < NSIG; sig++) signal(sig, SIG_DFL);
    sigset_t none;
    sigemptyset(&none);
    sigprocmask(SIG_SETMASK, &none, NULL);

    // New session, slave side as controlling terminal + stdio.
    setsid();
    int slave = open(slave_name, O_RDWR);
    if (slave < 0) _exit(127);
    dup2(slave, STDIN_FILENO);
    dup2(slave, STDOUT_FILENO);
    dup2(slave, STDERR_FILENO);
    ioctl(STDIN_FILENO, TIOCSCTTY, 0);
    close_inherited_fds();
    if (dir && chdir(dir) != 0) {
        // A bad cwd is not fatal — the session opens in HOME.
    }
    execve(argv[0], argv, envp);
    // execve failed — tell the terminal, then die.
    const char *why = errno == ENOENT ? "not found\r\n"
        : errno == EACCES ? "permission denied\r\n" : "cannot be run\r\n";
    if (write(STDERR_FILENO, exec_error, strlen(exec_error)) < 0) _exit(127);
    if (write(STDERR_FILENO, why, strlen(why)) < 0) _exit(127);
    _exit(127);
}

/** int[] { masterFd, pid, wakeFd }, or NULL. */
JNIEXPORT jintArray JNICALL
Java_dev_axnterm_mobile_PtyNative_nativeStart(
    JNIEnv *env, jclass clazz,
    jint cols, jint rows,
    jobjectArray argvList, jobjectArray envList, jstring cwd) {
    (void)clazz;

    // Everything the child needs is made before the fork.
    char **argv = to_argv(env, argvList);
    char **envp = to_argv(env, envList);
    const char *dir = cwd ? (*env)->GetStringUTFChars(env, cwd, NULL) : NULL;
    int wake = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
    int master = posix_openpt(O_RDWR | O_CLOEXEC | O_NONBLOCK);
    char slave_name[64];
    pid_t pid = -1;
    if (argv && argv[0] && envp && wake >= 0 && master >= 0 && grantpt(master) == 0
        && unlockpt(master) == 0 && ptsname_r(master, slave_name, sizeof slave_name) == 0) {
        struct winsize ws = {.ws_col = (unsigned short)cols,
                             .ws_row = (unsigned short)rows};
        ioctl(master, TIOCSWINSZ, &ws);
        char exec_error[512];
        snprintf(exec_error, sizeof exec_error, "axn-term: %s: ", argv[0]);
        pid = fork();
        if (pid == 0) run_child(slave_name, dir, argv, envp, exec_error);
    }

    // The child execs (or dies) on its own copy of argv/envp.
    if (dir) (*env)->ReleaseStringUTFChars(env, cwd, dir);
    free_argv(argv);
    free_argv(envp);
    if (pid < 0) {
        if (master >= 0) close(master);
        if (wake >= 0) close(wake);
        return NULL;
    }
    jintArray out = (*env)->NewIntArray(env, 3);
    jint vals[3] = {master, pid, wake};
    (*env)->SetIntArrayRegion(env, out, 0, 3, vals);
    return out;
}

JNIEXPORT void JNICALL
Java_dev_axnterm_mobile_PtyNative_nativeSetSize(
    JNIEnv *env, jclass clazz, jint fd, jint cols, jint rows) {
    (void)env; (void)clazz;
    struct winsize ws = {.ws_col = (unsigned short)cols,
                         .ws_row = (unsigned short)rows};
    ioctl(fd, TIOCSWINSZ, &ws);
}

/** Bytes read, or -1 at the end of the output (EIO: no slave is open) or after a wake. */
JNIEXPORT jint JNICALL
Java_dev_axnterm_mobile_PtyNative_nativeRead(
    JNIEnv *env, jclass clazz, jint fd, jint wake, jbyteArray into) {
    (void)clazz;
    jbyte buf[16384];
    jsize size = (*env)->GetArrayLength(env, into);
    if (size > (jsize)sizeof buf) size = sizeof buf;
    for (;;) {
        struct pollfd fds[2] = {{.fd = fd, .events = POLLIN}, {.fd = wake, .events = POLLIN}};
        if (poll(fds, 2, -1) < 0 && errno != EINTR) return -1;
        if (fds[1].revents) return -1;
        ssize_t n = read(fd, buf, (size_t)size);
        if (n > 0) {
            (*env)->SetByteArrayRegion(env, into, 0, (jsize)n, buf);
            return (jint)n;
        }
        if (n == 0 || (errno != EAGAIN && errno != EINTR)) return -1;
    }
}

/** Write all of `data`, waiting while the program does not read; false on error or wake. */
JNIEXPORT jboolean JNICALL
Java_dev_axnterm_mobile_PtyNative_nativeWrite(
    JNIEnv *env, jclass clazz, jint fd, jint wake, jbyteArray data) {
    (void)clazz;
    jbyte buf[4096];
    jsize size = (*env)->GetArrayLength(env, data);
    for (jsize at = 0; at < size;) {
        jsize len = size - at < (jsize)sizeof buf ? size - at : (jsize)sizeof buf;
        (*env)->GetByteArrayRegion(env, data, at, len, buf);
        ssize_t n = write(fd, buf, (size_t)len);
        if (n > 0) {
            at += (jsize)n;
            continue;
        }
        if (n < 0 && errno != EAGAIN && errno != EINTR) return JNI_FALSE;
        // The timeout covers a wake-up the tty layer sends before it has
        // room again.
        struct pollfd fds[2] = {{.fd = fd, .events = POLLOUT}, {.fd = wake, .events = POLLIN}};
        if (poll(fds, 2, 100) > 0 && fds[1].revents) return JNI_FALSE;
    }
    return JNI_TRUE;
}

/** Ends nativeRead and nativeWrite on this PTY, now and from here on. */
JNIEXPORT void JNICALL
Java_dev_axnterm_mobile_PtyNative_nativeWake(
    JNIEnv *env, jclass clazz, jint wake) {
    (void)env; (void)clazz;
    eventfd_write(wake, 1);
}

/** Blocks until the child has exited, but keeps it a zombie: its pid stays ours. */
JNIEXPORT jint JNICALL
Java_dev_axnterm_mobile_PtyNative_nativeWait(
    JNIEnv *env, jclass clazz, jint pid) {
    (void)env; (void)clazz;
    siginfo_t info;
    while (waitid(P_PID, (id_t)pid, &info, WEXITED | WNOWAIT) < 0) {
        if (errno != EINTR) return -1;
    }
    return info.si_code == CLD_EXITED ? info.si_status : 128 + info.si_status;
}

JNIEXPORT void JNICALL
Java_dev_axnterm_mobile_PtyNative_nativeReap(
    JNIEnv *env, jclass clazz, jint pid) {
    (void)env; (void)clazz;
    while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
}

/**
 * Signal every process group of the session `sid` leads — job control gives
 * each background job its own. Returns how many of its processes still ran.
 * `sid` must not be reaped yet, or the pid could name another process.
 */
JNIEXPORT jint JNICALL
Java_dev_axnterm_mobile_PtyNative_nativeSignalSession(
    JNIEnv *env, jclass clazz, jint sid, jint sig) {
    (void)env; (void)clazz;
    DIR *proc = opendir("/proc");
    if (!proc) {
        kill(-sid, sig);
        return kill(sid, sig) == 0;
    }
    int running = 0, signalled = 0;
    pid_t groups[64];
    struct dirent *e;
    while ((e = readdir(proc))) {
        if (!isdigit((unsigned char)e->d_name[0])) continue;
        char path[64], stat[512];
        snprintf(path, sizeof path, "/proc/%.20s/stat", e->d_name);
        int fd = open(path, O_RDONLY | O_CLOEXEC);
        if (fd < 0) continue;
        ssize_t n = read(fd, stat, sizeof stat - 1);
        close(fd);
        if (n <= 0) continue;
        stat[n] = '\0';
        // "pid (name) state ppid pgrp session …" — the name may hold anything.
        char *rest = strrchr(stat, ')');
        char state;
        int pgrp, session;
        if (!rest || sscanf(rest + 1, " %c %*d %d %d", &state, &pgrp, &session) != 3) continue;
        pid_t pid = atoi(e->d_name);
        if (state == 'Z' || state == 'X' || (session != sid && pid != sid)) continue;
        running++;
        if (session != sid) {
            // Just forked, before its setsid(): still in the app's own group.
            kill(pid, sig);
            continue;
        }
        int seen = 0;
        for (int i = 0; i < signalled && !seen; i++) seen = groups[i] == pgrp;
        if (seen) continue;
        if (signalled < (int)(sizeof groups / sizeof *groups)) groups[signalled++] = pgrp;
        kill(-pgrp, sig);
    }
    closedir(proc);
    return running;
}

JNIEXPORT void JNICALL
Java_dev_axnterm_mobile_PtyNative_nativeClose(
    JNIEnv *env, jclass clazz, jint fd) {
    (void)env; (void)clazz;
    close(fd);
}
