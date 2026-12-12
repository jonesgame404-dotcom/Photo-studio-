package com.citybuilderpro.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.AssetManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Looper;
import android.os.Vibrator;
import android.util.Log;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.UnsupportedEncodingException;
import java.net.URLDecoder;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

/**
 * Offline WebView host for City Builder Pro.
 *
 * - Serves bundled assets/www over https://appassets.androidplatform.net/ so ES modules and
 *   IndexedDB get a stable origin. Optional provider downloads use HTTPS INTERNET access.
 * - Landscape-first immersive UI; hardware Back maps to the app's Escape/back state machine.
 * - Save/model export/import use Storage Access Framework (no broad storage permission).
 * - Third-party Sketchfab frames cannot invoke the token-gated native bridge.
 * - Pauses WebView timers and triggers an autosave on onPause.
 */
public class MainActivity extends Activity {
    private static final String TAG = "CityBuilderPro";
    private static final String HOST = "appassets.androidplatform.net";
    private static final String START_URL = "https://" + HOST + "/index.html";
    private static final int REQ_IMPORT = 4101;
    private static final int REQ_EXPORT = 4102;
    private static final String OFFLINE_ERROR_HTML =
            "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'></head>" +
            "<body style='background:#0b1119;color:#e8eef5;font:15px system-ui;padding:28px'>" +
            "<h2>City Builder Pro asset missing</h2><p>A bundled game file could not be read from the APK. Reinstall the APK.</p></body></html>";

    private WebView webView;
    private String bridgeToken = UUID.randomUUID().toString();
    private ValueCallback<Uri[]> fileChooserCallback;
    private final Map<String, ExportTx> exports = new HashMap<String, ExportTx>();
    private ExportTx pendingExport;

    private static final class ExportTx {
        final String id;
        final String filename;
        final String mime;
        final int expectedChunks;
        final File partFile;
        int received;

        ExportTx(String id, String filename, String mime, int expectedChunks, File partFile) {
            this.id = id;
            this.filename = filename;
            this.mime = mime;
            this.expectedChunks = expectedChunks;
            this.partFile = partFile;
        }
    }

    static final String EXTRA_RETRY = "cbp_retry";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        CityApp.trace(this, "activity-onCreate");

        // A leftover boot trace (or a recorded crash) means the previous launch died before
        // the first frame — including NATIVE WebView/GPU crashes Java cannot catch.
        if (!getIntent().getBooleanExtra(EXTRA_RETRY, false)) {
            String trace = CityApp.readTrace(this);
            String javaCrash = CityApp.consumeJavaCrash(this);
            if (trace != null || javaCrash != null) {
                StringBuilder sb = new StringBuilder();
                sb.append("The previous launch closed during startup before rendering a frame.\n");
                if (javaCrash != null) sb.append("\nLast error:\n").append(javaCrash);
                else sb.append("\nNo Java exception was recorded, so Android/WebView likely crashed natively right after the last step above. Update Android System WebView + Chrome and tap Retry.");
                FaultActivity.show(this, "Startup interrupted on last launch", CityApp.deviceReport(this, sb.toString()));
                finish();
                return;
            }
        }
        CityApp.clearTrace(this);
        CityApp.trace(this, "activity-onCreate-clean");

        try {
            FrameLayout root = new FrameLayout(this);
            root.setBackgroundColor(Color.rgb(11, 17, 25));
            webView = new WebView(this);
            CityApp.trace(this, "webview-created");
            webView.setBackgroundColor(Color.rgb(11, 17, 25));
            webView.setLayoutParams(new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            root.addView(webView);
            setContentView(root);
            CityApp.trace(this, "content-view-set");
            // Immersive mode requires a created AND attached DecorView. Calling Window#getInsetsController()
            // before setContentView() NPEs on OEM Android 15 builds (Vivo PhoneWindow dereferences null mDecor).
            applyImmersive();
            root.post(new Runnable() { @Override public void run() { applyImmersive(); } });

            configureWebView();
            CityApp.trace(this, "webview-configured");
            if (savedInstanceState != null) {
                webView.restoreState(savedInstanceState);
                syncBridgeToken(webView.getUrl());
                if (webView.getUrl() == null) {
                    webView.post(new Runnable() { @Override public void run() { loadStart(); } });
                }
            } else {
                // Post until after attach/layout: avoids OEM WebView races during Activity start.
                webView.post(new Runnable() { @Override public void run() { loadStart(); } });
            }
        } catch (Throwable t) {
            Log.e(TAG, "WebView initialization failed", t);
            FaultActivity.show(this, "Android System WebView could not start", CityApp.deviceReport(this, CityApp.stackOf(t)));
            finish();
        }
    }

    private void loadStart() {
        if (webView == null) return;
        CityApp.trace(this, "loadUrl");
        webView.loadUrl(START_URL + "#cbp-native=" + bridgeToken);
    }

    private String webViewInfo() {
        return CityApp.webViewInfo(this);
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void configureWebView() {
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);       // localStorage + IndexedDB save slots
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);      // SAF content:// import/export
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        try { CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false); }
        catch (Throwable t) { Log.w(TAG, "third-party cookie policy unsupported", t); }
        try { if (Build.VERSION.SDK_INT >= 26) s.setSafeBrowsingEnabled(true); }
        catch (Throwable t) { Log.w(TAG, "setSafeBrowsingEnabled unsupported", t); }

        boolean debuggable = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        try { WebView.setWebContentsDebuggingEnabled(debuggable); }
        catch (Throwable t) { Log.w(TAG, "setWebContentsDebuggingEnabled unsupported", t); }

        webView.addJavascriptInterface(new SaveBridge(), "AndroidSaveBridge");
        CityApp.trace(this, "bridge-attached");
        webView.setWebViewClient(createClient());

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage msg) {
                if (msg != null) {
                    Log.d(TAG, msg.messageLevel() + ": " + msg.message() + " (" + msg.sourceId() + ":" + msg.lineNumber() + ")");
                }
                return true;
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                // Game requests no camera/mic/geolocation permissions.
                if (request != null) request.deny();
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileChooserCallback != null) fileChooserCallback.onReceiveValue(null);
                fileChooserCallback = callback;
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                        "text/plain", "application/json", "application/octet-stream", "application/zip",
                        "application/x-zip-compressed", "model/gltf+json", "model/gltf-binary",
                        "image/png", "image/jpeg", "image/webp"});
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE,
                        params != null && params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                try {
                    startActivityForResult(intent, REQ_IMPORT);
                    return true;
                } catch (ActivityNotFoundException ex) {
                    fileChooserCallback = null;
                    toast("No file picker available on this device.");
                    return false;
                }
            }
        });
    }

    private WebResourceResponse openAssetResponse(String encodedPath) {
        String path = encodedPath == null || encodedPath.length() == 0 ? "/index.html" : encodedPath;
        try {
            path = URLDecoder.decode(path, "UTF-8");
        } catch (UnsupportedEncodingException ignored) { /* UTF-8 always present */ }
        while (path.startsWith("/")) path = path.substring(1);
        if (path.length() == 0) path = "index.html";
        if (path.contains("..") || path.contains("\\") || path.startsWith(".")) {
            return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", null,
                    new ByteArrayInputStream(new byte[0]));
        }
        String assetPath = "www/" + path;
        try {
            AssetManager am = getAssets();
            InputStream in = am.open(assetPath, AssetManager.ACCESS_STREAMING);
            Map<String, String> headers = new HashMap<String, String>();
            headers.put("Cache-Control", "no-cache");
            headers.put("X-Content-Type-Options", "nosniff");
            String mime = mimeFor(path);
            String encoding = mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json") || mime.contains("svg") ? "UTF-8" : null;
            return new WebResourceResponse(mime, encoding, 200, "OK", headers, in);
        } catch (IOException missing) {
            Log.e(TAG, "Missing bundled asset: " + assetPath);
            Map<String, String> headers = new HashMap<String, String>();
            headers.put("Cache-Control", "no-store");
            byte[] body = OFFLINE_ERROR_HTML.getBytes();
            return new WebResourceResponse("text/html", "UTF-8", 404, "Not Found", headers, new ByteArrayInputStream(body));
        }
    }

    private static String mimeFor(String path) {
        String p = path.toLowerCase(Locale.US);
        if (p.endsWith(".html")) return "text/html";
        if (p.endsWith(".js") || p.endsWith(".mjs")) return "text/javascript";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".json") || p.endsWith(".webmanifest")) return "application/json";
        if (p.endsWith(".svg")) return "image/svg+xml";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
        if (p.endsWith(".webp")) return "image/webp";
        if (p.endsWith(".woff2")) return "font/woff2";
        if (p.endsWith(".wasm")) return "application/wasm";
        return "application/octet-stream";
    }

    private void applyImmersive() {
        // Immersive flags are cosmetic: never let an OEM Window/Insets quirk crash startup.
        try {
            Window window = getWindow();
            if (window == null) return;
            if (Build.VERSION.SDK_INT >= 30) {
                // peekDecorView() returns null until setContentView(); View#getWindowInsetsController()
                // returns null until attached. Both are safe — unlike Window#getInsetsController(),
                // which dereferences a null DecorView on Vivo/Funtouch OS 15 (SDK 35).
                final View decor = window.peekDecorView();
                if (decor == null) return;
                final WindowInsetsController c = decor.getWindowInsetsController();
                if (c != null) {
                    c.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                    c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                }
            } else {
                final View decor = window.getDecorView();
                if (decor == null) return;
                decor.setSystemUiVisibility(
                        View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                                | View.SYSTEM_UI_FLAG_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
            }
        } catch (Throwable t) {
            Log.w(TAG, "applyImmersive skipped (non-fatal)", t);
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) applyImmersive();
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        if (webView != null) webView.saveState(outState);
        super.onSaveInstanceState(outState);
    }

    @Override
    protected void onPause() {
        if (webView != null) {
            webView.evaluateJavascript("window.__cbpAndroidPause && window.__cbpAndroidPause()", null);
            webView.onPause();
            webView.pauseTimers();
        }
        super.onPause();
    }

    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        if (webView != null && level >= TRIM_MEMORY_BACKGROUND) {
            // Release cached 3D model templates / thumbnails under OS memory pressure.
            webView.evaluateJavascript("window.__cbpAndroidTrimMemory && window.__cbpAndroidTrimMemory(" + level + ")", null);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        applyImmersive();
        if (webView != null) {
            webView.resumeTimers();
            webView.onResume();
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null) {
            // Escape/back state machine closes dialogs, cancels chains, or opens Pause.
            webView.evaluateJavascript(
                    "(function(){ if (window.__cbpAndroidBack) { window.__cbpAndroidBack(); } else { document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'})); } })()",
                    null);
            applyImmersive();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        for (ExportTx tx : exports.values()) {
            if (tx.partFile.exists()) tx.partFile.delete();
        }
        exports.clear();
        if (webView != null) {
            webView.loadUrl("about:blank");
            webView.stopLoading();
            webView.setWebChromeClient(null);
            webView.setWebViewClient(null);
            webView.removeJavascriptInterface("AndroidSaveBridge");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_IMPORT) {
            ValueCallback<Uri[]> cb = fileChooserCallback;
            fileChooserCallback = null;
            if (cb == null) return;
            if (resultCode == RESULT_OK && data != null) {
                // WebChromeClient's parser preserves every SAF ClipData item for glTF+bin+textures.
                cb.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
            } else {
                cb.onReceiveValue(null);
            }
        } else if (requestCode == REQ_EXPORT) {
            ExportTx tx = pendingExport;
            pendingExport = null;
            if (tx == null) return;
            exports.remove(tx.id);
            if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                writeExportToUri(tx, data.getData());
            } else {
                if (tx.partFile.exists()) tx.partFile.delete();
                toast("Export cancelled — city remains saved in app slots.");
            }
        }
        applyImmersive();
    }

    private void writeExportToUri(ExportTx tx, Uri uri) {
        InputStream in = null;
        OutputStream out = null;
        try {
            out = getContentResolver().openOutputStream(uri, "wt");
            if (out == null) throw new IOException("Cannot open destination");
            in = new FileInputStream(tx.partFile);
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            out.flush();
            toast("Saved " + tx.filename);
        } catch (Exception ex) {
            Log.e(TAG, "Export failed", ex);
            toast("Export failed: " + ex.getMessage());
        } finally {
            closeQuietly(in);
            closeQuietly(out);
            if (tx.partFile.exists()) tx.partFile.delete();
        }
    }

    private void toast(final String msg) {
        runOnUiThread(new Runnable() {
            @Override public void run() { Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show(); }
        });
    }

    private static void closeQuietly(java.io.Closeable c) {
        if (c != null) try { c.close(); } catch (IOException ignored) { /* best effort */ }
    }

    private void syncBridgeToken(String url) {
        if (url == null) return;
        Uri uri = Uri.parse(url);
        if (!HOST.equalsIgnoreCase(uri.getHost())) return;
        String fragment = uri.getFragment();
        if (fragment != null && fragment.startsWith("cbp-native=") && fragment.length() > 11) {
            bridgeToken = fragment.substring(11);
        }
    }

    private boolean trustedBridgeCall(String token) {
        // Constant-time comparison; the URL fragment is never sent in Referer and cross-origin
        // Sketchfab iframes cannot read the parent frame's location or JavaScript globals.
        if (token == null) return false;
        byte[] a = token.getBytes(java.nio.charset.StandardCharsets.US_ASCII);
        byte[] b = bridgeToken.getBytes(java.nio.charset.StandardCharsets.US_ASCII);
        return java.security.MessageDigest.isEqual(a, b);
    }

    private boolean allowedEmbed(Uri uri) {
        if (uri == null || !"https".equalsIgnoreCase(uri.getScheme())) return false;
        String host = uri.getHost();
        return host != null && (host.equalsIgnoreCase("sketchfab.com") || host.toLowerCase(Locale.US).endsWith(".sketchfab.com"));
    }

    private boolean openExternal(Uri uri) {
        if (uri == null || !"https".equalsIgnoreCase(uri.getScheme())) return true;
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(intent);
        } catch (ActivityNotFoundException ex) {
            toast("No browser is available to open this source page.");
        }
        return true;
    }

    public final class SaveBridge {
        @JavascriptInterface
        public String getAppInfo(String token) {
            if (!trustedBridgeCall(token)) return "";
            String version = "0.2.0";
            int code = 4;
            try {
                PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
                if (pi.versionName != null) version = pi.versionName;
                code = pi.versionCode;
            } catch (PackageManager.NameNotFoundException ignored) { /* defaults */ }
            return "{\"platform\":\"android\",\"versionName\":\"" + version + "\",\"versionCode\":" + code
                    + ",\"deviceSdk\":" + Build.VERSION.SDK_INT + ",\"minAppSdk\":24,\"webView\":\""
                    + webViewInfo().replace("\\", "").replace("\"", "'") + "\"}";
        }

        @JavascriptInterface
        public void trace(String token, String step) {
            if (!trustedBridgeCall(token)) return;
            if (step != null && step.length() <= 80) CityApp.trace(MainActivity.this, "js:" + step);
        }

        @JavascriptInterface
        public void bootOk(String token) {
            if (!trustedBridgeCall(token)) return;
            CityApp.trace(MainActivity.this, "js:boot-ok");
            CityApp.clearTrace(MainActivity.this);
        }

        @JavascriptInterface
        public String beginExport(String token, String filename, String mime, int totalChunks) {
            if (!trustedBridgeCall(token)) return "";
            if (totalChunks < 1 || totalChunks > 2048) return "";
            String safe = filename == null ? "city.cbpsave" : filename.replaceAll("[^A-Za-z0-9._-]", "_");
            String id = UUID.randomUUID().toString();
            File dir = new File(getCacheDir(), "exports");
            if (!dir.exists() && !dir.mkdirs()) return "";
            File part = new File(dir, id + ".part");
            ExportTx tx = new ExportTx(id, safe, mime == null ? "text/plain" : mime, totalChunks, part);
            try {
                FileOutputStream fos = new FileOutputStream(part, false);
                fos.close();
            } catch (IOException ex) {
                return "";
            }
            synchronized (exports) { exports.put(id, tx); }
            return id;
        }

        @JavascriptInterface
        public boolean writeExportChunk(String token, String txId, int index, String chunk) {
            if (!trustedBridgeCall(token)) return false;
            ExportTx tx;
            synchronized (exports) { tx = exports.get(txId); }
            if (tx == null || index != tx.received || chunk == null) return false;
            FileOutputStream fos = null;
            try {
                // Chunks are ASCII (CBPG1:/CBPS1: base64 or plain UTF-8 fallback).
                byte[] bytes = chunk.getBytes("UTF-8");
                fos = new FileOutputStream(tx.partFile, true);
                fos.write(bytes);
                fos.getFD().sync();
                tx.received++;
                return true;
            } catch (IOException ex) {
                return false;
            } finally {
                closeQuietly(fos);
            }
        }

        @JavascriptInterface
        public boolean finishExport(String token, String txId) {
            if (!trustedBridgeCall(token)) return false;
            final ExportTx tx;
            synchronized (exports) { tx = exports.get(txId); }
            if (tx == null || tx.received != tx.expectedChunks || pendingExport != null) {
                if (tx != null) {
                    synchronized (exports) { exports.remove(txId); }
                    if (tx.partFile.exists()) tx.partFile.delete();
                }
                return false;
            }
            pendingExport = tx;
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType(tx.mime);
                    intent.putExtra(Intent.EXTRA_TITLE, tx.filename);
                    try {
                        startActivityForResult(intent, REQ_EXPORT);
                    } catch (ActivityNotFoundException ex) {
                        pendingExport = null;
                        synchronized (exports) { exports.remove(tx.id); }
                        if (tx.partFile.exists()) tx.partFile.delete();
                        toast("No document provider available for export.");
                    }
                }
            });
            return true;
        }

        @JavascriptInterface
        public void haptic(String token, int ms) {
            if (!trustedBridgeCall(token)) return;
            try {
                Vibrator v = (Vibrator) getSystemService(VIBRATOR_SERVICE);
                if (v != null && v.hasVibrator()) v.vibrate(Math.max(5, Math.min(60, ms)));
            } catch (SecurityException ignored) { /* optional haptics */ }
        }

        @JavascriptInterface
        public void setImmersive(String token) {
            if (!trustedBridgeCall(token)) return;
            runOnUiThread(new Runnable() {
                @Override public void run() { applyImmersive(); }
            });
        }
    }

    private WebViewClient createClient() {
        // RenderProcessGoneDetail only exists on API 26+; keep it in a subclass that ART only
        // loads on API 26+, so API 24/25 devices never verify a missing method signature type.
        return Build.VERSION.SDK_INT >= 26 ? new GameClientApi26() : new GameClient();
    }

    @android.annotation.TargetApi(26)
    private class GameClientApi26 extends GameClient {
        @Override
        public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
            String why = Build.VERSION.SDK_INT >= 26 && detail != null && detail.didCrash()
                    ? "WebView renderer crashed (GPU driver or out-of-memory)." : "WebView renderer was killed (out-of-memory).";
            FaultActivity.show(MainActivity.this, "WebView renderer stopped",
                    CityApp.deviceReport(MainActivity.this, why + "\nUpdate Android System WebView / Chrome and retry."));
            if (webView != null) { webView.destroy(); webView = null; }
            finish();
            return true;
        }
    }

    private class GameClient extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            if (request == null || request.getUrl() == null) return null;
            Uri uri = request.getUrl();
            if (!HOST.equalsIgnoreCase(uri.getHost())) {
                Map<String, String> headers = request.getRequestHeaders();
                String dest = headers == null ? null : headers.get("Sec-Fetch-Dest");
                if ("iframe".equalsIgnoreCase(dest) && !allowedEmbed(uri)) {
                    return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", null,
                            new ByteArrayInputStream(new byte[0]));
                }
                return null;
            }
            if (!"GET".equalsIgnoreCase(request.getMethod())) {
                return new WebResourceResponse("text/plain", "UTF-8", 405, "Method Not Allowed", null,
                        new ByteArrayInputStream(new byte[0]));
            }
            CityApp.trace(MainActivity.this, "request:" + uri.getEncodedPath());
            return openAssetResponse(uri.getEncodedPath());
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request != null ? request.getUrl() : null;
            if (uri == null) return true;
            if (HOST.equalsIgnoreCase(uri.getHost())) return false;
            if (request != null && !request.isForMainFrame()) return !allowedEmbed(uri);
            return openExternal(uri);
        }

        @Override
        public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
            super.onPageStarted(view, url, favicon);
            syncBridgeToken(url);
            CityApp.trace(MainActivity.this, "page-started");
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            super.onReceivedError(view, request, error);
            if (request != null && request.isForMainFrame()) {
                FaultActivity.show(MainActivity.this, "Could not load the bundled game",
                        CityApp.deviceReport(MainActivity.this, String.valueOf(error != null ? error.getDescription() : "main frame load error")));
                finish();
            }
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
            super.onReceivedHttpError(view, request, response);
            if (request != null && request.isForMainFrame() && response != null) {
                FaultActivity.show(MainActivity.this, "Bundled game file missing (HTTP " + response.getStatusCode() + ")",
                        CityApp.deviceReport(MainActivity.this, request.getUrl() + " -> reinstall the APK"));
                finish();
            }
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            applyImmersive();
        }
    }
}
