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
 *   IndexedDB get a stable, non-file origin without AndroidX or INTERNET permission.
 * - Landscape-first immersive UI; hardware Back maps to the app's Escape/back state machine.
 * - Save export/import use Storage Access Framework (no broad storage permission).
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

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        installCrashReporter();
        applyImmersive();

        try {
            FrameLayout root = new FrameLayout(this);
            root.setBackgroundColor(Color.rgb(11, 17, 25));
            // On devices with a missing/disabled/broken WebView provider this constructor
            // throws; surface a readable fix instead of a silent "keeps stopping" crash.
            webView = new WebView(this);
            webView.setBackgroundColor(Color.rgb(11, 17, 25));
            webView.setLayoutParams(new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            root.addView(webView);
            setContentView(root);

            configureWebView();
            if (savedInstanceState != null) {
                webView.restoreState(savedInstanceState);
                if (webView.getUrl() == null) webView.loadUrl(START_URL);
            } else {
                webView.loadUrl(START_URL);
            }
        } catch (Throwable t) {
            Log.e(TAG, "WebView initialization failed", t);
            showNativeFault("Android System WebView could not start", t);
        }
    }

    private int faultRecursions = 0;

    private void installCrashReporter() {
        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) == 0) return;
        final Thread.UncaughtExceptionHandler previous = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler(new Thread.UncaughtExceptionHandler() {
            @Override
            public void uncaughtException(Thread thread, Throwable throwable) {
                Log.e(TAG, "Fatal crash", throwable);
                if (Looper.myLooper() == Looper.getMainLooper() && faultRecursions < 3) {
                    // We are on the UI thread and the Looper has unwound: render synchronously
                    // and keep looping so the user can actually read/copy the report instead of
                    // Android killing the process the moment this handler returns.
                    faultRecursions++;
                    showNativeFault("City Builder Pro hit an unexpected error", throwable);
                    while (faultRecursions < 3) {
                        try {
                            Looper.loop();
                        } catch (Throwable next) {
                            faultRecursions++;
                            Log.e(TAG, "Crash while showing fault screen", next);
                            if (faultRecursions < 3) showNativeFault("City Builder Pro hit an unexpected error", next);
                        }
                    }
                }
                if (previous != null) previous.uncaughtException(thread, throwable);
            }
        });
    }

    private static String stackOf(Throwable t) {
        StringWriter sw = new StringWriter();
        t.printStackTrace(new PrintWriter(sw));
        return sw.toString();
    }

    private String webViewInfo() {
        try {
            if (Build.VERSION.SDK_INT >= 26) {
                PackageInfo pi = WebView.getCurrentWebViewPackage();
                if (pi != null) return pi.packageName + " " + pi.versionName;
            }
        } catch (Throwable ignored) { /* optional */ }
        return "unknown (API < 26 or provider missing)";
    }

    private void showNativeFault(String title, Throwable t) {
        final String report = "City Builder Pro 0.1.1 (versionCode 2)\n"
                + "Device SDK: " + Build.VERSION.SDK_INT + " (" + Build.MANUFACTURER + " " + Build.MODEL + ")\n"
                + "WebView: " + webViewInfo() + "\n\n" + stackOf(t);
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.rgb(11, 17, 25));
        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        int pad = (int) (20 * getResources().getDisplayMetrics().density);
        col.setPadding(pad, pad, pad, pad);
        TextView h = new TextView(this);
        h.setText(title);
        h.setTextColor(Color.rgb(252, 165, 165));
        h.setTextSize(19);
        col.addView(h);
        TextView help = new TextView(this);
        help.setText("Update \"Android System WebView\" and Chrome in the Play Store, then reopen. "
                + "If it still fails, send this report (screenshot is fine).");
        help.setTextColor(Color.rgb(203, 213, 225));
        help.setTextSize(14);
        help.setPadding(0, pad / 2, 0, pad / 2);
        col.addView(help);
        TextView body = new TextView(this);
        body.setText(report);
        body.setTextIsSelectable(true);
        body.setTextColor(Color.rgb(226, 232, 240));
        body.setTextSize(12);
        col.addView(body);
        Button store = new Button(this);
        store.setText("Update Android System WebView");
        store.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { openWebViewStore(); }
        });
        col.addView(store);
        Button copy = new Button(this);
        copy.setText("Copy error report");
        copy.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) {
                    cm.setPrimaryClip(ClipData.newPlainText("City Builder Pro error", report));
                    toast("Report copied — paste it to the developer.");
                }
            }
        });
        col.addView(copy);
        scroll.addView(col);
        setContentView(scroll);
    }

    private void openWebViewStore() {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=com.google.android.webview")));
        } catch (ActivityNotFoundException ex) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW,
                        Uri.parse("https://play.google.com/store/apps/details?id=com.google.android.webview")));
            } catch (ActivityNotFoundException ignored) {
                toast("No Play Store or browser found. Enable/update Android System WebView in Settings > Apps.");
            }
        }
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
        if (Build.VERSION.SDK_INT >= 26) s.setSafeBrowsingEnabled(false); // fully offline shell

        boolean debuggable = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        WebView.setWebContentsDebuggingEnabled(debuggable);

        webView.addJavascriptInterface(new SaveBridge(), "AndroidSaveBridge");
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (request == null || request.getUrl() == null) return null;
                Uri uri = request.getUrl();
                if (!HOST.equalsIgnoreCase(uri.getHost())) return null;
                if (!"GET".equalsIgnoreCase(request.getMethod())) {
                    return new WebResourceResponse("text/plain", "UTF-8", 405, "Method Not Allowed", null,
                            new ByteArrayInputStream(new byte[0]));
                }
                return openAssetResponse(uri.getEncodedPath());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request != null ? request.getUrl() : null;
                return uri == null || !HOST.equalsIgnoreCase(uri.getHost());
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request != null && request.isForMainFrame()) {
                    showNativeFault("Could not load the bundled game",
                            new IOException(String.valueOf(error != null ? error.getDescription() : "main frame load error")));
                }
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                super.onReceivedHttpError(view, request, response);
                if (request != null && request.isForMainFrame() && response != null) {
                    showNativeFault("Bundled game file missing (HTTP " + response.getStatusCode() + ")",
                            new IOException(request.getUrl() + " -> reinstall the APK"));
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                applyImmersive();
            }
        });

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
                intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"text/plain", "application/json", "application/octet-stream"});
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
        Window window = getWindow();
        if (Build.VERSION.SDK_INT >= 30) {
            final WindowInsetsController c = window.getInsetsController();
            if (c != null) {
                c.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            final View decor = window.getDecorView();
            decor.setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                            | View.SYSTEM_UI_FLAG_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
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
                if (data.getClipData() != null && data.getClipData().getItemCount() > 0) {
                    cb.onReceiveValue(new Uri[]{data.getClipData().getItemAt(0).getUri()});
                } else if (data.getData() != null) {
                    cb.onReceiveValue(new Uri[]{data.getData()});
                } else {
                    cb.onReceiveValue(null);
                }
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

    public final class SaveBridge {
        @JavascriptInterface
        public String getAppInfo() {
            String version = "0.1.1";
            int code = 2;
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
        public String beginExport(String filename, String mime, int totalChunks) {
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
        public boolean writeExportChunk(String txId, int index, String chunk) {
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
        public boolean finishExport(String txId) {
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
        public void haptic(int ms) {
            try {
                Vibrator v = (Vibrator) getSystemService(VIBRATOR_SERVICE);
                if (v != null && v.hasVibrator()) v.vibrate(Math.max(5, Math.min(60, ms)));
            } catch (SecurityException ignored) { /* optional haptics */ }
        }

        @JavascriptInterface
        public void setImmersive() {
            runOnUiThread(new Runnable() {
                @Override public void run() { applyImmersive(); }
            });
        }
    }
}
