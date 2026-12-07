package com.clicpos.app;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Bitmap;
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

import java.util.ArrayList;
import java.util.List;

/** Native panel for choosing a presentation already prepared by Ventas. */
@CapacitorPlugin(name = "NativePresentationPicker")
public class NativePresentationPicker extends Plugin {
    private record Row(String id, String label, String detail) {}
    private record Content(String title, List<Row> rows) {}
    private record Prepared(Content content, FrameLayout overlay, int rootWidth) {}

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
    private Prepared prepared;
    private boolean stopped;

    @PluginMethod
    public void prepare(PluginCall call) {
        Content content = readContent(call);
        if (content == null) {
            call.reject("Invalid presentation picker");
            return;
        }
        main.post(() -> {
            AppCompatActivity activity = getActivity();
            if (!available(activity) || active != null) {
                call.resolve();
                return;
            }
            try {
                FrameLayout root = activity.findViewById(android.R.id.content);
                if (prepared == null || !matches(prepared, content, root)) {
                    clearPrepared();
                    FrameLayout overlay = buildOverlay(activity, root, content);
                    overlay.setVisibility(View.INVISIBLE);
                    attach(root, overlay);
                    prepared = new Prepared(content, overlay, root.getWidth());
                    if (Build.SUPPORTED_ABIS.length > 0) {
                        String abi = Build.SUPPORTED_ABIS[0];
                        if ("arm64-v8a".equals(abi)) warmPanelLayer(overlay, View.LAYER_TYPE_HARDWARE);
                        else if ("x86_64".equals(abi) || "x86".equals(abi)) warmPanelLayer(overlay, View.LAYER_TYPE_SOFTWARE);
                    }
                }
                call.resolve();
            } catch (RuntimeException error) {
                clearPrepared();
                call.reject("Could not prepare presentation picker", error);
            }
        });
    }

    @PluginMethod
    public void discardPrepared(PluginCall call) {
        main.post(() -> {
            clearPrepared();
            call.resolve();
        });
    }

    @PluginMethod
    public void show(PluginCall call) {
        String requestId = call.getString("requestId");
        Content content = readContent(call);
        if (blank(requestId) || content == null) {
            call.reject("Invalid presentation picker");
            return;
        }
        main.post(() -> open(requestId, content, call));
    }

    private static Content readContent(PluginCall call) {
        String title = call.getString("title");
        JSArray rows = call.getArray("rows");
        if (blank(title) || rows == null || rows.length() == 0) return null;

        List<Row> options = new ArrayList<>(rows.length());
        for (int index = 0; index < rows.length(); index++) {
            JSONObject row = rows.optJSONObject(index);
            if (row == null || !(row.opt("id") instanceof String)
                    || !(row.opt("label") instanceof String) || !(row.opt("detail") instanceof String)) return null;
            String id = row.optString("id");
            String label = row.optString("label");
            if (blank(id) || blank(label)) return null;
            options.add(new Row(id, label, row.optString("detail")));
        }
        return new Content(title, options);
    }

    @PluginMethod
    public void dismiss(PluginCall call) {
        String requestId = call.getString("requestId");
        main.post(() -> {
            if (active != null && active.requestId.equals(requestId)) finish(active);
            call.resolve();
        });
    }

    private boolean available(AppCompatActivity activity) {
        return !stopped && activity != null && !activity.isFinishing() && !activity.isDestroyed();
    }

    private static boolean matches(Prepared candidate, Content content, FrameLayout root) {
        return candidate.content().equals(content) && candidate.overlay().getParent() == root
                && candidate.rootWidth() == root.getWidth();
    }

    private void open(String requestId, Content content, PluginCall call) {
        AppCompatActivity activity = getActivity();
        if (!available(activity)) {
            call.reject("Presentation picker activity is unavailable");
            return;
        }
        if (active != null) finish(active);

        Session session = new Session(requestId, call);
        Trace.beginSection("POS:showNativePresentation");
        try {
            FrameLayout root = activity.findViewById(android.R.id.content);
            session.background = root.getChildAt(0);
            if (prepared != null && matches(prepared, content, root)) {
                session.overlay = prepared.overlay();
                prepared = null;
            } else {
                clearPrepared();
                session.overlay = buildOverlay(activity, root, content);
            }
            session.backCallback = new OnBackPressedCallback(true) {
                @Override
                public void handleOnBackPressed() {
                    finish(session);
                }
            };
            activity.getOnBackPressedDispatcher().addCallback(session.backCallback);
            active = session;
            if (session.overlay.getParent() == null) attach(root, session.overlay);
            session.overlay.setVisibility(View.VISIBLE);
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

    private FrameLayout buildOverlay(AppCompatActivity activity, FrameLayout root, Content content) {
        FrameLayout overlay = new FrameLayout(activity);
        overlay.setClickable(true);
        overlay.setFocusableInTouchMode(true);
        overlay.setOnKeyListener((view, keyCode, event) -> {
            if (keyCode != KeyEvent.KEYCODE_ESCAPE) return false;
            if (event.getAction() == KeyEvent.ACTION_UP) finishOverlay(overlay, null);
            return true;
        });

        LinearLayout panel = new LinearLayout(activity);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(activity, 16), dp(activity, 12), dp(activity, 16), dp(activity, 8));
        panel.setBackground(rounded(Color.WHITE, dp(activity, 14), Color.rgb(218, 225, 235)));
        FrameLayout.LayoutParams panelLayout = new FrameLayout.LayoutParams(
                Math.min(dp(activity, 420), Math.max(dp(activity, 100), root.getWidth() - dp(activity, 32))),
                ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER);
        overlay.addView(panel, panelLayout);

        TextView heading = new TextView(activity);
        heading.setText(content.title());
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
        for (Row option : content.rows()) {
            Button row = button(activity, blank(option.detail()) ? option.label() : option.label() + "\n" + option.detail());
            row.setOnClickListener(view -> finishOverlay(overlay, option.id()));
            options.addView(row, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        }

        Button close = button(activity, "Cerrar");
        close.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        close.setOnClickListener(view -> finishOverlay(overlay, null));
        panel.addView(close);
        return overlay;
    }

    private static void attach(FrameLayout root, FrameLayout overlay) {
        root.addView(overlay, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void warmPanelLayer(FrameLayout overlay, int layerType) {
        View panel = overlay.getChildAt(0);
        if (!panel.isHardwareAccelerated()) return;
        if (layerType == View.LAYER_TYPE_HARDWARE) panel.setLayerType(layerType, null);
        panel.addOnLayoutChangeListener(new View.OnLayoutChangeListener() {
            @Override
            public void onLayoutChange(View view, int left, int top, int right, int bottom,
                    int oldLeft, int oldTop, int oldRight, int oldBottom) {
                if (right <= left || bottom <= top) return;
                view.removeOnLayoutChangeListener(this);
                // Submit the small panel's layer while it is still hidden behind the search.
                view.post(() -> {
                    if (!view.isAttachedToWindow() || overlay.getVisibility() != View.INVISIBLE) return;
                    // Limit the software cache to the small, static chooser. A large list
                    // should keep its normal hardware display lists when it scrolls.
                    if (layerType == View.LAYER_TYPE_SOFTWARE && (long) view.getWidth() * view.getHeight() > 512 * 512) return;
                    try {
                        if (layerType == View.LAYER_TYPE_SOFTWARE) view.setLayerType(layerType, null);
                        view.buildLayer();
                        if (layerType == View.LAYER_TYPE_SOFTWARE && !uploadSoftwareLayer(view)) {
                            view.setLayerType(View.LAYER_TYPE_NONE, null);
                        }
                    } catch (RuntimeException error) {
                        // Preparation is optional. Keep the regular draw path available.
                        view.setLayerType(View.LAYER_TYPE_NONE, null);
                    }
                });
            }
        });
    }

    @SuppressWarnings("deprecation")
    private static boolean uploadSoftwareLayer(View panel) {
        // The software layer uses this same bitmap when the parent becomes visible.
        Bitmap cache = panel.getDrawingCache(true);
        if (cache == null) return false;
        cache.prepareToDraw();
        return true;
    }

    private void finishOverlay(FrameLayout overlay, String optionId) {
        if (active == null || active.overlay != overlay) return;
        active.optionId = optionId;
        finish(active);
    }

    private void clearPrepared() {
        if (prepared == null) return;
        removeOverlay(prepared.overlay());
        prepared = null;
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

    private static void removeOverlay(FrameLayout overlay) {
        if (overlay != null && overlay.getParent() instanceof ViewGroup root) root.removeView(overlay);
    }

    private static void detach(Session session) {
        removeOverlay(session.overlay);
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
        clearPrepared();
        finish(active);
    }

    @Override
    protected void handleOnDestroy() {
        stopped = true;
        clearPrepared();
        finish(active);
    }

    private static boolean blank(String value) {
        return value == null || value.trim().isEmpty();
    }
}
