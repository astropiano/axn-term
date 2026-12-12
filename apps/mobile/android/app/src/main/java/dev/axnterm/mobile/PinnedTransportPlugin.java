package dev.axnterm.mobile;

import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.util.Arrays;
import java.util.Iterator;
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
    private final Map<String, WebSocket> sockets = new ConcurrentHashMap<>();
    private final ExecutorService io = Executors.newCachedThreadPool();

    private OkHttpClient client() {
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
            return new OkHttpClient.Builder()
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
        pins.put(host.toLowerCase(), Base64.decode(spki.replace('-', '+').replace('_', '/'), Base64.DEFAULT));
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
                OkHttpClient c = client().newBuilder()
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
        client().newWebSocket(req.build(), new SocketListener(id));
        call.resolve();
    }

    /** send({id, data, binary}) — binary payloads arrive base64. */
    @PluginMethod
    public void send(PluginCall call) {
        String id = call.getString("id");
        String data = call.getString("data");
        WebSocket ws = id == null ? null : sockets.get(id);
        if (ws == null || data == null) {
            call.reject("no such socket");
            return;
        }
        if (call.getBoolean("binary", false)) {
            ws.send(ByteString.of(Base64.decode(data, Base64.DEFAULT)));
        } else {
            ws.send(data);
        }
        call.resolve();
    }

    @PluginMethod
    public void close(PluginCall call) {
        String id = call.getString("id");
        WebSocket ws = id == null ? null : sockets.remove(id);
        if (ws == null) {
            call.resolve();
            return;
        }
        ws.close(call.getInt("code", 1000), call.getString("reason", ""));
        call.resolve();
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

    private final class SocketListener extends WebSocketListener {
        private final String id;

        SocketListener(String id) {
            this.id = id;
        }

        @Override public void onOpen(WebSocket ws, Response res) {
            sockets.put(id, ws);
            emit(id, "open", null);
        }

        @Override public void onMessage(WebSocket ws, String text) {
            emit(id, "text", new JSObject().put("data", text));
        }

        @Override public void onMessage(WebSocket ws, ByteString bytes) {
            emit(id, "binary", new JSObject().put("data", bytes.base64()));
        }

        @Override public void onClosing(WebSocket ws, int code, String reason) {
            ws.close(code, reason);
        }

        @Override public void onClosed(WebSocket ws, int code, String reason) {
            sockets.remove(id);
            emit(id, "close", new JSObject().put("code", code).put("reason", reason));
        }

        @Override public void onFailure(WebSocket ws, Throwable t, Response res) {
            sockets.remove(id);
            emit(id, "fail", new JSObject().put("message", String.valueOf(t.getMessage())));
        }
    }
}
