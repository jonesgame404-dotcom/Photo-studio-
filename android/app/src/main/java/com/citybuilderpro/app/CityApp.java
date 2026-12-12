package com.citybuilderpro.app;

import android.app.Application;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.WebView;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.PrintWriter;
import java.io.StringWriter;

/**
 * Process-wide startup guard, installed BEFORE any Activity/theme is inflated.
 * - Traps uncaught Java exceptions on ANY thread and routes them to FaultActivity
 *   (instead of Android killing the app ~1s after launch with no explanation).
 * - Records lightweight boot breadcrumbs on disk so even a NATIVE WebView/GPU crash
 *   (SIGSEGV, uncatchable in Java) reveals the exact step it died on at next launch.
 */
public class CityApp extends Application {
    static final String TAG = "CityBuilderPro";
    private static final String TRACE_FILE = "boot_trace.txt";
    private static final String PREFS = "cbp_shell";
    private static final String KEY_LAST_REPORT = "last_java_crash";
    private static final Object TRACE_LOCK = new Object();
    private static int faultRecursions = 0;

    @Override
    public void onCreate() {
        super.onCreate();
        installCrashGuard(this);
        trace(this, "app-onCreate");
    }

    static void installCrashGuard(final Context app) {
        final Thread.UncaughtExceptionHandler previous = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler(new Thread.UncaughtExceptionHandler() {
            @Override
            public void uncaughtException(Thread thread, Throwable throwable) {
                final String report = "Uncaught exception on thread '" + thread.getName() + "'\n\n" + stackOf(throwable);
                Log.e(TAG, report);
                recordJavaCrash(app, report);
                final boolean main = Looper.myLooper() == Looper.getMainLooper();
                if (main && faultRecursions < 3) {
                    faultRecursions++;
                    FaultActivity.show(app, "City Builder Pro hit a startup error", deviceReport(app, report));
                    while (faultRecursions < 3) {
                        try {
                            Looper.loop();
                        } catch (Throwable next) {
                            faultRecursions++;
                            if (faultRecursions < 3) {
                                FaultActivity.show(app, "City Builder Pro hit a startup error", deviceReport(app, stackOf(next)));
                            }
                        }
                    }
                    if (previous != null) previous.uncaughtException(thread, throwable);
                } else if (!main) {
                    new Handler(Looper.getMainLooper()).post(new Runnable() {
                        @Override public void run() {
                            FaultActivity.show(app, "City Builder Pro hit a startup error", deviceReport(app, report));
                        }
                    });
                    // Park the failed background thread: delegating to the system handler would
                    // kill the whole process before the user can read the error.
                    for (;;) {
                        try { Thread.sleep(3600000L); } catch (InterruptedException ignored) { /* stay parked */ }
                    }
                } else if (previous != null) {
                    previous.uncaughtException(thread, throwable);
                }
            }
        });
    }

    static String stackOf(Throwable t) {
        StringWriter sw = new StringWriter();
        t.printStackTrace(new PrintWriter(sw));
        return sw.toString();
    }

    static String webViewInfo(Context c) {
        try {
            if (Build.VERSION.SDK_INT >= 26) {
                PackageInfo pi = WebView.getCurrentWebViewPackage();
                if (pi != null) return pi.packageName + " " + pi.versionName;
            }
        } catch (Throwable ignored) { /* provider may be absent */ }
        return "unavailable";
    }

    static String deviceReport(Context c, String body) {
        return "City Builder Pro 0.3.0 (versionCode 6)\n"
                + "Device: " + Build.MANUFACTURER + " " + Build.MODEL + " (SDK " + Build.VERSION.SDK_INT + ")\n"
                + "WebView: " + webViewInfo(c) + "\n"
                + "Boot steps reached:\n" + (readTrace(c) == null ? "(none)" : readTrace(c))
                + "\n" + body;
    }

    static void trace(Context c, String step) {
        Log.i(TAG, "boot: " + step);
        synchronized (TRACE_LOCK) {
            FileOutputStream fos = null;
            try {
                File f = new File(c.getFilesDir(), TRACE_FILE);
                if (f.exists() && f.length() > 4096) return;
                fos = new FileOutputStream(f, true);
                fos.write((step + "\n").getBytes("UTF-8"));
                fos.getFD().sync();
            } catch (Exception ignored) { /* diagnostics must never crash the app */ }
            finally { closeQuietly(fos); }
        }
    }

    static String readTrace(Context c) {
        synchronized (TRACE_LOCK) {
            FileInputStream fis = null;
            try {
                File f = new File(c.getFilesDir(), TRACE_FILE);
                if (!f.exists()) return null;
                fis = new FileInputStream(f);
                byte[] buf = new byte[(int) Math.min(8192, f.length())];
                int n = fis.read(buf);
                return n > 0 ? new String(buf, 0, n, "UTF-8") : null;
            } catch (Exception e) {
                return null;
            } finally { closeQuietly(fis); }
        }
    }

    static void clearTrace(Context c) {
        synchronized (TRACE_LOCK) {
            try { new File(c.getFilesDir(), TRACE_FILE).delete(); } catch (Exception ignored) { }
        }
    }

    static void recordJavaCrash(Context c, String report) {
        try {
            SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            p.edit().putString(KEY_LAST_REPORT, report).commit();
        } catch (Exception ignored) { }
    }

    static String consumeJavaCrash(Context c) {
        try {
            SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String r = p.getString(KEY_LAST_REPORT, null);
            if (r != null) p.edit().remove(KEY_LAST_REPORT).commit();
            return r;
        } catch (Exception e) {
            return null;
        }
    }

    private static void closeQuietly(java.io.Closeable c) {
        if (c != null) try { c.close(); } catch (IOException ignored) { }
    }
}
