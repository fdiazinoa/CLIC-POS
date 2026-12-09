package com.clicpos.app;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

@CapacitorPlugin(name = "MsMallCredentials")
public class MsMallCredentialsPlugin extends Plugin {
    private static final String ALIAS = "clicpos.msmall.credentials.v1";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";

    private SecretKey getKey() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(ALIAS)) {
            return (SecretKey) store.getKey(ALIAS, null);
        }

        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(
                ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build());
        return generator.generateKey();
    }

    private AtomicFile connectionFile() {
        return new AtomicFile(new File(getContext().getNoBackupFilesDir(), ALIAS));
    }

    @PluginMethod
    public synchronized void read(PluginCall call) {
        AtomicFile file = connectionFile();
        JSObject result = new JSObject();
        try {
            if (file.getBaseFile().exists()) {
                String[] parts = new String(file.readFully(), StandardCharsets.UTF_8).split(":", 2);
                Cipher cipher = Cipher.getInstance(TRANSFORMATION);
                cipher.init(Cipher.DECRYPT_MODE, getKey(), new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
                byte[] decoded = cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP));
                result.put("value", new String(decoded, StandardCharsets.UTF_8));
            }
            call.resolve(result);
        } catch (Exception error) {
            call.reject("No se pudo leer la conexión protegida de MsMall.");
        }
    }

    @PluginMethod
    public synchronized void write(PluginCall call) {
        String value = call.getString("value");
        if (value == null) {
            call.reject("Falta la conexión de MsMall.");
            return;
        }

        AtomicFile file = connectionFile();
        FileOutputStream output = null;
        try {
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, getKey());
            byte[] ciphertext = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
            String stored = Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP)
                    + ":" + Base64.encodeToString(ciphertext, Base64.NO_WRAP);
            output = file.startWrite();
            output.write(stored.getBytes(StandardCharsets.UTF_8));
            file.finishWrite(output);
            call.resolve();
        } catch (Exception error) {
            if (output != null) file.failWrite(output);
            call.reject("No se pudo proteger la conexión de MsMall.");
        }
    }
}
