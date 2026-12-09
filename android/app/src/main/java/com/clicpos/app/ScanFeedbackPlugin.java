package com.clicpos.app;

import android.media.AudioManager;
import android.media.ToneGenerator;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** Plays the POS rejection tone independently of the scanner's decode beep. */
@CapacitorPlugin(name = "ScanFeedback")
public class ScanFeedbackPlugin extends Plugin {
    private ToneGenerator tone;

    @PluginMethod
    public synchronized void playError(PluginCall call) {
        try {
            if (tone == null) tone = new ToneGenerator(AudioManager.STREAM_MUSIC, 85);
            if (tone.startTone(ToneGenerator.TONE_PROP_NACK, 350)) {
                call.resolve();
            } else {
                call.reject("Error de reproducción del aviso");
            }
        } catch (RuntimeException error) {
            call.reject("Error de reproducción del aviso", error);
        }
    }

    @Override
    protected synchronized void handleOnDestroy() {
        if (tone != null) {
            tone.release();
            tone = null;
        }
        super.handleOnDestroy();
    }
}
