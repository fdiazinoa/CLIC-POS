package com.clicpos.app;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.Trace;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

/** Native panel for choosing a presentation already prepared by Ventas. */
@CapacitorPlugin(name = "NativePresentationPicker")
public class NativePresentationPicker extends Plugin {
    private static final class Session {
        final String requestId;
        final PluginCall call;
        FrameLayout overlay;
        View background;
        int previousAccessibility;
        boolean backgroundAccessibilityChanged;
        OnBackPressedCallback backCallback;
        String optionId;

        Session(String requestId, PluginCall call) {
            this.requestId = requestId;
            this.call = call;
        }
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    // The overlay and its session belong to the activity's main thread.
    private Session active;
    private boolean stopped;

    @PluginMethod
    public void show(PluginCall call) {
        String requestId = call.getString("requestId");
        String title = call.getString("title");
        JSArray rows = call.getArray("rows");
        if (blank(requestId) || blank(title) || rows == null || rows.length() == 0) {
            call.reject("Invalid presentation picker");
            return;
        }

        String[] optionIds = new String[rows.length()];
        CharSequence[] labels = new CharSequence[rows.length()];
        for (int index = 0; index < rows.length(); index++) {
            JSONObject row = rows.optJSONObject(index);
            if (row == null || !(row.opt("id") instanceof String)
                    || !(row.opt("label") instanceof String) || !(row.opt("detail") instanceof String)) {
                call.reject("Invalid presentation option");
                return;
            }
            String id = row.optString("id");
            String label = row.optString("label");
            String detail = row.optString("detail");
            if (blank(id) || blank(label)) {
                call.reject("Invalid presentation option");
                return;
            }
            optionIds[index] = id;
            labels[index] = blank(detail) ? label : label + "\n" + detail;
        }

        main.post(() -> open(requestId, title, optionIds, labels, call));
    }

    @PluginMethod
    public void dismiss(PluginCall call) {
        String requestId = call.getString("requestId");
        main.post(() -> {
            if (active != null && active.requestId.equals(requestId)) finish(active);
            call.resolve();
        });
    }

    private void open(String requestId, String title, String[] optionIds, CharSequence[] labels, PluginCall call) {
        AppCompatActivity activity = getActivity();
        if (stopped || activity == null || activity.isFinishing() || activity.isDestroyed()) {
            call.reject("Presentation picker activity is unavailable");
            return;
        }
        if (active != null) finish(active);

        Session session = new Session(requestId, call);
        Trace.beginSection("POS:showNativePresentation");
        try {
            FrameLayout root = activity.findViewById(android.R.id.content);
            session.overlay = new FrameLayout(activity);
            session.overlay.setClickable(true);
            session.overlay.setFocusableInTouchMode(true);
            session.overlay.setOnKeyListener((view, keyCode, event) -> {
                if (keyCode != KeyEvent.KEYCODE_ESCAPE) return false;
                if (event.getAction() == KeyEvent.ACTION_UP) finish(session);
                return true;
            });

            LinearLayout panel = new LinearLayout(activity);
            panel.setOrientation(LinearLayout.VERTICAL);
            panel.setPadding(dp(activity, 16), dp(activity, 12), dp(activity, 16), dp(activity, 8));
            panel.setBackground(rounded(Color.WHITE, dp(activity, 14), Color.rgb(218, 225, 235)));
            FrameLayout.LayoutParams panelLayout = new FrameLayout.LayoutParams(
                    Math.min(dp(activity, 420), Math.max(dp(activity, 100), root.getWidth() - dp(activity, 32))),
                    ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER);
            session.overlay.addView(panel, panelLayout);

            TextView heading = new TextView(activity);
            heading.setText(title);
            heading.setTextColor(Color.rgb(24, 38, 60));
            heading.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
            heading.setTypeface(heading.getTypeface(), android.graphics.Typeface.BOLD);
            heading.setPadding(dp(activity, 8), dp(activity, 4), dp(activity, 8), dp(activity, 8));
            panel.addView(heading);

            ScrollView scroll = new ScrollView(activity);
            LinearLayout options = new LinearLayout(activity);
            options.setOrientation(LinearLayout.VERTICAL);
            scroll.addView(options);
            panel.addView(scroll, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
            for (int index = 0; index < labels.length; index++) {
                String optionId = optionIds[index];
                Button row = button(activity, labels[index]);
                row.setOnClickListener(view -> {
                    session.optionId = optionId;
                    finish(session);
                });
                options.addView(row, new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            }

            Button close = button(activity, "Cerrar");
            close.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
            close.setOnClickListener(view -> finish(session));
            panel.addView(close);

            session.background = root.getChildAt(0);
            session.backCallback = new OnBackPressedCallback(true) {
                @Override
                public void handleOnBackPressed() {
                    finish(session);
                }
            };
            activity.getOnBackPressedDispatcher().addCallback(session.backCallback);
            active = session;
            root.addView(session.overlay, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            // Blurring the search field before submitting the first frame can
            // invalidate the WebView while Android is drawing the selector.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && root.isHardwareAccelerated()) {
                root.getViewTreeObserver().registerFrameCommitCallback(() ->
                        main.post(() -> focusPicker(session)));
            } else {
                focusPicker(session);
            }
        } catch (RuntimeException error) {
            if (active == session) active = null;
            detach(session);
            call.reject("Could not show presentation picker", error);
        } finally {
            Trace.endSection();
        }
    }

    private void focusPicker(Session session) {
        if (active != session) return;
        if (session.background != null) {
            session.previousAccessibility = session.background.getImportantForAccessibility();
            session.background.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
            session.backgroundAccessibilityChanged = true;
        }
        session.overlay.requestFocus();
    }

    private static Button button(Context context, CharSequence label) {
        Button button = new Button(context);
        button.setText(label);
        button.setAllCaps(false);
        button.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        button.setTextColor(Color.rgb(32, 51, 78));
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        button.setMinHeight(dp(context, 48));
        button.setPadding(dp(context, 8), dp(context, 4), dp(context, 8), dp(context, 4));
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(Color.rgb(221, 232, 247)), null,
                rounded(Color.WHITE, dp(context, 8), Color.TRANSPARENT)));
        return button;
    }

    private static GradientDrawable rounded(int fill, int radius, int stroke) {
        GradientDrawable background = new GradientDrawable();
        background.setColor(fill);
        background.setCornerRadius(radius);
        background.setStroke(1, stroke);
        return background;
    }

    private static int dp(Context context, int value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }

    private static void detach(Session session) {
        if (session.overlay != null && session.overlay.getParent() instanceof ViewGroup root) {
            root.removeView(session.overlay);
        }
        if (session.backCallback != null) session.backCallback.remove();
        if (session.backgroundAccessibilityChanged) {
            session.background.setImportantForAccessibility(session.previousAccessibility);
        }
    }

    private void finish(Session session) {
        if (session == null || active != session) return;
        active = null;
        detach(session);
        JSObject result = new JSObject();
        if (session.optionId != null) result.put("optionId", session.optionId);
        session.call.resolve(result);
    }

    @Override
    protected void handleOnStart() {
        stopped = false;
    }

    @Override
    protected void handleOnStop() {
        stopped = true;
        finish(active);
    }

    @Override
    protected void handleOnDestroy() {
        stopped = true;
        finish(active);
    }

    private static boolean blank(String value) {
        return value == null || value.trim().isEmpty();
    }
}
