package com.citybuilderpro.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

/** Standalone, dependency-free error screen so startup failures are never a silent app close. */
public class FaultActivity extends Activity {
    private static final String EXTRA_TITLE = "title";
    private static final String EXTRA_REPORT = "report";

    static void show(Context c, String title, String report) {
        Intent i = new Intent(c, FaultActivity.class);
        i.putExtra(EXTRA_TITLE, title);
        i.putExtra(EXTRA_REPORT, report);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        try {
            c.startActivity(i);
        } catch (Throwable t) {
            android.util.Log.e(CityApp.TAG, "Could not open FaultActivity", t);
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        final String title = getIntent().getStringExtra(EXTRA_TITLE) != null
                ? getIntent().getStringExtra(EXTRA_TITLE) : "City Builder Pro could not start";
        final String report = getIntent().getStringExtra(EXTRA_REPORT) != null
                ? getIntent().getStringExtra(EXTRA_REPORT) : "No details captured.";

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
        help.setText("Update \"Android System WebView\" and Chrome in the Play Store, then tap Retry. "
                + "If it still fails, tap Copy error report and send it to the developer (a screenshot also works).");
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

        Button retry = new Button(this);
        retry.setText("Retry");
        retry.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                CityApp.clearTrace(FaultActivity.this);
                Intent i = new Intent(FaultActivity.this, MainActivity.class);
                i.putExtra(MainActivity.EXTRA_RETRY, true);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
                startActivity(i);
                finish();
            }
        });
        col.addView(retry);

        Button copy = new Button(this);
        copy.setText("Copy error report");
        copy.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) {
                    cm.setPrimaryClip(ClipData.newPlainText("City Builder Pro error", report));
                    Toast.makeText(FaultActivity.this, "Report copied — paste it to the developer.", Toast.LENGTH_LONG).show();
                }
            }
        });
        col.addView(copy);

        Button store = new Button(this);
        store.setText("Update Android System WebView");
        store.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=com.google.android.webview")));
                } catch (ActivityNotFoundException ex) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW,
                                Uri.parse("https://play.google.com/store/apps/details?id=com.google.android.webview")));
                    } catch (ActivityNotFoundException ignored) {
                        Toast.makeText(FaultActivity.this, "Enable/update Android System WebView in Settings > Apps.", Toast.LENGTH_LONG).show();
                    }
                }
            }
        });
        col.addView(store);

        scroll.addView(col);
        setContentView(scroll);
    }
}
