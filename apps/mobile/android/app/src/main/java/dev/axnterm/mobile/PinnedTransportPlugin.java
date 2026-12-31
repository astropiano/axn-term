package dev.axnterm.mobile;

import android.util.Base64;
import android.webkit.WebView;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.WebViewListener;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSession;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

import okhttp3.Dispatcher;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

/**
 * Pinned transport for paired embedded hosts. The host serves TLS with a
 * self-signed cert wrapped around its pairing identity key — the WebView
 * refuses such wss connections outright (no SSL-error hook for WebSocket),
 * so on Android the remote surface rides OkHttp: pinned fetch for
 * /pair, /token and discovery, plus native WebSockets for /ws.
 *
 * Trust model: the pair link carries the host's SPKI ({@code p}); clients
 * register it here per hostname, and the handshake is accepted iff the
 * leaf certificate's SubjectPublicKeyInfo matches byte-for-byte. There is
 * no CA and no hostname check — the pin IS the identity (TOFU, like SSH).
 * Calls for hosts with no registered pin fail closed.
 */
@CapacitorPlugin(name = "PinnedTransport")
public class PinnedTransportPlugin extends Plugin {

    /** hostname (lowercase) → expected leaf SPKI DER. */
    private final Map<String, byte[]> pins = new ConcurrentHashMap<>();
    /** Every socket from connect() until it has ended. */
    private final Map<String, Socket> sockets = new ConcurrentHashMap<>();
    private final ExecutorService io = Executors.newCachedThreadPool();
    /** Shared: each client has its own connection pool and threads. */
    private final OkHttpClient client = buildClient();

    /** The page that owned the sockets is gone; its successor knows nothing of them. */
    @Override
    public void load() {
        getBridge().addWebViewListener(new WebViewListener() {
            @Override public void onPageStarted(WebView webView) {
                closeAll();
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        closeAll();
    }

    private void closeAll() {
        List<Socket> open;
        synchronized (sockets) {
            open = new ArrayList<>(sockets.values());
            sockets.clear();
        }
        // Off the main thread: closing may touch the network.
        io.execute(() -> {
            for (Socket s : open) s.ws.cancel();
        });
    }

    private OkHttpClient buildClient() {
        // Lenient trust manager — the pin comparison in the hostname
        // verifier is the actual validation (it sees the URL's hostname,
        // which the trust manager's SSLSocket cannot reliably recover).
        X509TrustManager tm = new X509TrustManager() {
            @Override public void checkClientTrusted(X509Certificate[] chain, String authType) {}
            @Override public void checkServerTrusted(X509Certificate[] chain, String authType) {}
            @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
        };
        try {
            SSLContext ctx = SSLContext.getInstance("TLS");
            ctx.init(null, new TrustManager[] { tm }, new SecureRandom());
            // A WebSocket counts as a running request for as long as it is open.
            Dispatcher dispatcher = new Dispatcher();
            dispatcher.setMaxRequests(Integer.MAX_VALUE);
            return new OkHttpClient.Builder()
                .dispatcher(dispatcher)
                .sslSocketFactory(ctx.getSocketFactory(), tm)
                .hostnameVerifier(this::pinCheck)
                .build();
        } catch (Exception e) {
            throw new IllegalStateException("cannot build pinned client", e);
        }
    }

    /** The handshake passes iff the leaf's SPKI equals the registered pin. */
    private boolean pinCheck(String hostname, SSLSession session) {
        byte[] expected = pins.get(hostname.toLowerCase());
        if (expected == null) return false;
        try {
            byte[] leaf = session.getPeerCertificates()[0].getPublicKey().getEncoded();
            return Arrays.equals(expected, leaf);
        } catch (Exception e) {
            return false;
        }
    }

    @PluginMethod
    public void registerPin(PluginCall call) {
        String host = call.getString("host");
        String spki = call.getString("spki");
        if (host == null || spki == null) {
            call.reject("host and spki are required");
            return;
        }
        byte[] pin = Base64.decode(spki.replace('-', '+').replace('_', '/'), Base64.DEFAULT);
        byte[] previous = pins.put(host.toLowerCase(), pin);
        // The pin is checked in the handshake: no reuse of older connections.
        if (previous != null && !Arrays.equals(previous, pin)) client.connectionPool().evictAll();
        call.resolve();
    }

    @PluginMethod
    public void unregisterPin(PluginCall call) {
        String host = call.getString("host");
        if (host != null) pins.remove(host.toLowerCase());
        call.resolve();
    }

    /** fetch({url, method, headers, body, timeoutMs}) → {status, body}. */
    @PluginMethod
    public void fetch(PluginCall call) {
        String url = call.getString("url");
        if (url == null) {
            call.reject("url is required");
            return;
        }
        String method = call.getString("method", "GET").toUpperCase();
        long timeoutMs = Math.max(1000, call.getLong("timeoutMs", 15000L));
        JSObject headers = call.getObject("headers");
        String body = call.getString("body");

        io.execute(() -> {
            try {
                Request.Builder req = new Request.Builder().url(url);
                if (headers != null) {
                    Iterator<String> keys = headers.keys();
                    while (keys.hasNext()) {
                        String k = keys.next();
                        req.header(k, headers.getString(k));
                    }
                }
                // Honor the caller's Content-Type — OkHttp overwrites the
                // header with the body's media type at the wire, and a
                // form POST sent as octet-stream reads as unsupported_grant
                // on the host (the refresh 400 that left the access token
                // dead and every authed call 401ing).
                String contentType = headers != null ? headers.getString("content-type") : null;
                if (contentType == null && headers != null) contentType = headers.getString("Content-Type");
                RequestBody rb = body == null
                    ? null
                    : RequestBody.create(
                        body,
                        contentType != null ? MediaType.get(contentType) : MediaType.get("application/octet-stream"));
                req.method(method, rb);
                OkHttpClient c = client.newBuilder()
                    .callTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                    .build();
                try (Response res = c.newCall(req.build()).execute()) {
                    JSObject out = new JSObject();
                    out.put("status", res.code());
                    out.put("body", res.body() == null ? "" : res.body().string());
                    call.resolve(out);
                }
            } catch (Exception e) {
                call.reject("pinned fetch failed: " + e.getMessage());
            }
        });
    }

    /** connect({id, url, protocols[]}) — events flow as "ws" notifications. */
    @PluginMethod
    public void connect(PluginCall call) {
        String id = call.getString("id");
        String url = call.getString("url");
        if (id == null || url == null) {
            call.reject("id and url are required");
            return;
        }
        Request.Builder req = new Request.Builder().url(url);
        String protocols = call.getString("protocols");
        if (protocols != null && !protocols.isEmpty()) {
            req.header("Sec-WebSocket-Protocol", protocols);
        }
        synchronized (sockets) {
            Socket socket = new Socket(id);
            // Known before it is open, so that close() reaches it while it connects.
            sockets.put(id, socket);
            socket.ws = client.newWebSocket(req.build(), socket);
        }
        call.resolve();
    }

    /** send({id, data, binary}) — binary payloads arrive base64. */
    @PluginMethod
    public void send(PluginCall call) {
        String id = call.getString("id");
        String data = call.getString("data");
        Socket socket = id == null ? null : sockets.get(id);
        if (socket == null || data == null) {
            call.reject("no such socket");
            return;
        }
        if (call.getBoolean("binary", false)) {
            socket.ws.send(ByteString.of(Base64.decode(data, Base64.DEFAULT)));
        } else {
            socket.ws.send(data);
        }
        call.resolve();
    }

    @PluginMethod
    public void close(PluginCall call) {
        String id = call.getString("id");
        Socket socket = id == null ? null : sockets.remove(id);
        if (socket != null) {
            if (socket.open) closeSocket(socket.ws, call.getInt("code", 1000), call.getString("reason", ""));
            else socket.ws.cancel();
        }
        call.resolve();
    }

    /** OkHttp throws for codes that must not be sent, 1005 (none was given) included. */
    private static void closeSocket(WebSocket ws, int code, String reason) {
        try {
            ws.close(code, reason);
        } catch (IllegalArgumentException e) {
            ws.close(1000, null);
        }
    }

    private void emit(String id, String type, JSObject extra) {
        JSObject evt = new JSObject().put("id", id).put("type", type);
        if (extra != null) {
            Iterator<String> keys = extra.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                evt.put(k, extra.opt(k));
            }
        }
        notifyListeners("ws-event", evt);
    }

    private final class Socket extends WebSocketListener {
        private final String id;
        private volatile WebSocket ws;
        private volatile boolean open;

        Socket(String id) {
            this.id = id;
        }

        @Override public void onOpen(WebSocket ws, Response res) {
            open = true;
            emit(id, "open", null);
        }

        @Override public void onMessage(WebSocket ws, String text) {
            emit(id, "text", new JSObject().put("data", text));
        }

        @Override public void onMessage(WebSocket ws, ByteString bytes) {
            emit(id, "binary", new JSObject().put("data", bytes.base64()));
        }

        @Override public void onClosing(WebSocket ws, int code, String reason) {
            closeSocket(ws, code, reason);
        }

        @Override public void onClosed(WebSocket ws, int code, String reason) {
            sockets.remove(id, this);
            emit(id, "close", new JSObject().put("code", code).put("reason", reason));
        }

        @Override public void onFailure(WebSocket ws, Throwable t, Response res) {
            sockets.remove(id, this);
            emit(id, "fail", new JSObject().put("message", String.valueOf(t.getMessage())));
        }
    }
}
