package com.clicpos.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.os.Handler;
import android.os.Looper;
import android.os.Trace;
import android.view.Window;
import android.view.WindowManager;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

/** Small native window for choosing a presentation already prepared by Ventas. */
@CapacitorPlugin(name = "NativePresentationPicker")
public class NativePresentationPicker extends Plugin {
    private static final class Session {
        final String requestId;
        final PluginCall call;
        AlertDialog dialog;
        String optionId;

        Session(String requestId, PluginCall call) {
            this.requestId = requestId;
            this.call = call;
        }
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    // The window and its session belong to the activity's main thread.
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
        Activity activity = getActivity();
        if (stopped || activity == null || activity.isFinishing() || activity.isDestroyed()) {
            call.reject("Presentation picker activity is unavailable");
            return;
        }
        if (active != null) finish(active);

        Session session = new Session(requestId, call);
        Trace.beginSection("POS:showNativePresentation");
        try {
            AlertDialog dialog = new AlertDialog.Builder(activity, android.R.style.Theme_Material_Light_Dialog_Alert)
                    .setTitle(title)
                    .setItems(labels, (ignored, index) -> session.optionId = optionIds[index])
                    .setNegativeButton("Cerrar", null)
                    .create();
            session.dialog = dialog;
            dialog.setCanceledOnTouchOutside(false);
            dialog.setOnDismissListener(ignored -> finish(session));

            Window window = dialog.getWindow();
            if (window != null) {
                window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
                window.addFlags(WindowManager.LayoutParams.FLAG_ALT_FOCUSABLE_IM);
                window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING
                        | WindowManager.LayoutParams.SOFT_INPUT_STATE_UNCHANGED);
                window.setWindowAnimations(0);
            }
            active = session;
            dialog.show();
        } catch (RuntimeException error) {
            if (active == session) active = null;
            if (session.dialog != null) {
                session.dialog.setOnDismissListener(null);
                if (session.dialog.isShowing()) session.dialog.dismiss();
            }
            call.reject("Could not show presentation picker", error);
        } finally {
            Trace.endSection();
        }
    }

    private void finish(Session session) {
        if (session == null || active != session) return;
        active = null;
        session.dialog.setOnDismissListener(null);
        if (session.dialog.isShowing()) session.dialog.dismiss();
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
