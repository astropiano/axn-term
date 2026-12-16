/**
 * JNI PTY for the local shell — Termux model. Android's bionic has no
 * libutil/forkpty, so the master is opened via posix_openpt + grantpt +
 * unlockpt and the child does setsid + TIOCSCTTY + execv itself.
 *
 * PtyNative is the Java peer; PtyPlugin threads read/write the returned
 * master fd through ordinary FileStreams.
 */
#include <jni.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

static char **to_argv(JNIEnv *env, jobjectArray list) {
    if (!list) return NULL;
    jsize n = (*env)->GetArrayLength(env, list);
    char **argv = calloc((size_t)n + 1, sizeof(char *));
    for (jsize i = 0; i < n; i++) {
        jstring s = (jstring)(*env)->GetObjectArrayElement(env, list, i);
        const char *utf = (*env)->GetStringUTFChars(env, s, NULL);
        argv[i] = strdup(utf);
        (*env)->ReleaseStringUTFChars(env, s, utf);
        (*env)->DeleteLocalRef(env, s);
    }
    argv[n] = NULL;
    return argv;
}

/**
 * int[] { masterFd, pid } — or throws via a negative array length is ugly;
 * failures return NULL and the Java side rejects with the errno it reads
 * from LastError.
 */
JNIEXPORT jintArray JNICALL
Java_dev_axnterm_mobile_PtyNative_nativeStart(
    JNIEnv *env, jclass clazz,
    jint cols, jint rows,
    jobjectArray argvList, jobjectArray envList, jstring cwd) {
    (void)clazz;

    int master = posix_openpt(O_RDWR | O_CLOEXEC);
    if (master < 0 || grantpt(master) != 0 || unlockpt(master) != 0) {
        return NULL;
    }
    char *slave_name = ptsname(master);
    if (!slave_name) {
        close(master);
        return NULL;
    }
    struct winsize ws = {.ws_col = (unsigned short)cols,
                         .ws_row = (unsigned short)rows};
    ioctl(master, TIOCSWINSZ, &ws);

    char **argv = to_argv(env, argvList);
    char **envp = to_argv(env, envList);
    const char *dir = cwd ? (*env)->GetStringUTFChars(env, cwd, NULL) : NULL;
    if (!argv || !argv[0]) {
        // Nothing to exec — argv[0] deref in the child would be UB.
        close(master);
        if (dir) (*env)->ReleaseStringUTFChars(env, cwd, dir);
        if (argv) {
            for (char **p = argv; *p; p++) free(*p);
            free(argv);
        }
        if (envp) {
            for (char **p = envp; *p; p++) free(*p);
            free(envp);
        }
        return NULL;
    }

    pid_t pid = fork();
    if (pid < 0) {
        close(master);
        return NULL;
    }
    if (pid == 0) {
        // Child: new session, slave side as controlling terminal + stdio.
        setsid();
        int slave = open(slave_name, O_RDWR);
        if (slave < 0) _exit(127);
        dup2(slave, STDIN_FILENO);
        dup2(slave, STDOUT_FILENO);
        dup2(slave, STDERR_FILENO);
        if (slave > STDERR_FILENO) close(slave);
        ioctl(STDIN_FILENO, TIOCSCTTY, 0);
        if (dir && chdir(dir) != 0) {
            // A bad cwd is not fatal — the session opens in HOME.
        }
        if (envp) {
            environ = envp;
        }
        execv(argv[0], argv);
        // execv failed — tell the terminal, then die.
        dprintf(STDERR_FILENO, "axn-term: cannot exec %s: %s\r\n", argv[0], strerror(errno));
        _exit(127);
    }
    // Parent — the child execs (or dies) on its own copy of argv/envp.
    if (dir) (*env)->ReleaseStringUTFChars(env, cwd, dir);
    for (char **p = argv; p && *p; p++) free(*p);
    free(argv);
    for (char **p = envp; p && *p; p++) free(*p);
    free(envp);
    jintArray out = (*env)->NewIntArray(env, 2);
    jint vals[2] = {master, pid};
    (*env)->SetIntArrayRegion(env, out, 0, 2, vals);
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

/** Blocking waitpid — runs on a dedicated Java thread per PTY. */
JNIEXPORT jint JNICALL
Java_dev_axnterm_mobile_PtyNative_nativeWait(
    JNIEnv *env, jclass clazz, jint pid) {
    (void)env; (void)clazz;
    int status;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR) return -1;
    }
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
    return -1;
}

/** SIGKILL the child's whole process group (setsid made it the leader). */
JNIEXPORT void JNICALL
Java_dev_axnterm_mobile_PtyNative_nativeKill(
    JNIEnv *env, jclass clazz, jint pid) {
    (void)env; (void)clazz;
    kill(-pid, SIGKILL);
    kill(pid, SIGKILL);
}

JNIEXPORT void JNICALL
Java_dev_axnterm_mobile_PtyNative_nativeClose(
    JNIEnv *env, jclass clazz, jint fd) {
    (void)env; (void)clazz;
    close(fd);
}
